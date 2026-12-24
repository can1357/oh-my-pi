import { afterEach, describe, expect, it, type Mock, setSystemTime, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { calculatePromptTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgApplyToolChangesImmediately } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { persistedHeadOf } from "@oh-my-pi/pi-coding-agent/session/session-tools";

const ADDED_NOTICE = "Enabled, callable once the next context refresh declares them: bash.";
const REMOVED_NOTICE = "No longer available; calls are refused: bash.";
const NOTICE_HEADER = "Tool availability changed.";

function createModel(id = "mock"): Model {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	});
}

function createTool(name: string, parameters: AgentTool["parameters"] = type({ value: "string" })): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters,
		strict: true,
		async execute() {
			return { content: [{ type: "text", text: `${name} executed` }] };
		},
	};
}

interface TestSession {
	session: AgentSession;
	contexts: Message[][];
	systemPrompts: string[][];
	/** Wire tool names per request. */
	wireTools: string[][];
	/** Serialized wire tool specs per request. */
	wireSpecs: string[];
	/** Wire tool parameter schemas by name, per request. */
	wireSchemas: Record<string, unknown>[];
	promptCacheKeys: (string | undefined)[];
	rebuild: Mock<(toolNames: string[]) => Promise<string>>;
	/** Changes a non-roster prompt input, so the next fold renders different bytes anyway. */
	changePromptInputs: (inputs?: string) => void;
}

interface SessionOptions {
	beforeAgentStartSystemPrompt?: string[];
	sessionManager?: SessionManager;
	/** Runs after a request captured its prompt, before its reply starts. */
	beforeRequest?: () => Promise<void>;
	/** Prompt-cache key inherited from the session a fork was taken from. */
	forkPromptCacheKey?: string;
	/** Replies report prompt-cache usage, so the model's cache is warm after them. Default true. */
	cached?: boolean;
	/** A task subagent's session instead of the main one. */
	agentKind?: "main" | "sub";
	/** The session's model; {@link SECOND_MODEL} is also known to the registry. Default the first. */
	model?: Model;
	/** The live `read` tool's schema (a tool reshaped since an earlier run). */
	readParameters?: AgentTool["parameters"];
	/** The live `read` tool's description and call grammar. */
	readSpec?: Pick<Partial<AgentTool>, "description" | "customFormat">;
	/** Overrides of each reply in turn. */
	replies?: MockResponse[];
	/** Built-in tools registered beside `read` and `bash`. */
	extraTools?: AgentTool[];
	settings?: Record<string, unknown>;
}

const FIRST_MODEL = createModel();
const SECOND_MODEL = createModel("mock-b");
/** A model whose prompt cache does not expire (ChatGPT sign-in). */
const PERSISTENT_MODEL = getBundledModel("openai-codex", "gpt-5.6-luna");
/** A model whose prompt cache is declared to last an hour. */
const HOUR_MODEL: Model = { ...createModel("mock-hour"), promptCache: { short: 3600 } };
/** A model whose API carries mid-conversation tool changes. */
const CARRYING_MODEL = {
	...createModel("mock-carrying"),
	compat: { ...FIRST_MODEL.compat, supportsMidConversationToolChanges: true },
} as Model;
const MODELS = [FIRST_MODEL, SECOND_MODEL, PERSISTENT_MODEL, HOUR_MODEL, CARRYING_MODEL];

function newSession(options: SessionOptions = {}): TestSession {
	const model = options.model ?? FIRST_MODEL;
	const read = { ...createTool("read", options.readParameters), ...options.readSpec };
	const bash = createTool("bash");
	const toolRegistry = new Map<string, AgentTool>([
		[read.name, read],
		[bash.name, bash],
		...(options.extraTools ?? []).map((tool): [string, AgentTool] => [tool.name, tool]),
	]);
	const usage = options.cached === false ? undefined : { input: 10, cacheWrite: 4000 };
	// Replies name the model they were sent to, so they count as its cache observations.
	const mocks = new Map(
		MODELS.map(candidate => [
			candidate.id,
			createMockModel({
				id: candidate.id,
				provider: candidate.provider,
				responses: Array.from({ length: 4 }, (_, index) => ({
					content: ["ok"],
					usage,
					...options.replies?.[index],
				})),
			}),
		]),
	);
	const contexts: Message[][] = [];
	const systemPrompts: string[][] = [];
	const wireTools: string[][] = [];
	const wireSpecs: string[] = [];
	const wireSchemas: Record<string, unknown>[] = [];
	const promptCacheKeys: (string | undefined)[] = [];
	let promptInputs = "";
	const rebuilder = {
		async rebuildSystemPrompt(toolNames: string[]): Promise<string> {
			return `tools:${toolNames.join(",")}${promptInputs}`;
		},
	};
	const rebuild = vi.spyOn(rebuilder, "rebuildSystemPrompt");
	const agent = new Agent({
		getApiKey: () => "test-key",
		promptCacheKey: options.forkPromptCacheKey,
		initialState: {
			model,
			systemPrompt: ["initial"],
			tools: [read],
			// A resumed session restores the transcript before it is constructed (sdk.ts).
			messages: options.sessionManager ? options.sessionManager.buildSessionContext().messages : [],
		},
		convertToLlm,
		streamFn: async (requestModel, context, streamOptions) => {
			contexts.push([...context.messages]);
			systemPrompts.push([...(context.systemPrompt ?? [])]);
			wireTools.push((context.tools ?? []).map(tool => tool.name));
			wireSpecs.push(JSON.stringify(context.tools));
			wireSchemas.push(Object.fromEntries((context.tools ?? []).map(tool => [tool.name, tool.parameters])));
			promptCacheKeys.push(streamOptions?.promptCacheKey);
			await options.beforeRequest?.();
			return mocks.get(requestModel.id)!.stream(requestModel, context, streamOptions);
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(),
		settings: Settings.isolated({ "compaction.enabled": false, ...options.settings }),
		agentKind: options.agentKind,
		modelRegistry: {
			getApiKey: async () => "test-key",
			find: (provider: string, id: string) =>
				MODELS.find(candidate => candidate.provider === provider && candidate.id === id),
			isUsingOAuth: () => false,
		} as never,
		toolRegistry,
		builtInToolNames: [...toolRegistry.keys()],
		providerPromptCacheKeySource: options.forkPromptCacheKey ? "fork" : undefined,
		extensionRunner: options.beforeAgentStartSystemPrompt
			? ({
					emitBeforeAgentStart: async () => ({ systemPrompt: options.beforeAgentStartSystemPrompt }),
					emit: async () => undefined,
				} as unknown as ExtensionRunner)
			: undefined,
		rebuildSystemPrompt: async toolNames => ({
			systemPrompt: [await rebuilder.rebuildSystemPrompt(toolNames)],
		}),
	});
	return {
		session,
		contexts,
		systemPrompts,
		wireTools,
		wireSpecs,
		wireSchemas,
		promptCacheKeys,
		rebuild,
		changePromptInputs: (inputs = ";changed") => {
			promptInputs = inputs;
		},
	};
}

function providerText(messages: Message[]): string {
	return messages
		.flatMap(message =>
			typeof message.content === "string"
				? [message.content]
				: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])),
		)
		.join("\n");
}

describe("tool roster changes against a warm prompt cache", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
		setSystemTime();
	});

	const READ = ["read"];
	const BOTH = ["read", "bash"];

	function fixture(options: SessionOptions = {}) {
		const harness = newSession(options);
		sessions.push(harness.session);
		return harness;
	}

	async function firstTurn(options?: SessionOptions) {
		const harness = fixture(options);
		await roster(harness, READ);
		await harness.session.prompt("first");
		return harness;
	}

	function roster(harness: TestSession, tools = BOTH): Promise<void> {
		return harness.session.setActiveToolPresentation(tools, []);
	}

	function notices(harness: TestSession) {
		return harness.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "tool-roster-notice",
		);
	}

	function definitions(harness: TestSession) {
		return harness.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "tool-definitions-notice",
		);
	}

	function requestText(harness: TestSession, index = 1): string {
		return providerText(harness.contexts[index]);
	}

	it.each(["user", "agent"] as const)(
		"holds the head and ships one hidden notice to a %s-attributed turn",
		async attribution => {
			const harness = await firstTurn();
			const before = harness.rebuild.mock.calls.length;
			await roster(harness);
			expect(harness.rebuild).toHaveBeenCalledTimes(before);
			// Executable tools follow at once; only the wire specs and prompt are held.
			expect(harness.session.agent.state.tools.map(tool => tool.name)).toEqual(BOTH);
			await harness.session.prompt("second", { attribution });
			expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
			expect(harness.wireTools[1]).toEqual(harness.wireTools[0]);
			expect(notices(harness)).toMatchObject([
				{ details: { added: ["bash"], removed: [] }, display: false, attribution: "agent" },
			]);
			expect(requestText(harness)).toContain(ADDED_NOTICE);
			expect(requestText(harness).match(/Tool availability changed\./g)).toHaveLength(1);
		},
	);

	it("does not charge tools twice when a held roster folds before the next request", async () => {
		const harness = await firstTurn();
		const { session } = harness;
		await roster(harness);
		expect(session.headChangeHeld).toBe(true);
		setSystemTime(new Date(Date.now() + 60 * 60_000));

		await session.prompt("second");

		expect(harness.wireTools[1]).toEqual(BOTH);
		const reply = session.messages.at(-1);
		if (reply?.role !== "assistant") throw new Error("Expected the second reply");
		expect(reply.contextSnapshot?.toolSchemaTokens).toBe(session.getContextBreakdown()?.systemToolsTokens);
		expect(session.getContextUsage()?.tokens).toBe(calculatePromptTokens(reply.usage));
	});

	it.each(["empty transcript", "uncached reply", "expired cache"] as const)(
		"folds a roster change at once while the cache is cold (%s)",
		async state => {
			const harness = fixture({ cached: state !== "uncached reply" });
			await roster(harness, READ);
			if (state !== "empty transcript") await harness.session.prompt("first");
			if (state === "expired cache") setSystemTime(new Date(Date.now() + 60 * 60_000));
			await roster(harness);
			expect(harness.session.agent.state.systemPrompt).toEqual(["tools:read,bash"]);
			await harness.session.prompt("next");
			expect(harness.systemPrompts.at(-1)).toEqual(["tools:read,bash"]);
			expect(harness.wireTools.at(-1)).toEqual(BOTH);
			expect(notices(harness)).toHaveLength(0);
		},
	);

	describe("after a resume", () => {
		/** Transcript of a process that sent its first turn with `toolNames` active. */
		async function liveTranscript(
			toolNames = ["read", "bash"],
			options: SessionOptions = {},
		): Promise<{
			sessionManager: SessionManager;
			replyEntryId: string;
			systemPrompt: string[];
			wireSpecs: string;
		}> {
			const sessionManager = SessionManager.inMemory();
			const live = fixture({ ...options, sessionManager });
			await roster(live, toolNames);
			await live.session.prompt("first");
			const reply = sessionManager
				.getEntries()
				.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!reply) throw new Error("live turn persisted no reply");
			return {
				sessionManager,
				replyEntryId: reply.id,
				systemPrompt: live.systemPrompts[0]!,
				wireSpecs: live.wireSpecs[0]!,
			};
		}

		async function resume(sessionManager: SessionManager, options: SessionOptions = {}) {
			const harness = fixture({ ...options, sessionManager });
			await roster(harness, READ);
			return harness;
		}

		it.each([undefined, "parent-cache-key"])(
			"restores the transcript's head before the first request (fork key=%s)",
			async forkPromptCacheKey => {
				const transcript = await liveTranscript();
				const resumed = await resume(transcript.sessionManager, { forkPromptCacheKey });
				await roster(resumed);
				await resumed.session.prompt("second");
				expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
				expect(resumed.wireTools[0]).toEqual(BOTH);
				expect(requestText(resumed, 0)).not.toContain(NOTICE_HEADER);
				if (forkPromptCacheKey) expect(resumed.promptCacheKeys[0]).toBe(forkPromptCacheKey);
			},
		);

		/** A transcript whose committed heads another omp version wrote; `head` overrides more of their data. */
		async function upgradedTranscript(
			toolNames = READ,
			head: Record<string, unknown> = {},
			options: SessionOptions = {},
		) {
			const transcript = await liveTranscript(toolNames, options);
			for (const entry of transcript.sessionManager.getEntries()) {
				const data = entry.type === "custom" && entry.customType === "committed-head" ? entry.data : undefined;
				if (data && typeof data === "object") Object.assign(data, { version: "0.0.1", ...head });
			}
			return transcript;
		}

		const REWORDED = { readSpec: { description: "reworded by the new version" } };

		/** Resumes `transcript` under a version that also renders another system prompt, and sends one turn. */
		async function upgrade(sessionManager: SessionManager, options: SessionOptions = {}, toolNames = READ) {
			const resumed = fixture({ ...options, sessionManager });
			resumed.changePromptInputs();
			await roster(resumed, toolNames);
			await resumed.session.prompt("second");
			return resumed;
		}

		it("sends the saved head unchanged after an upgrade while its cache is warm", async () => {
			const transcript = await upgradedTranscript();
			const resumed = await upgrade(transcript.sessionManager, REWORDED);

			expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
			expect(resumed.wireSpecs[0]).toBe(transcript.wireSpecs);
			expect(definitions(resumed)).toMatchObject([{ details: { tools: ["read"] } }]);
			expect(requestText(resumed, 0)).toContain("reworded by the new version");
			expect(requestText(resumed, 0)).not.toContain(NOTICE_HEADER);
		});

		it("spells a changed tool definition out once, however its description varies between later resumes", async () => {
			const transcript = await upgradedTranscript();
			await upgrade(transcript.sessionManager, REWORDED);
			const resumed = await upgrade(transcript.sessionManager, { readSpec: { description: "follows a setting" } });

			expect(resumed.wireSpecs[0]).toBe(transcript.wireSpecs);
			expect(definitions(resumed)).toHaveLength(1);
			expect(requestText(resumed, 0)).not.toContain("follows a setting");
		});

		it("spells out nothing when an upgrade changed no definition", async () => {
			const transcript = await upgradedTranscript();
			const resumed = await upgrade(transcript.sessionManager);

			expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
			expect([...notices(resumed), ...definitions(resumed)]).toHaveLength(0);
		});

		it("folds the saved head when the changed definitions take a large share of the prompt", async () => {
			const transcript = await upgradedTranscript();
			const description = "a rewritten manual ".repeat(1000);
			const resumed = await upgrade(transcript.sessionManager, { readSpec: { description } });

			expect(resumed.systemPrompts[0]).toEqual(["tools:read;changed"]);
			expect(resumed.wireSpecs[0]).toContain("a rewritten manual");
			expect(definitions(resumed)).toHaveLength(0);
		});

		it("folds the saved head at a model call that would go out without the changed definitions", async () => {
			const transcript = await upgradedTranscript();
			const resumed = fixture({ ...REWORDED, sessionManager: transcript.sessionManager });
			await roster(resumed, READ);
			await resumed.session.agent.prompt("straight to the agent");

			expect(resumed.wireSpecs[0]).toContain("reworded by the new version");
		});

		it("spells out once a tool enabled only after the resume", async () => {
			const transcript = await upgradedTranscript(BOTH);
			const resumed = await upgrade(transcript.sessionManager, REWORDED, ["bash"]);
			expect(definitions(resumed)).toHaveLength(0);
			await roster(resumed, BOTH);
			await resumed.session.prompt("third");
			await resumed.session.prompt("fourth");

			expect(resumed.wireSpecs).toEqual([transcript.wireSpecs, transcript.wireSpecs, transcript.wireSpecs]);
			expect(definitions(resumed)).toMatchObject([{ details: { tools: ["read"] } }]);
		});

		it("spells out a description that changes between two steps of a run", async () => {
			const glob = createTool("glob");
			const options = { extraTools: [glob] };
			const transcript = await upgradedTranscript(["read", "glob"], {}, options);
			let calls = 0;
			glob.execute = async () => {
				// The first step still delivers what the resume changed.
				if (++calls === 2) glob.description = "changed during the run";
				return { content: [{ type: "text", text: "done" }] };
			};
			const call: MockResponse = {
				content: [{ type: "toolCall", name: "glob", arguments: { value: "x" } }],
				stopReason: "toolUse",
			};
			const resumed = await upgrade(transcript.sessionManager, { ...options, replies: [call, call] }, [
				"read",
				"glob",
			]);

			expect(resumed.wireSpecs).toEqual(Array(3).fill(transcript.wireSpecs));
			expect(requestText(resumed, 2)).toContain("changed during the run");
		});

		it("spells a definition out again when a rewind dropped its notice", async () => {
			const transcript = await upgradedTranscript();
			const resumed = await upgrade(transcript.sessionManager, REWORDED);
			await resumed.session.navigateTree(transcript.replyEntryId);
			await resumed.session.prompt("third");

			expect(resumed.wireSpecs.at(-1)).toBe(transcript.wireSpecs);
			expect(providerText(resumed.contexts.at(-1)!)).toContain("reworded by the new version");
		});

		it("folds the saved head after an upgrade once its cache is cold", async () => {
			const transcript = await upgradedTranscript();
			setSystemTime(new Date(Date.now() + 60 * 60_000));
			const resumed = await upgrade(transcript.sessionManager, REWORDED);

			expect(resumed.systemPrompts[0]).toEqual(["tools:read;changed"]);
			expect(resumed.wireSpecs[0]).toContain("reworded by the new version");
		});

		it("tells the model about a tool the new version removed", async () => {
			const transcript = await upgradedTranscript(BOTH);
			const resumed = await upgrade(transcript.sessionManager);

			expect(resumed.wireSpecs[0]).toBe(transcript.wireSpecs);
			expect(resumed.session.agent.state.tools.map(tool => tool.name)).toEqual(READ);
			expect(requestText(resumed, 0)).toContain(REMOVED_NOTICE);
		});

		it("tells the model about a tool the new version added", async () => {
			const transcript = await upgradedTranscript();
			const resumed = await upgrade(transcript.sessionManager, {}, BOTH);

			expect(resumed.wireSpecs[0]).toBe(transcript.wireSpecs);
			expect(requestText(resumed, 0)).toContain(ADDED_NOTICE);
		});

		it.each<[string, SessionOptions, Record<string, unknown>]>([
			["security.enabled changed", { settings: { "security.enabled": true } }, {}],
			["Hide Secrets changed", { settings: { "secrets.enabled": "off" } }, {}],
			[
				"a tool takes another call grammar",
				{ readSpec: { customFormat: { syntax: "lark", definition: "start: /x/" } } },
				{},
			],
			[
				"a strict tool requires another parameter",
				{ readParameters: type({ value: "string", path: "string" }) },
				{},
			],
			["a listed built-in command is gone", {}, { toolCommands: { retired: null } }],
			["the head records no version", {}, { version: undefined }],
			["the head records no built-in commands", {}, { toolCommands: undefined }],
			["the head records no security settings", {}, { security: undefined }],
			["the head records no declared schemas", {}, { parameterHashes: undefined }],
			["the head records no eval preludes", {}, { evalPreludes: undefined }],
		])("folds the saved head after an upgrade despite a warm cache when %s", async (_, options, head) => {
			const transcript = await upgradedTranscript(READ, head);
			const resumed = await upgrade(transcript.sessionManager, options);

			expect(resumed.systemPrompts[0]).toEqual(["tools:read;changed"]);
		});

		it("folds the saved head after an upgrade despite a warm cache when the tool-call dialect changed", async () => {
			const transcript = await upgradedTranscript();
			const entry = transcript.sessionManager
				.getEntries()
				.find(candidate => candidate.type === "custom" && candidate.customType === "committed-head");
			const head = entry?.type === "custom" ? persistedHeadOf(entry.data) : undefined;
			if (!head?.wire) throw new Error("no saved head");
			Object.assign(head.wire, { dialect: "hermes" });
			const resumed = await upgrade(transcript.sessionManager);

			expect(resumed.systemPrompts[0]).toEqual(["tools:read;changed"]);
		});

		/** A transcript another omp version wrote, whose last head still holds the spec of the withdrawn `read`. */
		async function withdrawnTranscript() {
			const sessionManager = SessionManager.inMemory();
			const live = fixture({ sessionManager, model: CARRYING_MODEL });
			await roster(live, BOTH);
			await live.session.prompt("first");
			await roster(live, ["bash"]);
			await live.session.prompt("second");
			expect(live.wireTools).toEqual([BOTH, ["bash"]]);
			for (const entry of sessionManager.getEntries()) {
				if (entry.type !== "custom" || entry.customType !== "committed-head") continue;
				Object.assign(entry.data as object, { version: "0.0.1" });
			}
			return sessionManager;
		}

		it.each<[string, SessionOptions, string]>([
			["call grammar", { readSpec: { customFormat: { syntax: "lark", definition: "start: /x/" } } }, "start: /x/"],
			["parameter", { readParameters: type({ value: "string", path: "string" }) }, '"path"'],
		])(
			"folds the saved head after an upgrade when a withdrawn tool enabled again takes another %s",
			async (_, read, spec) => {
				const sessionManager = await withdrawnTranscript();
				const resumed = await upgrade(sessionManager, { model: CARRYING_MODEL, ...read }, BOTH);

				expect(resumed.systemPrompts[0]).toEqual(["tools:read,bash;changed"]);
				expect(resumed.wireSpecs[0]).toContain(spec);
			},
		);

		it("records a security change that renders the same head, so a later resume keeps it", async () => {
			const settings = { "secrets.enabled": "on" };
			const transcript = await liveTranscript(READ);
			const changed = await resume(transcript.sessionManager, { settings });
			await changed.session.prompt("second");
			const resumed = await upgrade(transcript.sessionManager, { ...REWORDED, settings });

			expect(changed.wireSpecs[0]).toBe(transcript.wireSpecs);
			expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
			expect(resumed.wireSpecs[0]).toBe(transcript.wireSpecs);
		});

		it("folds the saved head of the same version when a security setting changed while it was closed", async () => {
			const transcript = await liveTranscript(READ);
			const resumed = await upgrade(transcript.sessionManager, { settings: { "secrets.enabled": "off" } });

			expect(resumed.systemPrompts[0]).toEqual(["tools:read;changed"]);
		});

		it("folds the head a checkpoint rewind saved again when a security setting changed while it was closed", async () => {
			const sessionManager = SessionManager.inMemory();
			const extraTools = [createTool("checkpoint"), createTool("rewind")];
			const toolNames = ["read", "checkpoint", "rewind"];
			const call = (name: string): MockResponse => ({
				content: [{ type: "toolCall", name, arguments: { value: "explore" } }],
			});
			const live = fixture({ sessionManager, extraTools, replies: [call("checkpoint"), call("rewind")] });
			await roster(live, toolNames);
			await live.session.prompt("first");
			expect(live.session.getLastCompletedRewind()).toBeDefined();

			const settings = { "secrets.enabled": "off" };
			const resumed = await upgrade(sessionManager, { extraTools, settings }, toolNames);

			expect(resumed.systemPrompts[0]).toEqual(["tools:read,checkpoint,rewind;changed"]);
		});

		it.each([
			["keeps", "18.5 idle minutes when the model declares an hour", HOUR_MODEL, 18.5, true],
			["folds", "61 idle minutes when the model declares an hour", HOUR_MODEL, 61, false],
			["keeps", "4 idle minutes when the model declares no lifetime", FIRST_MODEL, 4, true],
			["folds", "18.5 idle minutes when the model declares no lifetime", FIRST_MODEL, 18.5, false],
		])("%s the saved head after an upgrade and %s", async (_, __, model, idle, kept) => {
			const transcript = await upgradedTranscript(READ, {}, { model });
			setSystemTime(new Date(Date.now() + idle * 60_000));
			const resumed = await upgrade(transcript.sessionManager, { ...REWORDED, model });

			expect(resumed.systemPrompts[0]).toEqual(kept ? transcript.systemPrompt : ["tools:read;changed"]);
			expect(resumed.wireSpecs[0] === transcript.wireSpecs).toBe(kept);
		});

		it("keeps the cache of a head a different omp version persisted when the render is identical", async () => {
			const transcript = await upgradedTranscript();
			const resumed = await resume(transcript.sessionManager, { forkPromptCacheKey: "parent-cache-key" });
			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
			expect(resumed.wireTools[0]).toEqual(READ);
			// No byte change, no fold: the inherited cache key still routes to the cached prefix.
			expect(resumed.promptCacheKeys[0]).toBe("parent-cache-key");
		});

		it("holds the head after a resumed request when /tree returns to the restored reply", async () => {
			const transcript = await liveTranscript(READ);
			const resumed = await resume(transcript.sessionManager);
			await resumed.session.prompt("second");
			await resumed.session.navigateTree(transcript.replyEntryId);

			await roster(resumed);
			await resumed.session.prompt("third");

			expect(resumed.systemPrompts[1]).toEqual(transcript.systemPrompt);
			expect(resumed.wireTools[1]).toEqual(READ);
			expect(requestText(resumed, 1)).toContain(ADDED_NOTICE);
		});

		it.each([
			["warm", 0],
			["expired", 60 * 60_000],
		])(
			"holds a roster change that lands while the first resumed request is in flight (%s cache)",
			async (_, idleMs) => {
				const transcript = await liveTranscript(READ);
				// An expired cache is written again, whole history included, by the request in flight.
				if (idleMs > 0) setSystemTime(new Date(Date.now() + idleMs));
				let lateRegistration: Promise<void> | undefined;
				const resumed = await resume(transcript.sessionManager, {
					// Provider setup (credentials, a Bedrock round trip) runs between the
					// prompt capture and the reply; a tool registers meanwhile.
					beforeRequest: async () => {
						lateRegistration ??= roster(resumed);
						await lateRegistration;
					},
				});
				await resumed.session.prompt("second");

				await resumed.session.prompt("third");

				expect(resumed.systemPrompts[1]).toEqual(resumed.systemPrompts[0]);
				expect(resumed.wireTools[1]).toEqual(READ);
				expect(requestText(resumed, 1)).toContain(ADDED_NOTICE);
			},
		);

		it("holds a roster change that lands after the first resumed request captured its head, before it went out", async () => {
			const transcript = await liveTranscript(READ);
			setSystemTime(new Date(Date.now() + 60 * 60_000));
			const resumed = await resume(transcript.sessionManager);
			let lateRegistration: Promise<void> | undefined;
			resumed.session.agent.addBeforeModelCall(async () => {
				lateRegistration ??= roster(resumed);
				await lateRegistration;
				return undefined;
			});
			await resumed.session.prompt("second");
			await resumed.session.prompt("third");

			expect(resumed.wireTools[0]).toEqual(READ);
			expect(resumed.systemPrompts[1]).toEqual(resumed.systemPrompts[0]);
			expect(resumed.wireTools[1]).toEqual(READ);
			expect(requestText(resumed, 1)).toContain(ADDED_NOTICE);
		});

		it("keeps the transcript's head when a tool installed since that run registers late", async () => {
			const transcript = await liveTranscript(READ);
			const resumed = await resume(transcript.sessionManager);
			await roster(resumed);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(transcript.systemPrompt);
			expect(resumed.wireTools[0]).toEqual(READ);
			expect(requestText(resumed, 0)).toContain(ADDED_NOTICE);
		});

		it("keeps the transcript's head when a late tool was held out mid-conversation", async () => {
			const sessionManager = SessionManager.inMemory();
			const live = fixture({ sessionManager });
			await roster(live, READ);
			await live.session.prompt("first");
			await roster(live);
			await live.session.prompt("second");
			const resumed = await resume(sessionManager);
			await roster(resumed);

			await resumed.session.prompt("third");

			expect(live.systemPrompts[1]).toEqual(["tools:read"]);
			expect(resumed.systemPrompts[0]).toEqual(live.systemPrompts[1]);
			expect(resumed.wireTools[0]).toEqual(READ);
		});

		it("renders the live roster for a transcript without a persisted head", async () => {
			const transcript = await liveTranscript(READ);
			// Transcripts written before heads were persisted hold only the messages.
			const sessionManager = SessionManager.inMemory();
			for (const entry of transcript.sessionManager.getEntries()) {
				if (entry.type !== "message") continue;
				const { message } = entry;
				if (message.role === "user" || message.role === "assistant") sessionManager.appendMessage(message);
			}
			const resumed = await resume(sessionManager);
			await roster(resumed);

			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(["tools:read,bash"]);
			expect(resumed.wireTools[0]).toEqual(BOTH);
			expect(requestText(resumed, 0)).not.toContain(NOTICE_HEADER);
		});

		/** Kept out of the test body so no strong local binding outlives the capture. */
		function weakRefToRestoredReply(session: AgentSession): WeakRef<object> {
			const reply = session.agent.state.messages.findLast(message => message.role === "assistant");
			if (!reply) throw new Error("resumed session restored no reply");
			return new WeakRef(reply);
		}

		it("releases the restored reply when disposed before its first request", async () => {
			const transcript = await liveTranscript();
			const resumed = newSession({ sessionManager: transcript.sessionManager });
			const reply = weakRefToRestoredReply(resumed.session);
			for (const session of sessions.splice(0)) await session.dispose();

			await resumed.session.dispose();

			// A WeakRef target stays alive until the current task ends; yield a task between collections.
			for (let attempt = 0; attempt < 5 && reply.deref() !== undefined; attempt++) {
				const nextTask = Promise.withResolvers<void>();
				setImmediate(nextTask.resolve);
				await nextTask.promise;
				Bun.gc(true);
			}
			expect(reply.deref()).toBeUndefined();
		});
	});

	it.each([
		{ timing: "before prompt", forced: false, override: false },
		{ timing: "during maintenance", forced: false, override: false },
		{ timing: "before prompt", forced: true, override: false },
		{ timing: "during maintenance", forced: true, override: false },
		{ timing: "before prompt", forced: true, override: true },
		{ timing: "during maintenance", forced: true, override: true },
	])("handles a prompt refresh $timing (forced=$forced, override=$override)", async ({ timing, forced, override }) => {
		const turnPrompt = override ? ["per-turn override prompt"] : undefined;
		const harness = await firstTurn({ beforeAgentStartSystemPrompt: turnPrompt });
		await roster(harness);
		const refresh = async () => {
			harness.changePromptInputs();
			await (forced ? harness.session.forceHeadFold() : harness.session.proposeHeadRefresh());
		};
		if (timing === "during maintenance")
			vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(refresh);
		else await refresh();
		await harness.session.prompt("second");
		// A warm cache holds an ordinary refresh; a forced event folds the roster with it.
		expect(harness.systemPrompts[1]).toEqual(
			turnPrompt ?? (forced ? ["tools:read,bash;changed"] : harness.systemPrompts[0]),
		);
		expect(harness.wireTools[1]).toEqual(forced ? BOTH : READ);
		expect(notices(harness)).toHaveLength(forced ? 0 : 1);
		if (forced) expect(requestText(harness)).not.toContain(NOTICE_HEADER);
		else expect(requestText(harness)).toContain(ADDED_NOTICE);
	});

	it("delivers a roster notice for a change queued during pre-prompt maintenance", async () => {
		const harness = await firstTurn();

		// The tool list changes mid-maintenance (e.g. an MCP refresh landing during
		// the await). The held change must be announced this turn: a deferred notice
		// would leave the executable tools and stated availability out of sync.
		const rosterChangeDuringMaintenance = vi
			.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
			.mockImplementationOnce(async () => {
				await roster(harness);
			});

		await harness.session.prompt("second");

		expect(rosterChangeDuringMaintenance).toHaveBeenCalledTimes(1);
		expect(notices(harness)).toHaveLength(1);
		expect(requestText(harness, 1)).toContain(ADDED_NOTICE);
	});

	describe("in a subagent session", () => {
		const SUB = { agentKind: "sub" } as const;

		it.each([true, false])(
			"holds a roster change behind its own warm reply, folds it when cold (cached=%p)",
			async cached => {
				const harness = await firstTurn({ ...SUB, cached });
				await roster(harness);
				await harness.session.prompt("second");
				expect(harness.systemPrompts[1]).toEqual(cached ? harness.systemPrompts[0] : ["tools:read,bash"]);
				expect(harness.wireTools[1]).toEqual(cached ? READ : BOTH);
				expect(notices(harness)).toHaveLength(cached ? 1 : 0);
			},
		);

		it.each([true, false])(
			"holds a prompt-input refresh behind its own warm reply, folds it when cold (cached=%p)",
			async cached => {
				const harness = await firstTurn({ ...SUB, cached });
				harness.changePromptInputs();
				await harness.session.proposeHeadRefresh();
				await harness.session.prompt("second");
				expect(harness.systemPrompts[1]).toEqual(cached ? harness.systemPrompts[0] : ["tools:read;changed"]);
			},
		);

		it("folds a held change once its own cache expires", async () => {
			const harness = await firstTurn(SUB);
			await roster(harness);
			setSystemTime(new Date(Date.now() + 60 * 60_000));
			await harness.session.prompt("second");
			expect(harness.systemPrompts[1]).toEqual(["tools:read,bash"]);
			expect(harness.wireTools[1]).toEqual(BOTH);
		});
	});

	it.each([
		["Anthropic tool controls", { supportsMidConversationToolChanges: true }],
		["OpenAI additional_tools", { supportsAdditionalTools: true }],
	] as const)("carries a held tool addition through %s while the prompt stays held", async (_label, compat) => {
		const harness = await firstTurn();
		const model = harness.session.agent.state.model!;
		// The catalog endpoint, as additional_tools carry requires.
		harness.session.agent.setModel({
			...model,
			baseUrl: "https://api.openai.com/v1",
			compat: { ...model.compat, ...compat },
		} as typeof model);
		harness.changePromptInputs();

		await roster(harness);
		await harness.session.prompt("second");

		// The provider keeps declared tools stable and appends the new one; the prompt waits for a fold.
		expect(harness.wireTools[1]).toEqual(BOTH);
		expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
		expect(notices(harness)).toHaveLength(0);
	});

	it("holds only a refresh that changes the head, and lets one changed back go", async () => {
		const harness = await firstTurn();
		const forced = harness.session.forcedHeadSeq;

		// A setting the head does not render (a theme) holds nothing.
		await harness.session.proposeHeadRefresh();
		expect(harness.session.headChangeHeld).toBe(false);
		harness.changePromptInputs();
		await harness.session.proposeHeadRefresh();
		expect(harness.session.headChangeHeld).toBe(true);
		harness.changePromptInputs("");
		await harness.session.proposeHeadRefresh();
		expect(harness.session.headChangeHeld).toBe(false);

		// `/reload` finds nothing to apply and moves nothing.
		expect(await harness.session.foldHead()).toBe(false);
		expect(harness.session.forcedHeadSeq).toBe(forced);
		await harness.session.prompt("second");
		expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
	});

	it("applies on /reload an edit no event reported", async () => {
		const harness = await firstTurn();
		// A file edited on disk: nothing proposed a refresh.
		harness.changePromptInputs();

		expect(await harness.session.foldHead()).toBe(true);
		await harness.session.prompt("second");

		expect(harness.systemPrompts[1]).toEqual(["tools:read;changed"]);
	});

	it("folds a held change with a history rewrite (shake)", async () => {
		const harness = fixture();
		await roster(harness, READ);
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
		await harness.session.prompt("first", { images: [{ type: "image", data: png, mimeType: "image/png" }] });
		await harness.session.prompt("second");
		harness.changePromptInputs();
		await harness.session.proposeHeadRefresh();
		expect(harness.session.headChangeHeld).toBe(true);

		expect((await harness.session.shake("images")).imagesDropped).toBe(1);
		await harness.session.prompt("third");

		expect(harness.systemPrompts.at(-1)).toEqual(["tools:read;changed"]);
	});

	it.each([
		["Anthropic tool controls", { supportsMidConversationToolChanges: true }],
		["OpenAI additional_tools", { supportsAdditionalTools: true }],
	] as const)("carries instead of folding through %s when tool changes apply immediately", async (_label, compat) => {
		const harness = await firstTurn();
		const model = harness.session.agent.state.model!;
		// The catalog endpoint, as additional_tools carry requires.
		harness.session.agent.setModel({
			...model,
			baseUrl: "https://api.openai.com/v1",
			compat: { ...model.compat, ...compat },
		} as typeof model);
		cfgApplyToolChangesImmediately.set(harness.session.settings, true);

		await roster(harness);
		await harness.session.prompt("second");

		expect(harness.wireTools[1]).toEqual(BOTH);
		expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
	});

	it("stops carrying tool changes once OpenAI refuses additional_tools", async () => {
		const harness = await firstTurn();
		const model = harness.session.agent.state.model!;
		harness.session.agent.setModel({
			...model,
			baseUrl: "https://api.openai.com/v1",
			compat: { ...model.compat, supportsAdditionalTools: true },
		} as typeof model);
		harness.session.noteProviderLatch({
			provider: model.provider,
			api: model.api,
			modelId: model.id,
			name: "additional-tools",
		});

		await roster(harness);
		await harness.session.prompt("second");

		// Held like any uncarried model's change: the declared tools stay.
		expect(harness.wireTools[1]).toEqual(READ);
		expect(harness.session.headChangeHeld).toBe(true);
	});

	it("stops carrying once any request on the session's provider state reports the refusal", async () => {
		const harness = await firstTurn();
		const model = harness.session.agent.state.model!;
		const carrying = {
			...model,
			baseUrl: "https://api.openai.com/v1",
			compat: { ...model.compat, supportsAdditionalTools: true },
		} as typeof model;
		harness.session.agent.setModel(carrying);
		// A side request (`/btw`, handoff, capture) shaped like the main loop's, not the main stream.
		const side = harness.session.prepareConversationRequest(
			carrying,
			{ messages: [] },
			{ providerSessionState: harness.session.providerSessionState, parentSessionId: "main" },
		);
		side.options.onProviderLatch?.({
			provider: carrying.provider,
			api: carrying.api,
			modelId: carrying.id,
			name: "additional-tools",
		});

		await roster(harness);
		await harness.session.prompt("second");

		expect(harness.wireTools[1]).toEqual(READ);
		expect(harness.session.headChangeHeld).toBe(true);
	});

	it("folds a roster change at once while warm when tool changes apply immediately", async () => {
		const harness = await firstTurn();
		cfgApplyToolChangesImmediately.set(harness.session.settings, true);

		await roster(harness);
		await harness.session.prompt("second");

		expect(harness.wireTools[1]).toEqual(BOTH);
		expect(harness.systemPrompts[1]).toEqual(["tools:read,bash"]);
		expect(notices(harness)).toHaveLength(0);
	});

	it("tells the model once when a declared tool's parameters change while the head is held", async () => {
		const harness = await firstTurn();
		const read = harness.session.agent.state.tools.find(tool => tool.name === "read")!;
		read.parameters = type({ path: "string" }) as never;
		// A setting that reshapes a schema proposes a refresh; the warm head holds it.
		await harness.session.proposeHeadRefresh();
		await harness.session.prompt("second");
		await harness.session.prompt("third");

		expect(notices(harness)).toHaveLength(1);
		expect(notices(harness)[0]).toMatchObject({ details: { added: [], removed: [], changed: ["read"] } });
		expect(requestText(harness, 1)).toContain("Parameters changed");
	});

	it("folds a change made after a forced fold for free while that head is unsent, with no notice", async () => {
		const harness = await firstTurn();

		await roster(harness);
		harness.changePromptInputs();
		await harness.session.forceHeadFold();
		// The forced fold's head has not been sent: replacing it moves no sent bytes.
		await roster(harness, READ);

		await harness.session.prompt("second");

		expect(harness.systemPrompts[1]).toEqual(["tools:read;changed"]);
		expect(harness.wireTools[1]).toEqual(READ);
		expect(notices(harness)).toHaveLength(0);
	});

	it("holds a change made after the forced fold's head was sent", async () => {
		const harness = await firstTurn();

		await roster(harness);
		harness.changePromptInputs();
		await harness.session.forceHeadFold();
		await harness.session.prompt("second");
		await roster(harness, READ);
		await harness.session.prompt("third");

		expect(harness.systemPrompts[2]).toEqual(["tools:read,bash;changed"]);
		expect(harness.wireTools[2]).toEqual(BOTH);
		expect(notices(harness).at(-1)).toMatchObject({ details: { added: [], removed: ["bash"] } });
		expect(requestText(harness, 2)).toContain(REMOVED_NOTICE);
	});

	it("tells the model a removed tool is available again when it is re-enabled before a fold", async () => {
		const harness = fixture();
		await roster(harness);
		await harness.session.prompt("first");

		await roster(harness, READ);
		await harness.session.prompt("second");
		await roster(harness);
		await harness.session.prompt("third");

		expect(requestText(harness, 1)).toContain(REMOVED_NOTICE);
		expect(harness.wireTools[2]).toEqual(BOTH);
		expect(notices(harness).at(-1)).toMatchObject({
			details: { added: [], removed: [], changed: [], restored: ["bash"] },
		});
		expect(requestText(harness, 2)).toContain("Available again as declared, superseding an earlier notice: bash.");
	});

	it("leaves a head replaceable when the model call that captured it never went out", async () => {
		const harness = await firstTurn();
		let gated = false;
		harness.session.agent.addBeforeModelCall(() => (gated ? { stop: true, reason: "test gate" } : undefined));
		harness.changePromptInputs();
		await harness.session.forceHeadFold();

		gated = true;
		await harness.session.prompt("stopped");
		gated = false;
		await roster(harness);
		await harness.session.prompt("second");

		// The stopped call sent nothing: the roster change folds into the unsent head, untold.
		expect(harness.systemPrompts).toHaveLength(2);
		expect(harness.systemPrompts[1]).toEqual(["tools:read,bash;changed"]);
		expect(harness.wireTools[1]).toEqual(BOTH);
		expect(notices(harness)).toHaveLength(0);
	});

	it("declares a held tool without a notice when a changed per-turn override forces the fold", async () => {
		const options: SessionOptions = { beforeAgentStartSystemPrompt: ["override one"] };
		const harness = await firstTurn(options);
		await roster(harness);
		options.beforeAgentStartSystemPrompt = ["override two"];

		await harness.session.prompt("second");

		expect(harness.wireTools[1]).toEqual(BOTH);
		expect(requestText(harness)).not.toContain(NOTICE_HEADER);
		expect(notices(harness)).toHaveLength(0);
	});

	it("keeps a warm head while a retained worker goes pooled, idle and pooled again", async () => {
		const harness = await firstTurn();
		// Drift a fold would publish: entering or leaving pooled mode must not force one.
		harness.changePromptInputs();
		const forced = harness.session.forcedHeadSeq;

		await harness.session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
		await harness.session.prompt("batch one");
		await harness.session.setWorkPoolYieldItems([]);
		await harness.session.prompt("wake");
		await harness.session.setWorkPoolYieldItems([{ id: "pool#2", index: 1 }]);
		await harness.session.prompt("batch two");

		expect(harness.systemPrompts.slice(1)).toEqual([
			harness.systemPrompts[0],
			harness.systemPrompts[0],
			harness.systemPrompts[0],
		]);
		expect(harness.wireSchemas.slice(1)).toEqual([
			harness.wireSchemas[0],
			harness.wireSchemas[0],
			harness.wireSchemas[0],
		]);
		expect(harness.session.forcedHeadSeq).toBe(forced);
	});

	it("does not carry a tool change when the declared head ships pruned descriptions", async () => {
		const harness = fixture();
		// Descriptions ride the system prompt's catalogue: a carried tool would arrive undescribed.
		harness.session.agent.pruneToolDescriptions = true;
		const model = harness.session.agent.state.model!;
		harness.session.agent.setModel({
			...model,
			compat: { ...model.compat, supportsMidConversationToolChanges: true },
		} as typeof model);
		await roster(harness, READ);
		await harness.session.prompt("first");

		await roster(harness);
		await harness.session.prompt("second");

		expect(harness.wireTools[1]).toEqual(READ);
		expect(requestText(harness)).toContain(ADDED_NOTICE);
	});

	it("holds a change that lands while a reply streams, once the session's first request settled", async () => {
		let during: (() => Promise<void>) | undefined;
		const harness = await firstTurn({ beforeRequest: () => during?.() ?? Promise.resolve() });
		// The first reply's cache lapsed: only the reply in flight warms it again.
		setSystemTime(new Date(Date.now() + 60 * 60_000));
		during = async () => {
			during = undefined;
			await roster(harness);
		};
		await harness.session.prompt("second");
		await harness.session.prompt("third");

		expect(harness.wireTools[2]).toEqual(READ);
		expect(requestText(harness, 2)).toContain(ADDED_NOTICE);
	});

	it("lets a change land during the session's first request fold into the next", async () => {
		let during: (() => Promise<void>) | undefined;
		const harness = fixture({ beforeRequest: () => during?.() ?? Promise.resolve() });
		await roster(harness, READ);
		during = async () => {
			during = undefined;
			await roster(harness);
		};
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		expect(harness.wireTools[1]).toEqual(BOTH);
	});

	it.each([
		["a persistent cache folds it at once", PERSISTENT_MODEL, BOTH],
		["a lifetime cache holds it", FIRST_MODEL, READ],
	] as const)("on a warm model a roster change: %s", async (_label, model, declared) => {
		const harness = await firstTurn({ model });

		await roster(harness);
		await harness.session.prompt("second");

		expect(harness.wireTools[1]).toEqual(declared);
	});

	it("moves no other model's sent-form epoch on a round trip to a second model", async () => {
		const harness = await firstTurn();
		const before = harness.session.sentFormEpochFor(FIRST_MODEL);
		harness.session.agent.setModel(SECOND_MODEL);
		await harness.session.prompt("on the second model");
		harness.session.agent.setModel(FIRST_MODEL);
		await harness.session.prompt("back on the first");

		expect(harness.session.sentFormEpochFor(FIRST_MODEL)).toBe(before);
	});

	it("keeps a warm model's head when a model-dependent tool change lands before the switch back reconciles", async () => {
		const harness = await firstTurn();
		harness.session.agent.setModel(SECOND_MODEL);
		await harness.session.prompt("on the second model");

		harness.session.agent.setModel(FIRST_MODEL);
		await roster(harness);
		await harness.session.prompt("back on the first");

		expect(harness.systemPrompts[2]).toEqual(harness.systemPrompts[0]);
		expect(harness.wireTools[2]).toEqual(READ);
		expect(requestText(harness, 2)).toContain(ADDED_NOTICE);
	});

	describe("after a resume, switching models", () => {
		it("reuses the persisted head of a model whose cache is still warm", async () => {
			const sessionManager = SessionManager.inMemory();
			const live = fixture({ sessionManager });
			await roster(live, READ);
			await live.session.prompt("on the first model");
			live.session.agent.setModel(SECOND_MODEL);
			await live.session.prompt("on the second model");

			const resumed = fixture({ sessionManager, model: SECOND_MODEL });
			await roster(resumed, READ);
			resumed.changePromptInputs();
			resumed.session.agent.setModel(FIRST_MODEL);
			await resumed.session.prompt("back on the first");

			expect(resumed.systemPrompts[0]).toEqual(live.systemPrompts[0]);
			expect(resumed.wireTools[0]).toEqual(READ);
		});

		it("tells the model about a declared tool reshaped since the transcript's run", async () => {
			const sessionManager = SessionManager.inMemory();
			const live = fixture({ sessionManager });
			await roster(live, READ);
			await live.session.prompt("first");

			const resumed = fixture({ sessionManager, readParameters: type({ path: "string" }) });
			await roster(resumed, READ);
			await resumed.session.prompt("second");

			expect(resumed.wireSchemas[0]?.read).toEqual(live.wireSchemas[0]?.read);
			expect(notices(resumed)).toMatchObject([{ details: { added: [], removed: [], changed: ["read"] } }]);
			expect(requestText(resumed, 0)).toContain("Parameters changed");
		});
	});
});

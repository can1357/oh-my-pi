import { afterEach, describe, expect, it, type Mock, setSystemTime, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { calculatePromptTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import {
	planResponsesToolControls,
	recordResponsesToolControls,
} from "@oh-my-pi/pi-ai/providers/responses-tool-controls";
import { sendsAdditionalTools } from "@oh-my-pi/pi-ai/utils/tool-carry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgApplyToolChangesImmediately } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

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
	/** Wire tool parameter schemas by name, per request. */
	wireSchemas: Record<string, unknown>[];
	promptCacheKeys: (string | undefined)[];
	rebuild: Mock<(toolNames: string[]) => Promise<string>>;
	/** Replaces a tool by one with another schema, as an MCP refresh does; the next roster applies it. */
	reshape: (name: string, parameters: AgentTool["parameters"]) => void;
	/** OpenAI rejects `additional_tools` from now on. */
	refuseAdditionalTools: () => void;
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
	/** Makes a session switch fail after its transcript was loaded, so it rolls back. */
	failSwitch?: boolean;
	/** Tools active from construction on. Default `read`. */
	startupTools?: string[];
}

const FIRST_MODEL = createModel();
const SECOND_MODEL = createModel("mock-b");
/** A model whose prompt cache does not expire (ChatGPT sign-in). */
const PERSISTENT_MODEL = getBundledModel("openai-codex", "gpt-5.6-luna");
const MODELS = [FIRST_MODEL, SECOND_MODEL, PERSISTENT_MODEL];

function newSession(options: SessionOptions = {}): TestSession {
	const model = options.model ?? FIRST_MODEL;
	const read = createTool("read", options.readParameters);
	const bash = createTool("bash");
	const grep = createTool("grep");
	const toolRegistry = new Map<string, AgentTool>([
		[read.name, read],
		[bash.name, bash],
		[grep.name, grep],
	]);
	const usage = options.cached === false ? undefined : { input: 10, cacheWrite: 100 };
	let additionalToolsRefused = false;
	// Replies name the model they were sent to, so they count as its cache observations.
	const mocks = new Map(
		MODELS.map(candidate => [
			candidate.id,
			createMockModel({
				id: candidate.id,
				provider: candidate.provider,
				responses: Array.from({ length: 6 }, () => ({ content: ["ok"], usage })),
			}),
		]),
	);
	const contexts: Message[][] = [];
	const systemPrompts: string[][] = [];
	const wireTools: string[][] = [];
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
			tools: (options.startupTools ?? ["read"]).map(name => toolRegistry.get(name)!),
			// A resumed session restores the transcript before it is constructed (sdk.ts).
			messages: options.sessionManager ? options.sessionManager.buildSessionContext().messages : [],
		},
		convertToLlm,
		streamFn: async (requestModel, context, streamOptions) => {
			contexts.push([...context.messages]);
			systemPrompts.push([...(context.systemPrompt ?? [])]);
			wireTools.push((context.tools ?? []).map(tool => tool.name));
			wireSchemas.push(Object.fromEntries((context.tools ?? []).map(tool => [tool.name, tool.parameters])));
			promptCacheKeys.push(streamOptions?.promptCacheKey);
			await options.beforeRequest?.();
			const stream = mocks.get(requestModel.id)!.stream(requestModel, context, streamOptions);
			// The provider records on its reply which tools it declared or added, for later requests to replay.
			const carries = sendsAdditionalTools(requestModel) && !additionalToolsRefused;
			const { record } = planResponsesToolControls(context, requestModel, carries);
			recordResponsesToolControls(await stream.result(), record);
			return stream;
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(),
		settings: Settings.isolated({ "compaction.enabled": false }),
		agentKind: options.agentKind,
		modelRegistry: {
			getApiKey: async () => "test-key",
			find: (provider: string, id: string) =>
				MODELS.find(candidate => candidate.provider === provider && candidate.id === id),
			isUsingOAuth: () => false,
			hasConfiguredAuth: () => true,
		} as never,
		toolRegistry,
		builtInToolNames: ["read", "bash"],
		providerPromptCacheKeySource: options.forkPromptCacheKey ? "fork" : undefined,
		extensionRunner:
			options.beforeAgentStartSystemPrompt || options.failSwitch
				? ({
						hasHandlers: () => false,
						emitBeforeAgentStart: async () => ({ systemPrompt: options.beforeAgentStartSystemPrompt }),
						emit: async ({ type: event }: { type: string }) => {
							if (options.failSwitch && event === "session_switch") throw new Error("switch hook failed");
						},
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
		wireSchemas,
		promptCacheKeys,
		rebuild,
		reshape: (name, parameters) => {
			toolRegistry.set(name, { ...toolRegistry.get(name)!, parameters });
		},
		refuseAdditionalTools: () => {
			additionalToolsRefused = true;
			const { provider, api, id: modelId } = session.agent.state.model!;
			session.noteProviderLatch({ provider, api, modelId, name: "additional-tools" });
		},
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

	const parameters = (properties: Record<string, unknown>) => ({ type: "object", properties }) as never;
	const PATH_FIRST = { path: { type: "string", description: "File" }, limit: { type: "integer" } };
	const LIMIT_FIRST = { limit: { type: "integer" }, path: { description: "File", type: "string" } };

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
		async function liveTranscript(toolNames = ["read", "bash"]): Promise<{
			sessionManager: SessionManager;
			replyEntryId: string;
			systemPrompt: string[];
		}> {
			const sessionManager = SessionManager.inMemory();
			const live = fixture({ sessionManager });
			await roster(live, toolNames);
			await live.session.prompt("first");
			const reply = sessionManager
				.getEntries()
				.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!reply) throw new Error("live turn persisted no reply");
			return { sessionManager, replyEntryId: reply.id, systemPrompt: live.systemPrompts[0]! };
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

		/** A transcript whose committed heads another omp version wrote. */
		async function upgradedTranscript() {
			const transcript = await liveTranscript(READ);
			for (const entry of transcript.sessionManager.getEntries()) {
				const data = entry.type === "custom" && entry.customType === "committed-head" ? entry.data : undefined;
				if (data && typeof data === "object") Object.assign(data, { version: "0.0.1" });
			}
			return transcript;
		}

		it("folds a head a different omp version persisted when this version renders other bytes", async () => {
			const transcript = await upgradedTranscript();
			const resumed = await resume(transcript.sessionManager);
			await roster(resumed);
			await resumed.session.prompt("second");

			expect(resumed.systemPrompts[0]).toEqual(["tools:read,bash"]);
			expect(resumed.wireTools[0]).toEqual(BOTH);
			expect(requestText(resumed, 0)).not.toContain(NOTICE_HEADER);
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

		it("compares no schema hashes a different omp version persisted", async () => {
			const transcript = await upgradedTranscript();
			for (const entry of transcript.sessionManager.getEntries()) {
				const data = entry.type === "custom" && entry.customType === "committed-head" ? entry.data : undefined;
				if (data && typeof data === "object") Object.assign(data, { parameterHashes: { read: "older format" } });
			}
			const resumed = await resume(transcript.sessionManager);
			await roster(resumed, READ);
			await resumed.session.prompt("second");
			await resumed.session.prompt("third");

			expect(resumed.wireTools).toEqual([READ, READ]);
			expect(notices(resumed)).toHaveLength(0);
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

	it("redefines a reshaped tool on a warm cache without a notice, and /reload keeps that cache", async () => {
		const harness = await firstTurn();
		const model = harness.session.agent.state.model!;
		harness.session.agent.setModel({
			...model,
			// The catalog endpoint, as redefining tools requires.
			baseUrl: "https://api.openai.com/v1",
			compat: { ...model.compat, supportsMidConversationToolChanges: true, toolRedefinition: "any" },
		} as typeof model);
		const forced = harness.session.forcedHeadSeq;
		const read = harness.session.agent.state.tools.find(tool => tool.name === "read")!;
		read.parameters = type({ path: "string" }) as never;

		expect(await harness.session.foldHead()).toBe("carried");
		expect(harness.session.agent.wireTools?.tools[0]?.parameters).toMatchObject({ required: ["path"] });
		await harness.session.prompt("second");

		expect(notices(harness)).toHaveLength(0);
		expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
		// Nothing is left to apply, though the head still declares the old spec.
		expect(await harness.session.foldHead()).toBe("unchanged");
		expect(harness.session.forcedHeadSeq).toBe(forced);
	});

	it.each([
		["Anthropic", { supportsMidConversationToolChanges: true, toolRedefinition: "any" }, undefined, true],
		["OpenAI, for an added tool", { supportsAdditionalTools: true, toolRedefinition: "added" }, [], true],
		["OpenAI, not a top-level tool", { supportsAdditionalTools: true, toolRedefinition: "added" }, ["read"], false],
	] as const)("updates a tool on /reload keep through %s", async (_label, compat, declared, updates) => {
		const harness = await firstTurn();
		if (declared) {
			const reply = harness.session.agent.state.messages.findLast(message => message.role === "assistant")!;
			Object.assign(reply, { responsesToolControls: { messageIndex: 1, declared: [...declared], added: ["read"] } });
		}
		const model = harness.session.agent.state.model!;
		harness.session.agent.setModel({
			...model,
			...("supportsAdditionalTools" in compat ? { api: "openai-responses" } : {}),
			// The catalog endpoint, as redefining tools requires.
			baseUrl: "https://api.openai.com/v1",
			compat: { ...model.compat, ...compat },
		} as typeof model);
		const read = harness.session.agent.state.tools.find(tool => tool.name === "read")!;
		const reload = async () => {
			read.parameters = type({ path: "string" }) as never;
			harness.changePromptInputs();
		};

		expect(await harness.session.foldHead(reload, true)).toBe(updates ? "carried" : "unchanged");
		expect(harness.session.headChangeHeld).toBe(true);
		const parameters = harness.session.agent.wireTools?.tools[0]?.parameters as { required?: string[] };
		expect(parameters.required?.includes("path") ?? false).toBe(updates);
		await harness.session.prompt("second");
		expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
		// A definition that cannot move is announced instead.
		expect(notices(harness)).toHaveLength(updates ? 0 : 1);
	});

	it("tells the model when a withdrawn tool it cannot redefine comes back reshaped", async () => {
		const harness = fixture();
		await roster(harness, BOTH);
		await harness.session.prompt("first");
		const reply = harness.session.agent.state.messages.findLast(message => message.role === "assistant")!;
		Object.assign(reply, { responsesToolControls: { messageIndex: 1, declared: [...BOTH], added: [] } });
		const model = harness.session.agent.state.model!;
		harness.session.agent.setModel({
			...model,
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
			compat: { ...model.compat, supportsAdditionalTools: true, toolRedefinition: "added" },
		} as typeof model);
		const bash = harness.session.agent.state.tools.find(tool => tool.name === "bash")!;

		await roster(harness, READ);
		bash.parameters = type({ script: "string" }) as never;
		await roster(harness, BOTH);
		await harness.session.prompt("second");

		expect(notices(harness).at(-1)).toMatchObject({ details: { changed: ["bash"] } });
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
		expect(await harness.session.foldHead()).toBe("unchanged");
		expect(harness.session.forcedHeadSeq).toBe(forced);
		await harness.session.prompt("second");
		expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
	});

	it("applies on /reload an edit no event reported", async () => {
		const harness = await firstTurn();
		// A file edited on disk: nothing proposed a refresh.
		harness.changePromptInputs();

		expect(await harness.session.foldHead()).toBe("folded");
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

	describe("on a model that carries tool changes", () => {
		/** OpenAI `additional_tools`: a removed tool stays declared. */
		const ADDING_MODEL = {
			...FIRST_MODEL,
			baseUrl: "https://api.openai.com/v1",
			compat: { ...FIRST_MODEL.compat, supportsAdditionalTools: true },
		} as Model;
		/** Anthropic tool controls, which withdraw a removed tool. */
		const REMOVING_MODEL = {
			...ADDING_MODEL,
			compat: { ...FIRST_MODEL.compat, supportsMidConversationToolChanges: true },
		} as Model;
		const removed = (names: string[]) => ({ details: { added: [], removed: names, changed: [] } });

		it.each([
			["another model was current", false],
			["the session was closed", true],
		])("withdraws and offers a tool that moved while %s, without a notice", async (_label, resumes) => {
			const sessionManager = SessionManager.inMemory();
			const live = fixture({ model: REMOVING_MODEL, sessionManager });
			await roster(live);
			await live.session.prompt("first");
			let harness = live;
			for (const tools of [READ, BOTH]) {
				if (resumes) {
					harness = fixture({ model: REMOVING_MODEL, sessionManager, startupTools: tools });
				} else {
					live.session.agent.setModel(SECOND_MODEL);
					await roster(live, tools);
					live.session.agent.setModel(REMOVING_MODEL);
				}
				await harness.session.prompt("back");
				expect(harness.wireTools.at(-1)).toEqual(tools);
				expect(harness.systemPrompts.at(-1)).toEqual(live.systemPrompts[0]);
			}
			expect(notices(harness)).toHaveLength(0);
		});

		it.each([
			["in one run", false],
			["across a resume", true],
		])(
			"tells GPT once about a removed tool, which stays declared, and about its return (%s)",
			async (_label, resumes) => {
				const sessionManager = SessionManager.inMemory();
				let harness = fixture({ model: ADDING_MODEL, sessionManager });
				const reopen = (startupTools: string[]) => {
					if (resumes) harness = fixture({ model: ADDING_MODEL, sessionManager, startupTools });
				};
				await roster(harness);
				await harness.session.prompt("first");
				await roster(harness, READ);
				await harness.session.prompt("removed");
				reopen(READ);
				await roster(harness, READ);
				await harness.session.prompt("still removed");
				expect(notices(harness)).toMatchObject([removed(["bash"])]);

				reopen(BOTH);
				await roster(harness);
				await harness.session.prompt("returned");
				await harness.session.prompt("still there");
				expect(notices(harness).slice(1)).toMatchObject([{ details: { removed: [], restored: ["bash"] } }]);
			},
		);

		it.each([
			["another model was current", false],
			["the session was closed", true],
		])("tells GPT about a tool removed while %s", async (_label, resumes) => {
			const sessionManager = SessionManager.inMemory();
			const live = fixture({ model: ADDING_MODEL, sessionManager });
			await roster(live);
			await live.session.prompt("first");
			let harness = live;
			if (resumes) {
				harness = fixture({ model: ADDING_MODEL, sessionManager, startupTools: READ });
			} else {
				live.session.agent.setModel(SECOND_MODEL);
				// Before the second model's first request, so its head folds without a notice.
				await roster(live, READ);
				await live.session.prompt("on the second model");
				live.session.agent.setModel(ADDING_MODEL);
			}
			await harness.session.prompt("back");
			await harness.session.prompt("again");

			expect(notices(harness)).toMatchObject([removed(["bash"])]);
		});

		it("repeats no removal to GPT after a round trip to another model", async () => {
			const harness = fixture({ model: ADDING_MODEL });
			await roster(harness, ["read", "bash", "grep"]);
			await harness.session.prompt("first");
			for (const tools of [["read", "bash"], ["bash"]]) {
				await roster(harness, tools);
				await harness.session.prompt("removed");
			}
			const told = notices(harness).length;
			harness.session.agent.setModel(SECOND_MODEL);
			await harness.session.prompt("on the second model");
			harness.session.agent.setModel(ADDING_MODEL);
			await harness.session.prompt("back");
			await harness.session.prompt("again");

			expect(told).toBe(2);
			expect(notices(harness)).toHaveLength(told);
		});

		const restored = { details: { added: [], removed: [], changed: [], restored: ["bash"] } };
		const expireCache = () => setSystemTime(new Date(Date.now() + 60 * 60_000));

		/** GPT was told that `bash` is no longer available. */
		async function toldRemoval() {
			const harness = fixture({ model: ADDING_MODEL });
			await roster(harness);
			await harness.session.prompt("first");
			await roster(harness, READ);
			await harness.session.prompt("removed");
			expect(notices(harness)).toMatchObject([removed(["bash"])]);
			return harness;
		}

		it.each([
			["after", true],
			["before", false],
		])("takes a told removal back when a cold-cache fold declares a tool enabled %s expiry", async (_label, cold) => {
			const harness = await toldRemoval();
			if (cold) expireCache();
			await roster(harness);
			if (!cold) expireCache();
			// Told with the first request, and not again with the next.
			for (const prompt of ["returned", "still there"]) {
				await harness.session.prompt(prompt);
				expect(notices(harness).slice(1)).toMatchObject([restored]);
			}

			expect(harness.wireTools.slice(2)).toEqual([BOTH, BOTH]);
		});

		it("takes a told removal back when the tool returns after a cold-cache fold dropped it", async () => {
			const harness = await toldRemoval();
			expireCache();
			await harness.session.prompt("folded");
			expect(harness.wireTools[2]).toEqual(READ);
			expect(notices(harness)).toHaveLength(1);
			await roster(harness);
			await harness.session.prompt("returned");
			await harness.session.prompt("still there");

			expect(harness.wireTools.slice(3)).toEqual([BOTH, BOTH]);
			expect(notices(harness).slice(1)).toMatchObject([restored]);
		});

		it("takes a told removal back once when the tool returns on another model", async () => {
			const harness = await toldRemoval();
			harness.session.agent.setModel(SECOND_MODEL);
			await roster(harness);
			await harness.session.prompt("on the second model");
			await harness.session.prompt("still on the second model");
			harness.session.agent.setModel(ADDING_MODEL);
			await harness.session.prompt("back");
			await harness.session.prompt("again");

			expect(notices(harness).slice(1)).toMatchObject([restored]);
		});

		it.each([
			["in the same run", false],
			["after a move in /tree", true],
		])("does not call a returning tool declared once OpenAI refused additional_tools (%s)", async (_label, moves) => {
			const harness = await toldRemoval();
			await roster(harness, ["read", "grep"]);
			harness.refuseAdditionalTools();
			await harness.session.prompt("refused");
			if (moves) {
				const reply = harness.session.sessionManager.getEntries().findLast(entry => entry.type === "message")!;
				await harness.session.prompt("left behind");
				await harness.session.navigateTree(reply.id);
			}
			await roster(harness, ["read", "grep", "bash"]);
			await harness.session.prompt("returned");
			await harness.session.prompt("still there");

			expect(harness.wireTools.at(-1)).toEqual(["read", "grep"]);
			expect(notices(harness).slice(1)).toMatchObject([{ details: { added: ["bash"], removed: [], changed: [] } }]);
			expect(notices(harness).at(-1)).not.toHaveProperty("details.restored");
		});

		it("tells GPT nothing about a removed tool whose declaration a compaction ended", async () => {
			const harness = fixture({ model: ADDING_MODEL });
			await roster(harness);
			await harness.session.prompt("first");
			await roster(harness, READ);
			const { agent } = harness.session;
			const reply = agent.state.messages.findLast(message => message.role === "assistant")!;
			agent.replaceMessages([
				{ role: "compactionSummary", summary: "Earlier work.", tokensBefore: 100, timestamp: Date.now() },
				reply,
			]);
			await harness.session.prompt("after the compaction");

			expect(harness.wireTools[1]).toEqual(READ);
			expect(notices(harness)).toHaveLength(0);
		});

		it("finds nothing to reload when a schema only lists its keys in another order", async () => {
			const harness = await firstTurn({ model: REMOVING_MODEL, readParameters: parameters(PATH_FIRST) });
			harness.reshape("read", parameters(LIMIT_FIRST));
			await roster(harness, READ);
			expect(await harness.session.foldHead()).toBe("unchanged");
		});

		it("holds nothing once a changed schema was redefined", async () => {
			const compat = { ...REMOVING_MODEL.compat, toolRedefinition: "any" };
			const harness = await firstTurn({ model: { ...REMOVING_MODEL, compat } as Model });
			harness.reshape("read", parameters(PATH_FIRST));
			await roster(harness, READ);
			await harness.session.prompt("second");

			expect(harness.wireSchemas[1]?.read).toMatchObject({ properties: PATH_FIRST });
			expect(harness.session.headChangeHeld).toBe(false);
			expect(notices(harness)).toHaveLength(0);
		});

		it("takes back a told removal when the tool returns after another tool was added", async () => {
			const harness = await firstTurn({ model: ADDING_MODEL });
			for (const tools of [BOTH, READ, ["read", "grep"]]) {
				await roster(harness, tools);
				await harness.session.prompt("changed");
			}
			expect(notices(harness)).toMatchObject([removed(["bash"])]);

			await roster(harness, ["read", "grep", "bash"]);
			await harness.session.prompt("returned");
			await harness.session.prompt("still there");

			expect(notices(harness).slice(1)).toMatchObject([
				{ details: { added: [], removed: [], changed: [], restored: ["bash"] } },
			]);
		});

		it("tells GPT about a removal that lands with another tool's changed parameters", async () => {
			const harness = fixture({ model: ADDING_MODEL });
			await roster(harness);
			await harness.session.prompt("first");
			harness.reshape("read", parameters({ url: { type: "string" } }));
			await roster(harness, READ);
			await harness.session.prompt("removed");
			await harness.session.prompt("still removed");

			expect(notices(harness)).toMatchObject([{ details: { added: [], removed: ["bash"], changed: ["read"] } }]);
		});

		it("tells changed parameters of two tools once while one of them is withdrawn and returns", async () => {
			const harness = fixture({ model: REMOVING_MODEL });
			await roster(harness);
			await harness.session.prompt("first");
			for (const name of BOTH) {
				harness.reshape(name, parameters({ url: { type: "string" } }));
			}
			for (const tools of [BOTH, ["bash"], BOTH]) {
				await roster(harness, tools);
				await harness.session.prompt("changed");
			}

			expect(harness.wireTools).toEqual([BOTH, BOTH, ["bash"], BOTH]);
			expect(notices(harness)).toMatchObject([{ details: { changed: BOTH } }]);
		});

		it.each([
			["repeats no notice when it returns as told", false],
			["takes the notice back when it returns as declared", true],
		])("remembers changed parameters while the tool is withdrawn: %s", async (_label, reverts) => {
			const harness = fixture({ model: REMOVING_MODEL });
			const declared = harness.session.getToolByName("bash")!.parameters;
			await roster(harness);
			await harness.session.prompt("first");
			harness.reshape("bash", parameters({ url: { type: "string" } }));
			await roster(harness);
			await harness.session.prompt("changed");
			await roster(harness, READ);
			await harness.session.prompt("withdrawn");
			expect(notices(harness)).toMatchObject([{ details: { changed: ["bash"] } }]);

			if (reverts) harness.reshape("bash", declared);
			await roster(harness);
			await harness.session.prompt("returned");

			expect(notices(harness).slice(1)).toMatchObject(
				reverts ? [{ details: { changed: [], restored: ["bash"] } }] : [],
			);
		});
	});

	it("stops carrying tool changes once OpenAI refuses additional_tools", async () => {
		const harness = await firstTurn();
		const model = harness.session.agent.state.model!;
		harness.session.agent.setModel({
			...model,
			baseUrl: "https://api.openai.com/v1",
			compat: { ...model.compat, supportsAdditionalTools: true },
		} as typeof model);
		harness.refuseAdditionalTools();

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

	describe("when a server changes only a tool's parameters", () => {
		async function reshaped(properties: Record<string, unknown>) {
			const harness = await firstTurn({ readParameters: parameters(PATH_FIRST) });
			harness.reshape("read", parameters(properties));
			return harness;
		}

		it.each([
			["no tool changes, as on Bedrock", {}, {}],
			["tool controls without redefinition", {}, { supportsMidConversationToolChanges: true }],
			[
				"top-level GPT tools",
				{ baseUrl: "https://api.openai.com/v1" },
				{ supportsAdditionalTools: true, toolRedefinition: "added" },
			],
		])(
			"holds and announces the change while warm, then declares it once cold (%s)",
			async (_label, fields, compat) => {
				const model = { ...FIRST_MODEL, ...fields, compat: { ...FIRST_MODEL.compat, ...compat } } as Model;
				const harness = await firstTurn({ model, readParameters: parameters(PATH_FIRST) });
				const reply = harness.session.agent.state.messages.findLast(message => message.role === "assistant")!;
				Object.assign(reply, { responsesToolControls: { messageIndex: 1, declared: READ, added: [] } });
				harness.reshape("read", parameters({ url: { type: "string" } }));
				await roster(harness, READ);
				expect(harness.session.headChangeHeld).toBe(true);
				await harness.session.prompt("warm");

				expect(harness.wireSchemas[1]).toEqual(harness.wireSchemas[0]);
				expect(harness.systemPrompts[1]).toEqual(harness.systemPrompts[0]);
				expect(notices(harness)).toMatchObject([{ details: { added: [], removed: [], changed: ["read"] } }]);

				setSystemTime(new Date(Date.now() + 60 * 60_000));
				await harness.session.prompt("cold");
				expect(harness.wireSchemas[2]?.read).toMatchObject({ properties: { url: { type: "string" } } });
				expect(harness.session.headChangeHeld).toBe(false);
			},
		);

		it("declares the change at once where it cannot be carried and tool changes apply immediately", async () => {
			const harness = await firstTurn({ readParameters: parameters(PATH_FIRST) });
			cfgApplyToolChangesImmediately.set(harness.session.settings, true);
			harness.reshape("read", parameters({ url: { type: "string" } }));
			await roster(harness, READ);
			await harness.session.prompt("second");

			expect(harness.wireSchemas[1]?.read).toMatchObject({ properties: { url: { type: "string" } } });
			expect(notices(harness)).toHaveLength(0);
		});

		it("declares the change at once to a model whose cache never expires", async () => {
			const harness = await firstTurn({ model: PERSISTENT_MODEL, readParameters: parameters(PATH_FIRST) });
			harness.reshape("read", parameters({ url: { type: "string" } }));
			await roster(harness, READ);
			await harness.session.prompt("second");

			expect(harness.wireSchemas[1]?.read).toMatchObject({ properties: { url: { type: "string" } } });
			expect(notices(harness)).toHaveLength(0);
		});

		it("keeps the head when the same schema lists its keys in another order", async () => {
			const harness = await reshaped(LIMIT_FIRST);
			setSystemTime(new Date(Date.now() + 60 * 60_000));
			const renders = harness.rebuild.mock.calls.length;
			await roster(harness, READ);
			expect(harness.session.headChangeHeld).toBe(false);
			await harness.session.prompt("cold");

			expect(harness.rebuild).toHaveBeenCalledTimes(renders);
			expect(JSON.stringify(harness.wireSchemas[1])).toBe(JSON.stringify(harness.wireSchemas[0]));
			expect(notices(harness)).toHaveLength(0);
		});

		it("holds nothing when a refresh finds the same schema with its keys in another order", async () => {
			const harness = await reshaped(LIMIT_FIRST);
			await roster(harness, READ);
			await harness.session.proposeHeadRefresh();
			expect(harness.session.headChangeHeld).toBe(false);
		});

		it.each([false, true])(
			"sends no notice when a resumed session finds the same schema with its keys in another order (pruned=%s)",
			async pruned => {
				const sessionManager = SessionManager.inMemory();
				const live = fixture({ sessionManager, readParameters: parameters(PATH_FIRST) });
				live.session.agent.pruneToolDescriptions = pruned;
				await roster(live, READ);
				await live.session.prompt("first");
				expect(live.session.agent.wireTools?.pruned).toBe(pruned);

				const resumed = fixture({ sessionManager, readParameters: parameters(LIMIT_FIRST) });
				resumed.session.agent.pruneToolDescriptions = pruned;
				await roster(resumed, READ);
				await resumed.session.prompt("second");

				expect(notices(resumed)).toHaveLength(0);
			},
		);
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

	it("repeats no notice after a session switch that failed and rolled back", async () => {
		using dir = TempDir.createSync("roster-failed-switch-");
		const target = SessionManager.create(dir.path(), dir.path());
		await (await firstTurn({ sessionManager: target })).session.prompt("second");
		await target.flush();
		const harness = await firstTurn({
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			failSwitch: true,
		});
		await roster(harness, ["bash"]);
		await harness.session.prompt("second");
		expect(notices(harness)).toHaveLength(1);

		await expect(harness.session.switchSession(target.getSessionFile()!)).rejects.toThrow("switch hook failed");
		await harness.session.prompt("third");

		expect(notices(harness)).toHaveLength(1);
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

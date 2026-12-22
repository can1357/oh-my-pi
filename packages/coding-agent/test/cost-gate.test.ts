import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createModelJobWidgetAuthor } from "@oh-my-pi/pi-coding-agent/job-widgets/author";
import {
	type Api,
	type AssistantMessage,
	clearCustomApis,
	type Model,
	type ModelSpec,
	registerCustomApi,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { runCli } from "@oh-my-pi/pi-coding-agent/cli";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { PRINT_MODE_COST_CAP_EXIT_CODE, runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	COST_GATE_NOTICE_SOURCE,
	CostCapError,
	CostGate,
	guardStreamFn,
} from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { wrapStreamFnWithProviderConcurrency } from "@oh-my-pi/pi-coding-agent/task/provider-concurrency";
import { cfgSessionMaxCost, cfgSessionWarnCost } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { rejectionOf } from "./helpers/rejection";
import { stubRemoteCompaction } from "./helpers/remote-compaction-stub";

/** The test model's catalog fields, for registering it as a provider's model. */
const costModelSpec = {
	id: "cost-gate-model",
	name: "Cost Gate Model",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4096,
	maxTokens: 1024,
};

/** A keyless model on a custom API, so the stubbed provider needs no credentials. */
function createCostModel(api: string): Model<Api> {
	return buildModel({
		...costModelSpec,
		api,
		provider: "llama.cpp",
		baseUrl: "http://127.0.0.1:8080/v1",
	} as ModelSpec<Api>) as Model<Api>;
}

/** A finished response costing `cost`; with `toolCall`, the loop has to send another request. */
function response(cost: number, toolCall = false): AssistantMessage {
	const message = createAssistantMessage(toolCall ? "" : "Answer");
	message.usage.cost.total = cost;
	if (toolCall) {
		message.content = [{ type: "toolCall", id: "call_1", name: "lookup", arguments: {} }];
		message.stopReason = "toolUse";
	}
	return message;
}

function streamOf(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() =>
		stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message }),
	);
	return stream;
}

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => {
	clearOmpExtensionCliRoots();
});

describe("CostGate", () => {
	function gateWith(values: Record<string, unknown>, recordedSpend = 0) {
		const warnings: string[] = [];
		const settings = Settings.isolated(values);
		return { gate: new CostGate(settings, recordedSpend, message => warnings.push(message)), settings, warnings };
	}

	it("admits requests below session.maxCost and refuses them from the cap on", () => {
		const { gate } = gateWith({ "session.maxCost": 1 });
		gate.record(0.6);
		expect(gate.check()).toBeUndefined();
		gate.record(0.4);
		const refusal = gate.check();
		expect(refusal?.cap).toBe(1);
		expect(refusal?.spent).toBeCloseTo(1, 10);
		expect(refusal?.message).toContain("Cost cap reached");
		expect(refusal?.message).toContain("$1.00");
	});

	it("starts from recorded spend and honors changes to the cap", () => {
		const { gate, settings } = gateWith({ "session.maxCost": 1 }, 1.2);
		expect(gate.check()?.spent).toBe(1.2);
		cfgSessionMaxCost.override(settings, 2);
		expect(gate.check()).toBeUndefined();
	});

	it("warns once, when spend first reaches session.warnCost", () => {
		const { gate, warnings } = gateWith({ "session.warnCost": 0.5 });
		gate.record(0.4);
		expect(warnings).toEqual([]);
		gate.record(0.2);
		gate.record(1);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("$0.60");
		expect(warnings[0]).toContain("$0.50");
	});

	it("does not warn again for a session resumed past its warning threshold", () => {
		const { gate, warnings } = gateWith({ "session.warnCost": 0.5 }, 0.7);
		gate.record(0.1);
		expect(warnings).toEqual([]);
	});

	it("ignores costs that are not positive numbers", () => {
		const { gate } = gateWith({ "session.maxCost": 1 });
		gate.record(Number.NaN);
		gate.record(-1);
		gate.record(0);
		expect(gate.spent).toBe(0);
	});

	it("guardStreamFn refuses at the cap without calling the provider and records each response", async () => {
		const { gate } = gateWith({ "session.maxCost": 1 });
		let calls = 0;
		const provider: StreamFn = () => {
			calls++;
			return streamOf(response(1.5));
		};
		const guarded = guardStreamFn(provider, () => gate);
		const model = createCostModel("test-cost-gate-guard");

		const stream = await guarded(model, { messages: [] });
		await stream.result();
		expect(gate.spent).toBe(1.5);

		const refused = await rejectionOf(Promise.resolve(guarded(model, { messages: [] })));
		expect(refused).toBeInstanceOf(CostCapError);
		expect(calls).toBe(1);
	});

	it("checks a request that waited for a provider slot when it goes out", async () => {
		const { gate, settings } = gateWith({ "session.maxCost": 1, "providers.ollama-cloud.maxConcurrency": 1 });
		const first = new AssistantMessageEventStream();
		let calls = 0;
		const provider: StreamFn = () => (++calls === 1 ? first : streamOf(response(0.1)));
		const send = wrapStreamFnWithProviderConcurrency(
			settings,
			guardStreamFn(provider, () => gate),
		);
		const model = { ...createCostModel("test-cost-gate-slot"), provider: "ollama-cloud" };

		await send(model, { messages: [] });
		const queued = rejectionOf(Promise.resolve(send(model, { messages: [] })));
		first.push({ type: "done", reason: "stop", message: response(1.2) });

		expect(await queued).toBeInstanceOf(CostCapError);
		expect(calls).toBe(1);
	});
});

describe("job widget authoring", () => {
	afterEach(() => vi.restoreAllMocks());

	it("counts the spec request against the cost cap and refuses at it", async () => {
		const model = createCostModel("test-cost-gate-widget");
		const billed = response(1.2);
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(billed);
		const settings = Settings.isolated({ "session.maxCost": 1 });
		settings.setModelRole("widget", "llama.cpp/cost-gate-model");
		const modelRegistry = {
			getAvailable: () => [model],
			find: () => model,
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as unknown as ModelRegistry;
		const costGate = new CostGate(settings, 0, () => {});
		const author = createModelJobWidgetAuthor({
			settings,
			modelRegistry,
			sessionId: () => "sess",
			costGate: () => costGate,
		});
		const request = { jobId: "job-1", brief: { kind: "bash" as const, command: "make" }, sources: [] };

		await author(request, new AbortController().signal).catch(() => undefined);
		expect(costGate.spent).toBe(1.2);
		expect(await rejectionOf(author(request, new AbortController().signal))).toBeInstanceOf(CostCapError);
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

describe("session.warnCost / session.maxCost settings", () => {
	it("reject a configured value that is not a positive USD amount", () => {
		for (const value of [-1, 0, Number.NaN, "5"]) {
			expect(() => Settings.isolated({ "session.maxCost": value })).toThrow("Invalid session.maxCost");
			expect(() => Settings.isolated({ "session.warnCost": value })).toThrow("Invalid session.warnCost");
		}
	});
});

describe("--warn-cost / --max-cost", () => {
	it("parse positive USD amounts", () => {
		const parsed = parseArgs(["--warn-cost", "8", "--max-cost", "0.0001", "--print", "hello"]);
		expect(parsed.warnCost).toBe(8);
		expect(parsed.maxCost).toBe(0.0001);
	});

	it("reject amounts that are not positive", () => {
		for (const value of ["-1", "0", "Infinity", "NaN", "abc", ""]) {
			expect(() => parseArgs(["--max-cost", value])).toThrow("Invalid --max-cost value");
		}
	});

	it("report an invalid amount as a usage error", async () => {
		const previousExitCode = process.exitCode;
		let observedExitCode: string | number | null | undefined;
		const captured: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			captured.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			return true;
		});
		try {
			await runCli(["--warn-cost", "abc", "--print", "hello"]);
			observedExitCode = process.exitCode;
		} finally {
			vi.restoreAllMocks();
			process.exitCode = previousExitCode ?? 0;
		}
		expect(observedExitCode).toBe(2);
		expect(captured.join("")).toContain("Invalid --warn-cost value");
	});

	it("override the configured thresholds for the session", async () => {
		using tempDir = TempDir.createSync("omp-cost-gate-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const settings = Settings.isolated({
			"marketplace.autoUpdate": "off",
			"session.warnCost": 1,
			"session.maxCost": 2,
		});
		const argv = ["--warn-cost", "8", "--max-cost", "10", "--print", "hello"];
		const parsed = parseArgs(argv);
		parsed.noExtensions = true;
		parsed.noSkills = true;
		parsed.noRules = true;
		parsed.noTools = true;
		parsed.noLsp = true;
		parsed.sessionDir = tempDir.path();
		let sessionSettings: Settings | undefined;
		try {
			await runRootCommand(parsed, argv, {
				discoverAuthStorage: async () => authStorage,
				settings,
				createAgentSession: async options => {
					sessionSettings = options?.settings;
					throw new Error("stop after session options");
				},
			});
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "stop after session options") throw error;
		} finally {
			authStorage.close();
		}
		expect(sessionSettings && cfgSessionWarnCost.get(sessionSettings)).toBe(8);
		expect(sessionSettings && cfgSessionMaxCost.get(sessionSettings)).toBe(10);
	});
});

describe("cost gate in a running session", () => {
	const sessions: AgentSession[] = [];
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		clearCustomApis();
		for (const session of sessions.splice(0)) await session.dispose();
		for (const storage of authStorages.splice(0)) storage.close();
		for (const dir of tempDirs.splice(0)) dir.removeSync();
	});

	const api = "test-cost-gate";
	const cap = { "session.maxCost": 1 };

	function scriptedProvider(...responses: AssistantMessage[]): () => number {
		let calls = 0;
		registerCustomApi(api, () => streamOf(responses[Math.min(calls++, responses.length - 1)]));
		return () => calls;
	}

	function sessionDirectory(): TempDir {
		const dir = TempDir.createSync("omp-cost-gate-session-");
		tempDirs.push(dir);
		return dir;
	}

	async function prompt(session: AgentSession, text = "go") {
		await session.prompt(text);
		await session.waitForIdle();
	}

	function enableRegistryModel(session: AgentSession) {
		session.modelRegistry.registerProvider("llama.cpp", {
			api,
			baseUrl: "http://127.0.0.1:8080/v1",
			apiKey: "test-key",
			models: [costModelSpec],
		});
	}

	async function createSession(
		values: Record<string, unknown> = cap,
		extra: Partial<CreateAgentSessionOptions> = {},
	): Promise<AgentSession> {
		const tempDir = sessionDirectory();
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			settings: Settings.isolated({ "compaction.enabled": false, ...values }),
			model: createCostModel(api),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			...extra,
		});
		sessions.push(session);
		return session;
	}

	function costNotices(session: AgentSession): Extract<AgentSessionEvent, { type: "notice" }>[] {
		const notices: Extract<AgentSessionEvent, { type: "notice" }>[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === COST_GATE_NOTICE_SOURCE) notices.push(event);
		});
		return notices;
	}

	/** A reply that reports 150k input tokens: past the compaction threshold, half of the 200k-token window. */
	function overThreshold(cost: number): AssistantMessage {
		const message = response(cost);
		message.usage.input = 150_000;
		message.usage.totalTokens = 150_000;
		return message;
	}

	/** A capped session that compacts automatically, with `soft`, after a reply past the threshold. */
	async function autoCompactingSession(): Promise<{
		session: AgentSession;
		compacted: Promise<Extract<AgentSessionEvent, { type: "auto_compaction_end" }>>;
	}> {
		// The 4096-token test model is too small for automatic maintenance to make room in.
		const spec = { ...costModelSpec, contextWindow: 200_000 };
		const session = await createSession(
			{
				"session.maxCost": 1,
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.thresholdPercent": 50,
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
			},
			{
				model: buildModel({
					...spec,
					api,
					provider: "llama.cpp",
					baseUrl: "http://127.0.0.1:8080/v1",
				} as ModelSpec<Api>) as Model<Api>,
			},
		);
		session.modelRegistry.registerProvider("llama.cpp", {
			api,
			baseUrl: "http://127.0.0.1:8080/v1",
			apiKey: "test-key",
			models: [spec],
		});
		const compacted = Promise.withResolvers<Extract<AgentSessionEvent, { type: "auto_compaction_end" }>>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") compacted.resolve(event);
		});
		return { session, compacted: compacted.promise };
	}

	it("refuses the next request of a turn once a response reaches the cap", async () => {
		const provider = scriptedProvider(response(1.5, true), response(0.1));
		const session = await createSession();
		const notices = costNotices(session);

		await prompt(session);

		expect(provider()).toBe(1);
		expect(session.costCapRefusal?.spent).toBe(1.5);
		expect(notices.map(notice => notice.level)).toEqual(["error"]);
		expect(notices[0]?.message).toContain("Cost cap reached");
	});

	it("warns once at session.warnCost and keeps sending requests", async () => {
		const provider = scriptedProvider(response(0.6, true), response(0.6, true), response(0.6));
		const session = await createSession({ "session.warnCost": 1 });
		const notices = costNotices(session);

		await prompt(session);

		expect(provider()).toBe(3);
		expect(notices.map(notice => notice.level)).toEqual(["warning"]);
		expect(session.costCapRefusal).toBeUndefined();
	});

	it("counts a subagent's spend against the shared cap", async () => {
		const provider = scriptedProvider(response(1.2));
		const parent = await createSession();
		const child = await createSession({}, { costGate: parent.costGate });

		await prompt(child, "child work");
		await prompt(parent, "parent work");

		expect(provider()).toBe(1);
		expect(parent.costCapRefusal?.spent).toBe(1.2);
	});

	it("hands a prompt back, unsent and unrecorded, when a resumed session is already past its cap", async () => {
		const provider = scriptedProvider(response(0.1));
		const tempDir = sessionDirectory();
		const sessionManager = SessionManager.inMemory(tempDir.path());
		sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
		sessionManager.appendMessage(response(2));
		const session = await createSession(cap, { sessionManager });
		const dropped: { text: string; reason?: string }[] = [];
		session.setPromptDropped(prompt => dropped.push({ text: prompt.text, reason: prompt.reason }));

		await prompt(session, "continue");

		expect(provider()).toBe(0);
		expect(session.costCapRefusal?.spent).toBe(2);
		expect(dropped).toEqual([{ text: "continue", reason: session.costCapRefusal?.message }]);
		expect(sessionManager.getEntries().filter(entry => entry.type === "message")).toHaveLength(2);
	});

	it("rejects an extension-style idle user message with the cost-cap reason", async () => {
		const provider = scriptedProvider(response(0.1));
		const session = await createSession();
		session.costGate.record(1.2);

		const error = await rejectionOf(session.sendUserMessage("unsent extension work"));

		expect(error).toMatchObject({
			name: "PromptDroppedError",
			message: session.costCapRefusal?.message,
		});
		if (!(error instanceof Error)) throw error;
		expect(error.message).toContain("Cost cap reached");
		expect(provider()).toBe(0);
		expect(session.sessionManager.getEntries().filter(entry => entry.type === "message")).toEqual([]);
	});

	it("applies a cap set while the session is open", async () => {
		const provider = scriptedProvider(response(1.2));
		const session = await createSession({});

		await prompt(session, "first");
		cfgSessionMaxCost.override(session.settings, 1);
		await prompt(session, "second");

		expect(provider()).toBe(1);
		expect(session.costCapRefusal?.spent).toBe(1.2);
	});

	// Failure mode: a request sent after an abort skips the cap check, so retrying the interrupted turn is billed past
	// the cap.
	it("refuses the request a retry sends after an abort once the cap is reached", async () => {
		let calls = 0;
		const streaming = Promise.withResolvers<void>();
		registerCustomApi(api, (_model, _context, options) => {
			if (calls++ > 0) return streamOf(response(0.1));
			const stream = new AssistantMessageEventStream();
			const partial = createAssistantMessage("");
			queueMicrotask(() => {
				stream.push({ type: "start", partial });
				streaming.resolve();
			});
			options?.signal?.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } }),
				{ once: true },
			);
			return stream;
		});
		const session = await createSession();
		const running = session.prompt("first");
		await streaming.promise;
		session.costGate.record(1.2);
		await session.abort();
		await running;
		await session.waitForIdle();

		expect(await session.retry()).toBe(true);
		await session.waitForIdle();

		expect(calls).toBe(1);
		expect(session.costCapRefusal?.spent).toBe(1.2);
	});

	// Failure mode: a compaction past the cap still sends its summary request, or tries another model or method, and is
	// billed past the cap the person set.
	it("sends no compaction request once a response reaches the cap", async () => {
		let sent = 0;
		registerCustomApi(api, (_model, _context, options) => {
			const stream = new AssistantMessageEventStream();
			try {
				// A provider admits its request right before it sends it.
				options?.beforeDispatch?.();
			} catch (error) {
				queueMicrotask(() => stream.fail(error));
				return stream;
			}
			const message = overThreshold(sent++ === 0 ? 1.2 : 0.1);
			queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
			return stream;
		});
		const { session, compacted } = await autoCompactingSession();

		await prompt(session, "first");
		const end = await compacted;
		await session.waitForIdle();

		expect(sent).toBe(1);
		expect(end.errorMessage).toContain("Cost cap reached");
	});

	describe("remote compaction", () => {
		// Failure mode: a remote compaction is billed without counting toward the cap, so requests past it still go out.
		it("counts a manual remote compaction's reported cost toward the cap", async () => {
			scriptedProvider(response(0.2), response(0.2));
			const sent = stubRemoteCompaction(0.3);
			const session = await createSession({
				...cap,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
			});
			enableRegistryModel(session);
			await prompt(session, "first");
			await prompt(session, "second");

			await session.compact();

			expect(sent).toHaveLength(1);
			expect(session.costGate.spent).toBeCloseTo(0.7, 10);
		});

		it("counts an automatic remote compaction's reported cost toward the cap", async () => {
			scriptedProvider(overThreshold(0.2));
			const sent = stubRemoteCompaction(0.3);
			const { session, compacted } = await autoCompactingSession();

			await prompt(session, "first");
			await compacted;
			await session.waitForIdle();

			expect(sent).toHaveLength(1);
			expect(session.costGate.spent).toBeCloseTo(0.5, 10);
		});
	});

	describe("smolscan compaction", () => {
		/** Two turns costing `turnCost` each; `/compact smolscan`'s `@smol` request then costs `scanCost`. */
		async function twoTurnSession(turnCost: number, scanCost: number) {
			const provider = scriptedProvider(response(turnCost), response(turnCost), response(scanCost));
			const session = await createSession({ ...cap, "modelRoles.smol": "llama.cpp/cost-gate-model" });
			enableRegistryModel(session);
			await prompt(session, "first");
			await prompt(session, "second");
			return { provider, session };
		}

		// Failure mode: `/compact smolscan` past the cap still sends its `@smol` request and is billed past the cap.
		it("sends no smolscan request once the session is at its cap", async () => {
			const { provider, session } = await twoTurnSession(0.6, 0.1);

			await session.compact(undefined, { mode: "smolscan" });

			expect(provider()).toBe(2);
			expect(session.costGate.spent).toBeCloseTo(1.2, 10);
		});

		// Failure mode: a smolscan request below the cap is billed without counting toward it.
		it("counts a smolscan request below the cap toward it", async () => {
			const { provider, session } = await twoTurnSession(0.2, 0.1);

			await session.compact(undefined, { mode: "smolscan" });

			expect(provider()).toBe(3);
			expect(session.costGate.spent).toBeCloseTo(0.5, 10);
		});
	});

	it("sends no title request once the session is at its cap", async () => {
		const provider = scriptedProvider(response(1.2));
		const session = await createSession({
			"session.maxCost": 1,
			"modelRoles.tiny": "llama.cpp/cost-gate-model",
		});
		enableRegistryModel(session);

		await prompt(session, "first");
		const title = await session.generateTitle("Implement a native cost gate for this command line tool");

		expect(title).toBeNull();
		expect(provider()).toBe(1);
	});

	it("keeps the spent budget when the session is forked from an earlier message", async () => {
		const provider = scriptedProvider(response(1.2), response(0.1));
		const tempDir = sessionDirectory();
		const session = await createSession(cap, {
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
		});

		await prompt(session, "first");
		// Forking from the first message leaves the paid response out of the new file.
		const firstMessage = session.sessionManager.getEntries().find(entry => entry.type === "message");
		expect(firstMessage && (await session.fork(firstMessage.id))).toBe(true);
		await prompt(session, "after fork");

		expect(provider()).toBe(1);
		expect(session.costCapRefusal?.spent).toBe(1.2);
	});

	it("gives a new session a fresh budget", async () => {
		const provider = scriptedProvider(response(1.2), response(0.1));
		const session = await createSession();

		await prompt(session, "first");
		expect(await session.newSession()).toBe(true);
		await prompt(session, "new work");

		expect(provider()).toBe(2);
		expect(session.costGate.spent).toBe(0.1);
	});

	it("starts a resumed session from its recorded spend when switching to it", async () => {
		const provider = scriptedProvider(response(0.1));
		const tempDir = sessionDirectory();
		const saved = SessionManager.create(tempDir.path(), tempDir.path());
		saved.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
		saved.appendMessage({ ...response(2), api, provider: "llama.cpp", model: "cost-gate-model" });
		await saved.flush();
		const savedFile = saved.getSessionFile();
		await saved.close();
		const session = await createSession(cap, {
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
		});
		enableRegistryModel(session);

		expect(savedFile && (await session.switchSession(savedFile))).toBe(true);
		await prompt(session, "continue");

		expect(provider()).toBe(0);
		expect(session.costCapRefusal?.spent).toBe(2);
	});

	describe("print mode", () => {
		function captureOutput(): { stdout: string[]; stderr: string[] } {
			const stdout: string[] = [];
			const stderr: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				stdout.push(String(args[0]));
				const cb = args[args.length - 1];
				if (typeof cb === "function") (cb as (err?: Error | null) => void)(null);
				return true;
			});
			vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
				stderr.push(String(chunk));
				return true;
			});
			return { stdout, stderr };
		}

		it.each(["text", "json"] as const)("reports cost-cap refusal in %s output", async mode => {
			scriptedProvider(response(1.5, true));
			const session = await createSession();
			const output = captureOutput();
			expect(await runPrintMode(session, { mode, initialMessage: "go" })).toBe(PRINT_MODE_COST_CAP_EXIT_CODE);
			if (mode === "text") {
				expect(output.stderr.join("")).toContain("Cost cap reached");
				expect(output.stdout.join("")).toBe("");
			} else {
				const notices = output.stdout
					.join("")
					.split("\n")
					.filter(line => line.startsWith("{"))
					.map(line => JSON.parse(line) as { type: string; source?: string; level?: string })
					.filter(event => event.type === "notice" && event.source === COST_GATE_NOTICE_SOURCE);
				expect(notices.map(notice => notice.level)).toEqual(["error"]);
			}
		});

		it("exits 0 for a run after the cap was raised, though an earlier run was capped", async () => {
			scriptedProvider(response(1.2, true), response(0.1));
			const session = await createSession();
			const output = captureOutput();

			// Print mode disposes its session when it ends, and a disposed session refuses prompts: the capped first run
			// goes through the session directly, so the second print run still has a live session.
			await prompt(session, "first");
			expect(session.costCapRefusal).toBeDefined();
			cfgSessionMaxCost.override(session.settings, 10);
			expect(await runPrintMode(session, { mode: "text", initialMessage: "second" })).toBe(0);
			expect(output.stdout.join("")).toContain("Answer");
		});

		it("reports a refusal that lands between the loop's check and the dispatch as the cost cap", async () => {
			const provider = scriptedProvider(response(1.2));
			let dispatches = 0;
			const session = await createSession(cap, { onFirstChatDispatch: () => dispatches++ });
			// A side request finishes after the loop's own cap check passed.
			let sideSent = false;
			session.agent.addBeforeModelCall(async () => {
				if (sideSent) return;
				sideSent = true;
				await session.runEphemeralTurn({ promptText: "side work" });
			});
			const output = captureOutput();

			const exitCode = await runPrintMode(session, { mode: "text", initialMessage: "main work" });

			expect(provider()).toBe(1);
			expect(exitCode).toBe(PRINT_MODE_COST_CAP_EXIT_CODE);
			expect(dispatches).toBe(0);
			expect(output.stderr.join("")).toContain("Cost cap reached");
		});
	});
});

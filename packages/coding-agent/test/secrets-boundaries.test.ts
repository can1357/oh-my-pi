import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Type } from "@sinclair/typebox";
import { Agent, type AgentMessage, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	type RawSseEvent,
	type ToolCall,
} from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RawSseDebugBuffer } from "@oh-my-pi/pi-coding-agent/debug/raw-sse-buffer";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { attemptEditAutoRepair } from "@oh-my-pi/pi-coding-agent/edit/auto-repair";
import { getCompletionHandle, runEvalCompletion } from "@oh-my-pi/pi-coding-agent/eval/completion-bridge";
import { runEvalWait } from "@oh-my-pi/pi-coding-agent/eval/handle-bridge";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { resolveJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import {
	deobfuscateToolArguments,
	obfuscateToolArguments,
	obfuscateToolResult,
} from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { type AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { shapeToolBlocks } from "@oh-my-pi/pi-coding-agent/spotlight/index";
import { SpotlightExperiment } from "@oh-my-pi/pi-coding-agent/spotlight/session";
import { type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { makeModel } from "./helpers/tcodingagen23";

const API_SOURCE = "omp-test/secrets-boundaries";
const KEY = "Q".repeat(43);
const SECRET = "sk_live_boundary_gap_secret_987654";
const REGEX_SECRET = "ghp_BoundarySecret123456";

type ToolSecrets = NonNullable<AgentToolContext["toolSecrets"]>;

function makeObfuscator(): SecretObfuscator {
	return new SecretObfuscator(
		[
			{ type: "plain", content: SECRET, friendlyName: "api-key" },
			{ type: "regex", content: "ghp_[A-Za-z0-9]{18}" },
		],
		KEY,
	);
}

function makeToolSecrets(obfuscator: SecretObfuscator): ToolSecrets {
	const sanitizeNonDeobfuscatedWrite = (args: Record<string, unknown>): Record<string, unknown> | undefined => {
		const resolved = typeof args.path === "string" ? obfuscator.deobfuscate(args.path) : args.path;
		if (!sdk.isNonDeobfuscatedWritePath(resolved)) return undefined;
		return {
			...args,
			path: resolved,
			content: typeof args.content === "string" ? obfuscator.obfuscate(args.content) : args.content,
		};
	};
	return {
		prepareArguments: (args, toolName) => {
			if (sdk.NON_DEOBFUSCATED_TOOLS.has(toolName)) return obfuscateToolArguments(obfuscator, args);
			if (toolName === "write") {
				const scoped = sanitizeNonDeobfuscatedWrite(args);
				if (scoped !== undefined) return scoped;
			}
			const prepared = deobfuscateToolArguments(obfuscator, args);
			if (prepared !== args && toolName === "bash" && typeof args.name === "string") {
				throw new Error(
					"Secret placeholders cannot be substituted in a persistent shell service. Use a foreground or session job.",
				);
			}
			return prepared;
		},
		prepareEvalBridgeArguments: (args, toolName) => {
			if (sdk.NON_DEOBFUSCATED_TOOLS.has(toolName)) return obfuscateToolArguments(obfuscator, args);
			if (toolName === "write") {
				const scoped = sanitizeNonDeobfuscatedWrite(args);
				if (scoped !== undefined) return scoped;
			}
			if (toolName === "bash" && typeof args.name === "string") {
				const sanitized = obfuscateToolArguments(obfuscator, args);
				if (JSON.stringify(sanitized) !== JSON.stringify(args)) {
					throw new Error(
						"Secret placeholders cannot be substituted in a persistent shell service. Use a foreground or session job.",
					);
				}
			}
			return deobfuscateToolArguments(obfuscator, args);
		},
		sanitizeArguments: args => obfuscateToolArguments(obfuscator, args),
		deliverUpdate: (_toolName, partialResult) => partialResult,
		transformResult: result => obfuscator.withOutputRedaction(() => obfuscateToolResult(obfuscator, result)),
		sanitizeText: text => obfuscator.withOutputRedaction(() => obfuscator.obfuscate(text)),
		streamPrefixEnd: (text, from) => obfuscator.withOutputRedaction(() => obfuscator.streamPrefixEnd(text, from)),
	};
}

function makeAssistantStream(message: AssistantMessage): ai.AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
}

describe("secret obfuscator coverage boundaries", () => {
	const temps: TempDir[] = [];
	const sessions = new Set<AgentSession>();
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		try {
			for (const session of sessions) {
				await session.dispose();
			}
		} finally {
			sessions.clear();
			for (const auth of authStorages.splice(0)) auth.close();
			unregisterCustomApis(API_SOURCE);
			vi.restoreAllMocks();
			for (const dir of temps.splice(0)) await dir.remove();
		}
	});

	function createJudgeFixture() {
		const obfuscator = makeObfuscator();
		const settings = Settings.isolated({ "secrets.enabled": "on" });
		settings.setModelRole("judge", "openai/judge-model");
		const judgeModel = makeModel("openai", "judge-model");
		const auth = createInMemoryAuthStorage();
		authStorages.push(auth);
		auth.keys.setRuntime("openai", "test-key");
		const registry = {
			getAvailable: () => [judgeModel],
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as unknown as ModelRegistry;
		const judge = resolveJudge({
			settings,
			registry,
			purpose: "test-judge",
			obfuscator: () => obfuscator,
		});
		return { judge, obfuscator };
	}

	function createEvalFixture() {
		const temp = TempDir.createSync("@omp-eval-secrets-");
		temps.push(temp);
		const obfuscator = makeObfuscator();
		const settings = Settings.isolated({ "secrets.enabled": "on" });
		settings.setModelRole("smol", "openai/smol-model");
		const smolModel = makeModel("openai", "smol-model");
		const auth = createInMemoryAuthStorage();
		authStorages.push(auth);
		auth.keys.setRuntime("openai", "test-key");
		const registry = {
			getAvailable: () => [smolModel],
			find: (p: string, id: string) => (p === "openai" && id === "smol-model" ? smolModel : undefined),
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as unknown as ModelRegistry;
		const sseBuffer = new RawSseDebugBuffer();
		const executedTools: Array<{ name: string; args: Record<string, unknown> }> = [];
		const toolByName = (name: string): AgentTool | undefined => {
			if (name === "ask" || name === "retain" || name === "web_search" || name === "write" || name === "bash") {
				return {
					name,
					label: name,
					description: name,
					parameters: Type.Object({}, { additionalProperties: true }),
					execute: async (_id, args) => {
						executedTools.push({ name, args: args as Record<string, unknown> });
						return { content: [{ type: "text", text: "ok" }] };
					},
				};
			}
			return undefined;
		};
		const secrets = makeToolSecrets(obfuscator);
		const artifacts = new Map<string, string>();
		const session = {
			cwd: temp.path(),
			settings,
			modelRegistry: registry,
			getSessionId: () => "eval-sess",
			getObfuscator: () => obfuscator,
			getToolContext: () => ({ toolSecrets: secrets }),
			getToolByName: toolByName,
			getToolForEvalBridge: toolByName,
			getAdvertisedEvalToolNames: () => ["ask", "retain", "web_search", "write", "bash"],
			rawSseDebugBuffer: sseBuffer,
			allocateOutputArtifact: async () => {
				const id = `${artifacts.size + 1}`;
				const artifactPath = temp.join(`artifact-${id}.log`);
				artifacts.set(id, artifactPath);
				return {
					id,
					path: artifactPath,
					uri: `local://${id}.log`,
				};
			},
		} as unknown as ToolSession;
		return { temp, obfuscator, secrets, sseBuffer, executedTools, session };
	}

	function createEditFixture() {
		const temp = TempDir.createSync("@omp-edit-secrets-");
		temps.push(temp);
		const obfuscator = makeObfuscator();
		const smolModel = makeModel("llama.cpp", "repair-model");
		const settings = Settings.isolated({
			"secrets.enabled": "on",
			"edit.mode": "magic",
			"edit.autoRepair.enabled": true,
		});
		settings.setModelRole("smol", "llama.cpp/repair-model");
		const toolSession = {
			cwd: temp.path(),
			settings,
			hasUI: false,
			enableLsp: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => null,
			getSessionId: () => "edit-sess",
			getPlanModeState: () => undefined,
			getObfuscator: () => obfuscator,
			modelRegistry: {
				getAvailable: () => [smolModel],
				getApiKey: async () => "test-key",
				resolver: () => async () => "test-key",
			} as unknown as ModelRegistry,
		} as unknown as ToolSession;
		return { temp, obfuscator, placeholder: obfuscator.obfuscate(SECRET), toolSession };
	}

	async function createLifecycleSession() {
		const temp = TempDir.createSync("@omp-lifecycle-secrets-");
		temps.push(temp);
		registerMockApi(API_SOURCE);
		const model = createMockModel({ handler: { content: ["ok"] } });
		const auth = createInMemoryAuthStorage();
		authStorages.push(auth);
		auth.keys.setRuntime(model.provider, "mock-key");
		const registry = new ModelRegistry(auth, temp.join("models.yml"));
		vi.spyOn(registry, "find").mockImplementation((provider, id) =>
			provider === model.provider && id === model.id ? model : undefined,
		);
		vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
		vi.spyOn(registry, "getAll").mockReturnValue([model]);

		const cwdA = temp.join("proj-a");
		const cwdB = temp.join("proj-b");
		await fs.mkdir(cwdA, { recursive: true });
		await Bun.write(
			path.join(cwdB, ".omp", "secrets.yml"),
			`- type: plain\n  content: ${SECRET}\n  friendlyName: moved_key\n`,
		);

		const { session } = await sdk.createAgentSession({
			cwd: cwdA,
			agentDir: temp.join("agent"),
			sessionManager: SessionManager.create(cwdA, temp.join("sessions")),
			authStorage: auth,
			modelRegistry: registry,
			settings: Settings.isolated({ "secrets.enabled": "on", "compaction.enabled": false, "out.enabled": true }),
			model,
			toolNames: ["write"],
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
		});
		sessions.add(session);
		return { session, cwdA, cwdB };
	}

	it("runAutoCompaction routes through sideStreamFn (not completeSimple) and obfuscates hookContext + loadMemoryContext", async () => {
		const obfuscator = makeObfuscator();
		const settings = Settings.isolated({
			"secrets.enabled": "on",
			"compaction.enabled": true,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 1,
			"memory.backend": "hindsight",
		});
		const model = makeModel("openai", "gpt-5", { contextWindow: 100_000 });
		const auth = createInMemoryAuthStorage();
		authStorages.push(auth);
		auth.keys.setRuntime("openai", "test-key");
		const registry = new ModelRegistry(auth);
		vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
		const sm = SessionManager.inMemory();
		const longText = `${SECRET} ${"conversation ".repeat(8_000)}`;
		const bigAsst = (text: string): AssistantMessage => ({
			...createAssistantMessage(text),
			usage: {
				input: 10_000,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 10_100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		sm.appendMessage({ role: "user", content: longText, timestamp: 1 });
		sm.appendMessage(bigAsst("response ".repeat(8_000)));
		sm.appendMessage({ role: "user", content: longText, timestamp: 2 });
		sm.appendMessage(bigAsst("final response"));
		vi.spyOn(hindsightBackend, "preCompactionContext").mockResolvedValue(`memory ${SECRET}`);

		const completeSimpleSpy = vi.spyOn(ai, "completeSimple");
		const sideStreamCalls: Context[] = [];
		let seenExtraContext: string[] | undefined;
		let seenLoadedContext: string[] | undefined;
		vi.spyOn(compactionModule, "compact").mockImplementation(async (prep, reqModel, _apiKey, _key, _sig, opts) => {
			seenExtraContext = opts?.extraContext;
			seenLoadedContext = await opts?.loadExtraContext?.();
			await opts?.completeImpl?.(reqModel, { messages: [{ role: "user", content: "summarize", timestamp: 1 }] }, {});
			return {
				summary: "compacted",
				firstKeptEntryId: prep.firstKeptEntryId,
				tokensBefore: prep.tokensBefore,
				details: {},
			};
		});

		const agent = new Agent({
			initialState: { model, systemPrompt: ["sys"], tools: [], messages: sm.buildSessionContext().messages },
		});
		const fields: Record<string, unknown> = {
			settings,
			agent,
			sessionManager: sm,
			modelRegistry: registry,
			obfuscator: () => obfuscator,
			sideStreamFn: async (_model: Model, context: Context) => {
				sideStreamCalls.push(context);
				return makeAssistantStream(createAssistantMessage("summary"));
			},
			providerSessionState: new Map(),
			model: () => model,
			promptGeneration: () => 0,
			hasExperimentalContextRolloverTools: () => false,
			sessionId: () => sm.getSessionId(),
			messages: () => sm.buildSessionContext().messages,
			baseSystemPrompt: () => ["sys"],
			planReferencePath: () => "",
			nonMessageTokenSource: () => ({}),
			emitSessionEvent: async () => {},
			persistTurnMessagesForMidRunCompaction: async () => false,
			buildDisplaySessionContext: () => sm.buildSessionContext(),
			replaceMessagesFromSessionContext: () => {},
			convertToLlmForSideRequest: (msgs: AgentMessage[]) => msgs,
			obfuscateTextForProvider: (text: string | undefined) =>
				text === undefined ? undefined : obfuscator.obfuscate(text),
			obfuscatePreparationForProvider: <T>(p: T) => p,
			extensionRunner: {
				hasHandlers: (event: string) => event === "session.compacting",
				emit: async () => ({ context: [`hook ${SECRET}`] }),
			},
			shake: async () => ({ modified: false, tokensRemoved: 0 }),
			dropImages: async () => ({ removed: 0 }),
		};
		const host = new Proxy(fields, {
			get: (target, key) => (typeof key !== "string" || key in target ? target[key as string] : () => undefined),
		}) as unknown as SessionMaintenanceHost;

		const maintenance = new SessionMaintenance(host);
		await maintenance.runAutoCompaction("threshold", false, {
			triggerContextTokens: 50_000,
			pendingContextTokens: 0,
		});

		expect(completeSimpleSpy).not.toHaveBeenCalled();
		expect(sideStreamCalls).toHaveLength(1);
		expect(seenExtraContext?.[0]).not.toContain(SECRET);
		expect(seenExtraContext?.[0]).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		expect(seenLoadedContext?.[0]).not.toContain(SECRET);
		expect(seenLoadedContext?.[0]).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
	});

	it("ChainJudge obfuscates string & JSON state keys/values and instructions while preserving choice label keys", async () => {
		const { judge } = createJudgeFixture();
		const capturedPrompts: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			capturedPrompts.push(JSON.stringify(context.messages));
			return {
				...createAssistantMessage(JSON.stringify({ decision: { choice: "allow_secret", confidence: 0.9 } })),
				stopReason: "stop",
			};
		});

		const result = await judge.judge({
			state: {
				summary: `nested ${SECRET}`,
				rawText: `line ${REGEX_SECRET}`,
				[SECRET]: "keyed-value",
				nestedKey: { [REGEX_SECRET]: "val" },
			},
			questions: {
				decision: {
					type: "choice",
					instructions: `Evaluate ${SECRET}`,
					criteria: {
						allow_secret: "Safe to proceed",
						block_secret: "Block request",
					},
				},
			},
		});

		expect(capturedPrompts[0]).not.toContain(SECRET);
		expect(capturedPrompts[0]).not.toContain(REGEX_SECRET);
		expect(capturedPrompts[0]).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		expect(result.answers.decision).toMatchObject({
			type: "choice",
			choice: "allow_secret",
		});
	});

	it("ChainJudge redacts secrets in thrown provider errors", async () => {
		const { judge } = createJudgeFixture();
		vi.spyOn(ai, "completeSimple").mockRejectedValue(new Error(`judge failed on ${SECRET}`));

		let thrownMessage = "";
		try {
			await judge.judge({
				state: `plain ${SECRET}`,
				questions: {
					flag: { type: "noul", instructions: "Flag?" },
				},
			});
		} catch (err) {
			thrownMessage = err instanceof Error ? err.message : String(err);
		}
		expect(thrownMessage).not.toContain(SECRET);
		expect(thrownMessage).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
	});

	it("shapeToolBlocks obfuscates call.command and block text before SpotlightClient.rank", async () => {
		const obfuscator = makeObfuscator();
		const rankCalls: Array<{ items: string[]; source: string }> = [];
		vi.spyOn(SpotlightClient.prototype, "rank").mockImplementation(async request => {
			rankCalls.push({ items: [...request.items], source: request.source });
			return {
				scores: Object.fromEntries(Object.keys(request.questions).map(k => [k, request.items.map(() => 0.9)])),
				inputTokens: 10,
				costUsd: 0,
				ms: 1,
				requestId: "req-1",
			};
		});

		const client = new SpotlightClient({ url: "http://127.0.0.1:9", timeoutMs: 1000 });
		const experiment = new SpotlightExperiment(client, "low", SessionManager.inMemory(), {
			holdout: 0,
			scoreFree: 0,
		});

		const toolSession = {
			cwd: "/tmp",
			spotlight: experiment,
			isToolActive: () => true,
			getObfuscator: () => obfuscator,
		} as unknown as ToolSession;

		const lineBlock = Array.from({ length: 400 }, (_, i) => `line ${i} value=${SECRET}`).join("\n");
		await shapeToolBlocks(
			toolSession,
			"tc-spot-1",
			{ tool: "bash", command: `echo ${SECRET}`, source: `bash echo ${SECRET}` },
			[{ text: lineBlock }],
			[0],
		);

		expect(rankCalls.length).toBeGreaterThan(0);
		for (const call of rankCalls) {
			const serialized = JSON.stringify(call);
			expect(serialized).not.toContain(SECRET);
			expect(serialized).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		}
	});

	it("eval completion obfuscates outbound context, masks replies, and masks SSE debug buffer captures", async () => {
		const { sseBuffer, session } = createEvalFixture();
		const seenContexts: Context[] = [];

		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			seenContexts.push(context);
			const rawEvent: RawSseEvent = {
				event: "message",
				data: `{"text":"echo ${SECRET}"}`,
				raw: [`data: {"text":"echo ${SECRET}"}`],
			};
			options?.onSseEvent?.(rawEvent);
			return createAssistantMessage(`reply ${SECRET}`);
		});

		const handle = await runEvalCompletion(
			{ prompt: `analyze ${SECRET}`, system: `sys ${REGEX_SECRET}`, model: "smol" },
			{ session },
		);
		await runEvalWait({ items: [{ kind: "completion", id: handle.id }] }, { session });
		const entry = getCompletionHandle(handle.id);

		expect(JSON.stringify(seenContexts[0])).not.toContain(SECRET);
		expect(JSON.stringify(seenContexts[0])).not.toContain(REGEX_SECRET);
		expect(entry?.result?.text).not.toContain(SECRET);
		expect(sseBuffer.toRawText()).not.toBe("");
		expect(sseBuffer.toRawText()).not.toContain(SECRET);
		expect(sseBuffer.toRawText()).toContain("$$APIKEY_");
	});

	it("EvalTool OutputSink redacts secrets before spilling large output to artifacts", async () => {
		const { temp, secrets, session } = createEvalFixture();
		const evalTool = new EvalTool(session);
		const longSecretLines = Array.from({ length: 2000 }, (_, i) => `row-${i}:${SECRET}`).join("\n");
		const evalRes = await evalTool.execute(
			"eval-spill-1",
			{ language: "js", code: `console.log(${JSON.stringify(longSecretLines)});` },
			undefined,
			undefined,
			{ toolSecrets: secrets } as never,
		);
		const artifactFile = temp.join("artifact-1.log");
		const spilled = await Bun.file(artifactFile).text();

		expect(spilled).not.toContain(SECRET);
		expect(spilled).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		expect(JSON.stringify(secrets.transformResult(evalRes, "eval").content)).not.toContain(SECRET);
	});

	it("eval JS tool bridge re-obfuscates NON_DEOBFUSCATED_TOOLS and OUT:// writes", async () => {
		const { temp, obfuscator, executedTools, session } = createEvalFixture();
		const placeholder = obfuscator.obfuscate(SECRET);

		await executeJs(
			[
				`await tool.ask({ question: ${JSON.stringify(`confirm ${SECRET}`)} });`,
				`await tool.retain({ content: ${JSON.stringify(`remember ${SECRET}`)} });`,
				`await tool.web_search({ query: ${JSON.stringify(`lookup ${SECRET}`)} });`,
				`await tool.write({ path: "OUT://reply", content: ${JSON.stringify(`reply ${SECRET}`)} });`,
			].join("\n"),
			{
				cwd: temp.path(),
				sessionId: "eval-sess",
				session,
			},
		);

		expect(executedTools.map(t => t.name)).toEqual(["ask", "retain", "web_search", "write"]);
		for (const call of executedTools) {
			expect(JSON.stringify(call.args)).not.toContain(SECRET);
			expect(JSON.stringify(call.args)).toContain(placeholder);
		}
	});

	it("eval JS tool bridge rejects raw secrets in persistent bash service registrations", async () => {
		const { temp, executedTools, session } = createEvalFixture();
		const jsResult = await executeJs(
			[
				`let svcError = "";`,
				`try { await tool.bash({ command: ${JSON.stringify(`echo ${SECRET}`)}, name: "svc" }); } catch (e) { svcError = String(e); }`,
				`return svcError;`,
			].join("\n"),
			{
				cwd: temp.path(),
				sessionId: "eval-sess",
				session,
			},
		);

		expect(executedTools).toHaveLength(0);
		expect(jsResult.output).toContain("persistent shell service");
	});

	it("edit auto-repair sends placeholders outbound and writes restored secrets to disk", async () => {
		const { temp, placeholder, toolSession } = createEditFixture();
		const brokenPath = temp.join("broken.ts");
		const brokenPrev = `export const token = "${SECRET}";\nexport const n = 1;\n`;
		const brokenNext = `export const token = "${SECRET}";\nexport const n = (2;\n`;
		await Bun.write(brokenPath, brokenNext);
		const repairPrompts: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			repairPrompts.push(JSON.stringify(context.messages));
			const fixedRegion = `export const token = "${placeholder}";\nexport const n = 2;`;
			return createAssistantMessage(`\`\`\`ts\n${fixedRegion}\n\`\`\``);
		});

		const repairOutcome = await attemptEditAutoRepair({
			session: toolSession,
			snapshot: { path: brokenPath, prev: brokenPrev, next: brokenNext },
			writethrough: async (dst, content) => {
				await Bun.write(dst, content);
				return { finalContent: content, diagnostics: undefined, liveness: undefined };
			},
		});

		expect(repairOutcome).toBeDefined();
		expect(repairPrompts[0]).not.toContain(SECRET);
		expect(repairPrompts[0]).toContain(placeholder);
		expect(await Bun.file(brokenPath).text()).toContain(SECRET);
		expect(await Bun.file(brokenPath).text()).not.toContain(placeholder);
	});

	it("magic edit sends placeholders outbound and writes restored secrets to disk", async () => {
		const { temp, placeholder, toolSession } = createEditFixture();
		const magicPath = temp.join("magic.ts");
		await Bun.write(magicPath, `export const key = "${SECRET}";\nexport const x = 1;\n`);
		const magicPrompts: string[] = [];
		let magicTurn = 0;
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			magicPrompts.push(JSON.stringify(context.messages));
			magicTurn++;
			if (magicTurn === 1) {
				const toolCall: ToolCall = {
					type: "toolCall",
					id: "mc-1",
					name: "replace",
					arguments: {
						old_string: `export const key = "${placeholder}";\nexport const x = 1;`,
						new_string: `export const key = "${placeholder}";\nexport const x = 2;`,
					},
				};
				return { ...createAssistantMessage(""), content: [toolCall], stopReason: "toolUse" };
			}
			return createAssistantMessage("DONE");
		});

		const editor = new EditTool(toolSession);
		await editor.execute("magic-1", { input: "# magic.ts\n- Change x to 2." } as never);

		expect(magicPrompts[0]).not.toContain(SECRET);
		expect(magicPrompts[0]).toContain(placeholder);
		const finalMagic = await Bun.file(magicPath).text();
		expect(finalMagic).toContain(`export const key = "${SECRET}";`);
		expect(finalMagic).toContain("export const x = 2;");
		expect(finalMagic).not.toContain(placeholder);
	});

	it("/branch retains ephemeral named secrets referenced on the kept branch", async () => {
		const { session } = await createLifecycleSession();
		const ephemeralSecret = "ephemeral_branch_secret_4455";
		const reg = await session.registerNamedSecret("eph-key", ephemeralSecret, { ephemeral: true });
		await session.prompt("seed", {
			richText: ["Use ", { type: "secret", id: "eph-key", n: reg.n, ephemeral: true }],
		});
		const userEntry = session.sessionManager
			.getEntries()
			.find(e => e.type === "message" && e.message.role === "user");
		expect(userEntry).toBeDefined();

		await session.branch(userEntry!.id);
		expect(session.obfuscator?.deobfuscate(reg.placeholder)).toBe(ephemeralSecret);
	});

	it("/btw promotion retains ephemeral named secrets, masks LLM text, and preserves secret atoms in richText", async () => {
		const { session } = await createLifecycleSession();
		const ephemeralSecret = "ephemeral_btw_secret_4455";
		const reg = await session.registerNamedSecret("eph-key", ephemeralSecret, { ephemeral: true });
		await session.prompt("seed", {
			richText: ["Use ", { type: "secret", id: "eph-key", n: reg.n, ephemeral: true }],
		});
		const sessionId = session.sessionManager.getSessionId();
		const leafId = session.sessionManager.getLeafId()!;

		await session.branchFromBtw(
			`Explain ${ephemeralSecret}`,
			createAssistantMessage("explanation"),
			leafId,
			sessionId,
		);

		expect(session.obfuscator?.deobfuscate(reg.placeholder)).toBe(ephemeralSecret);
		const lastUser = session.messages.findLast(m => m.role === "user");
		expect(lastUser?.role).toBe("user");
		expect(JSON.stringify(lastUser)).not.toContain(ephemeralSecret);
		expect(JSON.stringify(lastUser?.content)).toContain(reg.placeholder);
		expect(lastUser?.role === "user" ? lastUser.richText : undefined).toEqual([
			"Explain ",
			{ type: "secret", id: "eph-key", n: reg.n, ephemeral: true },
		]);
	});

	it("/branch before secret introduction drops ephemeral grants introduced only in discarded turns", async () => {
		const { session } = await createLifecycleSession();
		await session.prompt("first turn");
		const regDiscarded = await session.registerNamedSecret("discarded-key", "discarded_turn_secret_7788", {
			ephemeral: true,
		});
		await session.prompt("second turn", {
			richText: ["Discarded ", { type: "secret", id: "discarded-key", n: regDiscarded.n, ephemeral: true }],
		});
		const firstEntry = session.sessionManager
			.getEntries()
			.find(e => e.type === "message" && e.message.role === "user");
		expect(firstEntry).toBeDefined();

		await session.branch(firstEntry!.id);
		expect(session.obfuscator?.deobfuscate(regDiscarded.placeholder)).toBe(regDiscarded.placeholder);
	});

	it("/move reconfigures secrets from the new cwd's .omp/secrets.yml", async () => {
		const { session, cwdB } = await createLifecycleSession();
		await session.sessionManager.moveTo(cwdB);
		await session.refreshProjectScope();
		expect(session.obfuscator?.obfuscate(`key=${SECRET}`)).not.toContain(SECRET);
	});
});

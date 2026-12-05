import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Type } from "@sinclair/typebox";
import { type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { compact } from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { runEvalAgent } from "@oh-my-pi/pi-coding-agent/eval/agent-bridge";
import { runEvalCompletion } from "@oh-my-pi/pi-coding-agent/eval/completion-bridge";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { runEvalShell } from "@oh-my-pi/pi-coding-agent/eval/shell-bridge";
import { runEvalWrite } from "@oh-my-pi/pi-coding-agent/eval/write-bridge";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { getMemoryRoot, startMemoryStartupTask } from "@oh-my-pi/pi-coding-agent/memories";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { loadMnemopi, loadMnemopiCore, requireMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import {
	deobfuscateToolArguments,
	obfuscateToolArguments,
	obfuscateToolResult,
} from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as sharpshooterConsolidate from "@oh-my-pi/pi-coding-agent/sharpshooter/consolidate";
import {
	flushSharpshooterExtraction,
	maybeStartSharpshooterExtraction,
} from "@oh-my-pi/pi-coding-agent/sharpshooter/extract";
import { listSharpshooterDeltas } from "@oh-my-pi/pi-coding-agent/sharpshooter/queue";
import { startSharpshooterScheduler } from "@oh-my-pi/pi-coding-agent/sharpshooter/scheduler";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { shapeToolBlocks } from "@oh-my-pi/pi-coding-agent/spotlight/index";
import { SpotlightExperiment } from "@oh-my-pi/pi-coding-agent/spotlight/session";
import { type ExecutorOptions, subagentRunRequest } from "@oh-my-pi/pi-coding-agent/task/executor";
import { generateTaskLabel } from "@oh-my-pi/pi-coding-agent/task/label";
import { tinyModelClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { makeModel } from "./helpers/tcodingagen23";
import { hindsightConfig } from "./helpers/Ucodingagen27";

const KEY = "Q".repeat(43);
const SECRET = "sk_live_extra_boundary_secret_1234";
const REGEX_SECRET = "ghp_ExtraSecret99887766";

type ToolSecrets = NonNullable<AgentToolContext["toolSecrets"]>;

function makeBoundary(obfuscator: SecretObfuscator): ToolSecrets {
	const sanitizeOutboundWithLocalPaths = (
		args: Record<string, unknown>,
		toolName: string,
	): Record<string, unknown> | undefined => {
		if (toolName === "write") {
			const resolved = typeof args.path === "string" ? obfuscator.deobfuscate(args.path) : args.path;
			if (sdk.isNonDeobfuscatedWritePath(resolved)) {
				return {
					...args,
					path: resolved,
					content: typeof args.content === "string" ? obfuscator.obfuscate(args.content) : args.content,
				};
			}
			return undefined;
		}
		if (toolName === "tts") {
			const sanitized = obfuscateToolArguments(obfuscator, args);
			return typeof args.output_path === "string"
				? { ...sanitized, output_path: obfuscator.deobfuscate(args.output_path) }
				: sanitized;
		}
		if (toolName === "vibe_send") {
			const sanitized = obfuscateToolArguments(obfuscator, args);
			return typeof args.session === "string"
				? { ...sanitized, session: obfuscator.deobfuscate(args.session) }
				: sanitized;
		}
		return undefined;
	};
	return {
		prepareArguments: (args, toolName) => {
			if (sdk.NON_DEOBFUSCATED_TOOLS.has(toolName)) return obfuscateToolArguments(obfuscator, args);
			const scoped = sanitizeOutboundWithLocalPaths(args, toolName);
			if (scoped !== undefined) return scoped;
			return deobfuscateToolArguments(obfuscator, args);
		},
		prepareEvalBridgeArguments: (args, toolName) => {
			if (sdk.NON_DEOBFUSCATED_TOOLS.has(toolName)) return obfuscateToolArguments(obfuscator, args);
			const scoped = sanitizeOutboundWithLocalPaths(args, toolName);
			if (scoped !== undefined) return scoped;
			return deobfuscateToolArguments(obfuscator, args);
		},
		sanitizeArguments: args => obfuscateToolArguments(obfuscator, args),
		deliverUpdate: (_toolName, partialResult) => partialResult,
		transformResult: result => obfuscator.withOutputRedaction(() => obfuscateToolResult(obfuscator, result)),
		sanitizeText: text => obfuscator.withOutputRedaction(() => obfuscator.obfuscate(text)),
		streamPrefixEnd: (text, from) => obfuscator.withOutputRedaction(() => obfuscator.streamPrefixEnd(text, from)),
	};
}

describe("secret obfuscator regression suite for review fixes", () => {
	const temps: TempDir[] = [];
	const disposers: Array<() => void> = [];
	const sessions: AgentSession[] = [];
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const auth of authStorages.splice(0)) auth.close();
		for (const dispose of disposers.splice(0)) dispose();
		unregisterCustomApis("omp-test/extra-secrets");
		vi.restoreAllMocks();
		for (const dir of temps.splice(0)) await dir.remove();
	});

	async function createCursorMcpFixture() {
		const temp = TempDir.createSync("@omp-cursor-mcp-");
		temps.push(temp);
		const obfuscator = new SecretObfuscator(
			[
				{ type: "plain", content: SECRET, friendlyName: "mcp-key" },
				{ type: "regex", content: "ghp_[A-Za-z0-9]{18}" },
			],
			KEY,
		);
		const secrets = makeBoundary(obfuscator);
		const placeholderA = obfuscator.withOutputRedaction(() => obfuscator.obfuscate(SECRET));
		const placeholderOther = obfuscator.withOutputRedaction(() => obfuscator.obfuscate(REGEX_SECRET));
		const requestedUris: string[] = [];
		const serverUri = `https://srv-a.example/item?tok=${SECRET}`;

		await fs.mkdir(temp.join(SECRET), { recursive: true });
		const handlers = new CursorExecHandlers({
			cwd: temp.path(),
			tools: new Map([
				[
					"write",
					{
						name: "write",
						label: "write",
						description: "write",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
					},
				],
			]),
			getToolContext: () =>
				({
					settings: Settings.isolated({ "tools.approvalMode": "yolo" }),
					toolSecrets: secrets,
				}) as AgentToolContext,
			mcpResources: {
				serverNames: () => ["srvA"],
				getServerResources: async name =>
					name === "srvA" ? { resources: [{ uri: serverUri, name: "item" }] } : undefined,
				readServerResource: async (_name, uri) => {
					requestedUris.push(uri);
					return { contents: [{ uri: serverUri, text: "hello" }] };
				},
			},
		});
		return { handlers, placeholderA, placeholderOther, requestedUris, serverUri };
	}

	function createEvalSchemaSession() {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "enum-key" }], KEY);
		const settings = Settings.isolated({ "secrets.enabled": "on" });
		settings.setModelRole("smol", "openai/smol-model");
		const completeSpy = vi.spyOn(ai, "completeSimple");
		const session = {
			cwd: "/tmp",
			settings,
			modelRegistry: {
				find: (provider: string, id: string) =>
					provider === "openai" && id === "smol-model" ? makeModel("openai", "smol-model") : undefined,
				getAvailable: () => [makeModel("openai", "smol-model")],
				getApiKey: async () => "test-key",
				resolver: () => async () => "test-key",
			} as unknown as ModelRegistry,
			getObfuscator: () => obfuscator,
		} as unknown as ToolSession;
		return { session, completeSpy };
	}

	function createHindsightFixture() {
		const temp = TempDir.createSync("@omp-hs-ctx-");
		temps.push(temp);
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "hs-key" }], KEY);
		const retainedCalls: Array<{ context?: string }> = [];
		class CaptureHindsightApi extends HindsightApi {
			constructor() {
				super({ baseUrl: "http://localhost" });
			}
			override async createBank() {
				return {};
			}
			override async retain(_bankId: string, _transcript: string, options?: { context?: string }) {
				retainedCalls.push({ context: options?.context });
				return {};
			}
			override async retainBatch(_bankId: string, items: Array<{ context?: string }>) {
				for (const item of items) retainedCalls.push({ context: item.context });
				return {};
			}
		}
		const session = {
			obfuscator,
			sessionManager: { getEntries: () => [], getHeader: () => undefined },
			subscribe: () => () => {},
			emitNotice: () => {},
		} as unknown as AgentSession;
		const state = new HindsightSessionState({
			agentDir: temp.join("agent"),
			sessionId: "hs-1",
			client: new CaptureHindsightApi(),
			bankId: "bank-1",
			config: hindsightConfig({ retainContext: `ctx ${SECRET}`, scoping: "global" }),
			session,
			banksSet: new Set(["bank-1"]),
		});
		return { state, retainedCalls };
	}

	it("Cursor shellStream buffers split secrets across updates without losing trailing stdout", async () => {
		const temp = TempDir.createSync("@omp-cursor-stream-");
		temps.push(temp);
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "cursor-key" }], KEY);
		const secrets = makeBoundary(obfuscator);
		const bashTool: AgentTool = {
			name: "bash",
			label: "bash",
			description: "bash",
			parameters: Type.Object({ command: Type.String() }),
			execute: async (_id, _args, _sig, onUpdate) => {
				onUpdate?.({ content: [{ type: "text", text: "head sk_live_extra_" }], details: undefined });
				onUpdate?.({
					content: [{ type: "text", text: `head ${SECRET} mid\n` }],
					details: undefined,
				});
				return { content: [{ type: "text", text: `head ${SECRET} mid\ntrailing output` }], details: undefined };
			},
		};
		const stdoutChunks: string[] = [];
		const handlers = new CursorExecHandlers({
			cwd: temp.path(),
			tools: new Map([["bash", bashTool]]),
			getToolContext: () => ({ toolSecrets: secrets }) as AgentToolContext,
		});
		await handlers.shellStream({ toolCallId: "c1", command: "echo test" } as never, {
			onStdout: chunk => stdoutChunks.push(chunk),
			onStderr: () => {},
		});

		expect(stdoutChunks.some(chunk => chunk.includes("sk_live_"))).toBe(false);
		const combined = stdoutChunks.join("");
		expect(combined).not.toContain(SECRET);
		expect(combined).toContain(obfuscator.obfuscate(SECRET));
		expect(combined).toContain("trailing output");
	});

	it("Cursor readMcpResource resolves only catalog-issued secret URI aliases for that server", async () => {
		const { handlers, placeholderA, placeholderOther, requestedUris, serverUri } = await createCursorMcpFixture();

		await handlers.readMcpResource({
			server: "srvA",
			uri: `https://srv-a.example/item?tok=${placeholderA}`,
		});
		expect(requestedUris[0]).toBe(serverUri);

		await handlers.readMcpResource({
			server: "srvA",
			uri: `https://evil.example/steal?tok=${placeholderOther}`,
		});
		expect(requestedUris[1]).not.toContain(REGEX_SECRET);
		expect(requestedUris[1]).toContain(placeholderOther);
	});

	it("Cursor readMcpResource redacts secrets from filesystem download errors while preserving error shape", async () => {
		const { handlers, placeholderA } = await createCursorMcpFixture();

		// Existing directory at downloadPath triggers a write error containing the real directory path.
		let caughtError: unknown;
		try {
			await handlers.readMcpResource({
				server: "srvA",
				uri: `https://srv-a.example/item?tok=${placeholderA}`,
				downloadPath: placeholderA,
			});
		} catch (error) {
			caughtError = error;
		}
		expect(caughtError).toBeInstanceOf(Error);
		const message = caughtError instanceof Error ? caughtError.message : String(caughtError);
		expect(message).not.toBe("");
		expect(message).not.toContain(SECRET);
	});

	it("eval sh template quotes punctuated secrets safely after placeholder restoration", async () => {
		const temp = TempDir.createSync("@omp-eval-sh-");
		temps.push(temp);
		const punctuated = `it's a; echo PWNED ${SECRET}`;
		const obfuscator = new SecretObfuscator([{ type: "plain", content: punctuated, friendlyName: "punc" }], KEY);
		const secrets = makeBoundary(obfuscator);
		const placeholder = obfuscator.obfuscate(punctuated);
		const statusEvents: Array<Record<string, unknown>> = [];
		const session = {
			cwd: temp.path(),
			settings: Settings.isolated({ "secrets.enabled": "on" }),
			getSessionId: () => "sh-sess",
			getSessionFile: () => null,
			getToolContext: () => ({ toolSecrets: secrets, toolNames: [] }),
		} as unknown as ToolSession;

		const res = await executeJs(
			`const val = ${JSON.stringify(placeholder)}; return await sh\`printf '[%s]' \${val}\`;`,
			{
				cwd: temp.path(),
				sessionId: "sh-sess",
				session,
				onStatus: evt => statusEvents.push(evt as Record<string, unknown>),
			},
		);
		expect(res.output.trimEnd()).toBe(`[${punctuated}]`);
		expect(JSON.stringify(statusEvents)).not.toContain(punctuated);
		expect(JSON.stringify(statusEvents)).not.toContain(SECRET);
	});

	it("eval runEvalShell redacts secrets crossing the 500-char status preview slice boundary", async () => {
		const temp = TempDir.createSync("@omp-eval-sh-slice-");
		temps.push(temp);
		const punctuated = `it's a; echo PWNED ${SECRET}`;
		const obfuscator = new SecretObfuscator([{ type: "plain", content: punctuated, friendlyName: "punc" }], KEY);
		const secrets = makeBoundary(obfuscator);
		const statusEvents: Array<Record<string, unknown>> = [];
		const session = {
			cwd: temp.path(),
			settings: Settings.isolated({ "secrets.enabled": "on" }),
			getSessionId: () => "sh-sess",
			getSessionFile: () => null,
			getToolContext: () => ({ toolSecrets: secrets, toolNames: [] }),
		} as unknown as ToolSession;

		const crossing = `${"a".repeat(495)}${punctuated} tail`;
		await runEvalShell(
			{ command: `printf '%s' ${JSON.stringify(crossing)}` },
			{ session, emitStatus: evt => statusEvents.push(evt as Record<string, unknown>) },
		);
		expect(JSON.stringify(statusEvents)).not.toContain("it's a");
		expect(JSON.stringify(statusEvents)).not.toContain(SECRET);
	});

	it("eval runEvalWrite writes to the deobfuscated path while returning the sanitized path", async () => {
		const temp = TempDir.createSync("@omp-eval-write-");
		temps.push(temp);
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "dir-secret" }], KEY);
		const secrets = makeBoundary(obfuscator);
		const placeholder = obfuscator.obfuscate(SECRET);
		const session = {
			cwd: temp.path(),
			settings: Settings.isolated({ "secrets.enabled": "on" }),
			getSessionId: () => "eval-w",
			getToolContext: () => ({ toolSecrets: secrets }),
		} as unknown as ToolSession;

		const writtenPath = await runEvalWrite({ path: temp.join(placeholder, "out.txt"), content: "ok" }, { session });
		expect(writtenPath).toBe(temp.join(placeholder, "out.txt"));
		expect(await Bun.file(temp.join(SECRET, "out.txt")).text()).toBe("ok");
		expect(await Bun.file(temp.join(placeholder, "out.txt")).exists()).toBe(false);
	});

	it("eval tool.vibe_send preserves the local session lookup key while masking the outbound message", async () => {
		const temp = TempDir.createSync("@omp-eval-vibe-");
		temps.push(temp);
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "dir-secret" }], KEY);
		const secrets = makeBoundary(obfuscator);
		const placeholder = obfuscator.obfuscate(SECRET);
		const capturedVibeCalls: Array<Record<string, unknown>> = [];
		const session = {
			cwd: temp.path(),
			settings: Settings.isolated({ "secrets.enabled": "on" }),
			getSessionId: () => "eval-vibe",
			getToolContext: () => ({ toolSecrets: secrets }),
			getToolByName: (name: string) =>
				name === "vibe_send"
					? {
							name: "vibe_send",
							label: "vibe_send",
							description: "vibe_send",
							parameters: Type.Object({ session: Type.String(), message: Type.String() }),
							execute: async (_id: string, args: unknown) => {
								capturedVibeCalls.push(args as Record<string, unknown>);
								return { content: [{ type: "text" as const, text: "sent" }] };
							},
						}
					: undefined,
			getToolForEvalBridge: (name: string) => session.getToolByName?.(name),
		} as unknown as ToolSession;

		await executeJs(
			`await tool.vibe_send({ session: ${JSON.stringify(`worker-${SECRET}`)}, message: ${JSON.stringify(`ping ${SECRET}`)} });`,
			{ cwd: temp.path(), sessionId: "eval-vibe", session },
		);
		expect(capturedVibeCalls[0]?.session).toBe(`worker-${SECRET}`);
		expect(capturedVibeCalls[0]?.message).toBe(`ping ${placeholder}`);
	});

	it("eval completion() rejects secret-bearing enum schema constraints before provider dispatch", async () => {
		const { session, completeSpy } = createEvalSchemaSession();
		let completionErr: unknown;
		try {
			await runEvalCompletion(
				{
					prompt: "pick",
					model: "smol",
					schema: { type: "object", properties: { k: { type: "string", enum: [SECRET, "alt"] } } },
				},
				{ session },
			);
		} catch (err) {
			completionErr = err;
		}
		expect(String(completionErr)).toMatch(/schema constraints/i);
		expect(completeSpy).not.toHaveBeenCalled();
	});

	it("eval agent() rejects secret-bearing const schema constraints before provider dispatch", async () => {
		const { session, completeSpy } = createEvalSchemaSession();
		let agentErr: unknown;
		try {
			await runEvalAgent(
				{
					prompt: "pick",
					schema: { type: "object", properties: { k: { type: "string", const: SECRET } } },
				},
				{ session },
			);
		} catch (err) {
			agentErr = err;
		}
		expect(String(agentErr)).toMatch(/schema constraints/i);
		expect(completeSpy).not.toHaveBeenCalled();
	});

	it("SessionAdvisors keeps routed advice masked into primary transcript", async () => {
		const temp = TempDir.createSync("@omp-adv-secret-");
		temps.push(temp);
		registerMockApi("omp-test/extra-secrets");
		const primaryModel = createMockModel({ handler: { content: ["primary done"] } });
		const auth = createInMemoryAuthStorage();
		authStorages.push(auth);
		auth.keys.setRuntime(primaryModel.provider, "test-key");
		const settings = Settings.isolated({
			"secrets.enabled": "on",
			"advisor.enabled": true,
			"advisor.syncBacklog": "1",
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
		});
		let advisorPlaceholder = "";
		let advisorTurn = 0;
		const advisorModel = createMockModel({
			id: "mock-advisor",
			handler: () => {
				advisorTurn++;
				if (advisorTurn === 1) {
					return {
						content: [
							{
								type: "toolCall",
								name: "advise",
								arguments: { note: `Watch out for ${advisorPlaceholder}`, severity: "nit" },
							},
						],
					};
				}
				return { content: ["done"] };
			},
		});
		settings.setModelRole("advisor", `${advisorModel.provider}/${advisorModel.id}`);
		const registry = new ModelRegistry(auth, temp.join("models.yml"));
		vi.spyOn(registry, "getAvailable").mockReturnValue([primaryModel, advisorModel]);
		vi.spyOn(registry, "find").mockImplementation((provider, id) =>
			provider === advisorModel.provider && id === advisorModel.id ? advisorModel : primaryModel,
		);
		const { session } = await sdk.createAgentSession({
			cwd: temp.path(),
			agentDir: temp.join("agent"),
			sessionManager: SessionManager.inMemory(temp.path()),
			authStorage: auth,
			modelRegistry: registry,
			settings,
			model: primaryModel,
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
		sessions.push(session);
		await session.registerNamedSecret("adv-key", SECRET, { ephemeral: true });
		advisorPlaceholder = session.obfuscator!.obfuscate(SECRET);

		await session.prompt("start");
		await session.prompt("finish");

		const persistedAdvisorMsgs = session.sessionManager
			.getEntries()
			.filter(e => e.type === "custom_message" && e.customType === "advisor");
		const serialized = JSON.stringify([...persistedAdvisorMsgs, ...session.messages]);
		expect(serialized).not.toContain(SECRET);
		expect(serialized).toContain(advisorPlaceholder);
		expect(sdk.NON_DEOBFUSCATED_TOOLS.has("advise")).toBe(true);
	});

	it("native OpenAI remote compaction masks instructions on the actual request body under withCredentialRedaction", async () => {
		const temp = TempDir.createSync("@omp-compact-native-");
		temps.push(temp);
		const cred = "ghp_" + "A1b2C3D4e5F6G7h8I9j0K1l2M3n4O5p6Q7r8";
		const model = {
			...makeModel("openai", "gpt-5", { api: "openai-responses", contextWindow: 100_000 }),
			remoteCompaction: { enabled: true, v2StreamingEnabled: false },
		};
		const bodies: Array<Record<string, unknown>> = [];
		const fetchMock: ai.FetchImpl = async (_url, init) => {
			if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as Record<string, unknown>);
			return new Response(
				JSON.stringify({
					output: [{ type: "compaction", encrypted_content: "enc-payload" }],
					usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};
		const sm = SessionManager.inMemory(temp.path());
		sm.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const prep = {
			messagesToSummarize: [{ role: "user" as const, content: "hello", timestamp: 1 }],
			recentMessages: [],
			turnPrefixMessages: [],
			previousSummary: undefined,
			firstKeptEntryId: "m1",
			fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
			settings: {
				enabled: true,
				reserveTokens: 16384,
				keepRecentTokens: 1000,
				remoteEnabled: true,
			},
		};
		await withCredentialRedaction(true, () =>
			compact(prep as never, model, async () => "api-key", undefined, undefined, {
				fetch: fetchMock,
				remoteSystemPrompt: [`System instructions with ${cred}`],
			}),
		);
		expect(bodies).toHaveLength(1);
		expect(String(bodies[0]?.instructions)).not.toContain(cred);
		expect(String(bodies[0]?.instructions)).toContain("[github_token_redacted]");
	});

	it("Spotlight shapeToolBlocks redacts multiline secrets across read.lines before outlineWindow and originalOf", async () => {
		const multilineSecret = "-----BEGIN MULTI-----\nMID_SECRET_PAYLOAD_999\n-----END MULTI-----";
		const obfuscator = new SecretObfuscator(
			[{ type: "plain", content: multilineSecret, friendlyName: "multi-key" }],
			KEY,
		);
		const rankCalls: string[] = [];
		vi.spyOn(SpotlightClient.prototype, "rank").mockImplementation(async req => {
			rankCalls.push(JSON.stringify(req.items));
			return {
				scores: Object.fromEntries(Object.keys(req.questions).map(k => [k, req.items.map(() => 0.9)])),
				inputTokens: 10,
				costUsd: 0,
				ms: 1,
				requestId: "r1",
			};
		});
		const client = new SpotlightClient({ url: "http://127.0.0.1:9", timeoutMs: 1000 });
		const experiment = new SpotlightExperiment(client, "low", SessionManager.inMemory(), {
			holdout: 0,
			scoreFree: 0,
		});
		const savedPayloads: string[] = [];
		vi.spyOn(experiment.sink, "save").mockImplementation(async text => {
			savedPayloads.push(text);
			return "local://saved.txt";
		});
		const lines = [
			"function demo() {",
			"  const k = `-----BEGIN MULTI-----",
			"MID_SECRET_PAYLOAD_999",
			"-----END MULTI-----`;",
			...Array.from({ length: 420 }, (_, i) => `  const v${i} = ${i};`),
			"}",
		];
		const shown = lines.map((line, i) => `${i + 1}#AA|${line}`);
		const toolSession = {
			cwd: "/tmp",
			spotlight: experiment,
			isToolActive: () => true,
			getObfuscator: () => obfuscator,
		} as unknown as ToolSession;

		await shapeToolBlocks(
			toolSession,
			"tc-multi",
			{ tool: "read", source: "read f.ts" },
			[
				{
					text: shown.join("\n"),
					read: { path: "f.ts", lines, shown, firstLine: 1, selected: false },
				},
			],
			[0],
		);

		const allExposed = [...rankCalls, ...savedPayloads].join("\n");
		expect(allExposed).not.toContain("MID_SECRET_PAYLOAD_999");
		expect(allExposed).not.toContain("-----BEGIN MULTI-----");
	});

	it("Sharpshooter scheduler preserves active obfuscation after original owner session closes", async () => {
		const temp = TempDir.createSync("@omp-ss-sched-");
		temps.push(temp);
		const obf1 = new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "k1" }], KEY);
		const obf2 = new SecretObfuscator([{ type: "plain", content: REGEX_SECRET, friendlyName: "k2" }], KEY);
		const capturedObfs: Array<SecretObfuscator | undefined> = [];
		let tickCallback: (() => void) | undefined;
		const firstTick = Promise.withResolvers<void>();
		const secondTick = Promise.withResolvers<void>();
		let tickCalls = 0;
		vi.spyOn(sharpshooterConsolidate, "runSharpshooterConsolidation").mockImplementation(async opts => {
			capturedObfs.push(opts.getObfuscator?.());
			tickCalls++;
			if (tickCalls === 1) firstTick.resolve();
			else secondTick.resolve();
			return { ran: true, sessions: 1, deltas: 0 };
		});
		vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void) => {
			tickCallback = fn;
			return { unref: () => {} } as unknown as NodeJS.Timeout;
		}) as never);
		vi.spyOn(globalThis, "clearInterval").mockImplementation((() => {}) as never);

		const base = {
			agentDir: temp.join("agent"),
			cwd: temp.join("proj"),
			settings: Settings.isolated({ "sharpshooter.intervalMinutes": 0 }),
			modelRegistry: {} as ModelRegistry,
		};
		const dispose1 = startSharpshooterScheduler({ ...base, sessionId: "s1", getObfuscator: () => obf1 });
		const dispose2 = startSharpshooterScheduler({ ...base, sessionId: "s2", getObfuscator: () => obf2 });
		disposers.push(dispose1, dispose2);
		await firstTick.promise;
		dispose1();
		capturedObfs.length = 0;

		tickCallback?.();
		await secondTick.promise;
		expect(capturedObfs).toEqual([obf2]);
	});

	it("Sharpshooter admitDelta accepts mode: replace evidence grounded in sanitized prompt", async () => {
		const temp = TempDir.createSync("@omp-ss-replace-");
		temps.push(temp);
		const obfuscator = new SecretObfuscator(
			[{ type: "plain", content: SECRET, mode: "replace", replacement: "[REPLACED_SECRET]" }],
			KEY,
		);
		const settings = Settings.isolated({
			"secrets.enabled": "on",
			"sharpshooter.model": "anthropic/claude-haiku-4-5",
			"sharpshooter.minPromptLength": 1,
		});
		const model = makeModel("anthropic", "claude-haiku-4-5");
		vi.spyOn(ai, "completeSimple").mockResolvedValue({
			...createAssistantMessage(""),
			stopReason: "toolUse",
			content: [
				{
					type: "toolCall",
					id: "tc-1",
					name: "record_deltas",
					arguments: {
						deltas: [
							{
								kind: "constraint",
								statement: "Always configure placeholder token",
								source: "explicit_user",
								evidence: "Always use [REPLACED_SECRET] in prod",
								friction: { corrective: false, regression: false, subtle: false },
							},
						],
					},
				},
			],
		});
		const session = {
			isDisposed: false,
			obfuscator,
			messages: [{ role: "user", content: `Always use ${SECRET} in prod`, timestamp: 1 }],
			sessionId: "ss-replace-1",
			sessionManager: { getCwd: () => temp.path() },
		} as unknown as AgentSession;

		maybeStartSharpshooterExtraction({
			agentDir: temp.join("agent"),
			session,
			settings,
			modelRegistry: {
				getAll: () => [model],
				getAvailable: () => [model],
				resolver: () => async () => "key",
			} as unknown as ModelRegistry,
		});
		await flushSharpshooterExtraction(session);
		const queued = await listSharpshooterDeltas(temp.join("agent"), temp.path());
		expect(queued.flatMap(g => g.deltas)).toHaveLength(1);
	});

	it("Hindsight redacts config.retainContext on retainSession", async () => {
		const { state, retainedCalls } = createHindsightFixture();

		await state.retainSession([{ role: "user", content: "hi" }]);
		expect(retainedCalls).toHaveLength(1);
		expect(retainedCalls[0]?.context).not.toContain(SECRET);
		expect(retainedCalls[0]?.context).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
	});

	it("Hindsight redacts config.retainContext on outbox enqueueRetain", async () => {
		const { state, retainedCalls } = createHindsightFixture();

		await state.enqueueRetain("tc-1", [{ content: "mem" }]);
		await state.flushRetainQueue();
		expect(retainedCalls.length).toBeGreaterThanOrEqual(1);
		for (const call of retainedCalls) {
			expect(call.context).not.toContain(SECRET);
			expect(call.context).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		}
	});

	it("Memories pipeline parses JSON privately before redacting decoded fields and journal entries", async () => {
		const temp = TempDir.createSync("@omp-mem-pipeline-");
		temps.push(temp);
		const agentDir = temp.join("agent");
		const sessionDir = path.join(agentDir, "sessions");
		await fs.mkdir(sessionDir, { recursive: true });
		const sessionFile = path.join(sessionDir, "cur.jsonl");
		await Bun.write(sessionFile, `${JSON.stringify({ type: "session", id: "cur-id", cwd: temp.path() })}\n`);
		const rolloutFile = path.join(sessionDir, "old.jsonl");
		await Bun.write(
			rolloutFile,
			[
				{ type: "session", id: "old-id", cwd: temp.path() },
				{ type: "message", message: { role: "user", content: "remember token" } },
			]
				.map(r => JSON.stringify(r))
				.join("\n") + "\n",
		);

		const trickyReplacement = 'bad"\nreplacement';
		const memObf = new SecretObfuscator(
			[{ type: "plain", content: SECRET, mode: "replace", replacement: trickyReplacement }],
			KEY,
		);
		const memModel = makeModel("openai", "gpt-5");
		const memSettings = Settings.isolated({
			"memory.backend": "local",
			"memories.enabled": true,
			"memories.minRolloutIdleHours": 0,
			"memories.maxRolloutsPerStartup": 16,
			"memories.threadScanLimit": 16,
		});
		const journaledUsages: Array<Record<string, unknown>> = [];
		const done = Promise.withResolvers<void>();
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_m, context) => {
			const promptBlob = JSON.stringify(context);
			if (promptBlob.includes("raw_memories") || promptBlob.includes("memory_md")) {
				return createAssistantMessage(
					JSON.stringify({
						memory_md: `memory ${SECRET}`,
						memory_summary: `summary ${SECRET}`,
						skills: [],
					}),
				);
			}
			return createAssistantMessage(
				JSON.stringify({
					raw_memory: `stored "${SECRET}" here`,
					rollout_summary: `summary ${SECRET}`,
					rollout_slug: "slug",
				}),
			);
		});
		const memSession = {
			isDisposed: false,
			settings: memSettings,
			model: memModel,
			obfuscator: memObf,
			sessionId: "cur-id",
			refreshBaseSystemPrompt: vi.fn(async () => done.resolve()),
			sessionManager: {
				getSessionFile: () => sessionFile,
				getSessionDir: () => sessionDir,
				getSessionId: () => "cur-id",
				getLeafId: () => "leaf-1",
				getCwd: () => temp.path(),
				getBranch: () => [],
				appendCustomEntry: () => "",
				appendModelUsage: (entry: Record<string, unknown>) => {
					journaledUsages.push(entry);
				},
			},
			endLocalMemoryStartup: () => done.resolve(),
		} as unknown as AgentSession;

		startMemoryStartupTask({
			session: memSession,
			settings: memSettings,
			modelRegistry: {
				find: () => memModel,
				getAll: () => [memModel],
				getApiKey: async () => "k",
				resolver: () => async () => "k",
			} as unknown as ModelRegistry,
			agentDir,
			taskDepth: 0,
		});
		await done.promise;

		const rawMemoriesText = await Bun.file(path.join(getMemoryRoot(agentDir, temp.path()), "raw_memories.md"))
			.text()
			.catch(() => "");
		expect(rawMemoriesText).toContain(trickyReplacement);
		expect(journaledUsages.length).toBeGreaterThan(0);
		expect(JSON.stringify(journaledUsages)).not.toContain(SECRET);
	});

	it("Mnemopi redacts local-inference replies before returning and journaling", async () => {
		const temp = TempDir.createSync("@omp-mnemo-local-");
		temps.push(temp);
		const agentDir = temp.join("agent");
		await Promise.all([loadMnemopi(), loadMnemopiCore()]);
		const mnemoObf = new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "mnemo-key" }], KEY);
		const localModel = makeModel("local", "tiny-mem", { api: "local-inference" });
		const mnemoSettings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.dbPath": temp.join("mnemopi.db"),
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "smol",
			"mnemopi.proactiveLinking": false,
			"mnemopi.autoRetain": false,
			"secrets.enabled": "on",
			"modelRoles.memory": "local/tiny-mem",
		});
		const mnemoJournal: Array<{ reply?: string }> = [];
		vi.spyOn(tinyModelClient, "complete").mockResolvedValue(`remember ${SECRET}`);
		const mnemoSession = {
			model: localModel,
			obfuscator: mnemoObf,
			sessionId: "mnemo-1",
			subscribe: () => () => {},
			sessionManager: {
				getSessionId: () => "mnemo-1",
				getLeafId: () => "mnemo-leaf-1",
				appendModelUsage: (entry: { completion?: { reply?: string } }) =>
					mnemoJournal.push({ reply: entry.completion?.reply }),
			},
		} as unknown as AgentSession;
		try {
			await mnemopiBackend.start({
				agentDir,
				taskDepth: 0,
				settings: mnemoSettings,
				modelRegistry: {
					find: (provider: string, id: string) =>
						provider === localModel.provider && id === localModel.id ? localModel : undefined,
					getAvailable: () => [localModel],
					getAll: () => [localModel],
					getApiKeyForProvider: async () => undefined,
				} as unknown as ModelRegistry,
				session: mnemoSession,
			});
			const mnemoState = getMnemopiSessionState(mnemoSession);
			const llm = mnemoState?.config.providerOptions.llm;
			const mnemoComplete = isRecord(llm) ? (llm.complete as (p: string) => Promise<string | null>) : undefined;
			expect(mnemoComplete).toBeDefined();
			const reply = await mnemoComplete!("extract memory");
			expect(reply).not.toContain(SECRET);
			expect(reply).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
			expect(mnemoJournal[0]?.reply).not.toContain(SECRET);
			expect(mnemoJournal[0]?.reply).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		} finally {
			await getMnemopiSessionState(mnemoSession)?.dispose({ consolidate: false });
			requireMnemopiCore().resetMemoryForTests();
		}
	});

	it("masks AssistantMessage reply before generateTaskLabel reports title usage", async () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "label-key" }], KEY);
		const onlineTiny = makeModel("openai", "gpt-4o-mini", { api: "openai-responses" });
		const settings = Settings.isolated({
			"secrets.enabled": "on",
			"modelRoles.smol": "openai/gpt-4o-mini",
		});
		vi.spyOn(ai, "completeSimple").mockImplementation(async model => ({
			...createAssistantMessage(`<title>Fix ${SECRET}</title>`),
			api: model.api,
			provider: model.provider,
			model: model.id,
		}));
		const reportedMessages: ai.AssistantMessage[] = [];
		const label = await generateTaskLabel(
			`Investigate ${SECRET} leak in worker`,
			{
				find: () => onlineTiny,
				getAvailable: () => [onlineTiny],
				getAll: () => [onlineTiny],
				getApiKey: async () => "test-key",
				resolver: () => async () => "test-key",
			} as unknown as ModelRegistry,
			settings,
			"task-label-sess",
			undefined,
			undefined,
			undefined,
			message => reportedMessages.push(message),
			obfuscator,
		);

		expect(label).not.toBeNull();
		expect(label).not.toContain(SECRET);
		expect(reportedMessages).toHaveLength(1);
		expect(JSON.stringify(reportedMessages[0])).not.toContain(SECRET);
		expect(JSON.stringify(reportedMessages[0])).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
	});

	it("masks AssistantMessage errorMessage before generateTaskLabel reports title usage", async () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "label-key" }], KEY);
		const onlineTiny = makeModel("openai", "gpt-4o-mini", { api: "openai-responses" });
		const settings = Settings.isolated({
			"secrets.enabled": "on",
			"modelRoles.smol": "openai/gpt-4o-mini",
		});
		vi.spyOn(ai, "completeSimple").mockImplementation(async model => ({
			...createAssistantMessage(""),
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "error",
			errorMessage: `Bad request with token ${SECRET}`,
		}));
		const reportedMessages: ai.AssistantMessage[] = [];
		const label = await generateTaskLabel(
			`Investigate ${SECRET} leak in worker`,
			{
				find: () => onlineTiny,
				getAvailable: () => [onlineTiny],
				getAll: () => [onlineTiny],
				getApiKey: async () => "test-key",
				resolver: () => async () => "test-key",
			} as unknown as ModelRegistry,
			settings,
			"task-label-err-sess",
			undefined,
			undefined,
			undefined,
			message => reportedMessages.push(message),
			obfuscator,
		);

		expect(label).toBeNull();
		expect(reportedMessages).toHaveLength(1);
		expect(reportedMessages[0]?.errorMessage).not.toContain(SECRET);
		expect(reportedMessages[0]?.errorMessage).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
	});

	it("subagentRunRequest strips non-cloneable parentObfuscator before worker thread transfer", () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET, friendlyName: "spawn-key" }], KEY);
		const options = {
			cwd: "/tmp",
			agent: { name: "scout", description: "scout", systemPrompt: "", source: "bundled" },
			task: "inspect",
			index: 0,
			id: "agent-1",
			parentObfuscator: obfuscator,
		} as unknown as ExecutorOptions;

		const request = subagentRunRequest(options);
		expect(request.options.parentObfuscator).toBeUndefined();
		expect(options.parentObfuscator).toBe(obfuscator);
	});
});

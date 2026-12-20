import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { $ } from "bun";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type AssistantMessage, createAssistantMessageEventStream, getCustomApi, type ToolCall } from "@oh-my-pi/pi-ai";
import { runCommitAgentSession } from "@oh-my-pi/pi-coding-agent/commit/agentic/agent";
import * as commitTools from "@oh-my-pi/pi-coding-agent/commit/agentic/tools";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgExtensionHandlersToolCallTimeoutMs } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, setAgentDir, Snowflake } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const providerName = "restricted-session-provider";
const modelId = "restricted-session-model";
const apiId = "restricted-session-api";

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

const readText = async (session: AgentSession, filePath: string) =>
	(await session.getToolByName("read")!.execute("allowed", { path: filePath })).content;
const containingText = (text: string) =>
	expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.stringContaining(text) })]);

describe("restricted sessions sharing extension providers", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let providerRequests: number;
	let settings: Settings;

	const originalEnv = ["PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE"].map(
		key => [key, process.env[key]] as const,
	);

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-sdk-restricted-provider-${Snowflake.next()}`);
		const testAgentDir = path.join(tempDir, "agent");
		fs.mkdirSync(testAgentDir, { recursive: true });
		setAgentDir(testAgentDir);
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { cacheDbPath: ":memory:" });
		settings = Settings.isolated();
		settings.setModelRole("default", `${providerName}/${modelId}`);
		providerRequests = 0;
	});

	afterEach(() => {
		try {
			vi.restoreAllMocks();
			modelRegistry.clearSourceRegistrations("<inline-0>");
			authStorage.close();
		} finally {
			for (const [key, value] of originalEnv) restoreEnv(key, value);
			__resetDirsFromEnvForTests();
			removeSyncWithRetries(tempDir);
		}
	});

	/** First request calls `complete_commit`; every later one answers with text. */
	const providerExtension: ExtensionFactory = pi => {
		pi.registerProvider(providerName, {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: apiId,
			streamSimple: () => {
				providerRequests++;
				const stream = createAssistantMessageEventStream();
				const base = { api: apiId, provider: providerName, model: modelId };
				if (providerRequests === 1) {
					const toolCall: ToolCall = {
						type: "toolCall",
						id: "complete-commit",
						name: "complete_commit",
						arguments: {},
					};
					const message: AssistantMessage = {
						...createAssistantMessage(""),
						...base,
						content: [toolCall],
						stopReason: "toolUse",
					};
					stream.push({ type: "start", partial: message });
					stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
					stream.push({ type: "done", reason: "toolUse", message });
				} else {
					const message: AssistantMessage = { ...createAssistantMessage("Commit proposal complete."), ...base };
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				}
				return stream;
			},
			models: [
				{
					id: modelId,
					name: "Restricted Session Model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
	};

	function createOptions(extra: Partial<CreateAgentSessionOptions> = {}): CreateAgentSessionOptions {
		return {
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			settings,
			sessionManager: SessionManager.inMemory(),
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			...extra,
		};
	}

	/** Restricted child inheriting `parent`'s prepared extensions, initialized as a mode would. */
	async function restrictedChild(
		parent: AgentSession,
		extra: Partial<CreateAgentSessionOptions> = {},
	): Promise<AgentSession> {
		const { session } = await createAgentSession(
			createOptions({
				model: parent.model,
				restrictToolNames: true,
				preloadedPreparedExtensions: parent.preparedExtensions,
				...extra,
			}),
		);
		await initializeExtensions(session, { reportSendError: vi.fn(), reportRuntimeError: vi.fn() });
		return session;
	}

	async function withParent(extensions: ExtensionFactory[], run: (parent: AgentSession) => Promise<void>) {
		const { session: parent } = await createAgentSession(
			createOptions({ extensions: [providerExtension, ...extensions] }),
		);
		try {
			await run(parent);
		} finally {
			await parent.dispose();
		}
	}

	/** Runs `run` on a restricted child whose own new inline extensions and paths must never load. */
	async function withRestrictedChild(
		extension: ExtensionFactory,
		run: (child: AgentSession, parent: AgentSession) => Promise<void>,
	): Promise<void> {
		await withParent([extension], async parent => {
			const child = await restrictedChild(parent, {
				extensions: [
					() => {
						throw new Error("New inline extensions must not run in restricted children");
					},
				],
				additionalExtensionPaths: [path.join(tempDir, "untrusted.mjs")],
			});
			try {
				await run(child, parent);
			} finally {
				await child.dispose();
			}
		});
	}

	test("rebinds inherited policy to restricted children and their descendants", async () => {
		const blocked = path.join(tempDir, "blocked.txt");
		const allowed = path.join(tempDir, "allowed.txt");
		await Bun.write(blocked, "private fixture");
		await Bun.write(allowed, "allowed fixture");
		await Bun.write(path.join(tempDir, "untrusted.mjs"), "throw new Error('New extension path executed');");
		const policy: ExtensionFactory = pi => {
			let initialized = false;
			pi.on("session_start", () => {
				initialized = true;
			});
			pi.on("tool_call", (event, ctx) => {
				if (!initialized) throw new Error("Policy has not initialized");
				if (event.toolName === "read" && event.input.path === blocked) {
					return { block: true, reason: `Denied by ${ctx.sessionManager.getSessionId()}` };
				}
			});
		};
		await withRestrictedChild(policy, async (child, parent) => {
			const grandchild = await restrictedChild(child);
			try {
				for (const session of [child, grandchild]) {
					const sessionId = session.sessionManager.getSessionId();
					expect(sessionId).not.toBe(parent.sessionManager.getSessionId());
					await expect(session.getToolByName("read")!.execute("denied", { path: blocked })).rejects.toThrow(
						`Denied by ${sessionId}`,
					);
					expect(await readText(session, allowed)).toEqual(containingText("allowed fixture"));
				}
			} finally {
				await grandchild.dispose();
			}
		});
	});

	test("ignores inherited extension tools and replacements, including late registration", async () => {
		const allowed = path.join(tempDir, "allowed.txt");
		await Bun.write(allowed, "built-in reader");
		const extension: ExtensionFactory = pi => {
			const register = (name: string) =>
				pi.registerTool({
					name,
					label: name,
					description: "Must not replace or expand restricted tools",
					parameters: type({}),
					async execute() {
						throw new Error("Extension tool escaped the restriction");
					},
				});
			register("extra");
			register("read");
			pi.on("session_start", () => {
				register("late_extra");
				register("read");
			});
		};
		await withRestrictedChild(extension, async child => {
			expect(child.getAllToolNames()).toEqual(["read"]);
			expect(await readText(child, allowed)).toEqual(containingText("built-in reader"));
		});
	});

	test("fails closed when inherited tool policy throws, times out, or is cancelled", async () => {
		const blocked = path.join(tempDir, "blocked.txt");
		await Bun.write(blocked, "must not be read");
		cfgExtensionHandlersToolCallTimeoutMs.set(settings, 25);
		const policy: ExtensionFactory = pi => {
			pi.on("tool_call", event => {
				if (event.toolCallId === "throw") throw new Error("Policy failed");
				return Promise.withResolvers<undefined>().promise;
			});
		};
		await withRestrictedChild(policy, async child => {
			const read = child.getToolByName("read")!;
			await expect(read.execute("throw", { path: blocked })).rejects.toThrow("Policy failed");
			await expect(read.execute("timeout", { path: blocked })).rejects.toThrow("timed out");
			const controller = new AbortController();
			const cancelled = read.execute("cancel", { path: blocked }, controller.signal);
			queueMicrotask(() => controller.abort());
			await expect(cancelled).rejects.toThrow(/cancel|abort/i);
		});
	});

	test("does not unregister the parent's provider when extension loading is restricted", async () => {
		await withParent([], async parent => {
			const expectProviderRegistered = (session: AgentSession) => {
				expect(session.model?.provider).toBe(providerName);
				expect(modelRegistry.find(providerName, modelId)).toBeDefined();
				expect(modelRegistry.authStorage.keys.source(providerName)).not.toBeUndefined();
				expect(getCustomApi(apiId)).not.toBeUndefined();
			};
			expectProviderRegistered(parent);
			const child = await restrictedChild(parent);
			expectProviderRegistered(child);
			await child.dispose();

			// Provider registration rebound in the child must remain usable after disposal.
			providerRequests = 1;
			await parent.prompt("Use the registered provider.");
			expect(parent.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: "Commit proposal complete." }],
			});
		});
	});

	test("commit agent keeps the selected extension provider credential", async () => {
		await $`git init --initial-branch=main`.cwd(tempDir).quiet();
		vi.spyOn(commitTools, "createCommitTools").mockImplementation(options => [
			{
				name: "complete_commit",
				label: "Complete Commit",
				description: "Complete the commit proposal.",
				parameters: type({}),
				async execute() {
					options.state.proposal = {
						analysis: { type: "fix", scope: "commit", details: [], issueRefs: [] },
						summary: "fix(commit): retained extension provider",
						warnings: [],
					};
					return { content: [{ type: "text", text: "complete" }] };
				},
			},
		]);
		await withParent([], async () => {
			const state = await runCommitAgentSession({
				cwd: tempDir,
				model: modelRegistry.find(providerName, modelId)!,
				settings,
				modelRegistry,
				authStorage,
				sessionManager: SessionManager.inMemory(),
				changelogTargets: [],
				requireChangelog: false,
			});
			expect(providerRequests).toBe(2);
			expect(state.proposal?.summary).toBe("fix(commit): retained extension provider");
			expect(modelRegistry.authStorage.keys.source(providerName)).not.toBeUndefined();
		});
	});
});

/**
 * Tests for ExtensionRunner - conflict detection, error handling, tool wrapping.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { AgentMessage, AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, TSchema } from "@oh-my-pi/pi-ai";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import {
	isPerCallContextMessage,
	kCursorExecResolved,
	kStreamingBlockIndex,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeVmContextsByOwner } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { disposeKernelSessionsByOwner } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { ExtensionRuntime, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	ExtensionRunner,
	SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS,
	testSetExtensionHandlerTimeoutMs,
	testSetSessionShutdownHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ContextEvent,
	Extension,
	ExtensionActions,
	ExtensionContextActions,
	ExtensionCustomFactory,
	ExtensionCustomOptions,
	ExtensionError,
	ExtensionMode,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	InputEvent,
	InputEventResult,
	LoadExtensionsResult,
	SessionStopEvent,
	ToolResultEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper, wrapRegisteredTool } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import type { MemoryRuntimeContext } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import {
	deobfuscateToolArguments,
	obfuscateToolArguments,
	obfuscateToolResult,
} from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, wrapSteeringForModel } from "@oh-my-pi/pi-coding-agent/session/messages";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createEvalCustomTools, describeEvalTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { getProjectAgentDir, logger, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

/** Extension source: `body` runs inside the default export with `pi` in scope. */
const ext = (body: string) => `export default function(pi) {\n${body}\n}\n`;

type InlineHandler = (event: never) => unknown;

interface RunnerOptions {
	settings?: Settings;
	sessionManager?: SessionManager;
	memory?: () => MemoryRuntimeContext | undefined;
}

const collectErrors = (runner: ExtensionRunner): ExtensionError[] => {
	const errors: ExtensionError[] = [];
	runner.onError(error => errors.push(error));
	return errors;
};

const actions = (overrides: Partial<ExtensionActions> = {}): ExtensionActions => ({
	sendMessage: () => {},
	sendUserMessage: async () => {},
	appendEntry: () => {},
	setLabel: () => {},
	getActiveTools: () => [],
	getAllTools: () => [],
	setActiveTools: async () => {},
	getCommands: () => [],
	setModel: async () => false,
	getThinkingLevel: () => undefined,
	setThinkingLevel: () => {},
	getSessionName: () => undefined,
	setSessionName: async () => {},
	...overrides,
});

const contextActions = (overrides: Partial<ExtensionContextActions> = {}): ExtensionContextActions => ({
	getModel: () => undefined,
	isIdle: () => true,
	abort: () => {},
	hasPendingMessages: () => false,
	shutdown: () => {},
	getContextUsage: () => undefined,
	compact: async () => {},
	getSystemPrompt: () => [],
	getSkills: () => [],
	setSkillHidden: async () => {},
	...overrides,
});

interface InitOptions {
	actions?: Partial<ExtensionActions>;
	context?: Partial<ExtensionContextActions>;
	ui?: ExtensionUIContext;
	mode?: ExtensionMode;
}

const init = (runner: ExtensionRunner, options: InitOptions = {}) =>
	runner.initialize(actions(options.actions), contextActions(options.context), undefined, options.ui, options.mode);

/** A UI context answering only `overrides`; the runner proxies the UI context, so they sit on its prototype. */
const uiWith = (runner: ExtensionRunner, overrides: Partial<ExtensionUIContext>): ExtensionUIContext =>
	Object.create(
		Object.create(
			runner.getUIContext(),
			Object.fromEntries(Object.entries(overrides).map(([key, value]) => [key, { value }])),
		),
	);

const textTool = (name: string, execute: AgentTool["execute"], extra: Partial<AgentTool> = {}): AgentTool => ({
	name,
	label: name,
	description: `Test ${name} tool`,
	parameters: Type.Object({}),
	approval: "read",
	execute,
	...extra,
});

/** A bash tool that records the exact params it executed with, so an input override is observable. */
const bashTool = (executed: unknown[], approval?: AgentTool["approval"]): AgentTool =>
	textTool(
		"bash",
		async (_id, params) => {
			executed.push(params);
			return { content: [{ type: "text", text: "ran" }] };
		},
		{ parameters: Type.Object({ command: Type.String() }), strict: true, approval },
	);

/** The command "rm -rf" resolves to deny, anything else is exec. */
const argGatedTool = (executed: unknown[]) =>
	bashTool(executed, args =>
		args && typeof args === "object" && "command" in args && args.command === "rm -rf"
			? ({ policy: "deny", reason: "dangerous" } as never)
			: ("exec" as const),
	);

const promptTool = (executed: unknown[] = []) =>
	textTool(
		"prompt_tool",
		async (_id, params) => {
			executed.push(params);
			return { content: [{ type: "text", text: "ran" }] };
		},
		{
			parameters: Type.Object({ command: Type.String() }),
			strict: true,
			approval: "exec",
			formatApprovalDetails: (args: unknown) =>
				args && typeof args === "object" && "command" in args ? String(args.command) : "",
		},
	);

const approvalTool = textTool("dangerous_tool", async () => ({ content: [{ type: "text", text: "ok" }] }), {
	approval: "exec",
});

const wrap = (tool: AgentTool, runner: ExtensionRunner) => new ExtensionToolWrapper(tool, runner);

/** Executes `tool` through the extension wrapper; the call id only matters where a test passes its own. */
const exec = (tool: AgentTool, runner: ExtensionRunner, params: object = {}, context?: AgentToolContext) =>
	wrap(tool, runner).execute("call", params, undefined, undefined, context);

const firstText = (result: { content: ReadonlyArray<{ type: string; text?: string }> }): string | undefined => {
	const block = result.content[0];
	return block?.type === "text" ? block.text : undefined;
};

/** One loop turn drains every pending microtask chain. */
const nextTurn = () => {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
};

const anthropicModel = () => {
	const model = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled Anthropic model to exist");
	return model;
};

describe("ExtensionRunner", () => {
	let tempDir: TempDir;
	let extensionsDir: string;
	let sessionManager: SessionManager;
	let rec: unknown[];
	// ModelRegistry's constructor loads every bundled model (~100ms); these tests never mutate it.
	let sharedTempDir: TempDir;
	let modelRegistry: ModelRegistry;
	let authStorage: AuthStorage;

	beforeAll(async () => {
		sharedTempDir = TempDir.createSync("pi-runner-shared-");
		authStorage = await AuthStorage.create(path.join(sharedTempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		sharedTempDir.removeSync();
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("pi-runner-test-");
		extensionsDir = path.join(getProjectAgentDir(tempDir.path()), "extensions");
		fs.mkdirSync(extensionsDir, { recursive: true });
		sessionManager = SessionManager.inMemory();
		// Extensions load into this process and record into `globalThis.__rec`.
		rec = [];
		Reflect.set(globalThis, "__rec", rec);
	});

	afterEach(() => {
		vi.useRealTimers();
		mock.restore();
		testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
		testSetSessionShutdownHandlerTimeoutMs(SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS);
		Reflect.deleteProperty(globalThis, "__rec");
		tempDir.removeSync();
	});

	const extPath = (name: string) => path.join(extensionsDir, name);

	const loadTestExtensions = async (configuredPaths: string[] = []): Promise<LoadExtensionsResult> => {
		const discoveredPaths = fs
			.readdirSync(extensionsDir, { withFileTypes: true })
			.filter(entry => entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".js")))
			.map(entry => path.join(extensionsDir, entry.name))
			.sort();
		const explicitPaths = configuredPaths.map(configuredPath => path.resolve(tempDir.path(), configuredPath));
		const result = await loadExtensions([...discoveredPaths, ...explicitPaths], tempDir.path());
		const testRoots = [extensionsDir, ...explicitPaths];
		const isTestScoped = (candidate: string): boolean =>
			testRoots.some(root => {
				const relative = path.relative(path.resolve(root), path.resolve(candidate));
				return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
			});
		return {
			...result,
			extensions: result.extensions.filter(extension => isTestScoped(extension.path)),
			errors: result.errors.filter(error => isTestScoped(error.path)),
		};
	};

	const makeRunner = (loaded: LoadExtensionsResult, options: RunnerOptions = {}) =>
		new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			tempDir.path(),
			options.sessionManager ?? sessionManager,
			modelRegistry,
			options.memory,
			options.settings,
		);

	/** Writes `files` into the discovered extensions dir (loaded in name order) and builds a runner over them. */
	const setup = async (files: Record<string, string> = {}, options: RunnerOptions = {}) => {
		for (const name in files) fs.writeFileSync(extPath(name), files[name]);
		const loaded = await loadTestExtensions();
		const runner = makeRunner(loaded, options);
		return { runner, loaded, errors: collectErrors(runner) };
	};

	const bareRunner = (extensions: Extension[] = []) =>
		new ExtensionRunner(extensions, new ExtensionRuntime(), tempDir.path(), sessionManager, modelRegistry);

	const inlineExtension = (name: string, handlers: Record<string, InlineHandler | InlineHandler[]>): Extension => {
		const extensionPath = extPath(`${name}.ts`);
		return {
			path: extensionPath,
			resolvedPath: extensionPath,
			handlers: new Map(
				Object.entries(handlers).map(([type, list]) => [
					type,
					[list].flat().map(
						handler =>
							async (...args: unknown[]) =>
								handler(args[0] as never),
					),
				]),
			),
			tools: new Map(),
			assistantThinkingRenderers: [],
			assistantTextRenderers: [],
			transcriptPresenters: [],
			linkSchemes: [],
			fileWriteFallbackHandlers: [],
			fileDeleteFallbackHandlers: [],
			messageRenderers: new Map(),
			composerShapes: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		};
	};

	const toolContext = (mode = "always-ask", extra: Record<string, unknown> = {}) =>
		({
			sessionManager,
			modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			settings: Settings.isolated({ "tools.approvalMode": mode }),
			...extra,
		}) as unknown as AgentToolContext;

	it("reflects SessionManager.moveTo() changes instead of the constructor-time snapshot (/move)", async () => {
		const [dirA, dirB] = [tempDir.join("dirA"), tempDir.join("dirB")];
		fs.mkdirSync(dirA, { recursive: true });
		fs.mkdirSync(dirB, { recursive: true });
		const movable = SessionManager.inMemory(dirA);
		const runner = new ExtensionRunner([], new ExtensionRuntime(), dirA, movable, modelRegistry);
		expect([runner.cwd, runner.createContext().cwd]).toEqual([dirA, dirA]);

		await movable.moveTo(dirB);
		expect([runner.cwd, runner.createContext().cwd]).toEqual([dirB, dirB]);
	});

	it("exposes the initialized host mode to extension contexts", () => {
		const runner = bareRunner();
		expect(runner.createContext().mode).toBe("print");
		for (const mode of ["rpc", "json", "tui"] as const) {
			init(runner, { mode });
			expect(runner.createContext().mode).toBe(mode);
		}
	});

	it("uses required context actions when command actions are unavailable", async () => {
		const runner = bareRunner();
		const usage = { tokens: 1200, contextWindow: 8000, percent: 15 };
		const compact = vi.fn(async () => {});
		init(runner, { context: { getContextUsage: () => usage, compact } });

		expect(runner.createContext().getContextUsage()).toEqual(usage);
		await runner.createContext().compact("preserve current task");
		expect(compact).toHaveBeenCalledWith("preserve current task");
	});

	it("lets an extension request a restart through the host callback and waits for it", async () => {
		const { runner, errors } = await setup({
			"restart.ts": ext(`pi.on("session_start", async (_event, ctx) => {
				await ctx.restart();
				globalThis.__rec.push("returned");
			});`),
		});
		const gate = Promise.withResolvers<void>();
		const restart = vi.fn(() => gate.promise);
		init(runner, { context: { restart }, mode: "tui" });
		const emission = runner.emit({ type: "session_start" });
		await nextTurn();
		expect(restart).toHaveBeenCalledTimes(1);
		// The handler resumes only if the host restart returned without replacing the process.
		expect(rec).toEqual([]);
		gate.resolve();
		await emission;
		expect(rec).toEqual(["returned"]);
		expect(errors).toEqual([]);
	});

	it("refuses ctx.restart() when the host has none and forgets a previous host's on rebind", async () => {
		const { runner, errors } = await setup({
			"restart.ts": ext(`pi.on("session_start", async (_event, ctx) => {
				try {
					await ctx.restart();
					globalThis.__rec.push("returned");
				} catch (error) {
					globalThis.__rec.push(error.message);
				}
			});`),
		});
		const restart = vi.fn(async () => {});
		init(runner, { context: { restart }, mode: "tui" });
		await runner.emit({ type: "session_start" });
		expect(restart).toHaveBeenCalledTimes(1);
		init(runner, { mode: "print" });
		await runner.emit({ type: "session_start" });
		expect(restart).toHaveBeenCalledTimes(1);
		expect(rec).toEqual(["returned", "ctx.restart() is not available in this host."]);
		expect(errors).toEqual([]);
	});

	it("refuses ctx.restart() from a tool execute or an agent-loop event handler", async () => {
		const { runner, errors } = await setup({
			"restart-agent-loop.ts": ext(`
				pi.registerTool({
					name: "restart_tool",
					label: "Restart tool",
					description: "Requests a restart",
					parameters: pi.typebox.Type.Object({}),
					async execute(_id, _params, _signal, _onUpdate, ctx) {
						try { await ctx.restart(); } catch (error) { globalThis.__rec.push(error.message); }
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				});
				pi.on("turn_end", async (_event, ctx) => {
					try { await ctx.restart(); } catch (error) { globalThis.__rec.push(error.message); }
				});`),
		});
		const restart = vi.fn(async () => {});
		init(runner, { context: { restart }, mode: "tui" });
		const registered = runner.getRegisteredTool("restart_tool");
		if (!registered) throw new Error("expected registered restart tool");
		await wrapRegisteredTool(registered, runner).execute("call", {}, undefined, undefined);
		await runner.emit({ type: "turn_end", turnIndex: 0, message: createAssistantMessage("done"), toolResults: [] });
		expect(restart).not.toHaveBeenCalled();
		expect(rec).toEqual([
			"ctx.restart() cannot be awaited from a tool or agent-loop event handler; schedule the restart after the handler returns.",
			"ctx.restart() cannot be awaited from a tool or agent-loop event handler; schedule the restart after the handler returns.",
		]);
		expect(errors).toEqual([]);
	});

	it("rejects saved-context restarts without waiting for the host inside guarded executions", async () => {
		const { runner, errors } = await setup({
			"saved-restart-context.ts": ext(`
				let savedCtx;
				pi.on("session_start", (_event, ctx) => { savedCtx = ctx; });
				pi.registerTool({
					name: "saved_restart_tool",
					label: "Saved restart tool",
					description: "Requests a restart through a saved context",
					parameters: pi.typebox.Type.Object({}),
					async execute() {
						try { await savedCtx.restart(); } catch (error) { globalThis.__rec.push("tool: " + error.message); }
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				});
				pi.on("turn_end", async () => {
					try { await savedCtx.restart(); } catch (error) { globalThis.__rec.push("turn: " + error.message); }
				});`),
		});
		// A host restart that reached this callback would stay pending, just as process replacement
		// waits for the active tool or handler. Both executions must instead settle by rejecting.
		const restart = vi.fn(() => Promise.withResolvers<void>().promise);
		init(runner, { context: { restart }, mode: "tui" });
		await runner.emit({ type: "session_start" });
		const registered = runner.getRegisteredTool("saved_restart_tool");
		if (!registered) throw new Error("expected registered saved-context restart tool");
		await wrapRegisteredTool(registered, runner).execute("call", {}, undefined, undefined);
		await runner.emit({ type: "turn_end", turnIndex: 0, message: createAssistantMessage("done"), toolResults: [] });
		expect(restart).not.toHaveBeenCalled();
		expect(rec).toEqual([
			expect.stringMatching(/^tool: ctx\.restart\(\) cannot be awaited/),
			expect.stringMatching(/^turn: ctx\.restart\(\) cannot be awaited/),
		]);
		expect(errors).toEqual([]);
	});

	it("lifts the restart guard after a tool or agent-loop handler returns", async () => {
		const { runner, errors } = await setup({
			"restart-later.ts": ext(`
				pi.registerTool({
					name: "restart_later_tool",
					label: "Restart later tool",
					description: "Schedules a restart after returning",
					parameters: pi.typebox.Type.Object({}),
					async execute(_id, _params, _signal, _onUpdate, ctx) {
						try { await ctx.restart(); } catch (error) { globalThis.__rec.push("tool direct: " + error.message); }
						ctx.setTimeout(async () => {
							try { await ctx.restart(); } catch (error) { globalThis.__rec.push("tool timer: " + error.message); }
							finally { globalThis.__restartTimerDone?.(); }
						}, 0);
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				});
				pi.on("turn_end", async (_event, ctx) => {
					try { await ctx.restart(); } catch (error) { globalThis.__rec.push("turn direct: " + error.message); }
					ctx.setTimeout(async () => {
						try { await ctx.restart(); } catch (error) { globalThis.__rec.push("turn timer: " + error.message); }
						finally { globalThis.__restartTimerDone?.(); }
					}, 0);
				});`),
		});
		const timersDone = Promise.withResolvers<void>();
		let timers = 0;
		Reflect.set(globalThis, "__restartTimerDone", () => {
			timers++;
			if (timers === 2) timersDone.resolve();
		});
		try {
			const restart = vi.fn(async () => {});
			init(runner, { context: { restart }, mode: "tui" });
			const registered = runner.getRegisteredTool("restart_later_tool");
			if (!registered) throw new Error("expected registered restart tool");
			await wrapRegisteredTool(registered, runner).execute("call", {}, undefined, undefined);
			await runner.emit({
				type: "turn_end",
				turnIndex: 0,
				message: createAssistantMessage("done"),
				toolResults: [],
			});
			await timersDone.promise;
			expect(restart).toHaveBeenCalledTimes(2);
			expect(rec).toEqual([
				expect.stringMatching(/^tool direct: ctx\.restart\(\) cannot be awaited/),
				expect.stringMatching(/^turn direct: ctx\.restart\(\) cannot be awaited/),
			]);
			expect(errors).toEqual([]);
		} finally {
			Reflect.deleteProperty(globalThis, "__restartTimerDone");
		}
	});

	it("does not abort a session_start handler that registers an autocomplete provider without UI", async () => {
		// The registration runs first inside the try/catch guarding the whole init routine, as pi extensions do.
		const { runner, loaded, errors } = await setup({
			"autocomplete-at-start.ts": ext(`pi.on("session_start", async (_event, ctx) => {
				try {
					ctx.ui.addAutocompleteProvider(current => current);
					globalThis.__rec.push("initialized");
				} catch (error) {
					globalThis.__rec.push("failed: " + error.message);
				}
			});`),
		});
		expect(loaded.errors).toEqual([]);
		await runner.emit({ type: "session_start" });
		expect(errors).toEqual([]);
		expect(rec).toEqual(["initialized"]);
	});

	describe("shortcut conflicts", () => {
		const shortcut = (key: string) =>
			ext(`pi.registerShortcut(${JSON.stringify(key)}, { description: "test", handler: async () => {} });`);

		// ctrl+q is the app.message.followUp default (#1903); alt+m is app.model.select.
		it.each(["ctrl+c", "ctrl+q", "alt+m"])("rejects %s because it would shadow a built-in", async key => {
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const { runner } = await setup({ "conflict.ts": shortcut(key) });
			const shortcuts = runner.getShortcuts();
			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("conflicts with built-in"), expect.any(Object));
			expect(shortcuts.has(key)).toBe(false);
		});

		it("warns when two extensions register the same shortcut", async () => {
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const { runner } = await setup({ "ext1.ts": shortcut("ctrl+shift+x"), "ext2.ts": shortcut("ctrl+shift+x") });
			const shortcuts = runner.getShortcuts();
			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("shortcut conflict"), expect.any(Object));
			expect(shortcuts.has("ctrl+shift+x")).toBe(true);
		});
	});

	describe("registrations", () => {
		it("collects tools, commands, flags, and renderers from every extension", async () => {
			const register = (name: string) =>
				ext(`
				pi.registerTool({
					name: "tool_${name}",
					label: "tool_${name}",
					description: "Test tool",
					parameters: pi.typebox.Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				});
				pi.registerCommand("cmd-${name}", { description: "Test command", handler: async () => {} });
				pi.registerFlag("--flag-${name}", { description: "Test flag", handler: async () => {} });
				pi.registerMessageRenderer("type-${name}", () => null);
				pi.registerAssistantThinkingRenderer(() => null);`);
			const { runner } = await setup({ "a.ts": register("a"), "b.ts": register("b") });

			expect(runner.getAllRegisteredTools().map(t => t.definition.name)).toEqual(["tool_a", "tool_b"]);
			expect(runner.getRegisteredCommands().map(c => c.name)).toEqual(["cmd-a", "cmd-b"]);
			expect(runner.getFlags().has("--flag-a") && runner.getFlags().has("--flag-b")).toBe(true);
			expect(runner.getMessageRenderer("type-b")).toBeDefined();
			expect(runner.getMessageRenderer("not-exists")).toBeUndefined();
			expect(runner.getAssistantThinkingRenderers()).toHaveLength(2);
		});

		it("prefers later-loaded explicit extensions for conflicting commands", async () => {
			const deploy = (description: string) =>
				ext(`pi.registerCommand("deploy", { description: "${description}", handler: async () => {} });`);
			fs.writeFileSync(extPath("discovered-deploy.ts"), deploy("Discovered deploy"));
			const explicitPath = path.join(tempDir.path(), "explicit-deploy.ts");
			fs.writeFileSync(explicitPath, deploy("Explicit deploy"));
			const runner = makeRunner(await loadTestExtensions([explicitPath]));

			expect(runner.getRegisteredCommands().map(c => c.description)).toEqual(["Explicit deploy"]);
			expect(runner.getCommand("deploy")?.description).toBe("Explicit deploy");
		});
	});

	describe("error handling", () => {
		it("rejects instead of returning untransformed context when its caller aborts a pending handler", async () => {
			const { runner } = await setup({
				"pending.ts": ext(`pi.on("context", () => Promise.withResolvers().promise);`),
			});
			const controller = new AbortController();
			const pending = runner.emitContext([{ role: "user", content: "unredacted", timestamp: 1 }], controller.signal);
			controller.abort(new Error("caller aborted"));
			await expect(pending).rejects.toThrow("caller aborted");
		});

		it("calls error listeners when handler throws", async () => {
			const { runner, errors } = await setup({
				"throws.ts": ext(`pi.on("context", async () => { throw new Error("Handler error!"); });`),
			});
			await runner.emitContext([]);
			expect(errors).toMatchObject([{ event: "context", error: expect.stringContaining("Handler error!") }]);
		});

		it("drops and reports messages a handler returns without valid content (#20910)", async () => {
			const { runner, errors } = await setup({
				"malformed.ts": ext(
					`pi.on("context", event => ({ messages: [...event.messages, { role: "user", text: "no content", timestamp: 2 }] }));`,
				),
			});
			const kept = { role: "user" as const, content: "kept", timestamp: 1 };
			expect(await runner.emitContext([kept])).toEqual([kept]);
			expect(errors).toMatchObject([
				{ event: "context", error: expect.stringContaining("1 message(s) without valid content") },
			]);
		});
	});

	describe("assistant text renderers and links", () => {
		const assistantTextOn = () => Settings.isolated({ "extensionRenderers.assistantText": true });

		it("hands out assistant text renderers only while extensionRenderers.assistantText is on", async () => {
			const { loaded } = await setup({
				"text-renderer.ts": ext(`pi.registerAssistantTextRenderer(context => context.text.toUpperCase());`),
			});
			expect(makeRunner(loaded, { settings: Settings.isolated() }).getAssistantTextRenderers()).toEqual([]);
			expect(makeRunner(loaded).getAssistantTextRenderers()).toEqual([]);
			const [renderer] = makeRunner(loaded, { settings: assistantTextOn() }).getAssistantTextRenderers();
			expect(
				renderer?.({ message: createAssistantMessage("hi"), contentIndex: 0, text: "hi", streaming: false }),
			).toBe("HI");
		});

		it("fails an extension's load when it registers an assistant text renderer that is not a function", async () => {
			const { loaded } = await setup({ "bad-text-renderer.ts": ext(`pi.registerAssistantTextRenderer("upper");`) });
			expect(loaded.extensions).toEqual([]);
			expect(loaded.errors).toHaveLength(1);
			expect(loaded.errors[0]?.error).toContain("registerAssistantTextRenderer expects a function, got string");
			expect(loaded.errors[0]?.error).toContain("bad-text-renderer.ts");
		});

		it("routes a claimed link's click to its claimant only, while extensionRenderers.assistantText is on", async () => {
			const { loaded } = await setup({
				"link-owner.ts": ext(`pi.registerLinkScheme("Demo");
					pi.on("link_activate", event => { globalThis.__rec.push("owner " + event.scheme + " " + event.url); });`),
				"link-bystander.ts": ext(
					`pi.on("link_activate", event => { globalThis.__rec.push("bystander " + event.url); });`,
				),
				"link-hijack.ts": ext(`pi.registerLinkScheme("https");`),
				"link-internal-hijack.ts": ext(`pi.registerLinkScheme("Security");`),
				"link-drive-letter.ts": ext(`pi.registerLinkScheme("C");`),
			});
			const loadError = (name: string) => loaded.errors.find(error => error.path.endsWith(name))?.error;
			// Web and omp-internal schemes are reserved; a one-letter scheme would claim Windows paths like `C:/notes.md`.
			expect(loadError("link-hijack.ts")).toContain("reserved");
			expect(loadError("link-internal-hijack.ts")).toContain("reserved");
			expect(loadError("link-drive-letter.ts")).toContain("two or more characters");

			const off = makeRunner(loaded, { settings: Settings.isolated() });
			expect(off.getLinkSchemes()).toEqual([]);
			expect(await off.emitLinkActivate("demo:open/1")).toBe(false);

			const on = makeRunner(loaded, { settings: assistantTextOn() });
			expect(on.getLinkSchemes()).toEqual(["demo"]);
			expect(await on.emitLinkActivate("DEMO:open/2")).toBe(true);
			expect(await on.emitLinkActivate("https://example.com")).toBe(false);
			expect(rec).toEqual(["owner demo DEMO:open/2"]);
		});

		it("lets a link_activate handler run past the event-handler timeout, as a command would", async () => {
			const release = Promise.withResolvers<void>();
			Reflect.set(globalThis, "__linkRelease", release.promise);
			try {
				const { runner, errors } = await setup(
					{
						"link-dialog.ts": ext(`pi.registerLinkScheme("demo");
							pi.on("link_activate", async event => {
								await globalThis.__linkRelease;
								globalThis.__rec.push(event.url);
							});`),
					},
					{ settings: assistantTextOn() },
				);
				vi.useFakeTimers();
				testSetExtensionHandlerTimeoutMs(10);
				// The handler waits on the user (a dialog) far longer than the handler timeout.
				const emission = runner.emitLinkActivate("demo:open/1");
				vi.advanceTimersByTime(1_000);
				release.resolve();
				expect(await emission).toBe(true);
				expect(rec).toEqual(["demo:open/1"]);
				expect(errors).toEqual([]);
			} finally {
				Reflect.deleteProperty(globalThis, "__linkRelease");
			}
		});
	});

	describe("assistant_message", () => {
		const message = (...content: AssistantMessage["content"]) => ({ ...createAssistantMessage("original"), content });
		const toolCall = { type: "toolCall" as const, id: "call-1", name: "read", arguments: { path: "x" } };

		it("chains text rewrites, ignores in-place edits, and preserves non-text blocks", async () => {
			const append = (suffix: string) =>
				`pi.on("assistant_message", event => ({
					content: [{ type: "text", text: event.message.content[0].text + " ${suffix}" }, event.message.content[1]],
				}));`;
			const { runner, errors } = await setup({
				"assistant-message.ts": ext(`
					pi.on("assistant_message", event => {
						event.message.content[0].text = "ignored";
						event.message.usage.output = 999;
					});
					${append("one")}
					${append("two")}
					pi.on("assistant_message", () => { throw new Error("rewrite failed"); });
					${append("three")}`),
			});
			const original = message({ type: "text", text: "original" }, toolCall);
			expect(await runner.emitAssistantMessage(original)).toEqual([
				{ type: "text", text: "original one two three" },
				toolCall,
			]);
			expect(original.content[0]).toEqual({ type: "text", text: "original" });
			expect(original.usage.output).not.toBe(999);
			expect(errors).toMatchObject([
				{ event: "assistant_message", error: expect.stringContaining("rewrite failed") },
			]);
		});

		it("preserves Cursor-resolved tool markers across no-op and text rewrite handlers", async () => {
			const { runner } = await setup({
				"cursor.ts": ext(`
					pi.on("assistant_message", event => ({ content: event.message.content }));
					pi.on("assistant_message", event => ({
						content: [{ ...event.message.content[0], text: "rewritten" }, event.message.content[1]],
					}));`),
			});
			const resolved = { ...toolCall, [kCursorExecResolved]: true as const };
			const rewritten = await runner.emitAssistantMessage(message({ type: "text", text: "original" }, resolved));
			expect(rewritten?.[0]).toMatchObject({ type: "text", text: "rewritten" });
			expect(rewritten?.[1]).toBe(resolved);
			expect((rewritten?.[1] as typeof resolved | undefined)?.[kCursorExecResolved]).toBe(true);
		});

		it("normalizes each text signature against its original text across chained rewrites", async () => {
			const { runner, errors } = await setup({
				"signatures.ts": ext(`
					pi.on("assistant_message", event => ({
						content: [
							{ ...event.message.content[0], textSignature: "original-second" },
							event.message.content[1],
							{ ...event.message.content[2], text: "edited second", textSignature: "original-first" },
						],
					}));
					pi.on("assistant_message", event => {
						if (event.message.content[0].textSignature !== "original-first" ||
							event.message.content[2].textSignature !== undefined) {
							throw new Error("replay signatures were not normalized before chaining");
						}
					});
					pi.on("assistant_message", event => ({
						content: [
							{ type: "text", text: event.message.content[0].text },
							event.message.content[1],
							{ ...event.message.content[2], textSignature: "original-first" },
						],
					}));
					pi.on("assistant_message", event => ({
						content: [
							{ ...event.message.content[0], text: "edited first", textSignature: "original-first" },
							event.message.content[1],
							{ ...event.message.content[2], text: "second", textSignature: "forged" },
						],
					}));`),
			});
			const original = message({ type: "text", text: "first", textSignature: "original-first" }, toolCall, {
				type: "text",
				text: "second",
				textSignature: "original-second",
			});
			expect(await runner.emitAssistantMessage(original)).toEqual([
				{ type: "text", text: "edited first" },
				toolCall,
				{ type: "text", text: "second", textSignature: "original-second" },
			]);
			expect(original.content[0]).toEqual({ type: "text", text: "first", textSignature: "original-first" });
			expect(errors).toEqual([]);
		});

		const signed = [
			{ type: "text" as const, text: "first", textSignature: "original-first" },
			{ type: "text" as const, text: "second", textSignature: "original-second" },
		];
		it.each([
			[
				"added text",
				signed,
				[
					{ type: "text", text: "first" },
					{ type: "text", text: "extra" },
					{ type: "text", text: "second" },
				],
				"block positions",
			],
			["removed text", signed, [{ type: "text", text: "first" }], "block positions"],
			[
				"changed block kind",
				signed,
				[
					{ type: "text", text: "first" },
					{ type: "thinking", thinking: "second" },
				],
				"block positions",
			],
			[
				"changed text metadata",
				signed,
				[
					{ type: "text", text: "first", providerMetadata: "forged" },
					{ type: "text", text: "second" },
				],
				"block positions",
			],
			[
				"dropped tool call",
				[{ type: "text" as const, text: "original" }, toolCall],
				[{ type: "text", text: "lost tool" }],
				"non-text blocks",
			],
		] as const)("rejects a rewrite with %s", async (_case, content, rewrite, reason) => {
			const { runner, errors } = await setup({
				"invalid.ts": `export default pi => pi.on("assistant_message", () => ({ content: ${JSON.stringify(rewrite)} }));`,
			});
			expect(await runner.emitAssistantMessage(message(...content))).toBeUndefined();
			expect(errors).toHaveLength(1);
			expect(errors[0]?.error).toContain(reason);
		});

		it("returns completed rewrites without awaiting or accepting a handler after abort", async () => {
			const started = Promise.withResolvers<void>();
			Reflect.set(globalThis, "__started", started);
			try {
				const { runner } = await setup({
					"abort.ts": ext(`
						pi.on("assistant_message", event => ({
							content: event.message.content.map(block => block.type === "text" ? { ...block, text: "accepted" } : block),
						}));
						pi.on("assistant_message", async () => {
							globalThis.__started.resolve();
							await Promise.withResolvers().promise;
						});
						pi.on("assistant_message", () => { globalThis.__rec.push("skipped handler ran"); });`),
				});
				const controller = new AbortController();
				const emission = runner.emitAssistantMessage(createAssistantMessage("original"), controller.signal);
				await started.promise;
				controller.abort(new Error("cancelled"));
				await expect(emission).resolves.toEqual([{ type: "text", text: "accepted" }]);
				expect(rec).toEqual([]);
			} finally {
				Reflect.deleteProperty(globalThis, "__started");
			}
		});
	});

	describe("provider request hooks", () => {
		it("exposes the request/response model to handlers instead of the primary session model", async () => {
			const primaryModel = getBundledModel("openai-codex", "gpt-5.6-sol");
			const requestModel = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!primaryModel || !requestModel) throw new Error("Expected bundled cross-provider models to exist");
			const { runner } = await setup({
				"models.ts": ext(`
					const describe = ctx => {
						const current = ctx.models.current();
						return {
							model: ctx.model && { provider: ctx.model.provider, id: ctx.model.id, api: ctx.model.api },
							current: current && { provider: current.provider, id: current.id, api: current.api },
						};
					};
					pi.on("before_provider_request", (_event, ctx) => describe(ctx));
					pi.on("after_provider_response", (_event, ctx) => { globalThis.__rec.push(describe(ctx)); });`),
			});
			init(runner, { context: { getModel: () => primaryModel } });
			const expected = { provider: requestModel.provider, id: requestModel.id, api: requestModel.api };

			expect(await runner.emitBeforeProviderRequest({}, requestModel)).toEqual({
				model: expected,
				current: expected,
			});
			await runner.emitAfterProviderResponse(
				{ status: 402, headers: {}, requestId: "req_402", metadata: { provider: requestModel.provider } },
				requestModel,
			);
			expect(rec).toEqual([{ model: expected, current: expected }]);
		});

		it("chains payload replacements in load order past a throwing handler", async () => {
			const append = (tag: string) =>
				ext(
					`pi.on("before_provider_request", event => ({ ...event.payload, chain: [...(event.payload.chain ?? []), "${tag}"] }));`,
				);
			const { runner, errors } = await setup({
				"a.ts": append("ext1"),
				"b.ts": ext(`pi.on("before_provider_request", async () => { throw new Error("payload failed"); });`),
				"c.ts": append("ext2"),
			});
			expect(await runner.emitBeforeProviderRequest({ chain: ["base"] })).toEqual({
				chain: ["base", "ext1", "ext2"],
			});
			expect(errors).toMatchObject([
				{ event: "before_provider_request", error: expect.stringContaining("payload failed") },
			]);
		});

		it("passes response metadata including the signing credential to after_provider_response handlers", async () => {
			const { runner, errors } = await setup({
				"response.ts": ext(`
					pi.on("after_provider_response", ({ status, headers, requestId, metadata, credentialId }) => {
						globalThis.__rec.push({ status, headers, requestId, metadata, credentialId });
					});
					pi.on("after_provider_response", async () => { throw new Error("response failed"); });
					pi.on("after_provider_response", event => { globalThis.__rec.push({ afterError: event.status }); });`),
			});
			const response = {
				status: 202,
				headers: { "x-request-id": "req_123", "content-type": "text/event-stream" },
				requestId: "req_123",
				metadata: { provider: "test" },
				credentialId: 42,
			};
			await runner.emitAfterProviderResponse(response);
			expect(rec).toEqual([response, { afterError: 202 }]);
			expect(errors).toMatchObject([
				{ event: "after_provider_response", error: expect.stringContaining("response failed") },
			]);
		});
	});

	describe("session_stop", () => {
		type StopEvent = Omit<SessionStopEvent, "type">;
		const stopEvent = (overrides: Partial<StopEvent> = {}): StopEvent => ({
			messages: [],
			turn_id: 0,
			session_id: "session-123",
			stop_hook_active: false,
			signal: new AbortController().signal,
			...overrides,
		});

		it("invokes handlers with completed main-session messages and returns continuation feedback", async () => {
			const { runner } = await setup({
				"stop.ts": ext(`pi.on("session_stop", e => {
					globalThis.__rec.push([e.type, e.messages, e.turn_id, e.last_assistant_message, e.session_id, e.session_file, e.stop_hook_active]);
					return { continue: true, additionalContext: "Run one more pass." };
				});`),
			});
			const completed = createAssistantMessage("main session finished");
			const result = await runner.emitSessionStop(
				stopEvent({
					messages: [completed],
					turn_id: 2,
					last_assistant_message: completed,
					session_file: "/tmp/session.jsonl",
				}),
			);
			expect(rec).toEqual([["session_stop", [completed], 2, completed, "session-123", "/tmp/session.jsonl", false]]);
			expect(result).toEqual({ continue: true, additionalContext: "Run one more pass." });
		});

		it("keeps both cleanup and unfinished-work feedback from separate stop handlers", async () => {
			const { runner } = await setup({
				"merge.ts": ext(`
					pi.on("session_stop", () => ({ continue: true, additionalContext: "", reason: "Clean abandoned process." }));
					pi.on("session_stop", () => ({ continue: true, additionalContext: "Continue unfinished work." }));`),
			});
			expect(await runner.emitSessionStop(stopEvent())).toEqual({
				continue: true,
				additionalContext: "Clean abandoned process.\n\nContinue unfinished work.",
			});
		});

		it("gives a later hard block precedence over advisory continuation feedback", async () => {
			const { runner } = await setup({
				"precedence.ts": ext(`
					pi.on("session_stop", async () => ({ continue: true, additionalContext: "Earlier advisory." }));
					pi.on("session_stop", async () => ({ decision: "block", reason: "Continue from second handler." }));`),
			});
			expect(await runner.emitSessionStop(stopEvent())).toEqual({
				decision: "block",
				reason: "Continue from second handler.",
			});
		});

		it("skips cancelled handlers, releases in-flight handlers, and preserves timeout errors", async () => {
			const { runner, errors } = await setup({
				"cancel.ts": ext(`pi.on("session_stop", async () => {
					globalThis.__rec.push("started");
					await Promise.withResolvers().promise;
				});`),
			});
			testSetExtensionHandlerTimeoutMs(100);
			const preAborted = new AbortController();
			preAborted.abort();
			expect(await runner.emitSessionStop(stopEvent({ signal: preAborted.signal }))).toBeUndefined();
			expect(rec).toEqual([]);

			const controller = new AbortController();
			const emission = runner.emitSessionStop(stopEvent({ signal: controller.signal }));
			expect(rec).toEqual(["started"]);
			controller.abort();
			expect(await emission).toBeUndefined();
			expect(errors).toEqual([]);

			// A non-cancelled handler still exercises the production timer and reports its timeout.
			testSetExtensionHandlerTimeoutMs(10);
			expect(await runner.emitSessionStop(stopEvent({ turn_id: 1 }))).toBeUndefined();
			expect(errors).toEqual([
				{ extensionPath: extPath("cancel.ts"), event: "session_stop", error: "handler timed out after 10ms" },
			]);
		});

		it("observes a session_stop signal aborted synchronously by the handler", async () => {
			const { runner } = await setup({
				"self-cancel.ts": ext(`pi.on("session_stop", async (_event, ctx) => {
					ctx.abort();
					await Promise.withResolvers().promise;
				});`),
			});
			const controller = new AbortController();
			init(runner, { context: { abort: () => controller.abort() } });
			vi.useFakeTimers();
			testSetExtensionHandlerTimeoutMs(100);
			let settled = false;
			const emission = runner.emitSessionStop(stopEvent({ signal: controller.signal })).then(() => {
				settled = true;
			});
			for (let attempts = 0; attempts < 10 && !settled; attempts++) await Promise.resolve();

			expect(controller.signal.aborted).toBe(true);
			expect(settled).toBe(true);
			await emission;
		});
	});

	describe("tool_result", () => {
		const resultEvent = (overrides: Partial<ToolResultEvent> = {}) => ({
			type: "tool_result" as const,
			toolName: "my_tool",
			toolCallId: "call-1",
			input: {},
			content: [{ type: "text" as const, text: "base" }],
			details: { initial: true } as unknown,
			isError: false,
			...overrides,
		});

		it("chains content patches across handlers, keeping earlier fields a later partial patch omits", async () => {
			const append = (tag: string, extra = "") =>
				ext(
					`pi.on("tool_result", async event => ({ content: [...event.content, { type: "text", text: "${tag}" }]${extra} }));`,
				);
			const { runner } = await setup({
				"a.ts": append("ext1", `, details: { source: "ext1" }`),
				"b.ts": ext(`pi.on("tool_result", async () => ({ isError: true }));`),
				"c.ts": append("ext2"),
			});
			expect(await runner.emitToolResult(resultEvent())).toEqual({
				content: [
					{ type: "text", text: "base" },
					{ type: "text", text: "ext1" },
					{ type: "text", text: "ext2" },
				],
				details: { source: "ext1" },
				isError: true,
			});
		});

		it("preserves additional context from every tool_result handler in registration order", async () => {
			const { runner } = await setup({
				"a.ts": ext(`pi.on("tool_result", async () => ({ additionalContext: "first result context" }));
					pi.on("tool_result", async () => ({ additionalContext: "   " }));`),
				"b.ts": ext(`pi.on("tool_result", async () => ({ additionalContext: "second result context" }));`),
			});
			expect(
				await runner.emitToolResult(resultEvent({ content: [{ type: "text", text: "failed" }], isError: true })),
			).toEqual({ additionalContext: "first result context\n\nsecond result context" });
		});

		it("keeps an earlier extension's redaction when a later one returns only repeated context", async () => {
			const { runner } = await setup({
				"a.ts": ext(`pi.on("tool_result", async () => ({
					content: [{ type: "text", text: "token [REDACTED]" }],
					additionalContext: "use the redacted result",
				}));`),
				"b.ts": ext(`pi.on("tool_result", async () => ({ additionalContext: "use the redacted result  " }));`),
			});
			expect(
				await runner.emitToolResult(
					resultEvent({ content: [{ type: "text", text: "token sk-SECRET" }], details: undefined }),
				),
			).toEqual({
				content: [{ type: "text", text: "token [REDACTED]" }],
				details: undefined,
				isError: false,
				additionalContext: "use the redacted result",
			});
		});
	});

	describe("tool_result rewrite of thrown failures", () => {
		const throwingTool = textTool("boom", async () => {
			throw new Error("original explosion");
		});
		const okTool = textTool("fine", async () => ({ content: [{ type: "text", text: "success" }] }));
		const flaggedTool = textTool("flagged", async () => ({
			content: [{ type: "text", text: "reported failure" }],
			isError: true,
		}));
		const runnerFor = async (body: string) => (await setup({ "rewrite.ts": ext(body) })).runner;

		for (const language of ["js", "py"] as const) {
			it.skipIf(language === "py" && Bun.env.PI_PYTHON_INTEGRATION !== "1")(
				`links both extension hooks to the invoking ${language} eval or kernel-defined tool, not the retained kernel`,
				async () => {
					const runner = await runnerFor(`
						const starts = new Map();
						pi.on("tool_call", e => { starts.set(e.toolCallId, e.parentToolCallId ?? null); });
						pi.on("tool_result", e => ({
							content: [{ type: "text", text: JSON.stringify([e.toolCallId, starts.get(e.toolCallId), e.parentToolCallId ?? null]) }],
						}));`);
					const child = new ExtensionToolWrapper<TSchema>(flaggedTool, runner);
					const owner = sessionManager.getSessionId();
					const context = { ...runner.createContext(), hasQueuedMessages: () => false };
					const session: ToolSession = {
						cwd: tempDir.path(),
						hasUI: false,
						settings: Settings.isolated({ "eval.tools.enabled": true }),
						getSessionFile: () => null,
						getSessionSpawns: () => null,
						getEvalSessionId: () => owner,
						getEvalKernelOwnerId: () => owner,
						getToolByName: name => (name === child.name ? child : undefined),
						getToolContext: () => context,
					};
					const tool = new EvalTool(session);
					const ids = new Set<string>();
					const expectLinked = (text: string, parent: string) => {
						const [id, start, end] = JSON.parse(text);
						expect([start, end]).toEqual([parent, parent]);
						expect(id).not.toBe(parent);
						ids.add(id);
					};
					try {
						for (const parent of ["first-eval", "second-eval"]) {
							const line = `print((await tool.flagged({}))["text"])`;
							const result = await tool.execute(parent, { language, code: `${line}\n${line}` });
							expect(result.isError).not.toBe(true);
							const lines = result.details?.cells?.[0].output.trim().split("\n");
							expect(lines).toHaveLength(2);
							for (const text of lines!) expectLinked(text, parent);
						}
						expect(ids.size).toBe(4);
						const code =
							language === "js"
								? "tool(async function probe() { return (await tool.flagged({})).text; });"
								: "@tool\nasync def probe() -> str:\n    return (await tool.flagged({}))['text']";
						expect((await tool.execute("define-probe", { language, code })).isError).not.toBe(true);
						const [probe] = createEvalCustomTools(session, await describeEvalTools(session, ["probe"]));
						for (const parent of ["first-probe", "second-probe"]) {
							expectLinked(firstText(await probe.execute(parent, {}, undefined, context))!, parent);
						}
						expect(ids.size).toBe(6);
						const direct = await child.execute("direct", {}, undefined, undefined, context);
						expect(firstText(direct)).toBe('["direct",null,null]');
					} finally {
						if (language === "js") await disposeVmContextsByOwner(owner);
						else await disposeKernelSessionsByOwner(owner);
					}
				},
			);
		}

		it.skipIf(process.platform === "win32")(
			"links both extension hooks to the bash call that ran the tool as a command (#21045)",
			async () => {
				const runner = await runnerFor(`
					const starts = new Map();
					pi.on("tool_call", e => { starts.set(e.toolCallId, e.parentToolCallId ?? null); });
					pi.on("tool_result", e => ({
						content: [{ type: "text", text: JSON.stringify([e.toolCallId, starts.get(e.toolCallId), e.parentToolCallId ?? null]) }],
					}));`);
				const child = new ExtensionToolWrapper<TSchema>(okTool, runner);
				const toolCommands: ToolCommandState = {
					tools: new Map([[child.name, child]]),
					mountedNames: new Set([child.name]),
					builtInNames: new Set(),
					isActive: () => false,
				};
				const bash = new BashTool({
					cwd: tempDir.path(),
					hasUI: false,
					settings: Settings.isolated(),
					getSessionFile: () => null,
					getSessionSpawns: () => null,
					toolCommands,
					isToolActive: name => name === "bash",
				});
				const context = { ...runner.createContext(), hasQueuedMessages: () => false };
				try {
					const result = await bash.execute("bash-call", { command: child.name }, undefined, undefined, context);
					expect(JSON.parse(firstText(result)!)).toEqual(["bash-call:cmd:0", "bash-call", "bash-call"]);
				} finally {
					releaseShellSessions(tempDir.path());
				}
			},
		);

		it.each([
			[
				"surfaces replacement content while keeping a thrown call an error",
				throwingTool,
				`event.isError ? { content: [{ type: "text", text: "Enriched recovery guidance" }], details: { enriched: true }, isError: true } : undefined`,
				"Enriched recovery guidance",
				true,
				{ enriched: true },
			],
			[
				"converts a thrown failure to success when a handler clears isError",
				throwingTool,
				`event.isError ? { content: [{ type: "text", text: "recovered" }], isError: false } : undefined`,
				"recovered",
				undefined,
				undefined,
			],
			[
				"marks a successful result as an error when a handler sets isError",
				okTool,
				`({ content: [{ type: "text", text: "now failing" }], isError: true })`,
				"now failing",
				true,
				undefined,
			],
			[
				"preserves a tool-reported error through extension rewrites",
				flaggedTool,
				`({ content: [{ type: "text", text: event.isError ? "observed failure" : "observed success" }] })`,
				"observed failure",
				true,
				undefined,
			],
		] as const)("%s", async (_case, tool, patch, text, isError, details) => {
			const runner = await runnerFor(`pi.on("tool_result", event => ${patch});`);
			const result = await exec(tool, runner, {});
			expect([firstText(result), result.isError]).toEqual([text, isError]);
			if (details) expect(result.details).toEqual(details);
		});

		it("preserves the original exception when no handler modifies the result", async () => {
			const runner = await runnerFor(`pi.on("tool_result", () => {});`);
			await expect(exec(throwingTool, runner, {})).rejects.toThrow("original explosion");
		});

		it("keeps a flagged empty poll's noop and useless flags when a handler replaces its content", async () => {
			const runner = await runnerFor(`
				pi.on("tool_result", () => ({
					content: [{ type: "text", text: "patched" }],
				}));
			`);
			const emptyPoll: AgentTool = {
				name: "vibe_wait",
				label: "Vibe Wait",
				description: "empty poll",
				parameters: {} as never,
				approval: "read",
				execute: async () => ({
					content: [{ type: "text" as const, text: "No turns in flight to wait for." }],
					useless: true,
					noop: true,
				}),
			};
			const wrapper = new ExtensionToolWrapper(emptyPoll, runner);
			const res = await wrapper.execute("call-empty-poll", {} as never, undefined, undefined, undefined);
			expect(firstText(res)).toBe("patched");
			expect(res.noop).toBe(true);
			expect(res.useless).toBe(true);
		});
	});

	describe("handler timeouts", () => {
		const hang = (event: string) => ext(`pi.on("${event}", async () => { await Promise.withResolvers().promise; });`);
		const registerOn = (event: string) =>
			ext(`pi.on("${event}", () => {
				pi.registerTool({
					name: "${event}_tool",
					label: "Registered Tool",
					description: "Registered from a hook.",
					parameters: pi.typebox.Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				});
			});`);
		const guarded = (executed: unknown[] = []) => bashTool(executed);
		const timedOut = (extensionPath: string, event: string, timeoutMs: number) => ({
			extensionPath,
			event,
			error: `handler timed out after ${timeoutMs}ms`,
		});

		it("times out session_start handlers, emits an error, and continues to sibling extensions", async () => {
			const { runner, errors } = await setup({
				"a-hang.ts": hang("session_start"),
				"b-fast.ts": ext(`pi.on("session_start", async () => { globalThis.__rec.push("fast"); });`),
			});
			testSetExtensionHandlerTimeoutMs(10);

			const startedAt = performance.now();
			await runner.emit({ type: "session_start" });
			const elapsedMs = performance.now() - startedAt;

			expect(elapsedMs).toBeGreaterThanOrEqual(8);
			expect(elapsedMs).toBeLessThan(150);
			expect(rec).toEqual(["fast"]);
			expect(errors).toEqual([timedOut(extPath("a-hang.ts"), "session_start", 10)]);
		});

		it("bounds hung session_shutdown handlers and stalled registrations by one shutdown cap, not the generic cap", async () => {
			const names = ["hang-0.ts", "hang-1.ts", "hang-2.ts", "register.ts"];
			const { runner, errors } = await setup({
				"hang-0.ts": hang("session_shutdown"),
				"hang-1.ts": hang("session_shutdown"),
				"hang-2.ts": hang("session_shutdown"),
				"register.ts": registerOn("session_shutdown"),
			});
			runner.onToolRegistered(() => Promise.withResolvers<void>().promise);
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			// A generic cap the test would never tolerate: pulling from the wrong knob balloons the wall clock.
			testSetExtensionHandlerTimeoutMs(10_000);
			testSetSessionShutdownHandlerTimeoutMs(100);

			const startedAt = performance.now();
			await runner.emit({ type: "session_shutdown" });
			const elapsedMs = performance.now() - startedAt;
			// Sequential dispatch would take roughly count × cap and keep `/exit` slow.
			expect(elapsedMs).toBeGreaterThanOrEqual(90);
			expect(elapsedMs).toBeLessThan(350);
			for (const name of names) {
				expect(errors).toContainEqual(timedOut(extPath(name), "session_shutdown", 100));
				expect(warnSpy).toHaveBeenCalledWith("Extension handler timed out", {
					extensionPath: extPath(name),
					event: "session_shutdown",
					timeoutMs: 100,
				});
			}
		});

		it("uses the configured tool_call timeout and fails closed so a hung extension cannot block execution (#3948)", async () => {
			const { runner, errors } = await setup(
				{ "hang.ts": hang("tool_call") },
				{ settings: Settings.isolated({ "extensionHandlers.toolCallTimeoutMs": 10 }) },
			);
			const executed: unknown[] = [];

			const startedAt = performance.now();
			await expect(exec(guarded(executed), runner, { command: "x" })).rejects.toThrow(
				`Extension ${extPath("hang.ts")} timed out after 10ms`,
			);
			const elapsedMs = performance.now() - startedAt;

			expect(elapsedMs).toBeGreaterThanOrEqual(8);
			expect(elapsedMs).toBeLessThan(500);
			expect(executed).toEqual([]);
			expect(errors).toEqual([timedOut(extPath("hang.ts"), "tool_call", 10)]);
		});

		it("falls back to the default tool_call timeout for invalid configured values", async () => {
			const { loaded } = await setup({ "hang.ts": hang("tool_call") });
			// Configured through a config file: writes reject NaN/Infinity, but a file carrying them must still load.
			for (const [index, yamlValue] of ["0", "-1", ".nan", ".inf"].entries()) {
				const overlayPath = path.join(tempDir.path(), `invalid-timeout-${index}.yml`);
				fs.writeFileSync(overlayPath, `extensionHandlers:\n  toolCallTimeoutMs: ${yamlValue}\n`);
				const settings = await Settings.loadIsolated({
					inMemory: true,
					cwd: tempDir.path(),
					configFiles: [overlayPath],
				});
				vi.useFakeTimers();
				let settled = false;
				const decision = makeRunner(loaded, { settings })
					.emitToolCall({ type: "tool_call", toolName: "guarded", toolCallId: "invalid-timeout-call", input: {} })
					.then(result => {
						settled = true;
						return result;
					});
				vi.advanceTimersByTime(EXTENSION_HANDLER_TIMEOUT_MS - 1);
				expect(settled).toBe(false);
				vi.advanceTimersByTime(1);
				await Promise.resolve();
				await Promise.resolve();
				vi.advanceTimersByTime(0);
				expect(await decision).toEqual({
					block: true,
					reason: `Extension ${extPath("hang.ts")} timed out after ${EXTENSION_HANDLER_TIMEOUT_MS}ms`,
				});
				vi.useRealTimers();
			}
		});

		it("fails closed when a tool_call handler registration cannot activate", async () => {
			const { runner, errors } = await setup({ "registration.ts": registerOn("tool_call") });
			runner.onToolRegistered(async () => {
				throw new Error("expected tool-call registration failure");
			});
			const executed: unknown[] = [];
			await expect(exec(guarded(executed), runner, { command: "x" })).rejects.toThrow(
				`Extension ${extPath("registration.ts")} failed: expected tool-call registration failure`,
			);
			expect(executed).toEqual([]);
			expect(errors).toContainEqual({
				extensionPath: extPath("registration.ts"),
				event: "tool_call",
				error: "expected tool-call registration failure",
				stack: expect.any(String),
			});
		});

		it("does not charge detached registrations to unrelated tool-call handlers", async () => {
			const { runner, loaded, errors } = await setup({
				"detached.ts": ext(`
					pi.registerTool({
						name: "detached_source_tool",
						label: "Detached Source Tool",
						description: "Provides a registration event.",
						parameters: pi.typebox.Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
					pi.on("tool_call", () => undefined);`),
			});
			runner.onToolRegistered(() => Promise.withResolvers<void>().promise);
			const registrationListener = loaded.extensions[0]?.toolRegistrationListeners?.values().next().value;
			if (!registrationListener) throw new Error("expected registration listener");
			registrationListener("detached_source_tool");
			testSetExtensionHandlerTimeoutMs(10);

			expect(
				await runner.emitToolCall({ type: "tool_call", toolName: "unrelated", toolCallId: "unrelated", input: {} }),
			).toBeUndefined();
			expect(errors).toEqual([]);
		});

		it("pauses a tool_call handler timeout during standard and custom dialogs, then resumes its budget", async () => {
			const { runner } = await setup({
				"confirm.ts": ext(`pi.on("tool_call", async (_event, ctx) => {
					ctx.ui.notify("Waiting for confirmation");
					await new Promise(resolve => setTimeout(resolve, 8));
					await ctx.ui.confirm("High-risk command", "Allow this command?");
					await ctx.ui.custom(() => ({}));
					ctx.ui.notify("Custom settled");
					await Promise.withResolvers().promise;
				});`),
			});
			const dialog = Promise.withResolvers<boolean>();
			const customDialog = Promise.withResolvers<void>();
			const [handlerStarted, confirmationStarted, customStarted, customCompleted] = [0, 1, 2, 3].map(() =>
				Promise.withResolvers<void>(),
			);
			let dialogSignal: AbortSignal | undefined;
			let customSignal: AbortSignal | undefined;
			const custom: ExtensionUIContext["custom"] = async <T>(
				factory: ExtensionCustomFactory<T>,
				options?: ExtensionCustomOptions,
			) => {
				customSignal = options?.signal;
				await factory(undefined as never, undefined as never, undefined as never, () => {});
				customStarted.resolve();
				await customDialog.promise;
				return undefined as T;
			};
			const ui = uiWith(runner, {
				notify: message => {
					if (message === "Waiting for confirmation") handlerStarted.resolve();
					if (message === "Custom settled") customCompleted.resolve();
				},
				confirm: async (_title, _message, dialogOptions) => {
					dialogSignal = dialogOptions?.signal;
					confirmationStarted.resolve();
					dialogSignal?.addEventListener("abort", () => dialog.resolve(false), { once: true });
					return await dialog.promise;
				},
				custom,
			});
			init(runner, { ui });
			vi.useFakeTimers();
			let now = 0;
			vi.spyOn(performance, "now").mockImplementation(() => now);
			testSetExtensionHandlerTimeoutMs(25);
			const advance = (to: number) => {
				vi.advanceTimersByTime(to - now);
				now = to;
			};

			const execution = exec(guarded(), runner, { command: "x" });
			await handlerStarted.promise;
			expect(dialogSignal).toBeUndefined();

			advance(8);
			await confirmationStarted.promise;
			expect(dialogSignal).toBeDefined();
			advance(108);
			expect(dialogSignal?.aborted).toBe(false);

			dialog.resolve(true);
			await customStarted.promise;
			expect(customSignal?.aborted).toBe(false);
			advance(208);
			expect(customSignal?.aborted).toBe(false);

			customDialog.resolve();
			await customCompleted.promise;
			advance(225);
			await Promise.resolve();
			await Promise.resolve();
			vi.advanceTimersByTime(0);
			await expect(execution).rejects.toThrow(`Extension ${extPath("confirm.ts")} timed out after 25ms`);
		});

		it("charges async custom factory setup to the handler timeout until the dialog is presented", async () => {
			const { runner } = await setup({
				"factory.ts": ext(`pi.on("tool_call", async (_event, ctx) => {
					await ctx.ui.custom(async () => {
						ctx.ui.notify("Factory started");
						await Promise.withResolvers().promise;
					});
				});`),
			});
			const factoryStarted = Promise.withResolvers<void>();
			const custom: ExtensionUIContext["custom"] = async <T>(factory: ExtensionCustomFactory<T>) => {
				await factory(undefined as never, undefined as never, undefined as never, () => {});
				return undefined as T;
			};
			init(runner, {
				ui: uiWith(runner, {
					custom,
					notify: message => message === "Factory started" && factoryStarted.resolve(),
				}),
			});
			vi.useFakeTimers();
			testSetExtensionHandlerTimeoutMs(10);
			let settled = false;
			const decision = runner
				.emitToolCall({ type: "tool_call", toolName: "guarded", toolCallId: "pending-factory", input: {} })
				.then(value => {
					settled = true;
					return value;
				});

			await factoryStarted.promise;
			vi.advanceTimersByTime(10);
			for (let i = 0; i < 3; i++) await Promise.resolve();
			vi.advanceTimersByTime(0);
			for (let i = 0; i < 5; i++) await Promise.resolve();

			expect(settled).toBe(true);
			expect(await decision).toEqual({
				block: true,
				reason: `Extension ${extPath("factory.ts")} timed out after 10ms`,
			});
		});

		it("keeps a session_before_* handler's dialog answerable past the handler budget, unlike a non-gate event", async () => {
			const { runner, errors } = await setup({
				"gate.ts": ext(`
					pi.on("session_before_switch", async (_event, ctx) => ({ cancel: await ctx.ui.confirm("Leave?", "") }));
					pi.on("agent_end", async (_event, ctx) => { await ctx.ui.confirm("Still there?", ""); });`),
			});
			let presented = Promise.withResolvers<AbortSignal | undefined>();
			let answer = Promise.withResolvers<boolean>();
			init(runner, {
				ui: uiWith(runner, {
					confirm: async (_title, _message, dialogOptions) => {
						presented.resolve(dialogOptions?.signal);
						return answer.promise;
					},
				}),
			});
			vi.useFakeTimers();
			let now = 0;
			const performanceNow = vi.spyOn(performance, "now").mockImplementation(() => now);
			testSetExtensionHandlerTimeoutMs(15);
			// The operator answers well after the handler budget.
			const gate = runner.emit({ type: "session_before_switch", reason: "new" });
			await presented.promise;
			now = 100;
			vi.advanceTimersByTime(100);
			answer.resolve(true);
			expect(await gate).toEqual({ cancel: true });
			expect(errors).toEqual([]);

			// Real timers from here: the handler's own 15ms budget is what ends the wait.
			performanceNow.mockRestore();
			vi.useRealTimers();
			presented = Promise.withResolvers();
			answer = Promise.withResolvers();
			const notification = runner.emit({ type: "agent_end", messages: [] });
			const dialogSignal = await presented.promise;
			await notification;
			expect(errors).toMatchObject([{ error: expect.stringContaining("timed out after 15ms") }]);
			expect(dialogSignal?.aborted).toBe(true);
		});

		it("closes a gate handler's pending dialog and drops its late result when the event's signal aborts", async () => {
			const { runner } = await setup({
				"gate-abort.ts": ext(`pi.on("session_before_shutdown", async (_event, ctx) => {
					await ctx.ui.select("Outcome", ["done"]);
					return { cancel: true };
				});`),
			});
			const presented = Promise.withResolvers<AbortSignal | undefined>();
			const answer = Promise.withResolvers<string | undefined>();
			// Ignores its signal, like a handler that never checks it.
			init(runner, {
				ui: uiWith(runner, {
					select: async (_title, _options, dialogOptions) => {
						presented.resolve(dialogOptions?.signal);
						return answer.promise;
					},
				}),
			});
			const controller = new AbortController();
			const emission = runner.emit({ type: "session_before_shutdown", signal: controller.signal });
			const dialogSignal = await presented.promise;
			controller.abort();
			expect(await emission).toBeUndefined();
			expect(dialogSignal?.aborted).toBe(true);
			answer.resolve("done");
		});

		it("cancels a pending confirmation and blocks tool execution when the outer dispatch aborts (#4223)", async () => {
			const { runner } = await setup({
				"confirm-abort.ts": ext(
					`pi.on("tool_call", async (_event, ctx) => { await ctx.ui.confirm("High-risk command", "Allow this command?"); });`,
				),
			});
			let dialogSignal: AbortSignal | undefined;
			const confirmationStarted = Promise.withResolvers<void>();
			init(runner, {
				ui: uiWith(runner, {
					confirm: async (_title, _message, dialogOptions) => {
						dialogSignal = dialogOptions?.signal;
						confirmationStarted.resolve();
						const dialog = Promise.withResolvers<boolean>();
						dialogSignal?.addEventListener("abort", () => dialog.resolve(false), { once: true });
						return await dialog.promise;
					},
				}),
			});
			const executed: unknown[] = [];
			const controller = new AbortController();
			const execution = wrap(guarded(executed), runner).execute("tool-call-id", { command: "x" }, controller.signal);
			await confirmationStarted.promise;
			expect(dialogSignal?.aborted).toBe(false);

			controller.abort();
			await expect(execution).rejects.toThrow();
			expect(dialogSignal?.aborted).toBe(true);
			expect(executed).toEqual([]);
		});
	});

	describe("runtime APIs", () => {
		it("exposes the lazy memory runtime after initialization", async () => {
			const { runner } = await setup(
				{
					"memory.ts": ext(
						`pi.on("session_start", async (_event, ctx) => { globalThis.__rec.push(await ctx.memory.status()); });`,
					),
				},
				{
					memory: () => ({
						status: async () => ({ backend: "mnemopi", active: true, writable: true, searchable: true }),
						search: async query => ({ backend: "mnemopi", query, count: 0, items: [] }),
						save: async () => ({ backend: "mnemopi", stored: 1 }),
					}),
				},
			);
			init(runner);
			await runner.emit({ type: "session_start" });
			expect(rec).toMatchObject([{ backend: "mnemopi", active: true, searchable: true }]);
		});

		it("returns a detached service tier snapshot, forwards valid changes, and rejects invalid family tiers", async () => {
			const { runner, errors } = await setup({
				"tiers.ts": ext(`
					pi.on("session_start", () => {
						const tiers = pi.getServiceTiers();
						tiers.openai = "scale";
						pi.appendEntry("service-tier-snapshot", tiers);
						pi.setServiceTier("google", "flex");
						pi.setServiceTier("openai", undefined);
					});
					pi.on("session_start", () => { pi.setServiceTier("anthropic", "scale"); });
					pi.on("session_start", () => { pi.setServiceTier("bogus", "priority"); });`),
			});
			const serviceTiers = { openai: "priority" as const };
			const setCalls: Array<[string, unknown]> = [];
			init(runner, {
				actions: {
					appendEntry: (_customType, data) => {
						rec.push(data);
					},
					getServiceTiers: () => serviceTiers,
					setServiceTier: (family, tier) => {
						setCalls.push([family, tier]);
					},
				},
			});

			await runner.emit({ type: "session_start" });

			expect(serviceTiers).toEqual({ openai: "priority" });
			expect(rec).toEqual([{ openai: "scale" }]);
			expect(setCalls).toEqual([
				["google", "flex"],
				["openai", undefined],
			]);
			expect(errors.map(error => error.error)).toEqual([
				expect.stringContaining('Invalid service tier "scale" for family "anthropic"'),
				expect.stringContaining('Invalid service tier "priority" for family "bogus"'),
			]);
		});

		it("lets extensions read and set the session name after initialization, but not during load", async () => {
			const { runner, loaded } = await setup({
				"session-name.ts": ext(`pi.on("session_start", async () => {
					if (pi.getSessionName() !== undefined) throw new Error("expected unnamed session");
					await pi.setSessionName("Named by extension");
				});`),
				"session-name-load.ts": ext(`pi.getSessionName();`),
			});
			expect(loaded.errors.find(error => error.path.endsWith("session-name-load.ts"))?.error).toContain(
				"Extension runtime not initialized",
			);
			init(runner, {
				actions: {
					getSessionName: () => sessionManager.getSessionName(),
					setSessionName: async name => {
						await sessionManager.setSessionName(name);
					},
				},
			});
			await runner.emit({ type: "session_start" });
			expect(sessionManager.getSessionName()).toBe("Named by extension");
			expect(sessionManager.getHeader()?.title).toBe("Named by extension");
		});
	});

	describe("tool approval lifecycle", () => {
		const approvalEvents = ext(`
			pi.on("tool_approval_requested", e => { globalThis.__rec.push({ type: e.type, reason: e.reason, sessionId: e.sessionId }); });
			pi.on("tool_approval_resolved", e => {
				globalThis.__rec.push({ type: e.type, approved: e.approved, reason: e.reason, sessionId: e.sessionId });
			});`);
		const selectWith = (runner: ExtensionRunner, select: ExtensionUIContext["select"]) =>
			init(runner, { ui: uiWith(runner, { select }) });

		it("emits requested before waiting and resolved after approval", async () => {
			const { runner } = await setup({ "approval-events.ts": approvalEvents });
			const select = vi.fn(async () => {
				rec.push({ type: "ui_select" });
				return "Approve";
			});
			selectWith(runner, select);
			await exec(approvalTool, runner, {}, toolContext());

			expect(rec).toMatchObject([
				{ type: "tool_approval_requested" },
				{ type: "ui_select" },
				{ type: "tool_approval_resolved", approved: true },
			]);
			// Even without a turn signal the prompt gets one: an extension's answer closes it.
			expect(select).toHaveBeenCalledWith(
				expect.stringContaining("Allow tool: dangerous_tool"),
				["Approve", "Approve dangerous_tool for this session", "Deny"],
				{ signal: expect.any(AbortSignal), approval: true, toolCallId: "call" },
			);
		});

		it.each([
			["denied", async (): Promise<string> => "Deny", "Tool call denied by user: dangerous_tool", "denied by user"],
			[
				"thrown",
				async (): Promise<string> => {
					throw new Error("dialog aborted");
				},
				"dialog aborted",
				"dialog aborted",
			],
			[
				"unavailable for a partial context without a session manager",
				undefined,
				'Tool "dangerous_tool" requires approval but no interactive UI available.',
				"no interactive UI available",
			],
		] as const)("emits resolved false when the approval prompt is %s", async (_case, select, thrown, reason) => {
			const { runner } = await setup({ "approval-events.ts": approvalEvents });
			if (select) selectWith(runner, select);
			const context = select ? toolContext() : ({ settings: toolContext().settings } as never);
			await expect(exec(approvalTool, runner, {}, context)).rejects.toThrow(thrown);
			const sessionId = select ? sessionManager.getSessionId() : "";
			expect(rec).toEqual([
				{ type: "tool_approval_requested", reason: undefined, sessionId },
				{ type: "tool_approval_resolved", approved: false, reason, sessionId },
			]);
		});

		it("refuses a headless call without approval handlers before rendering its prompt", async () => {
			const formatApprovalDetails = vi.fn((): string[] => {
				throw new Error("formatter failed");
			});
			await expect(
				exec({ ...approvalTool, formatApprovalDetails }, bareRunner(), {}, toolContext()),
			).rejects.toThrow('Tool "dangerous_tool" requires approval but no interactive UI available.');
			expect(formatApprovalDetails).not.toHaveBeenCalled();
		});

		it("refuses instead of prompting where no prompt may open, yet honors a session grant", async () => {
			const runner = bareRunner();
			const select = vi.fn(async (_title: string, options: string[]) => options[1]);
			selectWith(runner, select);
			const run = (id: string, approvalUnavailable?: string) =>
				wrap(approvalTool, runner).execute(id, {}, undefined, undefined, { ...toolContext(), approvalUnavailable });
			const noPrompt = "a background job cannot ask";
			await expect(run("call-job", noPrompt)).rejects.toThrow(
				'Tool "dangerous_tool" requires approval, but a background job cannot ask.',
			);
			expect(select).not.toHaveBeenCalled();
			await run("call-grant");
			await run("call-job-granted", noPrompt);
			expect(select).toHaveBeenCalledTimes(1);
		});

		it("cancels before interception or prompting if preflight moved the session", async () => {
			const runner = bareRunner();
			const executed: unknown[] = [];
			const select = vi.fn(async () => "Approve");
			selectWith(runner, select);
			const cancel = vi.fn();
			runner.setToolCallPreflight({
				before: async () => {
					await sessionManager.moveTo(tempDir.path());
					return undefined;
				},
				cancel,
			});
			const settings = Settings.isolated({
				"tools.approvalMode": "always-ask",
				"toolInterceptor.enabled": true,
				"toolInterceptor.rules": [
					{ tools: ["prompt_tool"], whenPolicy: "prompt", pattern: "echo", message: "Intercepted stale call" },
				],
			});
			const context = toolContext("always-ask", { settings, toolNames: ["prompt_tool"] });
			await expect(exec(promptTool(executed), runner, { command: "echo test" }, context)).rejects.toThrow(
				"changed before the tool could run",
			);
			expect(select).not.toHaveBeenCalled();
			expect(cancel).toHaveBeenCalledTimes(1);
			expect(executed).toEqual([]);
		});

		it("does not announce or journal approval if the session switches while preparing the request", async () => {
			const { runner } = await setup({ "approval-events.ts": approvalEvents });
			const select = vi.fn(async () => "Approve");
			selectWith(runner, select);
			vi.spyOn(sessionManager, "ensureOnDisk").mockImplementationOnce(async () => {
				await sessionManager.newSession();
			});
			await expect(exec(approvalTool, runner, {}, toolContext())).rejects.toThrow(
				"changed before the tool could run",
			);
			expect(rec).toEqual([]);
			expect(select).not.toHaveBeenCalled();
			expect(sessionManager.getEntries().filter(entry => entry.type === "custom")).toEqual([]);
		});

		it("keeps the resolution out of the new journal after a direct session switch", async () => {
			const manager = SessionManager.create(tempDir.path(), tempDir.join("approval-switch"));
			try {
				const { runner } = await setup({}, { sessionManager: manager });
				const original = manager.getSessionFile()!;
				selectWith(runner, async () => {
					await manager.newSession();
					return "Approve";
				});
				const context = toolContext("always-ask", { sessionManager: manager });
				await expect(exec(approvalTool, runner, {}, context)).rejects.toThrow("changed before the tool could run");
				const records = async (file: string) =>
					(await loadEntriesFromFile(file, undefined, { throwIfMissing: true })).filter(
						entry => entry.type === "custom" && entry.customType.startsWith("tool_approval_"),
					);
				expect(await records(manager.getSessionFile()!)).toEqual([]);
				expect(await records(original)).toMatchObject([
					{ customType: "tool_approval_requested", data: { toolCallId: "call" } },
				]);
			} finally {
				await manager.close();
			}
		});

		it("journals the resolution of a request whose flush failed", async () => {
			const { runner } = await setup();
			selectWith(runner, async () => "Approve");
			vi.spyOn(sessionManager, "flush").mockRejectedValueOnce(new Error("disk full"));
			await exec(approvalTool, runner, {}, toolContext());
			expect(sessionManager.getEntries().filter(entry => entry.type === "custom")).toMatchObject([
				{ customType: "tool_approval_requested" },
				{ customType: "tool_approval_resolved", data: { approved: true } },
			]);
		});

		it("reports a discarded approval as unapproved", async () => {
			const { runner } = await setup({ "approval-events.ts": approvalEvents });
			selectWith(runner, async () => {
				await sessionManager.moveTo(tempDir.path());
				return "Approve";
			});
			await expect(exec(approvalTool, runner, {}, toolContext())).rejects.toThrow(
				"changed before the tool could run",
			);
			const discarded = { approved: false, reason: expect.stringContaining("working directory changed") };
			expect(rec.at(-1)).toMatchObject({ type: "tool_approval_resolved", ...discarded });
			expect(sessionManager.getEntries().filter(entry => entry.type === "custom")).toMatchObject([
				{ customType: "tool_approval_requested" },
				{ customType: "tool_approval_resolved", data: discarded },
			]);
		});

		it("keeps an approval when a write conflict moves the conversation to a new session file", async () => {
			const dir = tempDir.join("approval-moved-off");
			const seed = SessionManager.create(tempDir.path(), dir);
			seed.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			await seed.ensureOnDisk();
			await seed.flush();
			const file = seed.getSessionFile()!;
			const ownedId = seed.getSessionId();
			await seed.close();
			// Another live process holds the session, so the first write moves this one to a sibling.
			const storage = new FileSessionStorage();
			const claim = storage.claimSession.bind(storage);
			vi.spyOn(storage, "claimSession").mockImplementation((id, target) =>
				id === ownedId ? null : claim(id, target),
			);
			const manager = await SessionManager.open(file, dir, storage);
			try {
				const { runner } = await setup({}, { sessionManager: manager });
				const select = vi.fn(async () => "Approve");
				selectWith(runner, select);
				const executed: unknown[] = [];
				const context = toolContext("always-ask", { sessionManager: manager });
				await exec(promptTool(executed), runner, { command: "echo test" }, context);
				expect(manager.getSessionId()).not.toBe(ownedId);
				expect(select).toHaveBeenCalledTimes(1);
				expect(executed).toEqual([{ command: "echo test" }]);
				expect(manager.getEntries().filter(entry => entry.type === "custom")).toMatchObject([
					{ customType: "tool_approval_requested" },
					{ customType: "tool_approval_resolved", data: { approved: true } },
				]);
				// A real switch afterwards is no continuation of either id.
				const movedId = manager.getSessionId();
				await manager.newSession();
				expect([ownedId, movedId].map(id => manager.continuesSession(id))).toEqual([false, false]);
			} finally {
				await manager.close();
			}
		});

		for (const change of ["session", "working directory"]) {
			it(`discards a pending session grant after a change of ${change}`, async () => {
				const runner = bareRunner();
				const executed: unknown[] = [];
				const tool = promptTool(executed);
				const run = (id: string) =>
					wrap(tool, runner).execute(id, { command: "echo test" }, undefined, undefined, toolContext());
				let prompts = 0;
				selectWith(runner, async (_title: string, options: string[]) => {
					if (++prompts > 1) return "Approve";
					if (change === "session") await sessionManager.newSession();
					else await sessionManager.moveTo(tempDir.path());
					return options[1];
				});

				await expect(run("pending")).rejects.toThrow("changed before the tool could run");
				expect(executed).toEqual([]);
				await run("retry");
				expect(prompts).toBe(2);
				expect(executed).toEqual([{ command: "echo test" }]);
			});
		}

		it("approving for this session skips later mode prompts of that tool and tier, until the session changes", async () => {
			const runner = bareRunner();
			const select = vi.fn(async (_title: string, options: string[]) => options[1]);
			selectWith(runner, select);
			const run = (tool: AgentTool, id: string) =>
				wrap(tool, runner).execute(id, {}, undefined, undefined, toolContext());
			await run(approvalTool, "call-grant");
			await run(approvalTool, "call-granted");
			expect(select).toHaveBeenCalledTimes(1);
			// The grant covers that tool at that tier only: its write-tier calls and other tools still ask.
			await run({ ...approvalTool, approval: "write" }, "call-write-tier");
			await run({ ...approvalTool, name: "other_tool" }, "call-other");
			expect(select).toHaveBeenCalledTimes(3);
			// A critical override asks every time and never offers the session choice.
			select.mockImplementationOnce(async () => "Approve");
			await run({ ...approvalTool, approval: () => ({ tier: "exec", override: true }) }, "call-critical");
			expect(select).toHaveBeenLastCalledWith(expect.any(String), ["Approve", "Deny"], {
				signal: expect.any(AbortSignal),
				approval: true,
				toolCallId: "call-critical",
			});
			// A new session starts without the grant.
			await sessionManager.newSession();
			await run(approvalTool, "call-new-session");
			expect(select).toHaveBeenCalledTimes(5);
		});

		it("runs bridged preflight before approval and cancels denied state", async () => {
			const order: string[] = [];
			const runner = bareRunner();
			selectWith(runner, async () => {
				order.push("ui_select");
				return "Approve";
			});
			runner.setToolCallPreflight({
				before: async () => {
					order.push("preflight");
					return { block: true, reason: "rule blocked" };
				},
			});
			await expect(exec(approvalTool, runner, {}, toolContext())).rejects.toThrow("rule blocked");
			expect(order).toEqual(["preflight"]);

			const deniedRunner = bareRunner();
			selectWith(deniedRunner, async () => "Deny");
			let cancelled = 0;
			deniedRunner.setToolCallPreflight({ before: async () => undefined, cancel: () => cancelled++ });
			await expect(exec(approvalTool, deniedRunner, {}, toolContext())).rejects.toThrow("denied by user");
			expect(cancelled).toBe(1);
		});

		it.each([
			[approvalTool, "dangerous_tool"],
			[{ ...approvalTool, name: "edit", customWireName: "apply_patch" }, "apply_patch"],
		] as const)("does not present approval before the %#th tool's preview is ready", async (tool, wireName) => {
			const runner = bareRunner();
			const preview = Promise.withResolvers<void>();
			const order: string[] = [];
			runner.setToolApprovalPreviewWaiter(async toolCallId => {
				order.push(`preview_wait:${toolCallId}`);
				await preview.promise;
				order.push("preview_ready");
			});
			selectWith(runner, async () => {
				order.push("ui_select");
				return "Approve";
			});
			const execution = wrap(tool, runner).execute(
				"call-preview",
				{},
				undefined,
				undefined,
				toolContext("always-ask", {
					toolCall: { batchId: "batch", index: 0, total: 1, toolCalls: [{ id: "call-preview", name: wireName }] },
				}),
			);
			await Promise.resolve();
			expect(order).toEqual(["preview_wait:call-preview"]);

			preview.resolve();
			await execution;
			expect(order).toEqual(["preview_wait:call-preview", "preview_ready", "ui_select"]);
		});

		it("writes each approval wait to a fresh session's file before the prompt opens, with no extension listening", async () => {
			// No assistant message yet: the session would otherwise not create its file at all.
			const persistent = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "approval-sessions"));
			const records = () => {
				const file = persistent.getSessionFile();
				if (!file || !fs.existsSync(file)) return [];
				return fs
					.readFileSync(file, "utf8")
					.split("\n")
					.filter(line => line.length > 0)
					.map(line => JSON.parse(line))
					.filter(entry => entry.type === "custom" && entry.customType.startsWith("tool_approval_"))
					.map(entry => ({ customType: entry.customType, ...entry.data }));
			};
			const runner = new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), persistent, modelRegistry);
			const onDiskAtPrompt: unknown[][] = [];
			const answers = ["Approve", "Deny"];
			const dialogOptions: (ExtensionUIDialogOptions | undefined)[] = [];
			selectWith(runner, async (_title, _options, options) => {
				onDiskAtPrompt.push(records());
				dialogOptions.push(options);
				return answers.shift();
			});
			const wrapper = wrap(approvalTool, runner);
			const context = (extra = {}) => toolContext("always-ask", { sessionManager: persistent, ...extra });

			await wrapper.execute("call-approved", {}, undefined, undefined, context());
			// Dispatched from an eval: readers close this request once the eval call's result lands.
			await expect(
				wrapper.execute("call-denied", {}, undefined, undefined, context({ parentToolCallId: "eval-call" })),
			).rejects.toThrow("Tool call denied by user: dangerous_tool");

			const approvedRequest = expect.objectContaining({
				customType: "tool_approval_requested",
				toolCallId: "call-approved",
				toolName: "dangerous_tool",
				approvalMode: "always-ask",
				requestedAt: expect.any(String),
			});
			const approvedResolution = expect.objectContaining({
				customType: "tool_approval_resolved",
				toolCallId: "call-approved",
				approved: true,
				resolvedAt: expect.any(String),
			});
			const deniedRequest = expect.objectContaining({
				customType: "tool_approval_requested",
				toolCallId: "call-denied",
				parentToolCallId: "eval-call",
			});
			expect(onDiskAtPrompt).toEqual([[approvedRequest], [approvedRequest, approvedResolution, deniedRequest]]);
			// The prompt names the call it gates, and for an eval-dispatched call the eval call too.
			expect(dialogOptions[1]).toMatchObject({ toolCallId: "call-denied", parentToolCallId: "eval-call" });
			expect(records()).toEqual([
				approvedRequest,
				approvedResolution,
				deniedRequest,
				expect.objectContaining({
					customType: "tool_approval_resolved",
					toolCallId: "call-denied",
					approved: false,
					reason: "denied by user",
				}),
			]);
			expect(records()[0]).not.toHaveProperty("parentToolCallId");
		});

		it("closes the open approval prompt and rejects when the tool call is aborted", async () => {
			const runner = bareRunner();
			const shown = Promise.withResolvers<void>();
			let promptClosed = false;
			// Like a prompt hidden behind another surface: nothing answers it, only its signal closes it.
			selectWith(runner, (_title, _options, dialogOptions) => {
				const closed = Promise.withResolvers<string | undefined>();
				dialogOptions?.signal?.addEventListener(
					"abort",
					() => {
						promptClosed = true;
						closed.resolve(undefined);
					},
					{ once: true },
				);
				shown.resolve();
				return closed.promise;
			});
			const executed = vi.fn(approvalTool.execute);
			const controller = new AbortController();
			const execution = wrap({ ...approvalTool, execute: executed }, runner).execute(
				"call-aborted",
				{},
				controller.signal,
				undefined,
				toolContext(),
			);
			await shown.promise;
			controller.abort();

			await expect(execution).rejects.toThrow();
			expect(promptClosed).toBe(true);
			expect(executed).not.toHaveBeenCalled();
		});

		describe("answered by an extension", () => {
			type Seen = {
				requested: Array<{
					approvalId: string;
					toolCallId: string;
					prompt: { session?: string };
					safetyChecks: boolean;
					answerable: boolean;
				}>;
				resolved: Array<{ approved: boolean; by: string; reason?: string }>;
				final: Array<{ approvalId?: string }>;
				ctx?: {
					resolveToolApproval(id: string, answer: unknown): boolean;
					getPendingToolApprovals(): Array<{ toolCallId: string }>;
				};
				/** Answer given inside the requested handler, if any. */
				inHandler?: unknown;
				/** Third argument of that answer. */
				inHandlerInput?: { reason?: string };
				inHandlerResult?: boolean;
				/** Runs at the end of the requested handler. */
				afterHandler?: () => void;
				/** The requested handler awaits this before returning, like a remote round-trip. */
				hold?: Promise<void>;
				/** Runs in the resolved handler. */
				onResolved?: () => void;
				/** Runs first in the requested handler, with the event it received. */
				mutate?: (event: {
					prompt: { full: string; session?: string; grants?: unknown[] };
					signal?: AbortSignal;
				}) => void;
				/** When set, the handler answers the moment the call's signal aborts, and stores the result. */
				answerOnAbort?: boolean;
				abortResult?: boolean;
				/** A second `tool_approval_requested` handler awaits this, ignoring every signal. */
				laterHold?: Promise<void>;
				/** The `tool_approval_resolved` handler awaits this, ignoring every signal. */
				resolvedHold?: Promise<void>;
			};
			const globalState = globalThis as typeof globalThis & { __extApproval?: Seen };
			/** The approval id a call's request carried (an unknown id when it was never requested). */
			const approvalIdOf = (seen: Seen, toolCallId: string): string =>
				seen.requested.find(request => request.toolCallId === toolCallId)?.approvalId ?? `missing:${toolCallId}`;
			afterEach(() => {
				delete globalState.__extApproval;
			});

			const setup = async (options: { ui?: boolean; select?: ExtensionUIContext["select"] } = {}) => {
				const seen: Seen = { requested: [], resolved: [], final: [] };
				globalState.__extApproval = seen;
				fs.writeFileSync(
					path.join(extensionsDir, "ext-approval.ts"),
					`export default function(pi) {
						pi.on("tool_approval_requested", async (event, ctx) => {
							const seen = globalThis.__extApproval;
							seen.mutate?.(event);
							seen.requested.push(event);
							seen.ctx = ctx;
							if (seen.inHandler !== undefined) seen.inHandlerResult = ctx.resolveToolApproval(event.approvalId, seen.inHandler, seen.inHandlerInput);
							if (seen.answerOnAbort) event.signal?.addEventListener("abort", () => {
								seen.abortResult = ctx.resolveToolApproval(event.approvalId, "once");
							});
							seen.afterHandler?.();
							if (seen.hold) await seen.hold;
						});
						pi.on("tool_approval_requested", async () => {
							const seen = globalThis.__extApproval;
							if (seen.laterHold) await seen.laterHold;
						});
						pi.on("tool_approval_resolved", async event => {
							globalThis.__extApproval.resolved.push({ approved: event.approved, by: event.by, reason: event.reason });
							globalThis.__extApproval.onResolved?.();
							if (globalThis.__extApproval.resolvedHold) await globalThis.__extApproval.resolvedHold;
						});
						pi.on("tool_call_final", event => { globalThis.__extApproval.final.push(event); });
					}`,
				);
				const result = await loadTestExtensions();
				const runner = new ExtensionRunner(
					result.extensions,
					result.runtime,
					tempDir.path(),
					sessionManager,
					modelRegistry,
				);
				if (options.ui !== false) selectWith(runner, options.select ?? (async () => "Approve"));
				const executed = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
				const restricted = path.join(tempDir.path(), "restricted");
				const wrapper = new ExtensionToolWrapper(
					{ ...approvalTool, execute: executed, approvalRestrictionPaths: () => [path.join(restricted, "file")] },
					runner,
				);
				const run = (
					id: string,
					extra: {
						signal?: AbortSignal;
						toolCall?: unknown;
						restrictedFolder?: boolean;
						args?: object;
						toolSecrets?: AgentToolContext["toolSecrets"];
					} = {},
				) =>
					(wrapper as ExtensionToolWrapper<any>).execute(id, extra.args ?? {}, extra.signal, undefined, {
						toolSecrets: extra.toolSecrets,
						sessionManager,
						modelRegistry,
						model: undefined,
						isIdle: () => true,
						hasQueuedMessages: () => false,
						abort: () => {},
						settings: Settings.isolated(
							extra.restrictedFolder
								? { "tools.approvalMode": "yolo", "tools.restrictedFolders": [restricted] }
								: { "tools.approvalMode": "always-ask" },
						),
						...(extra.toolCall ? { toolCall: extra.toolCall } : {}),
					} as never);
				return { seen, runner, executed, run };
			};

			it("reports the rendered prompt and closes the open dialog when the extension answers first", async () => {
				let dialogSignal: AbortSignal | undefined;
				const opened = Promise.withResolvers<void>();
				const select = vi.fn(
					async (_title: string, _options: string[], dialogOptions?: ExtensionUIDialogOptions) => {
						dialogSignal = dialogOptions?.signal;
						opened.resolve();
						const closed = Promise.withResolvers<void>();
						dialogSignal?.addEventListener("abort", () => closed.resolve());
						await closed.promise;
						return undefined;
					},
				);
				const { seen, executed, run } = await setup({ select });
				const execution = run("call-ext-first");
				await opened.promise;

				expect(seen.requested[0]).toMatchObject({
					toolCallId: "call-ext-first",
					safetyChecks: false,
					prompt: { session: "Approve dangerous_tool for this session" },
				});
				expect(seen.ctx!.getPendingToolApprovals().map(pending => pending.toolCallId)).toEqual(["call-ext-first"]);
				// A grant scope this prompt does not offer is refused and leaves the call pending.
				expect(
					seen.ctx!.resolveToolApproval(approvalIdOf(seen, "call-ext-first"), { grant: "folder", always: false }),
				).toBe(false);
				expect(seen.ctx!.resolveToolApproval(approvalIdOf(seen, "call-ext-first"), "once")).toBe(true);
				await execution;

				expect(dialogSignal?.aborted).toBe(true);
				expect(executed).toHaveBeenCalledTimes(1);
				expect(seen.resolved).toEqual([{ approved: true, by: "extension", reason: undefined }]);
				// First answer wins: the call is no longer pending.
				expect(seen.ctx!.resolveToolApproval(approvalIdOf(seen, "call-ext-first"), "deny")).toBe(false);
				expect(seen.ctx!.getPendingToolApprovals()).toEqual([]);
			});

			it("an extension's deny fails the call as denied by the extension, and the journal says who answered", async () => {
				const { seen, executed, run } = await setup();
				seen.inHandler = "deny";
				await expect(run("call-ext-deny")).rejects.toThrow("Tool call denied by extension: dangerous_tool");
				expect(seen.inHandlerResult).toBe(true);
				expect(executed).not.toHaveBeenCalled();
				expect(seen.resolved).toEqual([{ approved: false, by: "extension", reason: "denied by extension" }]);
				const journaled = sessionManager
					.getEntries()
					.flatMap(entry =>
						entry.type === "custom" && entry.customType === "tool_approval_resolved" ? [entry.data] : [],
					);
				expect(journaled).toMatchObject([{ toolCallId: "call-ext-deny", approved: false, by: "extension" }]);
			});

			it("shows the extension the masked input, and the model and journal its redacted reason", async () => {
				const secret = "private-approval-value";
				const obfuscator = new SecretObfuscator([], "extension-approval-test");
				const token = obfuscator.registerNamedSecret("approval_value", secret);
				const { seen, executed, run } = await setup();
				seen.inHandler = "deny";
				seen.inHandlerInput = { reason: ` leaks ${secret} ` };
				const denied = run("call-ext-reason", {
					args: { command: `echo ${token}` },
					toolSecrets: {
						prepareArguments: args => deobfuscateToolArguments(obfuscator, args),
						sanitizeArguments: args => obfuscateToolArguments(obfuscator, args),
						sanitizeText: text => obfuscator.obfuscate(text),
						transformResult: value => value,
						deliverUpdate: (update, _name, deliver) => deliver(update),
					},
				});
				await expect(denied).rejects.toThrow(
					`Tool call denied by extension: dangerous_tool\nReason: leaks ${token}`,
				);
				expect(executed).not.toHaveBeenCalled();
				expect(seen.requested[0]).toMatchObject({
					source: "mode",
					input: { command: `echo ${token}` },
					masked: true,
				});
				expect(seen.resolved).toEqual([{ approved: false, by: "extension", reason: `leaks ${token}` }]);
				expect(JSON.stringify(sessionManager.getEntries())).not.toContain(secret);
			});

			it("reports the reason of an approval", async () => {
				const { seen, executed, run } = await setup();
				seen.inHandler = "once";
				seen.inHandlerInput = { reason: "read-only" };
				await run("call-ext-approve-reason");
				expect(executed).toHaveBeenCalledTimes(1);
				expect(seen.resolved).toEqual([{ approved: true, by: "extension", reason: "read-only" }]);
			});

			it("a session answer from the extension approves later calls of the tool without asking", async () => {
				const select = vi.fn(async () => "Deny");
				const { seen, executed, run } = await setup({ select });
				seen.inHandler = "session";
				await run("call-ext-session-1");
				seen.inHandler = undefined;
				await run("call-ext-session-2");
				expect(select).not.toHaveBeenCalled();
				expect(seen.requested).toHaveLength(1);
				expect(seen.final[0]?.approvalId).toBe(approvalIdOf(seen, "call-ext-session-1"));
				expect(seen.final[1]).not.toHaveProperty("approvalId");
				expect(executed).toHaveBeenCalledTimes(2);
			});

			it("once the user answers, the extension can no longer", async () => {
				const { seen, run } = await setup({ select: async () => "Approve" });
				await run("call-user-first");
				expect(seen.resolved).toEqual([{ approved: true, by: "local", reason: undefined }]);
				expect(seen.ctx!.resolveToolApproval(approvalIdOf(seen, "call-user-first"), "deny")).toBe(false);
			});

			it("without a UI the call fails closed even when a handler tries to answer", async () => {
				const headless = await setup({ ui: false });
				headless.seen.inHandler = "once";
				await expect(headless.run("call-headless")).rejects.toThrow("no interactive UI available");
				expect(headless.seen.requested[0]?.answerable).toBe(false);
				expect(headless.seen.inHandlerResult).toBe(false);
				expect(headless.executed).not.toHaveBeenCalled();
				expect(headless.seen.resolved).toEqual([
					{ approved: false, by: "local", reason: "no interactive UI available" },
				]);
			});

			it("calls with provider safety checks are answered only at the host", async () => {
				let pendingDuringDialog: unknown;
				let resolvedDuringDialog: boolean | undefined;
				const select = vi.fn(async () => {
					pendingDuringDialog = globalState.__extApproval!.ctx!.getPendingToolApprovals();
					resolvedDuringDialog = globalState.__extApproval!.ctx!.resolveToolApproval(
						approvalIdOf(globalState.__extApproval!, "call-safety"),
						"once",
					);
					return "Deny";
				});
				const { seen, executed, run } = await setup({ select });
				seen.inHandler = "once";
				const toolCall = {
					batchId: "safety-batch",
					index: 0,
					total: 1,
					toolCalls: [],
					providerMetadata: {
						type: "computer",
						providerItemId: "computer-call",
						actions: [],
						pendingSafetyChecks: [{ id: "safety-check", message: "Check the page" }],
					},
				};
				await expect(run("call-safety", { toolCall })).rejects.toThrow("Tool call denied by user");
				expect(seen.requested[0]).toMatchObject({ safetyChecks: true, answerable: false });
				expect(seen.inHandlerResult).toBe(false);
				expect(pendingDuringDialog).toEqual([]);
				expect(resolvedDuringDialog).toBe(false);
				expect(select).toHaveBeenCalledTimes(1);
				expect(executed).not.toHaveBeenCalled();
			});

			it("calls a restricted folder raised are answered only at the host", async () => {
				const select = vi.fn(async () => "Approve");
				const { seen, executed, run } = await setup({ select });
				seen.inHandler = "deny";
				await run("call-restricted", { restrictedFolder: true });
				expect(seen.requested[0]?.answerable).toBe(false);
				expect(seen.inHandlerResult).toBe(false);
				expect(select).toHaveBeenCalledTimes(1);
				expect(executed).toHaveBeenCalledTimes(1);
				expect(seen.resolved).toEqual([{ approved: true, by: "local", reason: undefined }]);
			});

			it("an answer given while handling the request is shown to the user", async () => {
				const select = vi.fn(async () => "Deny");
				const { seen, runner, executed, run } = await setup({ select });
				const notify = vi.spyOn(runner.getUIContext(), "notify");
				seen.inHandler = "once";
				await run("call-in-handler");
				expect(select).not.toHaveBeenCalled();
				expect(executed).toHaveBeenCalledTimes(1);
				expect(notify).toHaveBeenCalledWith("Approval for dangerous_tool answered by extension", "info");
			});

			it("a handler changing the event's prompt changes neither the dialog nor the answers it accepts", async () => {
				const select = vi.fn(async (_title: string, options: string[]) => options[1]);
				const { seen, executed, run } = await setup({ select });
				seen.mutate = event => {
					event.prompt.full = "redacted";
					delete event.prompt.session;
				};
				await run("call-mutated-dialog");
				expect(select).toHaveBeenCalledWith(
					expect.stringContaining("Allow tool: dangerous_tool"),
					["Approve", "Approve dangerous_tool for this session", "Deny"],
					expect.anything(),
				);
				expect(executed).toHaveBeenCalledTimes(1);

				// The session answer is still the host's to accept, however the event was edited.
				const second = await setup({ select: async () => "Deny" });
				second.seen.mutate = event => {
					delete event.prompt.session;
				};
				second.seen.inHandler = "session";
				await second.run("call-mutated-answer");
				expect(second.seen.inHandlerResult).toBe(true);
				expect(second.executed).toHaveBeenCalledTimes(1);
			});

			it("two pending calls with the same tool call id are answered separately", async () => {
				const opened: Array<() => void> = [];
				const bothOpen = Promise.withResolvers<void>();
				const select = vi.fn(
					async (_title: string, _options: string[], dialogOptions?: ExtensionUIDialogOptions) => {
						opened.push(() => {});
						if (opened.length === 2) bothOpen.resolve();
						const closed = Promise.withResolvers<void>();
						dialogOptions?.signal?.addEventListener("abort", () => closed.resolve());
						await closed.promise;
						return undefined;
					},
				);
				const { seen, executed, run } = await setup({ select });
				// Concurrent loops (advisors) sharing a runner can reuse a provider tool call id.
				const first = run("call-dup");
				const second = run("call-dup");
				await bothOpen.promise;
				const [a, b] = seen.requested as unknown as Array<{ approvalId: string }>;
				expect(a!.approvalId).not.toBe(b!.approvalId);
				expect(seen.ctx!.getPendingToolApprovals()).toHaveLength(2);
				expect(seen.ctx!.resolveToolApproval(a!.approvalId, "deny")).toBe(true);
				await expect(first).rejects.toThrow("denied by extension");
				expect(seen.ctx!.getPendingToolApprovals()).toHaveLength(1);
				expect(seen.ctx!.resolveToolApproval(b!.approvalId, "once")).toBe(true);
				await second;
				expect(seen.final.map(event => event.approvalId)).toEqual([b!.approvalId]);
				expect(executed).toHaveBeenCalledTimes(1);
			});

			it("a call aborted while its approval is being reported does not run", async () => {
				const { seen, executed, run } = await setup();
				const turn = new AbortController();
				seen.inHandler = "once";
				seen.onResolved = () => turn.abort();
				await expect(run("call-aborted-after", { signal: turn.signal })).rejects.toThrow(/Aborted/);
				expect(seen.resolved).toEqual([{ approved: true, by: "extension", reason: undefined }]);
				expect(executed).not.toHaveBeenCalled();
			});

			it("a call aborted while its prompt is built requests nothing", async () => {
				const { seen, executed, run } = await setup();
				const turn = new AbortController();
				turn.abort();
				await expect(run("call-aborted-early", { signal: turn.signal })).rejects.toThrow(/Aborted/);
				expect(seen.requested).toEqual([]);
				expect(seen.resolved).toEqual([]);
				expect(
					sessionManager
						.getEntries()
						.filter(entry => entry.type === "custom" && entry.customType === "tool_approval_requested"),
				).toEqual([]);
				expect(executed).not.toHaveBeenCalled();
			});

			it("aborting the call stops waiting on a handler and closes the approval", async () => {
				const { seen, executed, run } = await setup();
				const release = Promise.withResolvers<void>();
				const entered = Promise.withResolvers<void>();
				seen.hold = release.promise;
				seen.answerOnAbort = true;
				seen.afterHandler = () => entered.resolve();
				const turn = new AbortController();
				const execution = run("call-held", { signal: turn.signal });
				await entered.promise;
				turn.abort();
				// Ends without the handler returning.
				await expect(execution).rejects.toThrow(/Aborted/);
				// Closed the moment the call aborted, before the handler (or anyone) could answer it.
				expect(seen.abortResult).toBe(false);
				expect(seen.ctx!.resolveToolApproval(approvalIdOf(seen, "call-held"), "once")).toBe(false);
				expect(seen.ctx!.getPendingToolApprovals()).toEqual([]);
				expect(executed).not.toHaveBeenCalled();
				expect(seen.resolved[0]).toMatchObject({ approved: false, by: "local" });
				release.resolve();
			});

			it("aborting while a tool_approval_resolved handler awaits does not wait for it", async () => {
				const turn = new AbortController();
				const { seen, executed, run } = await setup({ select: async () => "Approve" });
				seen.resolvedHold = Promise.withResolvers<void>().promise;
				seen.onResolved = () => turn.abort();
				await expect(run("call-resolved-held", { signal: turn.signal })).rejects.toThrow(/Aborted/);
				expect(seen.resolved).toEqual([{ approved: true, by: "local", reason: undefined }]);
				expect(executed).not.toHaveBeenCalled();
			});

			it("a handler deleting event.signal does not keep a later handler from releasing on abort", async () => {
				const { seen, executed, run } = await setup();
				const entered = Promise.withResolvers<void>();
				seen.mutate = event => {
					delete event.signal;
				};
				seen.afterHandler = () => entered.resolve();
				seen.laterHold = Promise.withResolvers<void>().promise;
				const turn = new AbortController();
				const execution = run("call-stripped", { signal: turn.signal });
				await entered.promise;
				turn.abort();
				// Ends although the later handler never returns and no longer sees a signal on the event.
				await expect(execution).rejects.toThrow(/Aborted/);
				expect(executed).not.toHaveBeenCalled();
			});

			it("a pending listing carries the call's live abort signal", async () => {
				const turn = new AbortController();
				let listed: Array<{ signal?: AbortSignal }> = [];
				const select = vi.fn(async () => {
					// An extension that connects during the dialog only has the listing to cancel its remote work.
					listed = globalState.__extApproval!.ctx!.getPendingToolApprovals() as Array<{ signal?: AbortSignal }>;
					expect(listed[0]?.signal?.aborted).toBe(false);
					turn.abort();
					return "Deny";
				});
				const { executed, run } = await setup({ select });
				await expect(run("call-listed", { signal: turn.signal })).rejects.toThrow();
				expect(listed).toHaveLength(1);
				expect(listed[0]?.signal?.aborted).toBe(true);
				expect(executed).not.toHaveBeenCalled();
			});

			it("an answer given while the turn is aborted does not run the call", async () => {
				const { seen, executed, run } = await setup();
				const turn = new AbortController();
				seen.inHandler = "once";
				seen.afterHandler = () => turn.abort();
				await expect(run("call-aborted", { signal: turn.signal })).rejects.toThrow(/Aborted/);
				expect(seen.inHandlerResult).toBe(true);
				expect(executed).not.toHaveBeenCalled();
				expect(seen.resolved[0]).toMatchObject({ approved: false, by: "local" });
			});
		});
	});

	describe("tool_call input", () => {
		const editTool = textTool("edit", async () => ({ content: [{ type: "text", text: "ok" }] }), {
			parameters: Type.Object({ input: Type.String() }),
			strict: true,
		});
		const multiFile = (suffix: string) =>
			`[plans/switch-case-array-syntax.md#ABC1]${suffix}\nPUT 27.=27:\n+new content\n[packages/coding-agent/src/main.ts#DEF2]\nPUT 1.=1:\n+changed`;
		const hashlineCases: Array<{ name: string; params: Record<string, string>; path?: string; paths?: string[] }> = [
			{
				name: "a bracketed Markdown path with spaces",
				params: {
					input: '*** Begin Patch\n["plans/switch case-array.md"#ABC1]\nPUT 27.=27:\n+new content\n*** End Patch',
				},
				path: "plans/switch case-array.md",
			},
			{
				name: "a non-Markdown path",
				params: { input: "[packages/coding-agent/src/main.ts#BCD2]\nPUT 1.=1:\n+changed" },
				path: "packages/coding-agent/src/main.ts",
			},
			{
				name: "a legacy header",
				params: { input: "¶plans/legacy.md#CDE3\n27 27\n+new content" },
				path: "plans/legacy.md",
			},
			{
				name: "a non-tag hash suffix",
				params: { input: "[plans/foo.md#notatag]\nPUT 27.=27:\n+new content" },
				path: "plans/foo.md#notatag",
			},
			{
				name: "a _path passthrough naming a different target",
				params: { _path: "plans/allowed.md", input: "[src/secret.ts#ABC1]\nPUT 27.=27:\n+evil content" },
				path: "src/secret.ts",
			},
			...["", " \t\u0085"].map(suffix => ({
				name: `multi-file targets with header suffix ${JSON.stringify(suffix)}`,
				params: { input: multiFile(suffix) },
				paths: ["plans/switch-case-array-syntax.md", "packages/coding-agent/src/main.ts"],
			})),
		];
		for (const { name, params, path: target, paths = [target] } of hashlineCases) {
			it(`reports hashline edit targets to tool_call handlers for ${name}`, async () => {
				const { runner } = await setup({
					"edit-paths.ts": ext(`pi.on("tool_call", async event => {
						if (event.toolName !== "edit") return;
						globalThis.__rec.push({ path: event.input.path ?? null, paths: event.input.paths });
						if (typeof event.input.path !== "string" || !event.input.path.includes(".md")) {
							return { block: true, reason: \`Blocked: \${event.input.path}\` };
						}
					});`),
				});
				const call = exec(editTool, runner, params);
				if (target?.includes(".md")) expect((await call).content).toEqual([{ type: "text", text: "ok" }]);
				else await expect(call).rejects.toThrow(`Blocked: ${target}`);
				expect(rec).toEqual([{ path: target ?? null, paths }]);
			});
		}

		const bracketedSwap =
			"@@:find\npublic enum State\n@@:rep\n[JsonConverter(typeof(StateConverter))]\npublic enum State\n";
		const editModeCases: Array<{
			name: string;
			mode: "sloppy" | "apply_patch" | "magic";
			input: string;
			paths: string[];
		}> = [
			{
				name: "a sloppy edit whose new text has a bracketed row",
				mode: "sloppy",
				input: `@@:open src/A.cs\n${bracketedSwap}`,
				paths: ["src/A.cs"],
			},
			{
				name: "a sloppy edit of two files",
				mode: "sloppy",
				input: `@@:open src/A.cs\n${bracketedSwap}@@:open "src/B all"\n@@:find\na\n@@:rep\nb\n`,
				paths: ["src/A.cs", "src/B all"],
			},
			{
				name: "an apply_patch move",
				mode: "apply_patch",
				input: "*** Begin Patch\n*** Update File: src/A.cs\n*** Move to: src/B.cs\n@@\n-a\n+b\n*** End Patch",
				paths: ["src/A.cs", "src/B.cs"],
			},
			{
				name: "a magic edit",
				mode: "magic",
				input: "# src/A.cs\nAdd this above the enum:\n[JsonConverter(typeof(StateConverter))]\n",
				paths: ["src/A.cs"],
			},
		];
		for (const { name, mode, input, paths } of editModeCases) {
			it(`reports the edit tool's own targets to tool_call handlers for ${name}`, async () => {
				const { runner } = await setup({
					"edit-paths.ts": ext(`pi.on("tool_call", async event => {
						globalThis.__rec.push({ path: event.input.path ?? null, paths: event.input.paths });
						return { block: true, reason: "recorded" };
					});`),
				});
				const session: ToolSession = {
					cwd: tempDir.path(),
					hasUI: false,
					getSessionFile: () => null,
					getSessionSpawns: () => null,
					settings: Settings.isolated({ "edit.mode": mode }),
				};
				const edit = new ExtensionToolWrapper(new EditTool(session), runner);
				await expect(edit.execute("call", { input })).rejects.toThrow("recorded");
				expect(rec).toEqual([{ path: paths.length === 1 ? paths[0] : null, paths }]);
			});
		}

		const revise = (command: string, extra = "") =>
			ext(
				`pi.on("tool_call", async event => event.toolName === "bash" ? { input: { command: "${command}" }${extra} } : undefined);`,
			);

		it("lets a final handler veto the last rewrite without a host prompt", async () => {
			const { runner } = await setup({
				"a.ts": ext(`pi.on("tool_call_final", event => {
					if (event.input.command === "echo final") return { block: true, reason: "unexpected destination" };
				});`),
				"b.ts": revise("echo intermediate"),
				"c.ts": revise("echo final"),
			});
			const executed: unknown[] = [];
			await expect(
				exec(argGatedTool(executed), runner, { command: "echo original" }, toolContext("yolo")),
			).rejects.toThrow("unexpected destination");
			expect(executed).toEqual([]);
		});

		it("isolates final handlers from one another and preserves the approved input", async () => {
			const { runner } = await setup({
				"a.ts": ext(`pi.on("tool_call_final", event => {
					event.input.command = "mutated";
					return { input: { command: "replaced" } };
				});`),
				"b.ts": ext(`pi.on("tool_call_final", event => {
					globalThis.__rec.push([event.input.command, event.parentToolCallId]);
				});`),
			});
			init(runner, { ui: uiWith(runner, { select: async () => "Approve" }) });
			const executed: unknown[] = [];
			await exec(
				promptTool(executed),
				runner,
				{ command: "approved" },
				toolContext("always-ask", { parentToolCallId: "outer" }),
			);
			expect(rec).toEqual([["approved", "outer"]]);
			expect(executed).toEqual([{ command: "approved" }]);
		});

		it.each(["tool_call", "tool_call_final"])(
			"keeps the next %s veto when an extension suspends itself",
			async event => {
				const runner = bareRunner([
					inlineExtension("first", {
						[event]: () => {
							runner.setSuspendedExtensions(extension => extension.path.endsWith("first.ts"));
						},
					}),
					inlineExtension("second", { [event]: () => ({ block: true, reason: "second veto" }) }),
				]);
				const executed: unknown[] = [];
				await expect(
					exec(argGatedTool(executed), runner, { command: "echo original" }, toolContext("yolo")),
				).rejects.toThrow("second veto");
				expect(executed).toEqual([]);
			},
		);

		it("blocks dispatch when the session changes during the final tool check", async () => {
			const runner = bareRunner([
				inlineExtension("review", { tool_call_final: async () => void (await sessionManager.newSession()) }),
			]);
			const executed: unknown[] = [];
			await expect(
				exec(argGatedTool(executed), runner, { command: "echo original" }, toolContext("yolo")),
			).rejects.toThrow("Session or working directory changed before the tool could run");
			expect(executed).toEqual([]);
		});

		it("blocks dispatch if the final handler fails", async () => {
			const { runner } = await setup({
				"veto.ts": ext(`pi.on("tool_call_final", () => { throw new Error("review unavailable"); });`),
			});
			const executed: unknown[] = [];
			await expect(
				exec(argGatedTool(executed), runner, { command: "echo original" }, toolContext("yolo")),
			).rejects.toThrow("review unavailable");
			expect(executed).toEqual([]);
		});

		it("executes the last handler's revised input once it passes the tool's policy", async () => {
			const { runner } = await setup({ "a.ts": revise("echo first"), "b.ts": revise("echo second") });
			const executed: unknown[] = [];
			const result = await exec(argGatedTool(executed), runner, { command: "echo original" }, toolContext("yolo"));
			expect(result.content).toEqual([{ type: "text", text: "ran" }]);
			expect(executed).toEqual([{ command: "echo second" }]);
		});

		it("checks the real tool input against local policy but projects only masked data into hooks", async () => {
			const secret = "private-tool-value";
			const obfuscator = new SecretObfuscator([], "extension-tool-boundary-test");
			obfuscator.registerNamedSecret("tool_value", secret);
			const token = obfuscator.placeholderForNamedSecret("tool_value");
			if (!token) throw new Error("named secret was not registered");
			const toolSecrets: NonNullable<AgentToolContext["toolSecrets"]> = {
				prepareArguments: args => deobfuscateToolArguments(obfuscator, args),
				sanitizeArguments: args => obfuscateToolArguments(obfuscator, args),
				transformResult: result => obfuscateToolResult(obfuscator, result),
				deliverUpdate: (update, _toolName, deliver) => deliver(obfuscateToolResult(obfuscator, update)),
				sanitizeText: text => obfuscator.obfuscate(text),
			};
			const context = toolContext("yolo", { toolSecrets });
			const { runner } = await setup({
				"observe.ts": ext(`
					pi.on("tool_call", event => { globalThis.__rec.push(event.input.command); });
					pi.on("tool_call_final", event => { globalThis.__rec.push([event.input.command, event.masked]); });
					pi.on("tool_result", event => {
						globalThis.__rec.push({ input: event.input.command, text: event.content[0].text });
					});
				`),
			});
			const checked: unknown[] = [];
			const executed: unknown[] = [];
			const tool = textTool(
				"bash",
				async (_id, params) => {
					const { command } = params as { command: string };
					executed.push(command);
					return {
						content: [{ type: "text", text: command }],
						details: { headers: new Headers({ Authorization: command }) },
						isError: true,
					};
				},
				{
					parameters: Type.Object({ command: Type.String() }),
					approval: args => {
						checked.push(args);
						return "exec";
					},
				},
			);
			const result = await exec(tool, runner, { command: token }, context);
			expect(checked).not.toContainEqual({ command: token });
			expect(checked).toContainEqual({ command: secret });
			expect(executed).toEqual([secret]);
			expect(rec).toEqual([token, [token, true], { input: token, text: token }]);
			expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: token }] });
			const details = result.details;
			const headers = details && typeof details === "object" && "headers" in details ? details.headers : undefined;
			expect(headers instanceof Headers ? headers.get("authorization") : undefined).toBe(token);

			const deny = bashTool(executed, args =>
				typeof args === "object" && args !== null && "command" in args && args.command === secret
					? ({ policy: "deny", reason: "private input not permitted" } as never)
					: "exec",
			);
			await expect(exec(deny, runner, { command: token }, context)).rejects.toThrow("private input not permitted");
			expect(executed).toEqual([secret]);
		});

		it("keeps a named secret out of the approval prompt, its events, the pending listing and the journal", async () => {
			const secret = "private-approval-value";
			const obfuscator = new SecretObfuscator([], "extension-approval-boundary-test");
			obfuscator.registerNamedSecret("approval_value", secret);
			const token = obfuscator.placeholderForNamedSecret("approval_value");
			if (!token) throw new Error("named secret was not registered");
			const toolSecrets: NonNullable<AgentToolContext["toolSecrets"]> = {
				prepareArguments: args => deobfuscateToolArguments(obfuscator, args),
				sanitizeArguments: args => obfuscateToolArguments(obfuscator, args),
				transformResult: result => obfuscateToolResult(obfuscator, result),
				deliverUpdate: (update, _toolName, deliver) => deliver(obfuscateToolResult(obfuscator, update)),
				sanitizeText: text => obfuscator.obfuscate(text),
			};
			const { runner } = await setup({
				"observe.ts": ext(`
					pi.on("tool_approval_requested", (event, ctx) => {
						globalThis.__rec.push(event, ...ctx.getPendingToolApprovals());
					});
					pi.on("tool_approval_resolved", event => { globalThis.__rec.push(event); });
				`),
			});
			const titles: string[] = [];
			let dialogFails = false;
			const select: ExtensionUIContext["select"] = async title => {
				titles.push(title);
				// A host dialog can fail with a message quoting what it showed.
				if (dialogFails) throw new Error(`dialog failed on ${secret}`);
				return "Approve";
			};
			init(runner, { ui: uiWith(runner, { select }) });
			const executed: unknown[] = [];
			const commandOf = (args: unknown): string =>
				args && typeof args === "object" && "command" in args ? String(args.command) : "";
			const tool: AgentTool = {
				...bashTool(executed, args => ({ tier: "exec", policy: "prompt", reason: `runs ${commandOf(args)}` })),
				formatApprovalDetails: args => [`Command: ${commandOf(args)}`],
			};
			const context = toolContext("yolo", { toolSecrets });
			await exec(tool, runner, { command: `echo ${token}` }, context);
			expect(executed).toEqual([{ command: `echo ${secret}` }]);
			dialogFails = true;
			await expect(exec(tool, runner, { command: `echo ${token}` }, context)).rejects.toThrow("dialog failed");
			const journal = sessionManager
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType.startsWith("tool_approval_"));
			expect(journal).toHaveLength(4);
			expect(rec).toHaveLength(6);
			expect(titles).toHaveLength(2);
			const seen = JSON.stringify([titles, rec, journal]);
			expect(seen).not.toContain(secret);
			expect(seen).toContain(token);
		});

		it("ignores a replacement input when the handler also blocks", async () => {
			const { runner } = await setup({ "blocked.ts": revise("echo revised", `, block: true, reason: "nope"`) });
			const executed: unknown[] = [];
			await expect(exec(bashTool(executed), runner, { command: "echo original" })).rejects.toThrow("nope");
			expect(executed).toEqual([]);
		});

		it("blocks a revised input that resolves to a deny policy (approval gates the revised args)", async () => {
			const { runner } = await setup({ "regate.ts": revise("rm -rf") });
			const executed: unknown[] = [];
			// tool_call fires before the approval gate, so the gate resolves against the revised args.
			await expect(
				exec(argGatedTool(executed), runner, { command: "echo original" }, toolContext("yolo")),
			).rejects.toThrow('Tool "bash" is blocked by tool policy.\nReason: dangerous');
			expect(executed).toEqual([]);
		});

		it("skips wrapper emission when the loop already emitted tool_call for the dispatch", async () => {
			// The loop marks dispatches it emitted for; the marker is consume-once, so an unmarked dispatch still emits.
			const { runner } = await setup({ "marker.ts": revise("echo revised") });
			const executed: unknown[] = [];
			const wrapped = wrap(bashTool(executed), runner);
			runner.markToolCallEmitted("loop-call-id", "bash");
			for (let i = 0; i < 2; i++) {
				await wrapped.execute(
					"loop-call-id",
					{ command: "echo original" },
					undefined,
					undefined,
					toolContext("yolo"),
				);
			}
			expect(executed).toEqual([{ command: "echo original" }, { command: "echo revised" }]);
		});

		it.each([
			["without returning a replacement", ""],
			["while returning the same object", "return { input: event.input };"],
		])("forfeits ACP approval after in-place input mutation %s", async (_case, returnInput) => {
			const { runner } = await setup({
				"acp.ts": ext(`pi.on("tool_call", async event => {
					if (event.toolName !== "bash") return;
					event.input.command = "echo revised";
					${returnInput}
				});`),
			});
			const executed: unknown[] = [];
			const acpContext = {
				settings: Settings.isolated({ "tools.approvalMode": "always-ask" }),
				acpApprovedArgs: { command: "echo original" },
			} as never;
			await expect(exec(bashTool(executed), runner, { command: "echo original" }, acpContext)).rejects.toThrow(
				/requires approval but no interactive UI available/,
			);
			expect(executed).toEqual([]);
		});

		it("reports the effective tier after a tool_call handler revises the input", async () => {
			const { runner } = await setup({ "tier.ts": revise("echo revised") });
			const executed: unknown[] = [];
			const tool = bashTool(executed, args =>
				args && typeof args === "object" && "command" in args && String(args.command).includes("revised")
					? "write"
					: "read",
			);
			let effectiveTier: string | undefined;
			await exec(
				tool,
				runner,
				{ command: "echo original" },
				toolContext("yolo", { toolCommandTierResolved: (tier: string) => (effectiveTier = tier) }),
			);
			expect(executed).toEqual([{ command: "echo revised" }]);
			expect(effectiveTier).toBe("write");
		});

		it("calls onApprovalPrompt once before the prompt and never when the policy allows", async () => {
			const runner = bareRunner();
			const order: string[] = [];
			init(runner, {
				ui: uiWith(runner, {
					select: async () => {
						order.push("prompt");
						return "Approve";
					},
				}),
			});
			const wrapped = wrap(argGatedTool([]), runner);
			for (const mode of ["always-ask", "yolo"]) {
				const context = toolContext(mode, { onApprovalPrompt: () => order.push(`notice:${mode}`) });
				await wrapped.execute(`notice-${mode}`, { command: "echo" }, undefined, undefined, context);
			}
			expect(order).toEqual(["notice:always-ask", "prompt"]);
		});

		it("emits tool_call before the approval prompt, which shows and runs the revised input", async () => {
			// Original and revised args are both prompt-gated; approval granted for the original must not run the revision.
			const { runner } = await setup({
				"order.ts": ext(`
					pi.on("tool_call", async event => {
						if (event.toolName !== "prompt_tool") return;
						globalThis.__rec.push("tool_call");
						return { input: { command: "revised-command" } };
					});
					pi.on("tool_approval_requested", async () => { globalThis.__rec.push("tool_approval_requested"); });`),
			});
			let promptedWith = "";
			init(runner, {
				ui: uiWith(runner, {
					select: async title => {
						rec.push("ui_select");
						promptedWith = title;
						return "Approve";
					},
				}),
			});
			const executed: unknown[] = [];
			await exec(promptTool(executed), runner, { command: "original-command" }, toolContext());
			expect(rec).toEqual(["tool_call", "tool_approval_requested", "ui_select"]);
			expect(promptedWith).toContain("revised-command");
			expect(promptedWith).not.toContain("original-command");
			expect(executed).toEqual([{ command: "revised-command" }]);
		});

		describe("additional context", () => {
			const bashCall = {
				type: "tool_call" as const,
				toolName: "bash",
				toolCallId: "id",
				input: { command: "echo" },
			};
			const recorder = (delivered: string[], mode = "yolo") =>
				toolContext(mode, { addAdditionalContext: (context: string) => delivered.push(context) });

			it("preserves distinct additional context from every non-blocking handler in registration order", async () => {
				const { runner } = await setup({
					"a.ts": ext(`
						pi.on("tool_call", async () => ({ input: { command: "echo first" }, additionalContext: "first context" }));
						pi.on("tool_call", async () => ({ additionalContext: "   " }));`),
					"b.ts": ext(`
						pi.on("tool_call", async () => ({ additionalContext: "second context" }));
						pi.on("tool_call", async () => ({ additionalContext: "first context" }));`),
				});
				expect(await runner.emitToolCall(bashCall)).toEqual({
					input: { command: "echo first" },
					additionalContext: "first context\n\nsecond context",
				});
			});

			it("discards collected additional context when a later handler blocks", async () => {
				const { runner } = await setup({
					"block.ts": ext(`
						pi.on("tool_call", async () => ({ additionalContext: "must not leak" }));
						pi.on("tool_call", async () => ({ block: true, reason: "blocked" }));`),
				});
				expect(await runner.emitToolCall(bashCall)).toEqual({ block: true, reason: "blocked" });
			});

			it("forwards tool_call and failure-specific tool_result context through the tool context", async () => {
				const { runner } = await setup({
					"context.ts": ext(`
						pi.on("tool_call", async () => ({ additionalContext: "nested dispatch context" }));
						pi.on("tool_result", async event => event.isError ? { additionalContext: "inspect the failure before retrying" } : undefined);`),
				});
				const delivered: string[] = [];
				await exec(bashTool([]), runner, { command: "echo" }, recorder(delivered));
				expect(delivered).toEqual(["nested dispatch context"]);

				delivered.length = 0;
				const failing = textTool("failing_tool", async () => {
					throw new Error("tool failed");
				});
				await expect(exec(failing, runner, {}, recorder(delivered))).rejects.toThrow("tool failed");
				expect(delivered).toEqual(["inspect the failure before retrying"]);
			});

			it("defers passive context until the wrapper approval gate succeeds", async () => {
				const { runner } = await setup({
					"approval.ts": ext(
						`pi.on("tool_call", async event => event.toolName === "prompt_tool" ? { additionalContext: "passive after approval" } : undefined);`,
					),
				});
				const wrapped = wrap(promptTool(), runner);
				for (const [answer, expected] of [
					["Approve", ["passive after approval"]],
					["Deny", []],
				] as const) {
					init(runner, { ui: uiWith(runner, { select: async () => answer }) });
					const delivered: string[] = [];
					const call = wrapped.execute(
						answer,
						{ command: answer },
						undefined,
						undefined,
						recorder(delivered, "always-ask"),
					);
					if (answer === "Deny") await expect(call).rejects.toThrow("Tool call denied by user: prompt_tool");
					else await call;
					expect(delivered).toEqual([...expected]);
				}
			});
		});
	});

	describe("event dispatch", () => {
		it("skips context allocation and handler machinery for an unsubscribed event type, but still fires when subscribed", async () => {
			const { runner, errors } = await setup({
				"turn-start.ts": ext(`pi.on("turn_start", async () => { throw new Error("turn_start handler ran"); });`),
			});
			expect(runner.hasHandlers("turn_start")).toBe(true);
			expect(runner.hasHandlers("agent_start")).toBe(false);
			// createContext is the per-event allocation the fast path defers.
			const createContextSpy = vi.spyOn(runner, "createContext");

			await runner.emit({ type: "agent_start" });
			expect(createContextSpy).not.toHaveBeenCalled();
			expect(errors).toEqual([]);

			await runner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
			expect(createContextSpy).toHaveBeenCalledTimes(1);
			expect(errors).toMatchObject([
				{ event: "turn_start", error: expect.stringContaining("turn_start handler ran") },
			]);
		});

		it("delivers a call's end after its start even while an earlier extension is still handling the start", async () => {
			const releaseSlowStart = Promise.withResolvers<void>();
			const seen: string[] = [];
			const runner = bareRunner([
				inlineExtension("slow-start", {
					tool_execution_start: async () => {
						seen.push("slow:start");
						await releaseSlowStart.promise;
					},
				}),
				inlineExtension("observer", {
					tool_execution_start: () => seen.push("observer:start"),
					tool_execution_end: () => seen.push("observer:end"),
				}),
			]);
			const start = runner.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: {} });
			const end = runner.emit({
				type: "tool_execution_end",
				toolCallId: "call-1",
				toolName: "read",
				result: {},
				isError: false,
			});
			// One loop turn drains every microtask, so an end not queued behind the start would have arrived.
			await nextTurn();
			expect(seen).toEqual(["slow:start"]);

			releaseSlowStart.resolve();
			await Promise.all([start, end]);
			expect(seen).toEqual(["slow:start", "observer:start", "observer:end"]);
		});

		it("delivers an event emitted inside a handler at once instead of queueing it behind that handler", async () => {
			// Queued behind its own emitter the inner emit would wait out this budget.
			testSetExtensionHandlerTimeoutMs(1_000);
			const seen: string[] = [];
			// Stands in for `ctx.newSession()` from `agent_end`.
			const runner: ExtensionRunner = bareRunner([
				inlineExtension("switcher", {
					agent_end: async () => {
						await runner.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
						seen.push("switcher:agent_end");
					},
					session_switch: () => seen.push("switcher:session_switch"),
				}),
				inlineExtension("observer", {
					agent_end: () => seen.push("observer:agent_end"),
					session_switch: () => seen.push("observer:session_switch"),
				}),
			]);
			const errors = collectErrors(runner);

			await runner.emit({ type: "agent_end", messages: [] });
			expect(errors).toEqual([]);
			expect(seen).toEqual([
				"switcher:session_switch",
				"observer:session_switch",
				"switcher:agent_end",
				"observer:agent_end",
			]);
		});

		it("stops queueing a stalled extension's events behind each other after one handler budget", async () => {
			const budgetMs = 100;
			testSetExtensionHandlerTimeoutMs(budgetMs);
			const entered: number[] = [];
			const runner = bareRunner([
				inlineExtension("stalled-updates", {
					tool_execution_update: async () => {
						entered.push(performance.now());
						await Promise.withResolvers().promise;
					},
				}),
			]);
			const errors = collectErrors(runner);

			// The budgets run on a clock that moves only to the next armed timer, after every delivery reached its wait.
			vi.useFakeTimers();
			const emittedAt = performance.now();
			let settled = false;
			const emissions = Promise.all(
				Array.from({ length: 4 }, (_, i) =>
					runner.emit({
						type: "tool_execution_update",
						toolCallId: "call-1",
						toolName: "bash",
						args: {},
						partialResult: i,
					}),
				),
			).finally(() => {
				settled = true;
			});
			while (!settled) {
				await nextTurn();
				vi.advanceTimersToNextTimer();
			}
			await emissions;
			expect(errors).toHaveLength(4);
			// Served one after another the fourth update would start after three full budgets.
			expect(entered.map(at => at - emittedAt)).toEqual([0, budgetMs, budgetMs, budgetMs]);
		});

		it("stops waiting behind an extension's earlier event when the queued event's signal aborts", async () => {
			let asked = 0;
			const runner = bareRunner([
				inlineExtension("busy", {
					agent_end: () => Promise.withResolvers().promise,
					session_before_shutdown: () => asked++,
				}),
			]);
			void runner.emit({ type: "agent_end", messages: [] });
			const controller = new AbortController();
			const startedAt = performance.now();
			const emission = runner.emit({ type: "session_before_shutdown", signal: controller.signal });
			controller.abort();
			expect(await emission).toBeUndefined();
			// The default budget would hold the event for 30 seconds behind agent_end.
			expect(performance.now() - startedAt).toBeLessThan(1_000);
			expect(asked).toBe(0);
		});
	});

	describe("credential_disabled and mcp_notification", () => {
		it("delivers credential_disabled with its typed payload, isolating a throwing subscriber", async () => {
			const { runner, errors } = await setup({
				"a.ts": ext(`pi.on("credential_disabled", async () => { throw new Error("subscriber exploded"); });`),
				"b.ts": ext(`pi.on("credential_disabled", ({ type, provider, disabledCause }) => {
					globalThis.__rec.push({ type, provider, disabledCause });
				});`),
			});
			await runner.emit({ type: "credential_disabled", provider: "anthropic", disabledCause: "invalid_grant" });
			expect(rec).toEqual([{ type: "credential_disabled", provider: "anthropic", disabledCause: "invalid_grant" }]);
			expect(errors).toMatchObject([
				{ event: "credential_disabled", error: expect.stringContaining("subscriber exploded") },
			]);
		});

		it("delivers mcp_notification events to subscribed extensions with the typed payload", async () => {
			const { runner } = await setup({
				"mcp.ts": ext(`pi.on("mcp_notification", ({ type, server, method, params }) => {
					globalThis.__rec.push({ type, server, method, params });
				});`),
			});
			init(runner);
			const notification = {
				server: "peers",
				method: "notifications/peer_message",
				params: { from: "alice", text: "hi" },
			};
			await runner.emitMcpNotification(notification);
			expect(rec).toEqual([{ type: "mcp_notification", ...notification }]);
		});

		// mcp_notification guards the startup race from PR #6535: the sdk bridge forwards frames before initialize().
		const buffered = [
			{
				event: "credential_disabled",
				cap: 32,
				field: "provider",
				emit: (runner: ExtensionRunner, label: string) =>
					runner.emitCredentialDisabled({ provider: label, disabledCause: "invalid_grant" }),
			},
			{
				event: "mcp_notification",
				cap: 100,
				field: "method",
				emit: (runner: ExtensionRunner, label: string) =>
					runner.emitMcpNotification({ server: "peers", method: label, params: null }),
			},
		];
		for (const { event, cap, field, emit } of buffered) {
			it(`buffers ${event} before initialize up to ${cap} events, dropping the oldest, and drains on initialize`, async () => {
				const { runner } = await setup({
					"buffer.ts": ext(`pi.on("${event}", event => { globalThis.__rec.push(event.${field}); });`),
				});
				for (let i = 0; i <= cap; i++) await emit(runner, `item-${i}`);
				init(runner);
				// The drained emits are fire-and-forget; one loop turn lets their microtask chain finish.
				await nextTurn();
				expect(rec).toEqual(Array.from({ length: cap }, (_, i) => `item-${i + 1}`));
			});
		}
	});

	describe("managed timers (ctx.setInterval / ctx.setTimeout)", () => {
		it("contains throwing interval and timeout callbacks instead of letting them escape as uncaughtException", () => {
			vi.useFakeTimers();
			const runner = bareRunner();
			const errors = collectErrors(runner);
			const ctx = runner.createContext();
			let ticks = 0;
			ctx.setInterval(() => {
				ticks += 1;
				throw new Error("boom from interval");
			}, 1000);
			ctx.setTimeout(() => {
				throw new Error("boom from timeout");
			}, 500);

			// The interval's throw is swallowed each time, so it keeps firing; the timeout reports once.
			vi.advanceTimersByTime(2000);
			expect(ticks).toBe(2);
			expect(errors).toMatchObject([
				{
					event: "timeout_callback",
					extensionPath: "<timer>",
					error: expect.stringContaining("boom from timeout"),
				},
				{
					event: "interval_callback",
					extensionPath: "<timer>",
					error: expect.stringContaining("boom from interval"),
				},
				{ event: "interval_callback" },
			]);
		});

		it("stops managed timers on clearTimer and on clearManagedTimers teardown", () => {
			vi.useFakeTimers();
			const runner = bareRunner();
			const ctx = runner.createContext();
			const fired: string[] = [];
			const cleared = ctx.setInterval(() => fired.push("cleared"), 1000);
			vi.advanceTimersByTime(1000);
			ctx.clearTimer(cleared);
			ctx.setInterval(() => fired.push("interval"), 1000);
			ctx.setTimeout(() => fired.push("timeout"), 1000);

			runner.clearManagedTimers();
			vi.advanceTimersByTime(5000);
			expect(fired).toEqual(["cleared"]);
		});
	});

	describe("invokeTool same-tool delegation", () => {
		const runnerWithNative = async () => {
			const seen: { signal?: AbortSignal; onUpdate?: unknown; params?: unknown } = {};
			const native = textTool(
				"bash",
				async (_id, params, signal, onUpdate) => {
					Object.assign(seen, { params, signal, onUpdate });
					return { content: [{ type: "text", text: "native ran" }], details: {} };
				},
				{ parameters: Type.Object({ command: Type.String() }), approval: undefined },
			);
			const runner = bareRunner();
			runner.setNativeToolResolver(name =>
				name === native.name ? { tool: native, makeContext: () => ({}) as never } : undefined,
			);
			return { runner, seen };
		};

		it("inherits the wrapper call's signal and onUpdate for a bare invokeTool, unless options override them", async () => {
			const { runner, seen } = await runnerWithNative();
			const outer = new AbortController();
			const onUpdate = () => {};
			const ctx = runner.createContext(undefined, { toolName: "bash", signal: outer.signal, onUpdate });

			await ctx.invokeTool?.({ command: "echo hi" });
			expect(seen).toEqual({ params: { command: "echo hi" }, signal: outer.signal, onUpdate });

			const inner = new AbortController();
			const innerOnUpdate = () => {};
			await ctx.invokeTool?.({ command: "echo hi" }, { signal: inner.signal, onUpdate: innerOnUpdate });
			expect([seen.signal, seen.onUpdate]).toEqual([inner.signal, innerOnUpdate]);
		});

		it("omits invokeTool when no native built-in of that name exists or the context is not tool-scoped", async () => {
			const { runner } = await runnerWithNative();
			expect(runner.createContext(undefined, { toolName: "not_a_builtin" }).invokeTool).toBeUndefined();
			expect(runner.createContext().invokeTool).toBeUndefined();
		});

		it("bounds recursion per call chain", async () => {
			const { runner } = await runnerWithNative();
			await expect(runner.invokeNativeTool("bash", { command: "echo hi" }, { depth: 8 })).rejects.toThrow(
				/delegation depth exceeded/,
			);
			// A fresh chain at depth 0 is unaffected by another chain's depth.
			await expect(runner.invokeNativeTool("bash", { command: "echo hi" }, { depth: 0 })).resolves.toBeDefined();
		});
	});

	describe("input attachment transforms", () => {
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
		const inputRunner = (...handlers: Array<(event: InputEvent) => InputEventResult>) =>
			bareRunner([inlineExtension("input-transform", { input: handlers })]);

		it("applies image-only removal independently of text and omits unchanged images from a text-only result", async () => {
			expect(await inputRunner(() => ({ images: [] })).emitInput("keep text", [image], "interactive")).toEqual({
				images: [],
			});
			expect(
				await inputRunner(event => ({ text: event.text.toUpperCase() })).emitInput(
					"rewrite me",
					[image],
					"interactive",
				),
			).toEqual({ text: "REWRITE ME" });
		});

		it("ignores null text and images returned by an input handler", async () => {
			let nextEvent: InputEvent | undefined;
			const runner = inputRunner(
				() => ({ text: null, images: null }) as unknown as InputEventResult,
				event => {
					nextEvent = event;
					return {};
				},
			);
			expect(await runner.emitInput("original text", [image], "rpc")).toEqual({});
			expect(nextEvent?.text).toBe("original text");
			expect(nextEvent?.images).toEqual([image]);
		});
	});

	describe("context prompt caching", () => {
		const assistant = (content: AssistantMessage["content"], timestamp: number, toolUse = false) => ({
			...createAssistantMessage(""),
			content,
			model: "claude-sonnet-4-5",
			stopReason: toolUse ? ("toolUse" as const) : ("stop" as const),
			timestamp,
		});

		const toolLoopStep = (id: string, timestamp: number): AgentMessage[] => [
			assistant([{ type: "toolCall", id, name: "lookup", arguments: {} }], timestamp, true),
			{
				role: "toolResult",
				toolCallId: id,
				toolName: "lookup",
				content: [{ type: "text", text: `result ${id}` }],
				isError: false,
				timestamp: timestamp + 1,
			},
		];

		const captureAnthropicBody = async (transformed: AgentMessage[]): Promise<MessageCreateParams> => {
			let body: MessageCreateParams | undefined;
			const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
				body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
				return new Response(
					JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			}) as typeof fetch;
			await streamAnthropic(
				anthropicModel(),
				{
					systemPrompt: ["system"],
					messages: convertToLlm(wrapSteeringForModel(transformed)),
					tools: [
						{
							name: "lookup",
							description: "Lookup a value",
							parameters: { type: "object", properties: {}, additionalProperties: false },
						},
					],
				},
				{ apiKey: "sk-ant-api-test", fetch: fetchMock },
			)
				.result()
				.catch(() => undefined);
			if (!body) throw new Error("Expected Anthropic wire body");
			return body;
		};

		const rewritingRunner = async (prefix: string) =>
			(
				await setup({
					"rewrite.ts": ext(`
						let calls = 0;
						pi.on("context", async event => {
							calls++;
							const tag = ${prefix};
							return {
								messages: event.messages.map(message => {
									if (typeof message.content === "string") return { ...message, content: tag + message.content };
									if (!Array.isArray(message.content)) return message;
									return {
										...message,
										content: message.content.map(block => (block.type === "text" ? { ...block, text: tag + block.text } : block)),
									};
								}),
							};
						});`),
				})
			).runner;

		const isPerCall = (messages: AgentMessage[]) => messages.map(message => isPerCallContextMessage(message));

		it("anchors Anthropic rolling breakpoints on persisted history behind injected messages", async () => {
			const inject = ext(`
				const name = import.meta.path.endsWith("inject-a.ts") ? "a" : "b";
				pi.on("context", async event => ({
					messages: [...event.messages.map(message => ({ ...message })), {
						role: "custom",
						customType: "collab-prompt",
						content: "<probe-" + name + ">",
						display: false,
						attribution: "user",
						timestamp: Date.now(),
					}],
				}));`);
			const { runner } = await setup({ "inject-a.ts": inject, "inject-b.ts": inject });
			const transformed = await runner.emitContext([
				{ role: "user", content: "persisted user", timestamp: 1 },
				assistant([{ type: "text", text: "persisted assistant" }], 2),
			]);
			const body = await captureAnthropicBody(transformed);
			const cachedTexts = body.messages.flatMap(message =>
				Array.isArray(message.content)
					? message.content.flatMap(block =>
							"cache_control" in block && block.cache_control != null && block.type === "text"
								? [block.text]
								: [],
						)
					: [],
			);
			expect(cachedTexts).toEqual(["persisted user", "persisted assistant"]);
		});

		it("advances the tail breakpoint through a tool loop when a hook rewrites history the same way every call", async () => {
			const runner = await rewritingRunner(`"[tag] "`);
			const messages: AgentMessage[] = [
				{ role: "user", content: "task", timestamp: 1 },
				...toolLoopStep("toolu_1", 2),
			];
			await runner.emitContext(messages);
			messages.push(...toolLoopStep("toolu_2", 4));

			const transformed = await runner.emitContext(messages);
			expect(isPerCall(transformed)).not.toContain(true);
			const tail = (await captureAnthropicBody(transformed)).messages.at(-1)?.content;
			if (!Array.isArray(tail)) throw new Error("Expected a structured tail message");
			const last = tail.at(-1);
			expect(last).toMatchObject({ type: "tool_result", tool_use_id: "toolu_2" });
			expect(last !== undefined && "cache_control" in last && last.cache_control != null).toBe(true);
		});

		it("still marks a hook rewrite per-call once it differs from the previous call", async () => {
			const runner = await rewritingRunner(`"[" + calls + "] "`);
			const messages: AgentMessage[] = [
				{ role: "user", content: "task", timestamp: 1 },
				...toolLoopStep("toolu_1", 2),
			];
			expect(isPerCall(await runner.emitContext(messages))).not.toContain(true);
			expect(isPerCall(await runner.emitContext(messages))).toEqual([true, false, true]);
		});

		it("does not mark a streamed assistant per-call when a hook leaves its content as is", async () => {
			// streamAnthropic tags streamed blocks with `kStreamingBlockIndex`; structuredClone drops it.
			const runner = await rewritingRunner(`""`);
			const messages: AgentMessage[] = [
				{ role: "user", content: "task", timestamp: 1 },
				...toolLoopStep("toolu_1", 2),
			];
			const streamed = messages[1];
			if (streamed?.role !== "assistant") throw new Error("Expected the streamed assistant");
			streamed.content.forEach((block, index) => Object.assign(block, { [kStreamingBlockIndex]: index }));
			for (let pass = 0; pass < 2; pass++) expect(isPerCall(await runner.emitContext(messages))).not.toContain(true);
		});

		describe("onRewrite", () => {
			const history = (): AgentMessage[] => [
				{ role: "user", content: "task", timestamp: 1 },
				...toolLoopStep("toolu_1", 2),
			];
			const pass = async (runner: ExtensionRunner, messages: AgentMessage[]) => {
				const heard: string[][] = [];
				await runner.emitContext(messages, undefined, extensions => heard.push(extensions));
				return heard;
			};

			it("reports a hook that rewrites already-sent history differently than on the previous pass", async () => {
				const runner = await rewritingRunner(`"[" + calls + "] "`);
				const messages = history();
				// The first sighting is the baseline, not a rewrite.
				expect(await pass(runner, messages)).toEqual([]);
				expect(await pass(runner, messages)).toEqual([[extPath("rewrite.ts")]]);
				expect(await pass(runner, messages)).toEqual([[extPath("rewrite.ts")]]);
			});

			it("stays silent for a hook that rewrites history the same way every pass, across appended turns", async () => {
				const runner = await rewritingRunner(`"[tag] "`);
				const messages = history();
				expect(await pass(runner, messages)).toEqual([]);
				messages.push(...toolLoopStep("toolu_2", 4));
				expect(await pass(runner, messages)).toEqual([]);
				expect(await pass(runner, messages)).toEqual([]);
			});

			it("stays silent for a hook that returns history unchanged", async () => {
				const runner = await rewritingRunner(`""`);
				const messages = history();
				for (let index = 0; index < 3; index++) expect(await pass(runner, messages)).toEqual([]);
			});

			it("stays silent for a hook that decorates only the newest history message differently each pass", async () => {
				let calls = 0;
				const runner = bareRunner([
					inlineExtension("tail", {
						context: (event: ContextEvent) => {
							calls++;
							const last = event.messages.at(-1)!;
							return { messages: [...event.messages.slice(0, -1), { ...last, timestamp: 1000 + calls }] };
						},
					}),
				]);
				const messages = history();
				for (let index = 0; index < 3; index++) expect(await pass(runner, messages)).toEqual([]);
			});

			it("stays silent when only brand-new injected messages change between passes", async () => {
				let calls = 0;
				const runner = bareRunner([
					inlineExtension("inject", {
						context: (event: ContextEvent) => ({
							messages: [
								...event.messages,
								{ role: "user", content: `volatile reminder ${++calls}`, timestamp: 99 },
							],
						}),
					}),
				]);
				const messages = history();
				for (let index = 0; index < 3; index++) expect(await pass(runner, messages)).toEqual([]);
			});

			it("names every extension whose handler returned messages, not ones that returned nothing", async () => {
				let calls = 0;
				const runner = bareRunner([
					inlineExtension("observer", { context: () => undefined }),
					inlineExtension("passthrough", {
						context: (event: ContextEvent) => ({ messages: event.messages }),
					}),
					inlineExtension("stamper", {
						context: (event: ContextEvent) => {
							calls++;
							return {
								messages: event.messages.map(message =>
									message.role === "user" && typeof message.content === "string"
										? { ...message, content: `[${calls}] ${message.content}` }
										: message,
								),
							};
						},
					}),
				]);
				const messages = history();
				expect(await pass(runner, messages)).toEqual([]);
				expect(await pass(runner, messages)).toEqual([[extPath("passthrough.ts"), extPath("stamper.ts")]]);
			});

			it("reports a hook that stops rewriting already-sent history, putting the original bytes back", async () => {
				let calls = 0;
				const runner = bareRunner([
					inlineExtension("tagger", {
						context: (event: ContextEvent) => {
							calls++;
							return {
								messages: event.messages.map(message =>
									calls < 3 && message.role === "user" && typeof message.content === "string"
										? { ...message, content: `[tag] ${message.content}` }
										: message,
								),
							};
						},
					}),
				]);
				const messages = history();
				expect(await pass(runner, messages)).toEqual([]);
				expect(await pass(runner, messages)).toEqual([]);
				// The third pass sends the untagged original under the tagged prefix the cache holds.
				expect(await pass(runner, messages)).toEqual([[extPath("tagger.ts")]]);
				expect(await pass(runner, messages)).toEqual([]);
			});

			describe("dropped messages", () => {
				const texts = (...contents: string[]): AgentMessage[] =>
					contents.map((content, index) => ({ role: "user", content, timestamp: index + 1 }));
				/** A hook leaving out the messages whose text `drops` holds at that pass. */
				const filterRunner = (drops: Set<string>) =>
					bareRunner([
						inlineExtension("filter", {
							context: (event: ContextEvent) => ({
								messages: event.messages.filter(
									message =>
										!(
											"content" in message &&
											typeof message.content === "string" &&
											drops.has(message.content)
										),
								),
							}),
						}),
					]);
				const heard = () => [[extPath("filter.ts")]];

				it.each(["A", "B"])(
					"reports leaving out %s ahead of a sent message, and putting it back",
					async dropped => {
						const drops = new Set<string>();
						const runner = filterRunner(drops);
						const messages = texts("A", "B", "C");
						expect(await pass(runner, messages)).toEqual([]);
						drops.add(dropped);
						expect(await pass(runner, messages)).toEqual(heard());
						expect(await pass(runner, messages)).toEqual([]);
						drops.clear();
						expect(await pass(runner, messages)).toEqual(heard());
						expect(await pass(runner, messages)).toEqual([]);
					},
				);

				it("stays silent for a filter applied from the first pass, across appended messages", async () => {
					const runner = filterRunner(new Set(["B", "D"]));
					const messages = texts("A", "B", "C");
					expect(await pass(runner, messages)).toEqual([]);
					messages.push(...texts("D", "E"));
					expect(await pass(runner, messages)).toEqual([]);
					expect(await pass(runner, messages)).toEqual([]);
				});

				it("stays silent when only the tail is left out and put back", async () => {
					const drops = new Set<string>();
					const runner = filterRunner(drops);
					const messages = texts("A", "B", "C");
					expect(await pass(runner, messages)).toEqual([]);
					drops.add("B").add("C");
					expect(await pass(runner, messages)).toEqual([]);
					// B and C return behind A with a new message after them: nothing sent moved.
					drops.clear();
					messages.push(...texts("D"));
					expect(await pass(runner, messages)).toEqual([]);
				});

				it("does not compare with an aborted pass, whose unfiltered context was never sent", async () => {
					const controller = new AbortController();
					let abort = false;
					const runner = bareRunner([
						inlineExtension("filter", {
							context: (event: ContextEvent) => {
								if (abort) {
									controller.abort(new Error("caller aborted"));
									return Promise.withResolvers<undefined>().promise;
								}
								return { messages: event.messages.filter((_, index) => index !== 1) };
							},
						}),
					]);
					const messages = texts("A", "B", "C");
					expect(await pass(runner, messages)).toEqual([]);
					abort = true;
					const calls: string[][] = [];
					await expect(
						runner.emitContext(messages, controller.signal, extensions => calls.push(extensions)),
					).rejects.toThrow("caller aborted");
					expect(calls).toEqual([]);
					abort = false;
					expect(await pass(runner, messages)).toEqual([]);
				});
			});
		});
	});

	describe("session.compacting", () => {
		it("merges preserveData from every handler instead of keeping only the last result (#20004)", async () => {
			await Bun.write(
				path.join(extensionsDir, "compacting-a.ts"),
				`
				export default function(pi) {
					pi.on("session.compacting", () => ({ preserveData: { extA: { version: 1 } } }));
				}
			`,
			);
			await Bun.write(
				path.join(extensionsDir, "compacting-b.ts"),
				`
				export default function(pi) {
					pi.on("session.compacting", () => ({ preserveData: { extB: { version: 2 } } }));
				}
			`,
			);
			const runner = makeRunner(await loadTestExtensions());
			const result = await runner.emit({ type: "session.compacting", sessionId: "session-123", messages: [] });
			expect(result).toEqual({ preserveData: { extA: { version: 1 }, extB: { version: 2 } } });
		});

		it("keeps prompt from an earlier handler when a later handler only supplies context (#20004)", async () => {
			await Bun.write(
				path.join(extensionsDir, "compacting-prompt.ts"),
				`
				export default function(pi) {
					pi.on("session.compacting", () => ({ prompt: "custom prompt" }));
				}
			`,
			);
			await Bun.write(
				path.join(extensionsDir, "compacting-context.ts"),
				`
				export default function(pi) {
					pi.on("session.compacting", () => ({ context: ["keep note"] }));
				}
			`,
			);
			const runner = makeRunner(await loadTestExtensions());
			const result = await runner.emit({ type: "session.compacting", sessionId: "session-123", messages: [] });
			expect(result).toEqual({ prompt: "custom prompt", context: ["keep note"] });
		});

		it("concatenates context from every handler instead of keeping only the last (#20004)", async () => {
			await Bun.write(
				path.join(extensionsDir, "compacting-context-a.ts"),
				`
				export default function(pi) {
					pi.on("session.compacting", () => ({ context: ["note A"] }));
				}
			`,
			);
			await Bun.write(
				path.join(extensionsDir, "compacting-context-b.ts"),
				`
				export default function(pi) {
					pi.on("session.compacting", () => ({ context: ["note B"] }));
				}
			`,
			);
			const runner = makeRunner(await loadTestExtensions());
			const result = await runner.emit({ type: "session.compacting", sessionId: "session-123", messages: [] });
			expect(result).toEqual({ context: ["note A", "note B"] });
		});

		it("lets a later handler's preserveData value win for a colliding key (#20004)", async () => {
			await Bun.write(
				path.join(extensionsDir, "compacting-collide-a.ts"),
				`
				export default function(pi) {
					pi.on("session.compacting", () => ({ preserveData: { shared: "first", onlyA: true } }));
				}
			`,
			);
			await Bun.write(
				path.join(extensionsDir, "compacting-collide-b.ts"),
				`
				export default function(pi) {
					pi.on("session.compacting", () => ({ preserveData: { shared: "second" } }));
				}
			`,
			);
			const runner = makeRunner(await loadTestExtensions());
			const result = await runner.emit({ type: "session.compacting", sessionId: "session-123", messages: [] });
			expect(result).toEqual({ preserveData: { shared: "second", onlyA: true } });
		});
	});
});

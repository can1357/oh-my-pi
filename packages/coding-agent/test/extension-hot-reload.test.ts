import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadCustomTools } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/loader";
import { handleRpcSessionChange } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { listenForSessionReload, reloadSessions } from "@oh-my-pi/pi-coding-agent/session/reload-control";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgSessionAllowCrossInstanceReload } from "@oh-my-pi/pi-coding-agent/session/settings";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { cfgTaskCrossInstance } from "@oh-my-pi/pi-coding-agent/task/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __saveDirsForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function createTestSession(cwd: string, options: CreateAgentSessionOptions = {}) {
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
	const settings = Settings.isolated({ "startup.quiet": true, "marketplace.autoUpdate": "off" });
	const sessionManager = SessionManager.inMemory(cwd);
	const eventBus = new EventBus();
	let session: AgentSession | undefined;
	try {
		({ session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: cwd,
			sessionManager,
			authStorage,
			modelRegistry,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			toolNames: ["read"],
			rules: [],
			eventBus,
			...options,
		}));
		const runner = session.extensionRunner!;
		runner.setFlagValue("hot-reload-flag", "cli");
		const errors: unknown[] = [];
		await initializeExtensions(session, {
			reportSendError: (_action, error) => errors.push(error),
			reportRuntimeError: error => errors.push(error),
		});
		const live = session;
		return {
			session: live,
			runner,
			modelRegistry,
			sessionManager,
			settings,
			eventBus,
			errors,
			async [Symbol.asyncDispose]() {
				try {
					await live.dispose();
				} finally {
					authStorage.close();
				}
			},
		};
	} catch (error) {
		await session?.dispose();
		authStorage.close();
		throw error;
	}
}

function extensionSource(version: string): string {
	return `export default pi => {
	pi.registerFlag("hot-reload-flag", { type: "string", default: "default" });
	pi.registerProvider("hot-reload-test", {
		baseUrl: "https://example.invalid/${version}", api: "openai-completions", apiKey: "test",
		models: [{ id: "probe", name: "Probe", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 4096 }],
	});
	const register = name => pi.registerTool({
		name, label: "${version}", description: "Extension tool",
		parameters: pi.typebox.Type.Object({}), execute: async () => ({ content: [] }),
	});
	register("extension_${version}");
	pi.on("session_shutdown", () => {
		throw new Error("a failing handler must not stop a reload");
	});
	pi.on("session_start", async () => {
		register("late_tool");
		await pi.setSessionName("${version}:" + pi.getFlag("hot-reload-flag"));
	});
	pi.events.on("reload-probe", () => pi.appendEntry("reload-probe", "${version}"));
};`;
}

test("reload rebinds live actions, flags and providers and replaces tools and subscriptions", async () => {
	await using dir = await TempDir.create("@omp-hot-reload-");
	const cwd = dir.join("project");
	vi.spyOn(os, "homedir").mockReturnValue(dir.path());
	const file = path.join(cwd, ".omp", "extensions", "probe.ts");
	await Bun.write(file, extensionSource("v1"));
	await Bun.write(
		path.join(cwd, ".omp", "tools", "probe.ts"),
		`export default api => ({
			name: "custom_probe", description: "File custom tool", parameters: api.typebox.Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "custom" }] }),
		});`,
	);
	let inlineStarts = 0;
	await using testSession = await createTestSession(cwd, {
		disableExtensionDiscovery: false,
		extensions: [pi => pi.on("session_start", () => void inlineStarts++)],
	});
	const { session, runner, modelRegistry, sessionManager, eventBus, errors } = testSession;
	expect(session.getAllToolNames()).toContain("extension_v1");
	expect(sessionManager.getSessionName()).toBe("v1:cli");
	expect(modelRegistry.find("hot-reload-test", "probe")?.baseUrl).toBe("https://example.invalid/v1");

	await Bun.write(file, extensionSource("v2"));
	const reloads = await Promise.all([runner.reloadExtensions(), runner.reloadExtensions()]);
	for (const result of reloads) expect(result?.errors).toEqual([]);
	expect(sessionManager.getSessionName()).toBe("v2:cli");
	expect(modelRegistry.find("hot-reload-test", "probe")?.baseUrl).toBe("https://example.invalid/v2");
	expect(session.getAllToolNames()).not.toContain("extension_v1");
	expect(session.getEnabledToolNames()).not.toContain("extension_v1");
	expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(["extension_v2", "late_tool", "custom_probe"]));
	expect(session.getToolByName("late_tool")?.label).toBe("v2");
	expect((await session.getToolByName("custom_probe")?.execute("probe", {}))?.content).toEqual([
		{ type: "text", text: "custom" },
	]);
	expect(inlineStarts).toBe(2);
	expect(runner.getRegisteredCommands().map(command => command.name)).toContain("autoresearch");
	eventBus.emit("reload-probe", null);
	expect(
		sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "reload-probe"),
	).toEqual([expect.objectContaining({ data: "v2" })]);
	// The old version's throwing shutdown handler is reported and stops nothing.
	expect(errors).toEqual([expect.objectContaining({ event: "session_shutdown" })]);
}, 30_000);

test("reload rebinds prepared inline sources without importing their synthetic paths", async () => {
	await using dir = await TempDir.create("@omp-inline-reload-");
	const sourceId = "<inline-0>";
	const starts: string[] = [];
	await using testSession = await createTestSession(dir.path(), {
		preloadedPreparedExtensions: [
			{
				path: sourceId,
				resolvedPath: sourceId,
				factory: pi => pi.on("session_start", () => void starts.push(sourceId)),
				error: null,
			},
		],
	});
	expect((await testSession.runner.reloadExtensions())?.errors).toEqual([]);
	expect(starts).toEqual([sourceId, sourceId]);
}, 30_000);

test("reload finds new sources in the current cwd and drops the old cwd's extensions", async () => {
	await using dir = await TempDir.create("@omp-cwd-reload-");
	vi.spyOn(os, "homedir").mockReturnValue(dir.path());
	const cwd = dir.join("before");
	const nextCwd = dir.join("after");
	await Bun.write(path.join(cwd, ".omp", "extensions", "before.ts"), extensionSource("before"));
	await fs.mkdir(nextCwd);
	await using testSession = await createTestSession(cwd, { disableExtensionDiscovery: false });
	const { session, sessionManager, runner } = testSession;
	expect(session.getAllToolNames()).toContain("extension_before");
	await sessionManager.moveTo(nextCwd);
	await session.refreshProjectScope();
	await Bun.write(path.join(nextCwd, ".omp", "extensions", "after.ts"), extensionSource("after"));
	expect((await runner.reloadExtensions())?.errors).toEqual([]);
	expect(session.getAllToolNames()).not.toContain("extension_before");
	expect(session.getAllToolNames()).toContain("extension_after");
	expect(sessionManager.getSessionName()).toBe("after:cli");
}, 30_000);

test("the slash command reports a broken extension and keeps its running version", async () => {
	await using dir = await TempDir.create("@omp-broken-reload-");
	const file = dir.join("broken-edit.ts");
	await Bun.write(file, extensionSource("good"));
	await using testSession = await createTestSession(dir.path(), { additionalExtensionPaths: [file] });
	const { session, runner, sessionManager, settings } = testSession;
	expect(session.getAllToolNames()).toContain("extension_good");
	// One does not parse; the other loads, then throws after registering a tool.
	for (const broken of [
		"export default function (",
		`export default pi => { pi.registerTool({ name: "half", label: "half", description: "half",
			parameters: pi.typebox.Type.Object({}), execute: async () => ({ content: [] }) }); throw new Error("no"); };`,
	]) {
		await Bun.write(file, broken);
		const output: string[] = [];
		const result = await executeAcpBuiltinSlashCommand("/reload", {
			session,
			sessionManager,
			settings,
			cwd: dir.path(),
			output: text => void output.push(text),
			refreshCommands: () => {},
			reloadPlugins: restart => session.reloadSources(restart),
		});
		expect(result).toMatchObject({ consumed: true, failed: true });
		expect(output.join("\n")).toContain("broken-edit.ts");
		expect(session.getEnabledToolNames()).toContain("extension_good");
		expect(session.getAllToolNames()).not.toContain("half");
		expect(sessionManager.getSessionName()).toStartWith("good:");
	}
	await Bun.write(file, extensionSource("recovered"));
	expect((await runner.reloadExtensions())?.errors).toEqual([]);
	expect(session.getAllToolNames()).toContain("extension_recovered");
}, 30_000);

test("profile reload updates idle hosts, preserves an open question and reports broken extensions", async () => {
	await using dir = await TempDir.create("@omp-profile-reload-");
	const restore = __saveDirsForTests();
	try {
		setAgentDir(dir.path());
		const file = dir.join("control.ts");
		await Bun.write(file, extensionSource("before"));
		await using host = await createTestSession(dir.path(), { additionalExtensionPaths: [file] });
		const { session } = host;
		cfgSessionAllowCrossInstanceReload.set(session.settings, true);
		let asking = false;
		await listenForSessionReload(
			session,
			() => session.reloadSources(true),
			() => false,
			() => asking,
		);
		await Bun.write(file, extensionSource("idle"));
		expect(await reloadSessions()).toEqual([{ pid: process.pid, status: "applied" }]);
		expect(session.getAllToolNames()).toContain("extension_idle");
		asking = true;
		await Bun.write(file, extensionSource("answered"));
		const requests = vi.spyOn(session, "reloadAll");
		expect(await reloadSessions()).toEqual([{ pid: process.pid, status: "queued" }]);
		expect(session.getAllToolNames()).toContain("extension_idle");
		asking = false;
		// The next request must arrive after the queued reload releases its gate.
		await requests.mock.results[0].value;
		expect(session.getAllToolNames()).toContain("extension_answered");
		const warnings: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "warning") warnings.push(event.message);
		});
		await Bun.write(file, "export default () => { throw new Error('broken\\nextension\\t' + 'x'.repeat(5000)); }");
		expect(await reloadSessions()).toEqual([{ pid: process.pid, status: "failed" }]);
		const warning = warnings.find(message => message.includes("control.ts"));
		expect(warning).toContain("broken extension");
		expect(warning).not.toMatch(/[\r\n\t]|x{5000}/);
		expect(session.getAllToolNames()).toContain("extension_answered");
		expect(session.messages).toEqual([]);
		setAgentDir(dir.join("unrelated"));
		expect(await reloadSessions()).toEqual([]);
	} finally {
		restore();
	}
}, 30_000);

test("a profile reload follows the host through /new and waits for a late dialog before a joined manual reload", async () => {
	await using dir = await TempDir.create("@omp-reload-switch-");
	const restore = __saveDirsForTests();
	try {
		setAgentDir(dir.path());
		await using host = await createTestSession(dir.path());
		const { session } = host;
		const original = session.sessionManager.getSessionId();
		const swaps: string[] = [];
		cfgSessionAllowCrossInstanceReload.set(session.settings, true);
		const sawDialog = Promise.withResolvers<void>();
		let switching = true;
		let dialog = false;
		await listenForSessionReload(
			session,
			async () => {
				swaps.push(session.sessionManager.getSessionId());
				return null;
			},
			() => false,
			() => {
				if (dialog) sawDialog.resolve();
				return switching || dialog;
			},
		);
		expect(await reloadSessions()).toEqual([{ pid: process.pid, status: "queued" }]);
		expect(await session.newSession()).toBe(true);
		const current = session.sessionManager.getSessionId();
		expect(current).not.toBe(original);
		dialog = true;
		switching = false;
		await sawDialog.promise;
		const manual = session.reloadAll(async () => {
			swaps.push(session.sessionManager.getSessionId());
		});
		expect(swaps).toEqual([]);
		dialog = false;
		expect((await manual).errors).toEqual([]);
		expect(swaps).toEqual([current]);
	} finally {
		restore();
	}
});

test("a session switch waits for a paused swap without blocking a switch from its own hook", async () => {
	await using dir = await TempDir.create("@omp-reload-transition-");
	const events: string[] = [];
	await using host = await createTestSession(dir.path(), {
		extensions: [
			pi =>
				pi.on("session_before_switch", () => {
					events.push("switch");
				}),
		],
	});
	const { session } = host;
	const started = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const swap = session.reloadAll(async () => {
		started.resolve();
		await resume.promise;
		events.push("nested");
		await session.newSession();
		events.push("swapped");
	}, true);
	await started.promise;
	const outside = handleRpcSessionChange(session, { type: "new_session" });
	resume.resolve();
	await swap;
	expect(await outside).toEqual({ type: "new_session", data: { cancelled: false } });
	expect(events).toEqual(["nested", "switch", "swapped", "switch"]);
});

test("revoking a queued host reload leaves the prompt head untouched", async () => {
	await using dir = await TempDir.create("@omp-reload-revoked-");
	const restore = __saveDirsForTests();
	try {
		setAgentDir(dir.path());
		await using host = await createTestSession(dir.path());
		const { session, settings } = host;
		cfgSessionAllowCrossInstanceReload.set(settings, true);
		const requests = vi.spyOn(session, "reloadAll");
		const fold = vi.spyOn(session, "foldHead");
		await listenForSessionReload(
			session,
			() => session.reloadSources(true),
			() => false,
			() => true,
		);
		expect(await reloadSessions()).toEqual([{ pid: process.pid, status: "queued" }]);
		cfgSessionAllowCrossInstanceReload.set(settings, false);
		await requests.mock.results[0].value;
		expect(fold).not.toHaveBeenCalled();
	} finally {
		restore();
	}
});

test("applied reports a successful swap even when the host reports a startup hook error", async () => {
	await using dir = await TempDir.create("@omp-reload-start-");
	const restore = __saveDirsForTests();
	try {
		setAgentDir(dir.path());
		const file = dir.join("start.ts");
		await Bun.write(file, extensionSource("before"));
		await using host = await createTestSession(dir.path(), { additionalExtensionPaths: [file] });
		const { session, errors } = host;
		cfgSessionAllowCrossInstanceReload.set(session.settings, true);
		await listenForSessionReload(
			session,
			() => session.reloadSources(true),
			() => false,
			() => false,
		);
		await Bun.write(
			file,
			`export default pi => pi.on("session_start", () => { throw new Error("startup failed"); });`,
		);
		expect(await reloadSessions()).toEqual([{ pid: process.pid, status: "applied" }]);
		expect(session.getAllToolNames()).not.toContain("extension_before");
		expect(errors).toContainEqual(expect.objectContaining({ event: "session_start" }));
	} finally {
		restore();
	}
});

test("a project cannot opt its host into reloads", async () => {
	await using dir = await TempDir.create("@omp-reload-project-");
	const restore = __saveDirsForTests();
	try {
		setAgentDir(dir.join("agent"));
		await Bun.write(dir.join(".omp", "config.yml"), "session: { allowCrossInstanceReload: true }\n");
		const settings = await Settings.loadReadOnly({ cwd: dir.path(), agentDir: dir.join("agent") });
		expect(cfgSessionAllowCrossInstanceReload.provenance(settings)).toBe("project");
		await using host = await createTestSession(dir.path(), { settings });
		const { session } = host;
		await listenForSessionReload(
			session,
			() => session.reloadSources(true),
			() => false,
			() => false,
		);
		expect(await reloadSessions()).toEqual([]);
	} finally {
		restore();
	}
});

test("turning off cross-instance requests cannot cancel a joined local reload", async () => {
	await using dir = await TempDir.create("@omp-reload-disabled-");
	const restore = __saveDirsForTests();
	try {
		setAgentDir(dir.path());
		await using host = await createTestSession(dir.path());
		const { session, settings } = host;
		const swaps: string[] = [];
		const listen = () =>
			listenForSessionReload(
				session,
				async () => {
					swaps.push("remote");
					return null;
				},
				() => false,
				() => true,
			);
		cfgTaskCrossInstance.set(settings, true);
		await listen();
		expect(await reloadSessions()).toEqual([]);
		cfgSessionAllowCrossInstanceReload.set(settings, true);
		cfgTaskCrossInstance.set(settings, false);
		await listen();
		expect(await reloadSessions()).toEqual([]);
		cfgTaskCrossInstance.set(settings, true);
		await listen();
		expect(await reloadSessions()).toEqual([{ pid: process.pid, status: "queued" }]);
		cfgTaskCrossInstance.set(settings, false);
		await session.reloadAll(async () => {
			swaps.push("manual");
		});
		expect(swaps).toEqual(["manual"]);
	} finally {
		restore();
	}
});

test("a reload during a reply waits for the agent to yield and holds new prompts until it is done", async () => {
	await using dir = await TempDir.create("@omp-queued-reload-");
	const file = dir.join("queued.ts");
	await Bun.write(file, extensionSource("v1"));
	await using testSession = await createTestSession(dir.path(), { additionalExtensionPaths: [file] });
	const { session, modelRegistry } = testSession;
	vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const offered: string[][] = [];
	const events: string[] = [];
	session.agent.streamFn = createMockModel({
		handler: async context => {
			offered.push((context.tools ?? []).map(tool => tool.name).filter(name => name.startsWith("extension_")));
			started.resolve();
			if (offered.length === 1) await reply.promise;
			events.push("reply");
			return { content: ["ok"] };
		},
	}).stream;

	const first = session.prompt("one");
	await started.promise;
	await Bun.write(file, extensionSource("v2"));
	const reload = (name: string) => async () => {
		events.push(name);
		const result = await session.reloadSources(true);
		events.push(`${name} done`);
		return result;
	};
	const restore = __saveDirsForTests();
	const sawCompaction = Promise.withResolvers<void>();
	let compacting = false;
	Object.defineProperty(session, "isCompacting", {
		configurable: true,
		get() {
			if (compacting) sawCompaction.resolve();
			return compacting;
		},
	});
	try {
		setAgentDir(dir.path());
		cfgSessionAllowCrossInstanceReload.set(session.settings, true);
		await listenForSessionReload(
			session,
			reload("first"),
			() => false,
			() => false,
		);
		expect(await reloadSessions()).toEqual([{ pid: process.pid, status: "queued" }]);
		expect(session.getAllToolNames()).toContain("extension_v1");
		// Compaction takes over just as the agent yields. Neither caller may
		// lose its reload, hold up the compaction, or run the swap twice.
		const queued = session.reloadAll(reload("first"), true);
		const joined = session.reloadAll(reload("second"));
		compacting = true;
		reply.resolve();
		await first;
		await sawCompaction.promise;
		expect(events).toEqual(["reply"]);
		compacting = false;
		const outcome = await queued;
		expect(outcome.errors).toEqual([]);
		expect(await joined).toBe(outcome);
	} finally {
		compacting = false;
		restore();
		reply.resolve();
	}

	const swapping = Promise.withResolvers<void>();
	session.yieldQueue.register<string>("reload-probe", {
		build: entries => ({ role: "user", content: entries.join(), timestamp: Date.now() }),
	});
	const next = session.reloadAll(() => {
		// What a finished background job does: with no turn running it starts one.
		session.yieldQueue.enqueue("reload-probe", "job result");
		swapping.resolve();
		return reload("third")();
	});
	await swapping.promise;
	expect(session.reloadWouldWait).toBe(true);
	await session.prompt("two");
	await next;
	await session.waitForIdle();
	expect(events.slice(0, 6)).toEqual(["reply", "first", "first done", "third", "third done", "reply"]);
	expect(offered.slice(1).every(names => names.join() === "extension_v2")).toBe(true);
	expect(JSON.stringify(session.messages)).toContain("job result");
}, 30_000);

test("reload picks up edited, added, broken and removed standalone tools, and later sessions share them", async () => {
	await using dir = await TempDir.create("@omp-tool-reload-");
	const cwd = dir.join("project");
	vi.spyOn(os, "homedir").mockReturnValue(dir.path());
	const file = (name: string) => path.join(cwd, ".omp", "tools", `${name}.ts`);
	const source = (name: string) => `import { text } from "../lib/text";
		export default api => ({ name: "${name}", description: text, parameters: api.typebox.Type.Object({}),
			execute: async () => ({ content: [] }) });`;
	const helper = path.join(cwd, ".omp", "lib", "text.ts");
	await Bun.write(helper, `export const text = "v1";`);
	await Bun.write(file("alpha"), source("alpha"));
	await using testSession = await createTestSession(cwd, { disableExtensionDiscovery: false });
	const { session, runner } = testSession;
	expect(session.getToolByName("alpha")?.description).toBe("v1");

	await Bun.write(helper, `export const text = "v2";`);
	await Bun.write(file("beta"), source("beta"));
	expect((await runner.reloadExtensions())?.errors).toEqual([]);
	expect(session.getToolByName("alpha")?.description).toBe("v2");
	expect(session.getEnabledToolNames()).toContain("beta");
	const shared = await loadCustomTools([{ path: file("alpha") }], cwd, []);
	expect(shared.tools.map(loaded => loaded.tool.description)).toEqual(["v2"]);

	await fs.rm(file("alpha"));
	await Bun.write(file("beta"), "export default (");
	await Bun.write(file("gamma"), "export default (");
	const failed = (await runner.reloadExtensions())?.errors.map(error => path.basename(error.path));
	expect(failed?.sort()).toEqual(["beta.ts", "gamma.ts"]);
	expect(session.getAllToolNames()).not.toContain("alpha");
	expect(session.getToolByName("beta")?.description).toBe("v2");
}, 30_000);

test("reload follows a symlinked extension to its new target even when file times match", async () => {
	await using dir = await TempDir.create("@omp-symlink-reload-");
	const cwd = dir.join("project");
	vi.spyOn(os, "homedir").mockReturnValue(dir.path());
	const link = path.join(cwd, ".omp", "extensions", "probe");
	await fs.mkdir(path.dirname(link), { recursive: true });
	// Nix gives every store file the same mtime.
	const store = async (version: string) => {
		const target = dir.join("store", version);
		await Bun.write(path.join(target, "index.ts"), extensionSource(version));
		await fs.utimes(path.join(target, "index.ts"), 1, 1);
		return target;
	};
	await fs.symlink(await store("v1"), link, "junction");
	await using testSession = await createTestSession(cwd, { disableExtensionDiscovery: false });
	const { session, runner } = testSession;
	expect(session.getAllToolNames()).toContain("extension_v1");

	await fs.unlink(link);
	await fs.symlink(await store("v2"), link, "junction");
	expect((await runner.reloadExtensions())?.errors).toEqual([]);

	expect(session.getAllToolNames()).toContain("extension_v2");
	expect(session.getAllToolNames()).not.toContain("extension_v1");
}, 30_000);

test("reload clears old timers and distinguishes reload from real shutdown", async () => {
	await using dir = await TempDir.create("@omp-timer-reload-");
	const ticks = vi.fn();
	const lifecycle: string[] = [];
	await using testSession = await createTestSession(dir.path(), {
		extensions: [
			pi => {
				pi.on("session_shutdown", event => void lifecycle.push(event.reason ?? "unset"));
				pi.on("session_start", (_event, ctx) => {
					if (vi.isFakeTimers()) ctx.setInterval(ticks, 1000);
				});
			},
		],
	});
	const { runner } = testSession;
	vi.useFakeTimers();
	await runner.emit({ type: "session_start" });
	vi.advanceTimersByTime(1000);
	expect(ticks).toHaveBeenCalledTimes(1);
	await runner.reloadExtensions();
	vi.advanceTimersByTime(1000);
	expect(ticks).toHaveBeenCalledTimes(2);
	vi.useRealTimers();
	await testSession.session.dispose();
	expect(lifecycle).toEqual(["reload", "shutdown"]);
}, 30_000);

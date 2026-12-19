import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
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
	expect(errors).toEqual([]);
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

test("the slash command reports a broken import and withdraws its old tool", async () => {
	await using dir = await TempDir.create("@omp-broken-reload-");
	const file = dir.join("broken-edit.ts");
	await Bun.write(file, extensionSource("good"));
	await using testSession = await createTestSession(dir.path(), { additionalExtensionPaths: [file] });
	const { session, runner, sessionManager, settings } = testSession;
	expect(session.getAllToolNames()).toContain("extension_good");
	await Bun.write(file, "export default function (");
	const output: string[] = [];
	const result = await executeAcpBuiltinSlashCommand("/reload-plugins", {
		session,
		sessionManager,
		settings,
		cwd: dir.path(),
		output: text => void output.push(text),
		refreshCommands: () => {},
		reloadPlugins: async restart => (restart ? runner.reloadExtensions() : null),
	});
	expect(result).toMatchObject({ consumed: true, failed: true });
	expect(output.join("\n")).toContain("broken-edit.ts");
	expect(session.getToolByName("extension_good")).toBeUndefined();
	await Bun.write(file, extensionSource("recovered"));
	expect((await runner.reloadExtensions())?.errors).toEqual([]);
	expect(session.getAllToolNames()).toContain("extension_recovered");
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

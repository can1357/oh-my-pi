import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-ai";
import { type FileEntry, parseSessionEntries } from "@oh-my-pi/pi-coding-agent";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";
import { e2eApiKey } from "./utilities";

/**
 * Remove one fixture's temp home. The daemon the child started is isolated
 * inside it (`OMP_DAEMON_DIR`) and exits about `OMP_DAEMON_IDLE_GRACE_MS`
 * after the child's connection closes, so a briefly-still-running daemon can
 * race the removal: retry that window, then let the failure surface.
 */
async function removeSessionDir(sessionDir: string): Promise<void> {
	const deadline = Date.now() + 2_000;
	for (;;) {
		try {
			fs.rmSync(sessionDir, { recursive: true, force: true });
			return;
		} catch (error) {
			if (Date.now() >= deadline) throw error;
			await Bun.sleep(50);
		}
	}
}

describe.skipIf(!e2eApiKey("ANTHROPIC_API_KEY"))("RPC mode", () => {
	let client: RpcClient;
	let sessionDir: string;

	beforeEach(async () => {
		sessionDir = path.join(os.tmpdir(), `omp-rpc-test-${Snowflake.next()}`);
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "..", "dist", "cli.js")],
			cwd: path.join(import.meta.dir, ".."),
			env: { PI_CODING_AGENT_DIR: sessionDir },
			provider: "anthropic",
			model: "claude-sonnet-4-5",
		});
		await client.start();
	}, 30_000);

	afterEach(async () => {
		await client.stop();
		if (fs.existsSync(sessionDir)) removeSyncWithRetries(sessionDir);
	});

	async function journal(): Promise<FileEntry[]> {
		const sessions = path.join(sessionDir, "sessions");
		const cwdDir = path.join(sessions, fs.readdirSync(sessions)[0]);
		const files = fs.readdirSync(cwdDir).filter(file => file.endsWith(".jsonl"));
		expect(files).toHaveLength(1);
		return parseSessionEntries(await Bun.file(path.join(cwdDir, files[0])).text());
	}

	test("reports initial state and fast mode transitions", async () => {
		expect(await client.getState()).toMatchObject({
			model: { provider: "anthropic", id: "claude-sonnet-4-5" },
			isStreaming: false,
			messageCount: 0,
			tokensPerSecond: null,
		});
		for (const active of [true, false]) {
			expect(await client.setFastMode(active)).toEqual({ enabled: active, active });
			expect(await client.getState()).toMatchObject({ fastModeEnabled: active, fastModeActive: active });
		}
	});

	test("delivers bash output to the assistant and persists bash and both turn messages", async () => {
		const token = `unique-${Snowflake.next()}`;
		expect(await client.getLastAssistantText()).toBeUndefined();
		const bash = await client.bash(`echo ${token}`);
		expect(bash).toMatchObject({ exitCode: 0, cancelled: false });
		expect(bash.output.trim()).toBe(token);
		const events = await client.promptAndWait("Reply with the exact output of the echo command, nothing else.");
		const assistant = events.find(event => event.type === "message_end" && event.message.role === "assistant");
		if (assistant?.type !== "message_end" || assistant.message.role !== "assistant") {
			throw new Error("Expected assistant message_end event");
		}
		expect(assistant.message.content.find(content => content.type === "text")?.text).toContain(token);
		expect(await client.getLastAssistantText()).toContain(token);

		const entries = await journal();
		expect(entries[0].type).toBe("session");
		const roles = entries.filter(entry => entry.type === "message").map(entry => entry.message.role);
		expect(roles).toEqual(expect.arrayContaining(["bashExecution", "user", "assistant"]));
		expect(roles.filter(role => role === "bashExecution")).toHaveLength(1);
		const bashEntry = entries.find(entry => entry.type === "message" && entry.message.role === "bashExecution");
		expect(bashEntry).toMatchObject({ message: { output: expect.stringContaining(token) } });
	}, 90_000);

	test("persists manual compaction", async () => {
		await client.promptAndWait("Say hello");
		const result = await client.compact();
		expect(result.tokensBefore).toBeGreaterThan(0);
		expect(result.summary).not.toBe("");
		const entries = (await journal()).filter(entry => entry.type === "compaction");
		expect(entries.map(entry => entry.summary)).toEqual([result.summary]);
	}, 120_000);

	test("reports explicit and cycled thinking levels", async () => {
		await client.setThinkingLevel(Effort.High);
		expect((await client.getState()).thinkingLevel).toBe(Effort.High);
		const cycled = await client.cycleThinkingLevel();
		if (!cycled) throw new Error("Expected another thinking level");
		expect(cycled.level).not.toBe(Effort.High);
		expect((await client.getState()).thinkingLevel).toBe(cycled.level);
	});

	test("returns the selected model in the available models response", async () => {
		const models = await client.getAvailableModels();
		const selected = models.find(model => model.provider === "anthropic" && model.id === "claude-sonnet-4-5");
		expect(selected?.contextWindow).toBeGreaterThan(0);
		expect(typeof selected?.reasoning).toBe("boolean");
	});

	test("reports turn counts, exports the session, and clears messages when starting over", async () => {
		await client.promptAndWait("Hello");
		const stats = await client.getSessionStats();
		expect(stats).toMatchObject({ sessionFile: expect.any(String), sessionId: expect.any(String) });
		expect(stats.userMessages).toBeGreaterThanOrEqual(1);
		expect(stats.assistantMessages).toBeGreaterThanOrEqual(1);
		const result = await client.exportHtml();
		expect(result.path).toMatch(/\.html$/);
		expect(await Bun.file(result.path).exists()).toBe(true);
		await client.newSession();
		expect((await client.getState()).messageCount).toBe(0);
	}, 90_000);
});

describe.each([
	{ provider: "anthropic", model: "claude-sonnet-4-5", key: "ANTHROPIC_API_KEY", supported: true },
	{ provider: "openrouter", model: "anthropic/claude-sonnet-4.5", key: "OPENROUTER_API_KEY", supported: false },
])("RPC Fast support for $provider Claude", ({ provider, model, key, supported }) => {
	let client: RpcClient;
	let sessionDir: string;

	beforeEach(async () => {
		sessionDir = path.join(os.tmpdir(), `omp-rpc-fast-support-test-${Snowflake.next()}`);
		await fs.promises.mkdir(sessionDir, { recursive: true });
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")],
			cwd: sessionDir,
			env: {
				HOME: path.join(sessionDir, "home"),
				XDG_CONFIG_HOME: path.join(sessionDir, "config"),
				XDG_DATA_HOME: path.join(sessionDir, "data"),
				XDG_CACHE_HOME: path.join(sessionDir, "cache"),
				PI_CODING_AGENT_DIR: sessionDir,
				// The child's daemon lives inside this temp home and exits about 1ms after it
				// idles, so it is never the user's shared daemon and cannot outlive the fixture.
				OMP_DAEMON_DIR: path.join(sessionDir, "daemon"),
				OMP_DAEMON_IDLE_GRACE_MS: "1",
				[key]: "test-key",
			},
			provider,
			model,
		});
	});

	afterEach(async () => {
		await client.stop();
		await removeSessionDir(sessionDir);
	});

	test(`reports fastModeSupported ${supported} and ${supported ? "turns Fast on" : "refuses to turn Fast on"}`, async () => {
		await client.start();
		expect((await client.getState()).fastModeSupported).toBe(supported);

		if (supported) {
			expect(await client.setFastMode(true)).toEqual({ enabled: true, active: true });
		} else {
			expect(await rejectionOf(client.setFastMode(true))).toMatchObject({
				message: "Fast mode is unavailable for the current model.",
			});
			expect((await client.getState()).fastModeEnabled).toBe(false);
		}
	}, 90_000);
});

describe("RPC fast mode with unsupported Fireworks model and priority tier", () => {
	let client: RpcClient;
	let sessionDir: string;

	beforeEach(async () => {
		sessionDir = path.join(os.tmpdir(), `omp-rpc-fast-mode-test-${Snowflake.next()}`);
		await Bun.write(path.join(sessionDir, "config.yml"), ["providers:", "  fireworksTier: priority", ""].join("\n"));
		// Startup discovery stays inside the temp dir: the developer's home and this repo's
		// context, plugins, and model caches are not part of the contract and slow the cold start.
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts")],
			cwd: sessionDir,
			env: {
				HOME: path.join(sessionDir, "home"),
				XDG_CONFIG_HOME: path.join(sessionDir, "config"),
				XDG_DATA_HOME: path.join(sessionDir, "data"),
				XDG_CACHE_HOME: path.join(sessionDir, "cache"),
				PI_CODING_AGENT_DIR: sessionDir,
				// The child's daemon lives inside this temp home and exits about 1ms after it
				// idles, so it is never the user's shared daemon and cannot outlive the fixture.
				OMP_DAEMON_DIR: path.join(sessionDir, "daemon"),
				OMP_DAEMON_IDLE_GRACE_MS: "1",
				FIREWORKS_API_KEY: "test-fireworks-key",
			},
			provider: "fireworks",
			model: "deepseek-v4-flash",
		});
	});

	afterEach(async () => {
		await client.stop();
		await removeSessionDir(sessionDir);
	});

	test("rejects enable but disable preserves Fireworks priority activity", async () => {
		await client.start();

		expect(await rejectionOf(client.setFastMode(true))).toMatchObject({
			message: "Fast mode is unavailable for the current model.",
		});

		const disabled = await client.setFastMode(false);
		expect(disabled).toEqual({ enabled: false, active: true });

		const state = await client.getState();
		expect(state.fastModeEnabled).toBe(false);
		expect(state.fastModeActive).toBe(true);
	}, 30000);
});

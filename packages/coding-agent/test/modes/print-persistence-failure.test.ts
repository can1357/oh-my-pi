import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { disposeSessionQuietly } from "../../src/main";
import { formatPersistenceFailure } from "../../src/modes/persistence-failure";
import { runPrintMode } from "../../src/modes/print-mode";
import { registerRpcPersistenceSurface } from "../../src/modes/rpc/rpc-mode";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";

const error = "ENOSPC: no space left on device";
const prefix = "Session persistence failed: ";
const assistant = { role: "assistant", content: [], stopReason: "stop", timestamp: 1 } as unknown as AssistantMessage;
const cleanup: Array<() => unknown> = [];

afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function tempDir() {
	const dir = TempDir.createSync("pi-persistence-surface-");
	cleanup.push(() => dir.remove());
	return dir.path();
}

async function store() {
	const dir = tempDir();
	const manager = SessionManager.create(dir, path.join(dir, "sessions"));
	await manager.ensureOnDisk();
	manager.appendMessage({ ...assistant, content: [{ type: "text", text: "seed" }] });
	return manager;
}

function append(manager: SessionManager, content = "failed user message") {
	manager.appendMessage({ role: "user", content, timestamp: 2 });
}

function failWrites() {
	const failure = spyOn(fs, "writeSync").mockImplementation(() => {
		throw Object.assign(new Error(error), { code: "ENOSPC" });
	});
	cleanup.push(() => failure.mockRestore());
	return failure;
}

function captureStderr(broken = false) {
	const chunks: string[] = [];
	const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
		const text = String(chunk);
		if (!broken || text.includes("Session persistence")) chunks.push(text);
		if (broken && text.includes("Session persistence"))
			throw Object.assign(new Error("broken pipe"), { code: "EPIPE" });
		return true;
	});
	cleanup.push(() => spy.mockRestore());
	return {
		text: () => chunks.join(""),
		diagnostics: () =>
			chunks
				.join("")
				.split("\n")
				.filter(line => line.includes(prefix)),
		attempted: chunks,
	};
}

function session(manager: SessionManager, overrides: Partial<AgentSession> = {}): AgentSession {
	return {
		subscribe: () => {},
		settings: Settings.isolated(),
		sessionManager: manager,
		getLastAssistantMessage: () => assistant,
		disableStopTimeTodoReminders: () => {},
		restorePrePlanServiceTiers: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		setTextOutput: () => {},
		waitForAdvisorCatchup: async () => true,
		prompt: async () => {
			append(manager);
		},
		dispose: once(() => manager.close()),
		...overrides,
	} as unknown as AgentSession;
}

// AgentSession.dispose() memoizes even a rejected close.
function once(close: () => Promise<void>) {
	let call: Promise<void> | undefined;
	return () => (call ??= close());
}

const prompt = { mode: "text", initialMessage: "hello" } as const;

describe("headless persistence failure (#11493)", () => {
	it.each(["live", "latched", "broken stderr"] as const)("fails print mode with %s write failure", async condition => {
		const manager = await store();
		const failure = failWrites();
		if (condition === "latched") append(manager);
		const broken = condition === "broken stderr";
		const stderr = captureStderr(broken);
		const code = await runPrintMode(session(manager), condition === "latched" ? { mode: "text" } : prompt);

		expect(code).toBe(1);
		expect(stderr.diagnostics()).toHaveLength(1);
		expect(stderr.diagnostics()[0]).toContain("ENOSPC");
		expect(stderr.text()).not.toContain("\x1b");
		if (broken) expect(stderr.attempted).toHaveLength(2);
		failure.mockRestore();
		expect(() => manager.flushSync()).toThrow("ENOSPC");
	});

	it("reports a recovered write failure as retryable and persists both messages", async () => {
		const manager = await store();
		const failedWrite = failWrites();
		const stderr = captureStderr();
		const code = await runPrintMode(
			session(manager, {
				prompt: async () => {
					append(manager, "before retry");
					failedWrite.mockRestore();
					append(manager, "after retry");
					return true;
				},
			}),
			prompt,
		);

		expect(code).toBe(0);
		expect(stderr.diagnostics()).toHaveLength(1);
		expect(stderr.diagnostics()[0]).toContain("Writes are retried");
		expect(stderr.text()).not.toContain("not durable");
		const transcript = await Bun.file(manager.getSessionFile()!).text();
		expect(transcript).toContain("before retry");
		expect(transcript).toContain("after retry");
	});

	it("prints a session move as a home-relative warning without failing the run", async () => {
		const dir = tempDir();
		const creator = SessionManager.create(dir, dir);
		await creator.ensureOnDisk();
		const original = creator.getSessionFile()!;
		const originalId = creator.getSessionId();
		await creator.close();

		// Simulate another live process still owning this session.
		const storage = new FileSessionStorage();
		const claim = storage.claimSession.bind(storage);
		const claimed = spyOn(storage, "claimSession").mockImplementation((id, file) =>
			id === originalId ? null : claim(id, file),
		);
		const home = spyOn(os, "homedir").mockReturnValue(dir);
		cleanup.push(
			() => claimed.mockRestore(),
			() => home.mockRestore(),
		);
		const manager = await SessionManager.open(original, dir, storage, { suppressBreadcrumb: true });
		const stderr = captureStderr();
		expect(await runPrintMode(session(manager), prompt)).toBe(0);

		const moved = manager.getSessionFile()!;
		expect(moved).not.toBe(original);
		const warning = stderr
			.text()
			.split("\n")
			.find(line => line.startsWith("Warning: "));
		expect(warning).toContain(`~/${path.basename(original)}`);
		expect(warning).toContain(`~/${path.basename(moved)}`);
		expect(warning).not.toContain(dir);
		expect(stderr.diagnostics()).toEqual([]);
	});

	it("does not misattribute a later unrelated dispose error", async () => {
		const manager = await store();
		const failedWrite = failWrites();
		captureStderr();
		const unrelated = new Error("unrelated dispose failure");
		await expect(
			runPrintMode(
				session(manager, {
					prompt: async () => {
						append(manager);
						failedWrite.mockRestore();
						append(manager);
						return true;
					},
					dispose: async () => {
						await manager.close();
						throw unrelated;
					},
				}),
				prompt,
			),
		).rejects.toBe(unrelated);
	});

	it.each(["live", "latched"])(
		"sends a %s write failure as an RPC notice without a session listener",
		async timing => {
			const manager = await store();
			failWrites();
			if (timing === "latched") append(manager);
			const frames: unknown[] = [];
			const stderr = captureStderr();
			registerRpcPersistenceSurface({ sessionManager: manager }, frame => {
				frames.push(frame);
			});
			if (timing === "live") append(manager);

			expect(frames).toEqual([
				expect.objectContaining({
					type: "notice",
					level: "error",
					source: "session-persistence",
					message: expect.stringMatching(/^Session persistence failed: [^\n]*ENOSPC[^\n]*$/),
				}),
			]);
			expect(stderr.text()).toContain("ENOSPC");
		},
	);

	it("collapses tabs, newlines, and ANSI in a persistence diagnostic", () => {
		const formatted = formatPersistenceFailure("ENOSPC:\tdisk full\n\x1b[31mretry later\x1b[0m");
		expect(formatted).toStartWith(`${prefix}ENOSPC:`);
		expect(formatted).not.toMatch(/[\t\n\x1b]/);
	});

	it("settles a cached dispose rejection without rethrowing into the fatal handler", async () => {
		const dispose = once(async () => {
			throw Object.assign(new Error(error), { code: "ENOSPC" });
		});
		const session = { dispose } as AgentSession;
		await expect(session.dispose()).rejects.toThrow("ENOSPC");
		await expect(disposeSessionQuietly(session)).resolves.toBeUndefined();
	});
});

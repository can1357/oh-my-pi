import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { smokeTestSyncWorker, syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { getOverallStats } from "@oh-my-pi/omp-stats/rollup";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-sync-serial-");

afterEach(() => {
	vi.restoreAllMocks();
});

/** Writes one assistant turn to `<sessions>/--tmp--sync-serial/session.jsonl` and returns its folder. */
async function writeSessionFile(includeCost = true): Promise<string> {
	const folder = path.join(getSessionsDir(), "--tmp--sync-serial");
	const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 };
	const message = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5.4",
		usage: includeCost ? { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } : usage,
		stopReason: "stop",
		timestamp: Date.now(),
		duration: 10,
		ttft: 5,
	};
	const entry = { type: "message", id: "assistant-1", parentId: null, timestamp: new Date().toISOString(), message };
	await Bun.write(path.join(folder, "session.jsonl"), `${JSON.stringify(entry)}\n`);
	return folder;
}

describe("stats sync serial mode", () => {
	it("honors workers: 1 without spawning a worker, pricing legacy usage without a cost breakdown", async () => {
		await writeSessionFile(false);
		const workerSpy = vi.spyOn(globalThis, "Worker");

		expect(await syncAllSessions({ workers: 1 })).toEqual({ processed: 1, files: 1 });
		const overall = getOverallStats();
		expect(overall.totalRequests).toBe(1);
		expect(overall.totalCost).toBeGreaterThan(0);
		expect(workerSpy).not.toHaveBeenCalled();
	});

	it("stays off workers on macOS: serial parser by default, smoke test skips its worker spawn", async () => {
		await writeSessionFile();
		vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
		const workerSpy = vi.spyOn(globalThis, "Worker").mockImplementation(() => {
			throw new Error("worker should not be created on darwin");
		});

		expect((await syncAllSessions()).files).toBe(1);
		expect(getOverallStats().totalRequests).toBe(1);
		// Keeps omp --smoke-test off the macOS abort surface.
		await expect(smokeTestSyncWorker()).resolves.toBeUndefined();
		expect(workerSpy).not.toHaveBeenCalled();
	});

	it("skips gc compress scratch copies but keeps transcripts in other dot directories", async () => {
		const folder = await writeSessionFile();
		const session = path.join(folder, "session.jsonl");
		await fs.mkdir(path.join(folder, ".omp-gc-compress-a1b2c3"));
		await fs.mkdir(path.join(folder, "session", ".runs"), { recursive: true });
		await fs.copyFile(session, path.join(folder, ".omp-gc-compress-a1b2c3", "session.jsonl"));
		await fs.copyFile(session, path.join(folder, "session", ".runs", "child.jsonl"));

		expect((await syncAllSessions({ workers: 1 })).files).toBe(2);
	});

	it("skips `local/` artifact checkouts and their symlink loops while keeping the real transcript", async () => {
		const folder = await writeSessionFile();
		const session = path.join(folder, "session.jsonl");
		// A `local://` artifact checkout: a pnpm-style symlinked directory tree whose
		// links loop back on themselves (#22253). A full scan must neither enter it nor
		// count the transcript copy staged inside it.
		const artifact = path.join(folder, "local", "checkout");
		await fs.mkdir(path.join(artifact, "packages", "pkg"), { recursive: true });
		await fs.copyFile(session, path.join(artifact, "packages", "pkg", "session.jsonl"));
		await fs.symlink("../../..", path.join(artifact, "packages", "pkg", "loop"), "dir");
		await fs.mkdir(path.join(folder, "node_modules", "dep"), { recursive: true });
		await fs.copyFile(session, path.join(folder, "node_modules", "dep", "session.jsonl"));

		expect(await syncAllSessions({ workers: 1 })).toEqual({ processed: 1, files: 1 });
		expect(getOverallStats().totalRequests).toBe(1);
	});

	it("applies the same artifact exclusions to explicit watcher-triggered files", async () => {
		const folder = await writeSessionFile();
		const session = path.join(folder, "session.jsonl");
		const copy = path.join(folder, "local", "artifact.jsonl");
		await fs.mkdir(path.join(folder, "local"), { recursive: true });
		await fs.copyFile(session, copy);

		// The watcher can hand over a path under `local/`; it must not be parsed, while
		// the real transcript still is.
		expect(await syncAllSessions({ workers: 1, files: [copy] })).toEqual({ processed: 0, files: 0 });
		expect(await syncAllSessions({ workers: 1, files: [session] })).toEqual({ processed: 1, files: 1 });
	});

	it("spawns no worker for unchanged transcripts or a few already-tracked ones", async () => {
		const session = path.join(await writeSessionFile(), "session.jsonl");
		await syncAllSessions({ workers: 1 });
		vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const workerSpy = vi.spyOn(globalThis, "Worker");

		expect(await syncAllSessions({ workers: 2 })).toEqual({ processed: 0, files: 0 });
		await fs.appendFile(session, "\n");
		await syncAllSessions({ files: [session] });
		expect(workerSpy).not.toHaveBeenCalled();
	});

	it("spawns a worker pool when callers explicitly request workers: 2 with a single file", async () => {
		await writeSessionFile();
		const workerProbe = new Error("worker probe");
		const workerSpy = vi.spyOn(globalThis, "Worker").mockImplementation(() => {
			throw workerProbe;
		});

		await expect(syncAllSessions({ workers: 2 })).rejects.toBe(workerProbe);
		expect(workerSpy).toHaveBeenCalled();
	});
});

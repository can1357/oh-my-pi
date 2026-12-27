import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { getRecentRequests } from "@oh-my-pi/omp-stats/db";
import { StatsLive } from "@oh-my-pi/omp-stats/live";
import type { LiveStatus } from "@oh-my-pi/omp-stats/shared-types";
import { getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-live-external-");

afterEach(() => {
	vi.useRealTimers();
});

/** A transcript line holding one answered request. */
const reply = (id: string) =>
	`${JSON.stringify({
		type: "message",
		id,
		timestamp: "2026-09-07T12:00:00Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			stopReason: "stop",
			timestamp: 0,
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
		},
	})}\n`;

/** Start a sync (a full one by default) and resolve with the status emitted when it finishes. */
async function syncOnce(live: StatsLive, trigger = () => live.requestSync()): Promise<LiveStatus> {
	const { promise, resolve } = Promise.withResolvers<LiveStatus>();
	const before = live.status().sync.lastSyncedAt;
	const unsubscribe = live.subscribe(status => {
		if (status.sync.phase === "idle" && status.sync.lastSyncedAt !== before) resolve(status);
	});
	try {
		trigger();
		return await promise;
	} finally {
		unsubscribe();
	}
}

/** Sync, then fire any pending (throttled) version bump. */
async function syncAndFlush(live: StatsLive): Promise<number> {
	await syncOnce(live);
	vi.advanceTimersByTime(5_000);
	return live.status().version;
}

describe("StatsLive external writes", () => {
	it("bumps the version only when another connection committed since the last sync", async () => {
		vi.useFakeTimers();
		// Distinct lastSyncedAt per sync while the clock is frozen.
		let now = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => (now += 10_000));
		const live = new StatsLive();
		try {
			const baseline = await syncAndFlush(live);

			expect(await syncAndFlush(live)).toBe(baseline);

			const other = new Database(getStatsDbPath());
			other.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('external-writer-probe', '1')");
			other.close();

			expect(await syncAndFlush(live)).toBe(baseline + 1);
			expect(await syncAndFlush(live)).toBe(baseline + 1);
		} finally {
			live.stop();
			vi.restoreAllMocks();
		}
	});

	it("ingests an append no watch event reported, past a transcript deleted meanwhile", async () => {
		vi.useFakeTimers();
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => (now += 10_000));
		const live = new StatsLive();
		const dir = path.join(getSessionsDir(), "--tmp--live");
		const [deleted, running] = [path.join(dir, "a.jsonl"), path.join(dir, "b.jsonl")];
		try {
			// No sessions directory yet, so there is no watcher on any platform.
			await syncOnce(live, () => live.start());
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(deleted, reply("a1"));
			fs.writeFileSync(running, reply("b1"));
			await syncOnce(live);
			expect(getRecentRequests()).toHaveLength(2);

			fs.rmSync(deleted);
			fs.appendFileSync(running, reply("b2"));
			// Later than the first write even where the file clock is coarse.
			const later = fs.statSync(running).mtimeMs / 1000 + 1;
			fs.utimesSync(running, later, later);
			await syncOnce(live, () => vi.advanceTimersByTime(1_000));
			expect(getRecentRequests()).toHaveLength(3);
		} finally {
			live.stop();
			vi.restoreAllMocks();
		}
	});

	it("retries a transcript whose read failed without another write", async () => {
		vi.useFakeTimers();
		const live = new StatsLive();
		const file = path.join(getSessionsDir(), "--tmp--live", "session.jsonl");
		try {
			// No sessions directory yet, so there is no watcher on any platform.
			await syncOnce(live, () => live.start());
			vi.advanceTimersByTime(1_000);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, reply("a1"));
			await syncOnce(live);
			expect(getRecentRequests()).toHaveLength(1);

			fs.appendFileSync(file, reply("a2"));
			const later = fs.statSync(file).mtimeMs / 1000 + 1;
			fs.utimesSync(file, later, later);
			const read = vi
				.spyOn(fsPromises, "open")
				.mockRejectedValueOnce(Object.assign(new Error("EIO"), { code: "EIO" }));
			await syncOnce(live, () => vi.advanceTimersByTime(1_000));
			expect(read).toHaveBeenCalledTimes(1);
			expect(getRecentRequests()).toHaveLength(1);

			await syncOnce(live, () => vi.advanceTimersByTime(10_000));
			expect(getRecentRequests()).toHaveLength(2);
		} finally {
			live.stop();
			vi.restoreAllMocks();
		}
	});
});

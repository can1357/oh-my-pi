import { strict as assert } from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	findMostRecentNonEmptySession,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

class CountingStorage extends FileSessionStorage {
	reads = 0;
	bytes = 0;
	walks = 0;

	override readTextSlices(file: string, prefix: number, suffix: number): Promise<[string, string]> {
		this.reads++;
		this.bytes += prefix + suffix;
		return super.readTextSlices(file, prefix, suffix);
	}

	override scanLines(file: string, visit: (line: string) => boolean): Promise<void> {
		this.walks++;
		return super.scanLines(file, visit);
	}
}

function sessionId(rank: number): string {
	return `session-${String(rank).padStart(4, "0")}`;
}

async function prepare(dir: string, count: number): Promise<void> {
	const body = [
		{ type: "message", message: { role: "user", content: "question" } },
		{ type: "custom", data: "x".repeat(40 * 1024) },
		{ type: "message", message: { role: "assistant", content: "answer", stopReason: "stop" } },
	]
		.map(record => JSON.stringify(record))
		.join("\n");
	for (let rank = 1; rank <= count; rank++) {
		const id = sessionId(rank);
		const file = path.join(dir, `${id}.jsonl`);
		const header = { type: "session", id, cwd: "/repo", timestamp: "2026-01-01" };
		await Bun.write(file, `${JSON.stringify(header)}\n${body}\n`);
		const time = 1_800_000_000 - rank;
		await fs.utimes(file, time, time);
	}
}

function times(samples: number[]): string {
	samples.sort((a, b) => a - b);
	return `${samples[Math.floor(samples.length / 2)].toFixed(3)} [${samples[0].toFixed(3)}, ${samples.at(-1)?.toFixed(3)}]`;
}

async function measure(dir: string, rank: number | "nonempty", storage: FileSessionStorage): Promise<number> {
	const id = sessionId(rank === "nonempty" ? 1 : rank);
	const start = performance.now();
	const match = rank === "nonempty" ? undefined : await resolveResumableSession(id, "/repo", dir, storage);
	const file = rank === "nonempty" ? await findMostRecentNonEmptySession(dir, storage) : match?.session.path;
	const elapsed = performance.now() - start;
	assert.equal(file, rank === 0 ? undefined : path.join(dir, `${id}.jsonl`));
	if (rank !== "nonempty") assert.equal(match?.session.id, rank === 0 ? undefined : id);
	return elapsed;
}

for (const count of [512, 2048]) {
	await using root = await TempDir.create("session-first-match-");
	let dir = root.join("sessions");
	await prepare(dir, count);
	for (const rank of [1, 16, count, 0, "nonempty"] as const) {
		const samples = { cold: [] as number[], repeat: [] as number[] };
		const storage = new FileSessionStorage();
		const freshPath = async (suffix: string) => {
			// A fresh path misses the process-wide metadata cache without rewriting the fixtures.
			const next = root.join(`${rank}-${suffix}`);
			await fs.rename(dir, next);
			dir = next;
		};
		await freshPath("warmup");
		await measure(dir, rank, storage);
		for (let sample = 0; sample < 7; sample++) {
			await freshPath(String(sample));
			samples.cold.push(await measure(dir, rank, storage));
			samples.repeat.push(await measure(dir, rank, storage));
		}
		await freshPath("counters");
		const result = rank === 0 ? "miss" : `${sessionId(rank === "nonempty" ? 1 : rank)}.jsonl`;
		for (const [mode, values] of Object.entries(samples)) {
			const counter = new CountingStorage();
			await measure(dir, rank, counter);
			console.log(
				`N=${count} rank=${rank} result=${result} ${mode} ms=${times(values)} reads=${counter.reads} requestedBytes=${counter.bytes} scanLines=${counter.walks}`,
			);
		}
	}
}

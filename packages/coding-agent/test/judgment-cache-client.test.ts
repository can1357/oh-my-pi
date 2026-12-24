import { Database } from "bun:sqlite";
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { JudgmentRequest, NoulQuestion } from "@oh-my-pi/pi-ai";
import { type BilledAnswers, JudgmentCacheClient } from "@oh-my-pi/pi-coding-agent/judgment";
import { setInteractiveHost, TempDir } from "@oh-my-pi/pi-utils";

const MODEL = "test/judge";
const QUESTION: NoulQuestion = { type: "noul", instructions: "Is it done?" };

const request = (state: string, ids = ["done"]): JudgmentRequest => ({
	state,
	questions: Object.fromEntries(ids.map(id => [id, QUESTION])),
});
const billed = (ids = ["done"]): BilledAnswers => ({
	provider: "test",
	model: "judge",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	answers: Object.fromEntries(ids.map(id => [id, { type: "noul" as const, noul: 0.9 }])),
});

async function openClient(dbPath: string): Promise<JudgmentCacheClient> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const client = new JudgmentCacheClient(dbPath, resolve);
	await promise;
	return client;
}

/** Resolves on the next event loop task: a result that needs another thread or a timer comes later. */
function nextTask(): Promise<string> {
	const { promise, resolve } = Promise.withResolvers<string>();
	setImmediate(() => resolve("still waiting"));
	return promise;
}

describe("judgment cache client", () => {
	it("returns recorded answers under ids that name object members", async () => {
		using temp = TempDir.createSync("omp-judgment-shared-");
		const client = await openClient(temp.join("cache.db"));
		try {
			const ids = ["__proto__", "constructor", "done"];
			const first = await client.lookup(MODEL, request("state", ids));
			expect(Object.keys(first.answers)).toEqual([]);
			client.record(MODEL, first, request("state", ids).questions, billed(ids));
			const queued = await client.lookup(MODEL, request("state", ids));
			expect(Object.keys(queued.answers).sort()).toEqual(ids);
			await client.flush();
			const stored = await client.lookup(MODEL, request("state", ids));
			expect(Object.keys(stored.answers).sort()).toEqual(ids);
		} finally {
			await client.close();
		}
	});

	it("finds recorded answers while another connection holds up the writes", async () => {
		using temp = TempDir.createSync("omp-judgment-shared-");
		const dbPath = temp.join("cache.db");
		// An interactive host waits up to 5 s for a lock, longer than the lookups here take.
		const previousHost = setInteractiveHost(true);
		const client = await openClient(dbPath);
		using other = new Database(dbPath);
		try {
			const stored = await client.lookup(MODEL, request("stored"));
			client.record(MODEL, stored, { done: QUESTION }, billed());
			await client.flush();
			const unrelated = await client.lookup(MODEL, request("waiting"));
			other.run("BEGIN IMMEDIATE");
			client.record(MODEL, unrelated, { done: QUESTION }, billed());
			client.record(MODEL, stored, { next: QUESTION }, billed(["next"]));
			// On a loaded machine the thread that answers now may need longer to start than one lookup waits.
			for (let i = 0; i < 2; i++) {
				if ("done" in (await client.lookup(MODEL, request("stored"))).answers) break;
			}
			for (const state of ["stored", "stored", "waiting"]) {
				expect((await client.lookup(MODEL, request(state))).answers, state).toEqual(billed().answers);
			}
			const both = ["done", "next"];
			expect((await client.lookup(MODEL, request("stored", both))).answers).toEqual(billed(both).answers);
			other.run("COMMIT");
		} finally {
			await client.close();
			setInteractiveHost(previousHost);
		}
		expect(other.query<{ n: number }, []>("SELECT count(*) AS n FROM judgment_answer").get()?.n).toBe(3);
	}, 20_000);

	it("answers a lookup at once when the queued writes hold every answer", async () => {
		using temp = TempDir.createSync("omp-judgment-shared-");
		const dbPath = temp.join("cache.db");
		const previousHost = setInteractiveHost(true);
		const client = await openClient(dbPath);
		using other = new Database(dbPath);
		try {
			const cached = await client.lookup(MODEL, request("state"));
			other.run("BEGIN IMMEDIATE");
			client.record(MODEL, cached, { done: QUESTION }, billed());
			const found = await Promise.race([
				client.lookup(MODEL, request("state")).then(({ answers }) => answers),
				nextTask(),
			]);
			expect(found).toEqual(billed().answers);
			other.run("COMMIT");
		} finally {
			await client.close();
			setInteractiveHost(previousHost);
		}
	});

	it("does not wait a second time for writes that already used up the limit", async () => {
		using temp = TempDir.createSync("omp-judgment-shared-");
		const dbPath = temp.join("cache.db");
		const previousHost = setInteractiveHost(true);
		const client = await openClient(dbPath);
		using other = new Database(dbPath);
		try {
			const cached = await client.lookup(MODEL, request("state"));
			other.run("BEGIN IMMEDIATE");
			client.record(MODEL, cached, { done: QUESTION }, billed());
			vi.useFakeTimers();
			const flushed = client.flush();
			vi.advanceTimersByTime(3_000);
			await flushed;
			vi.useRealTimers();
			expect(await Promise.race([client.flush().then(() => "flushed"), nextTask()])).toBe("flushed");
			expect(await Promise.race([client.close().then(() => "closed"), nextTask()])).toBe("closed");
			other.run("COMMIT");
		} finally {
			vi.useRealTimers();
			await client.close();
			setInteractiveHost(previousHost);
		}
	});

	it("drops answers instead of queueing without limit while the database is blocked", async () => {
		using temp = TempDir.createSync("omp-judgment-shared-");
		const dbPath = temp.join("cache.db");
		const client = await openClient(dbPath);
		const cached = await client.lookup(MODEL, request("state"));
		using other = new Database(dbPath);
		other.run("BEGIN IMMEDIATE");
		for (let i = 0; i < 300; i++) {
			client.record(MODEL, { ...cached, stateId: i.toString(16).padStart(64, "0") }, { done: QUESTION }, billed());
		}
		other.run("COMMIT");
		await client.close();
		expect(other.query<{ n: number }, []>("SELECT count(*) AS n FROM judgment_state").get()?.n).toBe(256);
	});

	it("answers lookups with a miss when the database cannot be opened", async () => {
		using temp = TempDir.createSync("omp-judgment-shared-");
		fs.writeFileSync(temp.join("file"), "");
		const client = new JudgmentCacheClient(temp.join("file", "cache.db"));
		expect(Object.keys((await client.lookup(MODEL, request("state"))).answers)).toEqual([]);
		await client.close();
	});
});

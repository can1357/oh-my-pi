import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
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

describe("judgment cache client", () => {
	it("returns recorded answers under ids that name object members", async () => {
		using temp = TempDir.createSync("omp-judgment-shared-");
		const client = await openClient(temp.join("cache.db"));
		try {
			const ids = ["__proto__", "constructor", "done"];
			const first = await client.lookup(MODEL, request("state", ids));
			expect(Object.keys(first.answers)).toEqual([]);
			client.record(MODEL, first, request("state", ids).questions, billed(ids));
			const second = await client.lookup(MODEL, request("state", ids));
			expect(Object.keys(second.answers).sort()).toEqual(ids);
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
			client.record(MODEL, await client.lookup(MODEL, request("stored")), { done: QUESTION }, billed());
			await client.flush();
			const unrelated = await client.lookup(MODEL, request("waiting"));
			other.run("BEGIN IMMEDIATE");
			client.record(MODEL, unrelated, { done: QUESTION }, billed());
			// On a loaded machine the thread that answers now may need longer to start than one lookup waits.
			for (let i = 0; i < 2; i++) {
				if ("done" in (await client.lookup(MODEL, request("stored"))).answers) break;
			}
			for (const state of ["stored", "stored", "waiting"]) {
				expect((await client.lookup(MODEL, request(state))).answers, state).toEqual(billed().answers);
			}
			other.run("COMMIT");
		} finally {
			await client.close();
			setInteractiveHost(previousHost);
		}
		expect(other.query<{ n: number }, []>("SELECT count(*) AS n FROM judgment_answer").get()?.n).toBe(2);
	}, 20_000);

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

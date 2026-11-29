import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import "./setup";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { withBeam } from "@oh-my-pi/pi-mnemopi/mcp";
import { TempDir } from "@oh-my-pi/pi-utils";
import { environment, owned } from "./helpers/Umnemopi1";

const ALPHA = [1, 0, 0, 0];
const BETA = [0, 1, 0, 0];
const GAMMA = [0, 0, 1, 0];
const OTHER = [0, 0, 0, 1];
const ORIGINAL = "alpha facts about migration";
const UPDATED = "gamma postmortem";

function vector(text: string): number[] {
	if (text.includes("alpha")) return ALPHA;
	if (text.includes("beta")) return BETA;
	if (text.includes("gamma")) return GAMMA;
	return OTHER;
}

async function* embed(texts: readonly string[]): AsyncGenerator<number[][]> {
	yield texts.map(vector);
}

function embeddingStore(provider = embed) {
	return owned(new Mnemopi({ dbPath: ":memory:", embeddings: { provider } }));
}

function stored(db: Database): Map<string, number[]> {
	const rows = db
		.query<{ memory_id: string; embedding_json: string }, []>(
			"SELECT memory_id, embedding_json FROM memory_embeddings ORDER BY memory_id",
		)
		.all();
	return new Map(rows.map(row => [row.memory_id, JSON.parse(row.embedding_json) as number[]]));
}

function gate(text: string) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		started: started.promise,
		release: release.resolve,
		async *provider(texts: readonly string[]): AsyncGenerator<number[][]> {
			if (texts.includes(text)) {
				started.resolve();
				await release.promise;
			}
			yield* embed(texts);
		},
	};
}

describe("Mnemopi embedding population", () => {
	it("indexes embedText for embeddings and lexical recall without changing stored content", async () => {
		const sent: string[] = [];
		using memory = embeddingStore(async function* (texts) {
			sent.push(...texts);
			yield* embed(texts);
		});
		const raw = "[role: user]\nI prefer tabs\n[user:end]\n[role: assistant]\nThe parser never initializes";
		const embedText = "alpha clean projection about parser";
		const id = memory.remember(raw, { source: "coding-agent-transcript", memoryType: "episode", embedText });
		await memory.flushExtractions();
		expect(sent).toEqual([embedText]);
		expect(stored(memory.conn)).toEqual(new Map([[id, ALPHA]]));
		const lexicalOnly = { queryEmbedding: null };
		const [hit] = await memory.recall("clean projection", 5, lexicalOnly);
		expect(hit).toMatchObject({ id, content: raw });
		expect(await memory.recall("role", 5, lexicalOnly)).toEqual([]);
	});

	it("writes all batch vectors in one call and embeds the consolidated episode separately", async () => {
		let calls = 0;
		using memory = embeddingStore(async function* (texts) {
			calls++;
			yield* embed(texts);
		});
		const ids = withMnemopiRuntimeOptions(memory.runtimeOptions, () =>
			memory.beam.rememberBatch([
				{ content: "alpha launch checklist" },
				{ content: "beta migration plan" },
				{ content: "gamma postmortem" },
			]),
		);
		await memory.flushExtractions();
		expect(calls).toBe(1);
		expect(stored(memory.conn)).toEqual(
			new Map([
				[ids[0], ALPHA],
				[ids[1], BETA],
				[ids[2], GAMMA],
			]),
		);
		const episodicId = withMnemopiRuntimeOptions(memory.runtimeOptions, () =>
			memory.beam.consolidateToEpisodic("gamma summary", [ids[0]], "test", 0.7),
		);
		await memory.flushExtractions();
		expect(stored(memory.conn).get(episodicId)).toEqual(GAMMA);
	});

	it.each(["auto", "explicit null"] as const)("honors %s query embedding", async mode => {
		let calls = 0;
		using memory = embeddingStore(async function* (texts) {
			calls++;
			yield* embed(texts);
		});
		const id = memory.remember(ORIGINAL);
		await memory.flushExtractions();
		const auto = mode === "auto";
		const [hit] = await memory.recall("alpha", 3, auto ? {} : { queryEmbedding: null });
		expect(hit).toMatchObject({ id, dense_score: auto ? 1 : 0 });
		expect(calls).toBe(auto ? 2 : 1);
	});

	it.each(["already committed", "still pending"] as const)(
		"re-embeds an update when the original vector is %s",
		async timing => {
			const pending = gate(ORIGINAL);
			using memory = embeddingStore(timing === "still pending" ? pending.provider : embed);
			try {
				const id = memory.remember(ORIGINAL);
				if (timing === "still pending") await pending.started;
				else await memory.flushExtractions();
				const before = new Set(memory.beam.pendingExtractions);
				expect(memory.update(id, UPDATED)).toBe(true);
				const update = [...memory.beam.pendingExtractions].find(task => !before.has(task));
				await update;
				expect(stored(memory.conn)).toEqual(new Map([[id, GAMMA]]));
				pending.release();
				await memory.flushExtractions();
				expect(stored(memory.conn)).toEqual(new Map([[id, GAMMA]]));
				const [hit] = await memory.recall("unrelated words", 1, {
					queryEmbedding: GAMMA,
					vecWeight: 1,
					ftsWeight: 0,
					importanceWeight: 0,
				});
				expect(hit).toMatchObject({ id, content: UPDATED, dense_score: 1 });
			} finally {
				pending.release();
				await memory.flushExtractions();
			}
		},
	);

	it("does not recreate an embedding or invalidate the cache after forget", async () => {
		const pending = gate(ORIGINAL);
		using memory = embeddingStore(pending.provider);
		try {
			const id = memory.remember(ORIGINAL);
			await pending.started;
			expect(memory.forget(id)).toBe(true);
			let invalidations = 0;
			(memory.beam.caches as { queryCache?: { invalidate(): void } }).queryCache = {
				invalidate: () => {
					invalidations++;
				},
			};
			pending.release();
			await memory.flushExtractions();
			expect(stored(memory.conn).size).toBe(0);
			expect(invalidations).toBe(0);
		} finally {
			pending.release();
			await memory.flushExtractions();
		}
	});

	it("drains embeddings before closing a failing MCP handler's bank", async () => {
		using root = TempDir.createSync();
		using _settings = environment({ MNEMOPI_DATA_DIR: root.path() });
		await expect(
			withMnemopiRuntimeOptions({ embeddings: { provider: { embed } } }, () =>
				withBeam({ bank: "default" }, async beam => {
					beam.remember("alpha throw-path regression", { source: "test" });
					throw new Error("simulated handler failure");
				}),
			),
		).rejects.toThrow("simulated handler failure");
		using fresh = owned(new BeamMemory({ dbPath: root.join("mnemopi.db") }));
		expect([...stored(fresh.db).values()]).toEqual([ALPHA]);
	});
});

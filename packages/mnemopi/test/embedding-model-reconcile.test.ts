import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { logger } from "@oh-my-pi/pi-utils";
import { environment, owned } from "./helpers/Umnemopi1";

const OLD_MODEL = "BAAI/bge-small-en-v1.5";
const NEW_MODEL = "intfloat/multilingual-e5-large";
const BINARY_VECTOR = new Uint8Array([1, 2, 3, 4]);
const MEMORIES = ["ep-1", "wm-1"];
const vectors = (model: string) => MEMORIES.map(memory_id => ({ memory_id, model }));

function seedWorking(db: Database, id: string, content: string): void {
	db.run(
		"INSERT INTO working_memory (id, content, source, timestamp, session_id) VALUES (?, ?, 'test', ?, 'default')",
		[id, content, new Date().toISOString()],
	);
}

function seedVector(db: Database, id: string | null, model: string): void {
	db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[1,0,0,0]', ?)", [id, model]);
}

function seedDb(model?: string): Database {
	const db = new Database(":memory:");
	initBeam(db);
	seedWorking(db, "wm-1", "alpha working memory");
	db.run(
		"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, binary_vector) VALUES ('ep-1', 'beta episodic memory', 'test', ?, 'default', ?)",
		[new Date().toISOString(), model ? BINARY_VECTOR : null],
	);
	if (model) for (const id of MEMORIES) seedVector(db, id, model);
	return db;
}

async function* embed(texts: readonly string[]): AsyncGenerator<number[][]> {
	yield texts.map(() => [0.1, 0.2, 0.3, 0.4]);
}

function open(db: Database, model = NEW_MODEL, provider = embed, reconcile = true) {
	return owned(new Mnemopi({ db, embeddings: { model, provider }, reconcile }));
}

function storedEmbeddings(db: Database) {
	return db.query("SELECT memory_id, model FROM memory_embeddings ORDER BY memory_id").all();
}

function binaryVector(db: Database): Uint8Array | null | undefined {
	return db
		.query<{ binary_vector: Uint8Array | null }, []>("SELECT binary_vector FROM episodic_memory WHERE id = 'ep-1'")
		.get()?.binary_vector;
}

// `.recover` can reconstitute an FTS index page as NULL id and BLOB content.
const PAGE_ROWID = 10n * 2n ** 37n + 1n;
const PAGE = new Uint8Array([0x00, 0x00, 0x03, 0x51, 0x02, 0x30, 0x31, 0x06, 0x02, 0x42]);

async function rebuildWithWarnings(db: Database) {
	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	try {
		using memory = open(db);
		await memory.flushExtractions();
		const warnings = warn.mock.calls.map(([, fields]) => fields ?? {});
		return {
			rows: warnings.filter(fields => Object.hasOwn(fields, "rowid")),
			summaries: warnings.filter(fields => Object.hasOwn(fields, "skipped")),
		};
	} finally {
		warn.mockRestore();
	}
}

describe("reconcileEmbeddingModel on store open", () => {
	it.each([
		["model change", OLD_MODEL],
		["interrupted rebuild", undefined],
	] as const)("rebuilds vectors after %s", async (_label, model) => {
		using db = seedDb(model);
		using memory = open(db);
		await memory.flushExtractions();
		expect(storedEmbeddings(db)).toEqual(vectors(NEW_MODEL));
		expect(binaryVector(db)).toBeNull();
	});

	it("keeps a completed resume batch when the next batch times out and retries only missing memories", async () => {
		using db = new Database(":memory:");
		initBeam(db);
		for (let i = 0; i < 129; i++) seedWorking(db, `memory ${i}`, `memory ${i}`);

		const releaseFirst = Promise.withResolvers<void>();
		let submitted = 0;
		let workerTimedOut = false;
		const timedOut: string[] = [];
		const provider = async function* (texts: readonly string[]) {
			if (++submitted === 1) {
				await releaseFirst.promise;
				if (!workerTimedOut) {
					yield* embed(texts);
					return;
				}
			} else if (storedEmbeddings(db).length === 0) {
				// Requests competing on a busy worker all fail together.
				workerTimedOut = true;
			}
			timedOut.push(...texts);
			throw new Error("embedding worker request timed out");
		};
		{
			using memory = open(db, NEW_MODEL, provider);
			const drained = memory.flushExtractions();
			releaseFirst.resolve();
			await drained;
		}
		expect(storedEmbeddings(db)).toHaveLength(128);
		expect(timedOut).toHaveLength(1);

		const retried: string[] = [];
		using reopened = open(db, NEW_MODEL, async function* (texts) {
			retried.push(...texts);
			yield* embed(texts);
		});
		await reopened.flushExtractions();
		expect(retried).toEqual(timedOut);
		expect(storedEmbeddings(db)).toHaveLength(129);
	});

	it("preserves updated embeddings and skips deleted memories when a rebuild commits", async () => {
		using db = seedDb(OLD_MODEL);
		seedWorking(db, "wm-deleted", "delete during rebuild");
		seedVector(db, "wm-deleted", OLD_MODEL);

		const oldContent = "alpha working memory";
		const updatedContent = "updated working memory";
		const updatedVector = [0, 1, 0, 0];
		const rebuildStarted = Promise.withResolvers<void>();
		const releaseRebuild = Promise.withResolvers<void>();
		const provider = async function* (texts: readonly string[]) {
			if (texts.includes(oldContent)) {
				rebuildStarted.resolve();
				await releaseRebuild.promise;
			}
			yield texts.map(text => {
				if (text === oldContent) return [1, 0, 0, 0];
				if (text === updatedContent) return updatedVector;
				return [0, 0, 1, 0];
			});
		};
		using memory = open(db, NEW_MODEL, provider);
		try {
			await rebuildStarted.promise;
			const pendingBeforeUpdate = new Set(memory.beam.pendingExtractions);
			expect(memory.update("wm-1", updatedContent)).toBe(true);
			expect(memory.forget("wm-deleted")).toBe(true);
			const updateEmbedding = [...memory.beam.pendingExtractions].find(task => !pendingBeforeUpdate.has(task));
			expect(updateEmbedding).toBeDefined();
			await updateEmbedding;

			releaseRebuild.resolve();
			await memory.flushExtractions();

			const results = await memory.recall("unrelated lexical query", 5, {
				queryEmbedding: updatedVector,
				vecWeight: 1,
				ftsWeight: 0,
				importanceWeight: 0,
			});
			const updated = results.find(result => result.id === "wm-1");
			expect(updated?.content).toBe(updatedContent);
			expect(updated?.dense_score).toBe(1);
			expect(memory.conn.query("SELECT 1 FROM memory_embeddings WHERE memory_id = 'wm-deleted'").get()).toBeNull();
		} finally {
			releaseRebuild.resolve();
			await memory.flushExtractions();
		}
	});

	it("keeps stale embeddings and the binary vector when the new provider fails", async () => {
		using db = seedDb(OLD_MODEL);
		const down = async function* (): AsyncGenerator<number[][]> {
			yield* [];
			throw new Error("provider down");
		};
		using memory = open(db, NEW_MODEL, down);
		await memory.flushExtractions();
		expect(storedEmbeddings(db)).toEqual(vectors(OLD_MODEL));
		expect(binaryVector(db)).toEqual(BINARY_VECTOR);
	});

	it.each([
		["matching model", NEW_MODEL, NEW_MODEL, true, undefined],
		["disabled provider", OLD_MODEL, NEW_MODEL, true, "1"],
		["empty model", OLD_MODEL, "", true, undefined],
		["non-reconciling open", OLD_MODEL, NEW_MODEL, false, undefined],
	] as const)("preserves embeddings on a %s", async (_label, stored, active, reconcile, disabled) => {
		using _settings = environment({ MNEMOPI_NO_EMBEDDINGS: disabled });
		using db = seedDb(stored);
		using memory = open(db, active, embed, reconcile);
		await memory.flushExtractions();
		expect(storedEmbeddings(db)).toEqual(vectors(stored));
		expect(binaryVector(db)).toEqual(BINARY_VECTOR);
		expect(db.query("SELECT DISTINCT embedding_json FROM memory_embeddings").all()).toEqual([
			{ embedding_json: "[1,0,0,0]" },
		]);
	});

	it.each([
		["interrupted rebuild past a recovered FTS page", undefined, PAGE_ROWID, null, PAGE],
		["model change past a recovered FTS page", OLD_MODEL, PAGE_ROWID, null, PAGE],
		["interrupted rebuild with an exact large rowid", undefined, 9007199254740993n, null, PAGE],
		["model change with an exact large rowid", OLD_MODEL, 9007199254740993n, null, PAGE],
		["active vector alongside a NULL id", NEW_MODEL, PAGE_ROWID, null, PAGE],
		["text id without text content", undefined, PAGE_ROWID, "wm-blob", PAGE],
		["text content without text id", undefined, PAGE_ROWID, null, "gamma working memory"],
	] as const)("continues %s", async (_label, model, rowid, id, content) => {
		using db = seedDb(model);
		// Leave another memory without a vector in the active-model case.
		if (model === NEW_MODEL) db.run("DELETE FROM memory_embeddings WHERE memory_id = 'ep-1'");
		db.run("INSERT INTO working_memory (rowid, id, content) VALUES (?, ?, ?)", [rowid, id, content]);
		const logged = await rebuildWithWarnings(db);
		expect(storedEmbeddings(db)).toEqual(vectors(NEW_MODEL));
		expect(logged).toEqual({
			rows: [
				{
					table: "working_memory",
					rowid: String(rowid),
					id,
					idType: id === null ? "null" : "text",
					contentType: typeof content === "string" ? "text" : "blob",
				},
			],
			summaries: [],
		});
	});

	it("rebuilds missing vectors despite an active vector with NULL memory_id", async () => {
		using db = seedDb();
		seedVector(db, null, NEW_MODEL);
		await rebuildWithWarnings(db);
		expect(storedEmbeddings(db)).toEqual([{ memory_id: null, model: NEW_MODEL }, ...vectors(NEW_MODEL)]);
	});

	it("names at most ten skipped rows on each open and summarizes any excess", async () => {
		using db = seedDb();
		using insert = db.prepare("INSERT INTO working_memory (id, content) VALUES (?, ?)");
		let inserted = 0;
		for (const count of [10, 11, 25]) {
			while (inserted < count) insert.run(`wm-blob-${inserted++}`, PAGE);
			const { rows, summaries } = await rebuildWithWarnings(db);
			expect(storedEmbeddings(db)).toEqual(vectors(NEW_MODEL));
			expect(rows).toHaveLength(10);
			expect(summaries).toEqual(count === 10 ? [] : [{ skipped: count, logged: 10 }]);
		}
	});
});

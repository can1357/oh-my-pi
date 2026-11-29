import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam";
import { embed, resetEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { type EmbeddingRequest, embeddingServer, owned } from "./helpers/Umnemopi1";

const MODEL = "text-embedding-v4";
const LIMIT = 10;
const TEXTS = Array.from({ length: 25 }, (_, index) => String(index));
const options = (apiUrl: string, batchSize = LIMIT) => ({ model: MODEL, apiUrl, apiKey: "test-key", batchSize });
const sizes = (requests: EmbeddingRequest[]) => requests.map(request => request.input.length);

function cappedServer(fail?: number) {
	return embeddingServer((request, call) => {
		if (call === fail) return new Response("quota", { status: 403 });
		if (request.input.length > LIMIT) return new Response("batch exceeds server limit", { status: 400 });
	});
}

beforeEach(resetEmbeddingProviderForTests);

describe("embedding batch requests", () => {
	it.each([
		["normal", undefined, [10, 10, 5]],
		["rejected part", 2, [10, 10]],
	] as const)("preserves order or rejects the whole %s batch", async (_name, failure, expected) => {
		using server = cappedServer(failure);
		const matrix = await withMnemopiRuntimeOptions({ embeddings: options(server.url) }, () => embed(TEXTS));
		expect<readonly number[]>(sizes(server.requests)).toEqual(expected);
		if (failure) expect(matrix).toBeNull();
		else expect(matrix?.map(row => row[0])).toEqual(TEXTS.map(Number));
	});

	it("rejects fewer embeddings than requested", async () => {
		using server = embeddingServer(() => Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
		expect(
			await withMnemopiRuntimeOptions({ embeddings: options(server.url) }, () => embed(["1", "2", "3"])),
		).toBeNull();
	});

	it("uses the default cap for fractional batch sizes", async () => {
		using server = cappedServer();
		const matrix = await withMnemopiRuntimeOptions({ embeddings: options(server.url, 0.5) }, () =>
			embed(["1", "2", "3"]),
		);
		expect(matrix?.map(row => row[0])).toEqual([1, 2, 3]);
		expect(sizes(server.requests)).toEqual([3]);
	});

	it.each([
		["successful", undefined, [1, 10, 10, 5], MODEL],
		["rejected", 2, [1, 10], "old-model"],
	] as const)("commits all or none of a %s model rebuild", async (_name, failure, expectedSizes, model) => {
		using server = cappedServer(failure);
		using db = new Database(":memory:");
		initBeam(db);
		const time = new Date().toISOString();
		for (const id of TEXTS) {
			db.run(
				"INSERT INTO working_memory (id, content, source, timestamp, session_id) VALUES (?, ?, 'test', ?, 'default')",
				[id, `memory ${id}`, time],
			);
			db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[1,0,0]', 'old-model')", [
				id,
			]);
		}
		using memory = owned(new Mnemopi({ db, embeddings: options(server.url) }));
		await memory.flushExtractions();
		expect<readonly number[]>(sizes(server.requests)).toEqual(expectedSizes);
		const stored = db.query("SELECT model, COUNT(*) AS count FROM memory_embeddings GROUP BY model").all();
		expect(stored).toEqual([{ model, count: TEXTS.length }]);
	});
});

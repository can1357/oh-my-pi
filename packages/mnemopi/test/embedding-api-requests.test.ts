import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam";
import { EMBEDDING_PROBE_TEXT, embed, resetEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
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
		else expect(matrix?.map(row => row?.[0])).toEqual(TEXTS.map(Number));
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
		expect(matrix?.map(row => row?.[0])).toEqual([1, 2, 3]);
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

// llama-server with `-ub 2048` on dense text rejects the whole request over any input above its window.
function tokenCappedServer(maxChars: number) {
	return embeddingServer(request => {
		const big = request.input.find(text => text.length > maxChars);
		if (big === undefined)
			return Response.json({
				data: request.input.map((text, index) => ({ index, embedding: [text.length, 1, 0] })),
			});
		const message = `input (${Math.ceil(big.length / 2.5)} tokens) is too large to process. increase the physical batch size`;
		return Response.json({ error: { code: 500, message, type: "server_error" } }, { status: 500 });
	});
}

describe("embedding inputs over a server's token limit (#20450)", () => {
	it.each<[string, number, string[], number[][], (number | null)[], number[]]>([
		// The other input still embeds; the rejected one is re-clipped until it fits, never resent as is.
		[
			"re-clips the rejected input",
			5120,
			["short memory", "x".repeat(7000)],
			[[12, 7000], [12], [7000], [3500]],
			[12, 3500],
			[],
		],
		// An input still too large at the shortest window is left unembedded; the endpoint answered, so no
		// failed request is reported.
		["gives up at the shortest window", 0, ["y".repeat(7000)], [[7000], [3500], [1750], [875], [437]], [null], []],
	])("%s", async (_name, maxChars, texts, requests, embedded, failures) => {
		using server = tokenCappedServer(maxChars);
		const reported: (number | undefined)[] = [];
		const matrix = await withMnemopiRuntimeOptions(
			{ embeddings: { ...options(server.url), onRequestFailed: failure => reported.push(failure.status) } },
			() => embed(texts),
		);
		expect(server.requests.map(request => request.input.map(text => text.length))).toEqual(requests);
		expect(matrix?.map(row => row?.[0] ?? null) ?? null).toEqual(embedded);
		expect(reported).toEqual(failures);
	});
});

// NVIDIA NIM's hosted endpoint answers 422 to any input containing `<img`, whatever else the request holds.
function screenedServer() {
	return embeddingServer(request =>
		request.input.some(text => /<img/i.test(text))
			? Response.json({ error: { message: "input rejected by content safety screening" } }, { status: 422 })
			: undefined,
	);
}

/** A store with one clean memory and one the screened server refuses, optionally holding `staleModel` vectors. */
function screenedStore(staleModel?: string): Database {
	const db = new Database(":memory:");
	initBeam(db);
	const time = new Date().toISOString();
	for (const [id, content] of [
		["clean", "1"],
		["img", '<img src="x.png">'],
	]) {
		db.run(
			"INSERT INTO working_memory (id, content, source, timestamp, session_id) VALUES (?, ?, 'test', ?, 'default')",
			[id, content, time],
		);
		if (staleModel === undefined) continue;
		db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[1,0,0]', ?)", [
			id,
			staleModel,
		]);
	}
	return db;
}

describe("an input the provider refuses on its own (#21162)", () => {
	it("embeds its batch-mates and leaves only the refused input without a vector", async () => {
		using server = screenedServer();
		const reported: (number | undefined)[] = [];
		const matrix = await withMnemopiRuntimeOptions(
			{ embeddings: { ...options(server.url), onRequestFailed: failure => reported.push(failure.status) } },
			() => embed(["1", '<img src="x.png"> 2', "3"]),
		);
		expect(matrix?.map(row => row?.[0] ?? null)).toEqual([1, null, 3]);
		expect(sizes(server.requests)).toEqual([3, 1, 1, 2, 1, 1]);
		expect(server.requests[1]?.input).toEqual([EMBEDDING_PROBE_TEXT]);
		// The other inputs embedded: "embeddings failed, recall falls back to keyword search" would be wrong.
		expect(reported).toEqual([]);
	});

	it("fails the whole request without bisecting when the endpoint refuses a probe too", async () => {
		using server = embeddingServer(() => new Response("unknown model", { status: 400 }));
		const reported: (number | undefined)[] = [];
		const matrix = await withMnemopiRuntimeOptions(
			{ embeddings: { ...options(server.url), onRequestFailed: failure => reported.push(failure.status) } },
			() => embed(["1", "2", "3"]),
		);
		expect(matrix).toBeNull();
		expect(sizes(server.requests)).toEqual([3, 1]);
		expect(reported).toEqual([400]);
	});

	it("does not re-send a refused memory on later opens until its text changes", async () => {
		using server = screenedServer();
		using db = screenedStore();
		const open = async () => {
			using memory = owned(new Mnemopi({ db, embeddings: options(server.url) }));
			await memory.flushExtractions();
			return server.requests.length;
		};
		const embedded = () => db.query("SELECT memory_id FROM memory_embeddings ORDER BY memory_id").all();

		const first = await open();
		expect(embedded()).toEqual([{ memory_id: "clean" }]);
		expect(await open()).toBe(first);

		db.run("UPDATE working_memory SET content = 'the chart image' WHERE id = 'img'");
		await open();
		expect(embedded()).toEqual([{ memory_id: "clean" }, { memory_id: "img" }]);
	});

	it("drops a refusal once its memory is superseded", async () => {
		using server = screenedServer();
		using db = screenedStore();
		const open = async () => {
			using memory = owned(new Mnemopi({ db, embeddings: options(server.url) }));
			await memory.flushExtractions();
		};
		const refusals = () => db.query("SELECT memory_id FROM embedding_refusals").all();

		await open();
		expect(refusals()).toEqual([{ memory_id: "img" }]);
		db.run("UPDATE working_memory SET superseded_by = 'clean' WHERE id = 'img'");
		await open();
		expect(refusals()).toEqual([]);
	});

	it("lets a model switch finish without the refused memory", async () => {
		using server = screenedServer();
		using db = screenedStore("old-model");
		using memory = owned(new Mnemopi({ db, embeddings: options(server.url) }));
		await memory.flushExtractions();
		expect(db.query("SELECT memory_id, model FROM memory_embeddings").all()).toEqual([
			{ memory_id: "clean", model: MODEL },
		]);
	});
});

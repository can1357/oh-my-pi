import { beforeEach, describe, expect, it } from "bun:test";
import {
	EMBEDDING_PROBE_TEXT,
	embed,
	embedQuery,
	resetEmbeddingProviderForTests,
} from "@oh-my-pi/pi-mnemopi/core/embeddings";
import {
	type EmbeddingRequestFailure,
	type ResolvedMnemopiEmbeddingRuntimeOptions,
	withMnemopiRuntimeOptions,
} from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { embeddingServer } from "./helpers/Umnemopi1";

const MODEL = "nv-embedqa-e5-v5";
const QUERY = "which package manager";
const INPUT_TYPE_ERROR = "'input_type' parameter is required for asymmetric models";

function run<T>(
	apiUrl: string,
	options: Partial<ResolvedMnemopiEmbeddingRuntimeOptions>,
	fn: () => Promise<T>,
): Promise<T> {
	return withMnemopiRuntimeOptions({ embeddings: { model: MODEL, apiUrl, apiKey: "test-key", ...options } }, fn);
}

beforeEach(resetEmbeddingProviderForTests);

describe("query conditioning for asymmetric embedding endpoints", () => {
	it("omits the role when disabled and sends query and passage roles when enabled", async () => {
		using server = embeddingServer(request =>
			request.input_type === undefined ? Response.json({ message: INPUT_TYPE_ERROR }, { status: 400 }) : undefined,
		);
		expect(await run(server.url, {}, () => embedQuery(QUERY))).toBeNull();
		const options = { inputType: true, queryPrefix: "query: " };
		expect(await run(server.url, options, () => embedQuery(QUERY))).toEqual(new Float32Array([0, 1, 0]));
		expect(await run(server.url, options, () => embed(["the project uses bun"]))).toEqual([
			new Float32Array([0, 1, 0]),
		]);
		expect(server.requests).toEqual([
			{ model: MODEL, input: [QUERY] },
			// The 400 is checked against a probe input; refused too, so the endpoint is what failed.
			{ model: MODEL, input: [EMBEDDING_PROBE_TEXT] },
			{ model: MODEL, input: [`query: ${QUERY}`], input_type: "query" },
			{ model: MODEL, input: ["the project uses bun"], input_type: "passage" },
		]);
	});

	it("re-embeds the same query when input_type is enabled", async () => {
		using server = embeddingServer();
		await run(server.url, {}, () => embedQuery(QUERY));
		await run(server.url, { inputType: true }, () => embedQuery(QUERY));
		expect(server.requests.map(request => request.input_type)).toEqual([undefined, "query"]);
	});

	it.each([
		[400, INPUT_TYPE_ERROR],
		[401, "The credential is invalid or expired."],
	] as const)("reports failed HTTP %i requests to the host hook", async (status, message) => {
		using server = embeddingServer(() => new Response(message, { status }));
		const failures: EmbeddingRequestFailure[] = [];
		const options = { onRequestFailed: (failure: EmbeddingRequestFailure) => failures.push(failure) };
		expect(await run(server.url, options, () => embedQuery(QUERY))).toBeNull();
		expect(failures).toEqual([{ baseUrl: server.url, model: MODEL, status, message }]);
	});

	it("continues returning null when the host hook throws", async () => {
		using server = embeddingServer(() => new Response("forbidden", { status: 403 }));
		let calls = 0;
		const onRequestFailed = () => {
			calls++;
			throw new Error("host hook failed");
		};
		expect(await run(server.url, { onRequestFailed }, () => embed(["stored memory"]))).toBeNull();
		expect(calls).toBe(1);
	});
});

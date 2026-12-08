import { afterEach, describe, expect, it, vi } from "bun:test";
import { openCodexCompactionEventStream, streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { resetRequestCompressionForTesting } from "@oh-my-pi/pi-ai/utils/request-compression";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { withEnv } from "./helpers";
import {
	captureFetch,
	createCodexTestContext,
	createCodexTestToken,
	createCompletedCodexSse,
	createSseTestModel,
	installCodexTestHooks,
	sseResponse,
	toSse,
	wsSession,
} from "./helpers/tai5";

installCodexTestHooks();
afterEach(() => resetRequestCompressionForTesting());

// A fixed replacement payload pins the wire body so the serialized JSON is byte-deterministic across
// the compress/decompress round-trip, and keeps it above the 1 KiB compression floor.
const PLAIN = JSON.stringify({
	model: "gpt-5.3-codex-spark",
	stream: true,
	input: [{ role: "user", content: [{ type: "input_text", text: "Say hello" }] }],
	prompt_cache_key: "zstd-test-cache-key",
	instructions: "Be helpful. ".repeat(100),
});

interface CapturedRequest {
	body: RequestInit["body"];
	headers: Headers;
}

/** Streams one turn answering each request with the next status (the last repeats). */
async function run(
	opts: { compression?: string; baseUrl?: string; statuses?: number[] } = {},
): Promise<CapturedRequest[]> {
	const { statuses = [200] } = opts;
	const captured: CapturedRequest[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		captured.push({ body: init?.body, headers: new Headers(init?.headers) });
		const status = statuses[Math.min(captured.length, statuses.length) - 1]!;
		return status === 200
			? new Response(createCompletedCodexSse("Hello"), { headers: { "content-type": "text/event-stream" } })
			: new Response("unsupported content encoding", { status, headers: { "content-type": "text/plain" } });
	};
	await withEnv({ PI_REQUEST_COMPRESSION: opts.compression }, async () => {
		const result = await streamOpenAICodexResponses(createSseTestModel(opts.baseUrl), createCodexTestContext(), {
			apiKey: createCodexTestToken(),
			fetch,
			onPayload: async () => JSON.parse(PLAIN),
		}).result();
		expect(result.stopReason).toBe("stop");
	});
	return captured;
}

function expectZstd({ body, headers }: CapturedRequest): void {
	expect(headers.get("content-encoding")).toBe("zstd");
	if (!(body instanceof Uint8Array)) throw new Error("expected a compressed binary body");
	expect(new TextDecoder().decode(Bun.zstdDecompressSync(body))).toBe(PLAIN);
}

function expectPlain({ body, headers }: CapturedRequest): void {
	expect(headers.has("content-encoding")).toBe(false);
	expect(headers.get("content-type")).toContain("application/json");
	expect(body).toBe(PLAIN);
}

describe("codex SSE request body zstd compression", () => {
	it("compresses the request body with zstd and sets content-encoding by default", async () => {
		const [request] = await run();
		expectZstd(request!);
		expect(request!.headers.get("content-type")).toContain("application/json");
	});

	it.each<[string, () => Promise<CapturedRequest[]>]>([
		["PI_REQUEST_COMPRESSION=0", () => run({ compression: "0" })],
		["a custom Codex-compatible endpoint", () => run({ baseUrl: "https://relay.example/v1" })],
		[
			"local compression fails",
			() => {
				vi.spyOn(Bun, "zstdCompress").mockRejectedValue(new Error("zstd unavailable"));
				return run();
			},
		],
	])("sends plain JSON without content-encoding for %s", async (_label, send) => {
		const requests = await send();
		expect(requests).toHaveLength(1);
		expectPlain(requests[0]!);
	});

	it.each([400, 415])("retries once with plain JSON when an official endpoint rejects zstd with %d", async status => {
		const [compressed, plain, ...rest] = await run({ statuses: [status, 200] });
		expectZstd(compressed!);
		expectPlain(plain!);
		expect(rest).toEqual([]);
	});

	it("replays the compressed bytes on transient HTTP retries", async () => {
		const requests = await run({ statuses: [500, 200] });
		expect(requests).toHaveLength(2);
		for (const request of requests) expectZstd(request);
	});
});

describe("native Codex compaction HTTP admission", () => {
	const events = [
		{ type: "response.output_item.done", item: { type: "compaction", encrypted_content: "enc-admitted" } },
		{ type: "response.completed", response: { id: "compacted", status: "completed" } },
	];

	it.each(["SSE retry", "compression resend"] as const)(
		"refuses invalidated native compaction on %s and later sends the recovered publication",
		async boundary => {
			const model = createSseTestModel();
			let withdrawn = false;
			const refusal = new RangeError("network error: publication withdrawn");
			const fetch = captureFetch((_request, index) => {
				if (index > 0) return sseResponse(toSse(events));
				withdrawn = true;
				return new Response("encoding unavailable", {
					status: boundary === "SSE retry" ? 500 : 415,
					headers: { "content-type": "text/plain", "retry-after": "0" },
				});
			});
			using options = wsSession(`compaction-refused-${boundary}`, {
				fetch: transportFetch(model, fetch),
				beforeDispatch: () => {
					if (withdrawn) throw refusal;
				},
			});
			const body = { ...JSON.parse(PLAIN), input: [{ type: "compaction_trigger" }] };
			const send = async () => {
				const stream = await openCodexCompactionEventStream(model, body, options);
				const output = [];
				for await (const event of stream) output.push(event);
				return output;
			};
			const outcome = await send().catch(error => error);
			// The first request was valid when sent. Its response invalidates the queued retry/resend.
			expect(fetch.requests[0]?.headers.get("content-encoding")).toBe("zstd");
			expect(fetch.requests).toHaveLength(1);
			expect(outcome).toBe(refusal);
			withdrawn = false;
			body.instructions = "RECOVERED MEMORY ".repeat(100);
			expect(await send()).toContainEqual(events[0]);
			expect(fetch.requests).toHaveLength(2);
			expect(fetch.requests[1]?.body.instructions).toBe(body.instructions);
		},
	);

	it("keeps a native SSE admission already installed on a stamped fetch to one permit per payload", async () => {
		const model = createSseTestModel();
		let permits = 1;
		const refusal = new RangeError("publication has no dispatch permit");
		const admit = () => {
			if (permits-- <= 0) throw refusal;
		};
		const fetch = captureFetch(() => sseResponse(toSse(events)));
		using options = wsSession("compaction-stamped-same-admission", {
			fetch: transportFetch(model, fetch, admit),
			beforeDispatch: admit,
		});
		const body = { model: model.id, input: [{ type: "compaction_trigger" }] };
		const send = async () => {
			const stream = await openCodexCompactionEventStream(model, body, options);
			const output = [];
			for await (const event of stream) output.push(event);
			return output;
		};
		expect(await send()).toContainEqual(events[0]);
		const outcome = await send().catch(error => error);
		expect(fetch.requests).toHaveLength(1);
		expect(outcome).toBe(refusal);
		permits = 1;
		expect(await send()).toContainEqual(events[0]);
		expect(fetch.requests).toHaveLength(2);
	});
});

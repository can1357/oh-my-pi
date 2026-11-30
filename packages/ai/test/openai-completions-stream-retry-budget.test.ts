import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { sseResponse, userContext } from "./helpers/tai8";

describe("issue #19729 - stream replay vs transport retries", () => {
	it.each([
		// retry-after 0 keeps backoff sleeps out; the transport's own budget only, not doubled by replay.
		[
			"does not replay an HTTP 500 the transport already retried",
			() =>
				Response.json(
					{ error: { code: 500, message: "boom", type: "server_error" } },
					{ status: 500, headers: { "retry-after": "0" } },
				),
			6,
		],
		// HTTP 200 means only the outer replay can retry the in-stream error frame.
		[
			"still replays an error frame inside an HTTP 200 stream once",
			() => sseResponse([{ error: { code: 429, message: "rate limited", type: "rate_limit_error" } }]),
			2,
		],
	])(
		"%s",
		async (_name, respond, expectedPosts) => {
			let posts = 0;
			using server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(request) {
					if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/chat/completions")) {
						return new Response("not found", { status: 404 });
					}
					posts += 1;
					return respond();
				},
			});
			const model: Model<"openai-completions"> = {
				...getBundledModel("deepseek", "deepseek-v4-flash"),
				baseUrl: `http://127.0.0.1:${server.port}/v1`,
			};
			const result = await streamSimple(model, userContext(), {
				apiKey: "dummy",
				reasoning: Effort.High,
				providerRetryWait: async () => {},
			}).result();

			expect(result.stopReason).toBe("error");
			expect(posts).toBe(expectedPosts);
		},
		30_000,
	);
});

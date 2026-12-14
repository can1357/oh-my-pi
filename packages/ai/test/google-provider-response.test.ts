import { describe, expect, it } from "bun:test";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { streamGoogleVertex } from "@oh-my-pi/pi-ai/providers/google-vertex";
import type {
	AssistantMessage,
	Context,
	FetchImpl,
	ProviderResponseMetadata,
	StreamOptions,
} from "@oh-my-pi/pi-ai/types";
import { geminiModel, userMessage } from "./helpers/uai7";

const context: Context = { messages: [userMessage("hi", 1)] };

const gemini = geminiModel("google-generative-ai");
const vertex = geminiModel("google-vertex");

function assistantText(message: AssistantMessage): string {
	return message.content
		.filter(block => block.type === "text")
		.map(block => block.text)
		.join("");
}

/** The first pull is Bun prefetch; only the read that obtains bytes counts as delivered. */
function segment(text: string, requestId: string, continuationToken?: string, headerName = "x-goog-request-id") {
	const payload = {
		candidates: [
			{
				content: { role: "model", parts: [{ text }] },
				finishReason: continuationToken ? "CONTINUATION" : "STOP",
				continuationToken,
			},
		],
		usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
	};
	let pulls = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (++pulls === 1) return;
			controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
			controller.close();
		},
	});
	return {
		response: new Response(body, { headers: { "content-type": "text/event-stream", [headerName]: requestId } }),
		delivered: () => pulls > 1,
	};
}

function recordResponses(delivered: (requestId: string | null | undefined) => boolean) {
	const seen: Array<{ status: number; requestId: string | null | undefined; delivered: boolean }> = [];
	const onResponse = ({ status, requestId }: ProviderResponseMetadata) => {
		seen.push({ status, requestId, delivered: delivered(requestId) });
	};
	return { seen, onResponse };
}

function queue(responses: Response[]): FetchImpl {
	return async () => {
		const response = responses.shift();
		if (!response) throw new Error("unexpected request");
		return response;
	};
}

interface Held {
	response: ProviderResponseMetadata;
	modelId: string | undefined;
	provider: string | undefined;
	delivered: boolean;
}

/**
 * Parks inside the first observer call. Fails if the stream finishes with no
 * notification, if the answer bytes were already handed to the provider, or if
 * the answer is delivered while the observer is still waiting.
 */
async function holdFirstNotification(
	delivered: () => boolean,
	start: (onResponse: NonNullable<StreamOptions["onResponse"]>) => Promise<AssistantMessage>,
): Promise<{ held: Held; result: AssistantMessage }> {
	const entered = Promise.withResolvers<Held>();
	const gate = Promise.withResolvers<void>();
	const resultPromise = start(async (response, model) => {
		entered.resolve({
			response,
			modelId: model?.id,
			provider: model?.provider,
			delivered: delivered(),
		});
		await gate.promise;
	});
	try {
		const winner = await Promise.race([
			entered.promise.then(held => ({ kind: "notified" as const, held })),
			resultPromise.then(() => ({ kind: "done" as const })),
		]);
		expect(winner.kind).toBe("notified");
		if (winner.kind !== "notified") throw new Error("response observer was not called");
		let finished = false;
		void resultPromise.then(
			() => {
				finished = true;
			},
			() => {
				finished = true;
			},
		);
		for (let i = 0; i < 100; i++) await Promise.resolve();
		expect(finished).toBe(false);
		expect(winner.held.delivered).toBe(false);
		gate.resolve();
		return { held: winner.held, result: await resultPromise };
	} finally {
		gate.resolve();
		// Preserve an assertion or stream error while still leaving no pending work.
		await resultPromise.catch(() => undefined);
	}
}

describe("direct Google response observers", () => {
	it("tells the Gemini observer about headers before the answer is read, and waits for that observer", async () => {
		const answer = segment("hello", "gem-1");
		const { held, result } = await holdFirstNotification(answer.delivered, onResponse =>
			streamGoogle(gemini, context, {
				apiKey: "k",
				fetch: queue([answer.response]),
				onResponse,
			}).result(),
		);

		expect(result.stopReason).toBe("stop");
		expect(assistantText(result)).toBe("hello");
		expect(answer.delivered()).toBe(true);
		expect(held).toMatchObject({
			modelId: gemini.id,
			provider: "google",
			response: { status: 200, requestId: "gem-1", headers: { "x-goog-request-id": "gem-1" } },
		});
	});

	it("tells the observer about a resumed Gemini segment and skips a rejected resume", async () => {
		const first = segment("Hello", "gem-1", "seg-1");
		const resumed = segment(" world", "gem-2", undefined, "x-request-id");
		const { seen, onResponse } = recordResponses(requestId => (requestId === "gem-2" ? resumed : first).delivered());
		const result = await streamGoogle(gemini, context, {
			apiKey: "k",
			maxRetryDelayMs: 0,
			onResponse,
			fetch: queue([
				first.response,
				new Response("busy", { status: 503, headers: { "x-goog-request-id": "gem-rejected" } }),
				resumed.response,
			]),
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(assistantText(result)).toBe("Hello world");
		expect(first.delivered()).toBe(true);
		expect(resumed.delivered()).toBe(true);
		expect(seen).toEqual([
			{ status: 200, requestId: "gem-1", delivered: false },
			{ status: 200, requestId: "gem-2", delivered: false },
		]);
	});

	const vertexFallbackTestName = "tells the observer about the accepted Vertex fallback and skips the regional miss";
	it(
		vertexFallbackTestName,
		async () => {
			if (Bun.env.OMP_TEST_VERTEX_RESPONSE_OBSERVER_CHILD !== "1") {
				// Only an ambient location enables global fallback. Keep it out of this
				// runner's shared environment by exercising that path in a child process.
				const child = Bun.spawn(
					[process.execPath, "test", import.meta.path, "--test-name-pattern", vertexFallbackTestName],
					{
						env: {
							...process.env,
							GOOGLE_VERTEX_LOCATION: "us-central1",
							OMP_TEST_VERTEX_RESPONSE_OBSERVER_CHILD: "1",
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
				return;
			}

			const urls: string[] = [];
			const answer = segment("ok", "vertex-hit");
			const { seen, onResponse } = recordResponses(answer.delivered);
			const result = await streamGoogleVertex(vertex, context, {
				apiKey: "k",
				onResponse,
				fetch: async input => {
					const url = String(input);
					urls.push(url);
					return url.includes("us-central1-aiplatform.googleapis.com")
						? new Response("missing", { status: 404, headers: { "x-goog-request-id": "vertex-miss" } })
						: answer.response;
				},
			}).result();

			expect(urls[0]).toContain("us-central1-aiplatform.googleapis.com");
			expect(urls[1]).toContain("https://aiplatform.googleapis.com/");
			expect(result.stopReason).toBe("stop");
			expect(assistantText(result)).toBe("ok");
			expect(answer.delivered()).toBe(true);
			expect(seen).toEqual([{ status: 200, requestId: "vertex-hit", delivered: false }]);
		},
		60_000,
	);
});

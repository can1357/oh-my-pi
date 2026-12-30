import { describe, expect, it } from "bun:test";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { CONTINUATION_MAX_ATTEMPTS } from "@oh-my-pi/pi-ai/providers/google-shared";
import type { AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { bodyFetch, sseResponse } from "./helpers/tai12";
import { userMessage, testModel } from "./helpers/uai7";

// Gemini 4 Hydrogen ends each 65,536-token segment of a longer generation with
// `finishReason: CONTINUATION` and a `continuationToken`; resending the request with the
// token streams the next segment. Each segment reports only its own usage, and its prompt
// is the original prompt plus all output so far (as measured live).

const firstSegment = [
	{
		candidates: [{ content: { role: "model", parts: [{ thought: true, text: "Counting the " }] } }],
		usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 40, totalTokenCount: 50 },
	},
	{
		candidates: [
			{
				content: { role: "model", parts: [{ text: "" }] },
				finishReason: "CONTINUATION",
				continuationToken: "tok-1",
			},
		],
		usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 100, totalTokenCount: 110 },
	},
];

const secondSegment = [
	{
		candidates: [
			{ content: { role: "model", parts: [{ thought: true, text: "residues." }] }, continuationToken: "tok-2a" },
		],
		usageMetadata: { promptTokenCount: 110, thoughtsTokenCount: 30, totalTokenCount: 140 },
	},
	{
		candidates: [{ content: { role: "model", parts: [{ text: "42" }] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 110, candidatesTokenCount: 5, thoughtsTokenCount: 50, totalTokenCount: 165 },
	},
];

const tokenlessContinuation = {
	candidates: [{ content: { role: "model", parts: [{ text: "Partial" }] }, finishReason: "CONTINUATION" }],
	usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
};

const context: Context = { messages: [userMessage("How many?", 1)] };

const genaiModel: Model<"google-generative-ai"> = testModel({
	id: "gemini-4-hydrogen",
	name: "Gemini 4 Hydrogen",
	api: "google-generative-ai",
	provider: "google",
	reasoning: true,
	contextWindow: 1_048_576,
	maxTokens: 65_536,
});

const overloaded = () => new Response("overloaded", { status: 503 });

/** Serves `first`, then holds every later request until its signal aborts. */
function stalledResumeFetch(first: Response): { fetch: FetchImpl; resumeInits: RequestInit[] } {
	const resumeInits: RequestInit[] = [];
	let served = false;
	const fetch: FetchImpl = async (_input, init) => {
		if (!served) {
			served = true;
			return first;
		}
		resumeInits.push(init ?? {});
		const { promise, reject } = Promise.withResolvers<Response>();
		const signal = init?.signal;
		if (!signal) return promise;
		if (signal.aborted) reject(signal.reason);
		signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		return promise;
	};
	return { fetch, resumeInits };
}

function expectOneGeneration(result: AssistantMessage): void {
	expect(result.stopReason).toBe("stop");
	expect(result.errorMessage).toBeUndefined();
	const thinking = result.content.filter(block => block.type === "thinking");
	expect(thinking.map(block => block.thinking)).toEqual(["Counting the residues."]);
	const text = result.content.filter(block => block.type === "text");
	expect(text.map(block => block.text)).toEqual(["42"]);
	// Cost counts every request; the conversation's size is what one unsplit request would
	// report, the second segment's own total (its prompt already holds the first segment).
	expect(result.usage).toMatchObject({
		input: 120,
		output: 155,
		totalTokens: 275,
		reasoningTokens: 150,
		contextTokens: 165,
	});
}

describe("Google output continuation (Gemini API path)", () => {
	it.each([false, true])(
		"resumes with the same request and combines accounting; transient failure: %s",
		async retry => {
			const { fetch, bodies } = bodyFetch((_body, attempt) => {
				if (attempt === 1) return sseResponse(firstSegment);
				if (retry && attempt === 2) return overloaded();
				return sseResponse(secondSegment);
			});
			const result = await streamGoogle(genaiModel, context, { apiKey: "k", fetch, maxRetryDelayMs: 0 }).result();
			expectOneGeneration(result);
			expect(bodies).toHaveLength(retry ? 3 : 2);
			expect(bodies[0].continuationToken).toBeUndefined();
			for (const body of bodies.slice(1)) expect(body).toEqual({ ...bodies[0], continuationToken: "tok-1" });
		},
	);

	it("ends a CONTINUATION without a token as cut short, not as a failure", async () => {
		const { fetch, bodies } = bodyFetch(() => sseResponse([tokenlessContinuation]));
		const result = await streamGoogle(genaiModel, context, { apiKey: "k", fetch }).result();

		expect(bodies).toHaveLength(1);
		expect(result.stopReason).toBe("length");
		expect(result.content.filter(block => block.type === "text").map(block => block.text)).toEqual(["Partial"]);
	});

	it("ends with a timeout error when a resume request never returns headers", async () => {
		const { fetch, resumeInits } = stalledResumeFetch(sseResponse(firstSegment));
		const result = await streamGoogle(genaiModel, context, {
			apiKey: "k",
			fetch,
			streamFirstEventTimeoutMs: 50,
			maxRetryDelayMs: 0,
		}).result();

		expect(resumeInits).toHaveLength(CONTINUATION_MAX_ATTEMPTS);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("timed out");
	});
});

// A resume retries in the transport (`CONTINUATION_MAX_ATTEMPTS`); the initial request makes one attempt and leaves
// retrying to the stream replay. The first segment streams nothing, so the turn is still uncommitted, and replayable,
// when its resume fails.
const emptyFirstSegment = [
	{
		candidates: [
			{
				content: { role: "model", parts: [{ text: "" }] },
				finishReason: "CONTINUATION",
				continuationToken: "tok-1",
			},
		],
		usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 },
	},
];
const finalSegment = [secondSegment[1]];

const connectionReset = (): Response => {
	throw new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
};

const tokens = (bodies: { continuationToken?: unknown }[]) => bodies.map(body => body.continuationToken);

function streamWithoutWaits(fetch: FetchImpl, maxRetryDelayMs = 0): Promise<AssistantMessage> {
	return streamGoogle(genaiModel, context, {
		apiKey: "k",
		fetch,
		maxRetryDelayMs,
		providerRetryWait: async () => {},
	}).result();
}

describe("Google continuation resume vs the stream replay", () => {
	it.each([
		["an HTTP 503", overloaded],
		["a network error", connectionReset],
	])("does not resend the turn after every resume attempt fails with %s", async (_kind, fail) => {
		const { fetch, bodies } = bodyFetch(body =>
			body.continuationToken === undefined ? sseResponse(emptyFirstSegment) : fail(),
		);
		const result = await streamWithoutWaits(fetch);

		expect(result.stopReason).toBe("error");
		expect(tokens(bodies)).toEqual([undefined, ...Array(CONTINUATION_MAX_ATTEMPTS).fill("tok-1")]);
	});

	it("does not resend the turn after a resume gets a Retry-After past the retry cap", async () => {
		const { fetch, bodies } = bodyFetch(body =>
			body.continuationToken === undefined
				? sseResponse(emptyFirstSegment)
				: new Response("overloaded", { status: 503, headers: { "retry-after": "120" } }),
		);
		const result = await streamWithoutWaits(fetch, 1000);

		// The transport returns this 503 at once, without a retry, because its wait exceeds the cap.
		expect(result.stopReason).toBe("error");
		expect(tokens(bodies)).toEqual([undefined, "tok-1"]);
	});

	it("still replays the turn when a resume fails before its transport retries are spent", async () => {
		let resumes = 0;
		const { fetch, bodies } = bodyFetch(body => {
			if (body.continuationToken === undefined) return sseResponse(emptyFirstSegment);
			resumes++;
			if (resumes > 1) return sseResponse(finalSegment);
			// The transport reads a retryable status's body before it retries; a reset there ends the resume.
			const resetBody = new ReadableStream({ start: controller => controller.error(new Error("read ECONNRESET")) });
			return new Response(resetBody, { status: 503 });
		});
		const result = await streamWithoutWaits(fetch);

		expect(result.stopReason).toBe("stop");
		expect(result.content.filter(block => block.type === "text").map(block => block.text)).toEqual(["42"]);
		expect(tokens(bodies)).toEqual([undefined, "tok-1", undefined, "tok-1"]);
	});

	it("still replays a failed initial request once", async () => {
		const { fetch, bodies } = bodyFetch((_body, attempt) =>
			attempt === 1 ? overloaded() : sseResponse(finalSegment),
		);
		const result = await streamWithoutWaits(fetch);

		expect(result.stopReason).toBe("stop");
		expect(tokens(bodies)).toEqual([undefined, undefined]);
	});
});

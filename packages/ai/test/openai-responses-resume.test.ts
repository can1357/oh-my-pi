import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	type OpenAIResponsesOptions,
	pollOpenAIResponsesResultForCompletion,
	streamOpenAIResponses,
} from "@oh-my-pi/pi-ai/providers/openai-responses";
import { configureProviderStoreResponses } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import type { AssistantMessageEvent, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type ResponsesWireEvent, sse, textEvents } from "./fixtures/openai-responses-server";
import { withEnv } from "./helpers";
import { scriptedFetch, type WireItem } from "./helpers/tai4";

const SOCKET_CLOSE =
	"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";

/** The shipped bundled rows: resume must work on the first request, before any discovery. */
function bundledModel(provider: "muse-code" | "openai"): Model<"openai-responses"> {
	const model = getBundledModel<"openai-responses">(provider, provider === "muse-code" ? "muse-spark-1.3" : "gpt-5");
	if (model?.api !== "openai-responses") throw new Error(`Expected bundled ${provider} Responses model`);
	return model;
}

interface DropOptions {
	/** Answer text already visible to the client before the drop. */
	committedText?: string;
	/** The reasoning item finished before the drop, so its native item was already recorded for chaining. */
	completedReasoning?: boolean;
}

/**
 * SSE body that delivers the created event and partial reasoning on the first read, then fails
 * the next read like a socket dropped mid-body. Pull-driven, so the drop is ordered by the consumer.
 */
function dyingSseBody(responseId: string, { committedText, completedReasoning }: DropOptions) {
	const reasoning = { id: "rs_1", type: "reasoning", summary: [] };
	const frames: ResponsesWireEvent[] = [
		{ type: "response.created", response: { id: responseId, status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: reasoning },
		{ type: "response.reasoning_summary_text.delta", output_index: 0, item_id: "rs_1", delta: "partial plan" },
	];
	if (completedReasoning) {
		const summary = [{ type: "summary_text", text: "partial plan" }];
		frames.push({ type: "response.output_item.done", output_index: 0, item: { ...reasoning, summary } });
	}
	// Added message, content part, and text delta, after the reasoning item.
	if (committedText !== undefined)
		frames.push(
			...textEvents(committedText, "draft")
				.slice(1, 4)
				.map(event => ({ ...event, output_index: 1 })),
		);
	const payload = new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""));
	let delivered = false;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (delivered) return controller.error(new Error(SOCKET_CLOSE));
			delivered = true;
			controller.enqueue(payload);
		},
	});
}

function completedResult(responseId: string) {
	return {
		id: responseId,
		object: "response",
		status: "completed",
		output: [
			{ id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "full resumed plan" }] },
			{
				id: "msg_1",
				type: "message",
				status: "completed",
				role: "assistant",
				content: [{ type: "output_text", text: "adopted answer", annotations: [] }],
			},
		],
		usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
	};
}

const status = (code: number) => () => new Response("", { status: code });
const ok = (body: unknown) => () => Response.json(body);
const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] };
// Poll sleeps and transient-retry backoff go through the injectable wait seam.
const noWait = async (): Promise<void> => {};

/**
 * Streams one turn whose POST drops mid-body; resume GETs are answered by `polls` in order (the
 * last repeats; default: the completed result). Returns the result, events, and request log.
 */
async function runDrop(
	provider: "muse-code" | "openai",
	options: Partial<OpenAIResponsesOptions> & DropOptions & { polls?: ReadonlyArray<() => Response> } = {},
) {
	const responseId = "resp_resume";
	const { committedText, completedReasoning, polls, ...streamOptions } = options;
	const pollResponses = polls ?? [ok(completedResult(responseId))];
	const postBodies: WireItem[] = [];
	const gets: string[] = [];
	const fetch = (async (url: unknown, init?: RequestInit) => {
		const target = String(url);
		if (target.endsWith("/responses")) {
			postBodies.push(JSON.parse(String(init?.body)));
			const body = dyingSseBody(responseId, { committedText, completedReasoning });
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		}
		gets.push(target);
		return pollResponses[Math.min(gets.length, pollResponses.length) - 1]();
	}) as FetchImpl;
	const stream = streamOpenAIResponses(bundledModel(provider), context, {
		fetch,
		apiKey: "test-key",
		providerRetryWait: noWait,
		...streamOptions,
	});
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { result: await stream.result(), events, postBodies, gets };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("openai-responses socket-drop resume", () => {
	it("never polls a restricted bearer after a reasoning-only socket drop", async () => {
		const subscription = getBundledModel<"openai-responses">("openai-chatgpt", "gpt-6.2-sol");
		const requests: Array<{ url: string; method: string }> = [];
		const fetch: FetchImpl = async (input, init) => {
			requests.push({ url: String(input), method: init?.method ?? "GET" });
			return new Response(dyingSseBody("resp_synthetic", { completedReasoning: true }), {
				headers: { "content-type": "text/event-stream" },
			});
		};
		await streamOpenAIResponses(
			{ ...subscription, compat: { ...subscription.compat, storeResponses: true } },
			context,
			{ apiKey: "synthetic-token", fetch, storeResponses: true, providerRetryWait: noWait },
		).result();
		expect(requests.length).toBeGreaterThan(0);
		expect(
			requests.every(request => request.method === "POST" && request.url === "https://api.openai.com/v1/responses"),
		).toBe(true);
	});

	it("adopts the stored result on the bundled muse-code model instead of replaying the turn", async () => {
		// The run keeps going server-side after the socket dies: an in-flight 404 first, then
		// the finished result. The turn adopts it with one POST.
		const { result, events, postBodies, gets } = await runDrop("muse-code", {
			storeResponses: true,
			completedReasoning: true,
			polls: [status(404), ok(completedResult("resp_resume"))],
		});

		expect(postBodies).toEqual([expect.objectContaining({ store: true })]);
		expect(result).toMatchObject({ stopReason: "stop", responseId: "resp_resume" });
		expect(gets).toEqual(Array(2).fill("https://api.meta.ai/v1/responses/resp_resume"));
		expect(result.content).toContainEqual(
			expect.objectContaining({ type: "thinking", thinking: expect.stringContaining("full resumed plan") }),
		);
		// ACP renders only `text_delta` chunks and suppresses the final `done` text once any delta
		// arrived, so the adopted answer must arrive as deltas equal to the final text.
		const finalText = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
		const rendered = events.flatMap(event => (event.type === "text_delta" ? [event.delta] : [])).join("");
		expect(finalText).toBe("adopted answer");
		expect(rendered).toBe(finalText);
		expect(events.at(-1)?.type).toBe("done");
		// The replay re-emits every output item, including the reasoning recorded before the drop; a
		// duplicate item id in the history payload is rejected on the next `previous_response_id` turn.
		const payload = result.providerPayload;
		if (payload?.type !== "openaiResponsesHistory") throw new Error("Expected a Responses history payload");
		expect(payload.items.map(item => item.id)).toEqual(["rs_1", "msg_1"]);
	});

	// A delta-only consumer cannot retract rendered text, so a drop after visible text is not resumed.
	it.each([
		["once answer text already reached the client", { committedText: "draft" }, 0],
		["when the stored result is definitively rejected", { polls: [status(403)] }, 1],
	] as const)("keeps the socket failure and the dead partial %s", async (_label, options, getCount) => {
		const { result, postBodies, gets } = await runDrop("muse-code", { storeResponses: true, ...options });
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/socket connection was closed/);
		expect(postBodies).toHaveLength(1);
		expect(gets).toHaveLength(getCount);
		// The dead partial is restored for the caller's retry policy.
		expect(result.content).toContainEqual(expect.objectContaining({ type: "thinking", thinking: "partial plan" }));
	});

	// `store: false` runs are unrecoverable, and official OpenAI is not known to finish a dropped
	// run even when stateful chaining forces `store: true`: resume follows the host, not the wire flag.
	it.each([
		["a non-storing request", {}, false],
		["stateful chaining forcing store", { sessionId: "stateful-session", providerSessionState: new Map() }, true],
	] as const)("never polls a non-storing host for %s", async (_label, options, store) => {
		const { result, postBodies, gets } = await runDrop("openai", options);
		expect(postBodies[0]).toMatchObject({ store });
		expect(result.stopReason).toBe("error");
		expect(gets).toEqual([]);
	});

	it.each([
		["stays off by default", undefined, undefined, undefined, false],
		["follows the host default when the request leaves it unset", undefined, true, undefined, true],
		["lets PI_MUSE_STORE_RESPONSES=0 override the host default", "0", true, undefined, false],
		["follows PI_MUSE_STORE_RESPONSES=1 when the option is unset", "1", undefined, undefined, true],
		["lets the option override PI_MUSE_STORE_RESPONSES", "1", undefined, false, false],
	] as const)("storage %s", async (_label, env, hostDefault, storeResponses, stored) => {
		// Privacy: storage is opt-in. Off sends `store: false` and skips the resume poll.
		configureProviderStoreResponses(hostDefault === undefined ? undefined : { "muse-code": hostDefault });
		try {
			await withEnv({ PI_MUSE_STORE_RESPONSES: env }, async () => {
				const { result, postBodies, gets } = await runDrop("muse-code", { storeResponses });
				expect(postBodies[0]).toMatchObject({ store: stored });
				expect(result.stopReason).toBe(stored ? "stop" : "error");
				expect(gets.length > 0).toBe(stored);
			});
		} finally {
			configureProviderStoreResponses(undefined);
		}
	});

	it("keeps storage off across chained stateful turns and the strict-tools fallback", async () => {
		// Chaining forces `store: true` and the strict-tools fallback re-applies it; storage left off
		// must win on every request. A storing host with strict tool schemas exercises the fallback.
		await withEnv({ PI_MUSE_STORE_RESPONSES: undefined }, async () => {
			// Reject strict tool schemas once so the fallback rebuilds the params.
			const message = "Invalid schema for function 'lookup': strict mode unsupported";
			const { fetch, bodies } = scriptedFetch(
				() => Response.json({ error: { message } }, { status: 400 }),
				() => sse(textEvents("ok", "resp_optout_1")),
				() => sse(textEvents("ok", "resp_optout_2")),
			);
			const base = bundledModel("muse-code");
			const model: Model<"openai-responses"> = { ...base, compat: { ...base.compat, supportsStrictMode: true } };
			const parameters = { type: "object", properties: { q: { type: "string" } }, required: ["q"] } as never;
			const tools: Context["tools"] = [{ name: "lookup", description: "Look something up", parameters }];
			const options = {
				fetch,
				apiKey: "test-key",
				providerRetryWait: noWait,
				statefulResponses: true,
				sessionId: "optout-session",
				providerSessionState: new Map(),
			};
			const hi = { role: "user" as const, content: "hi", timestamp: 1 };
			const first = await streamOpenAIResponses(model, { messages: [hi], tools }, options).result();
			// A second turn on the same session is where chaining would add `previous_response_id`.
			const again = { role: "user" as const, content: "again", timestamp: 2 };
			await streamOpenAIResponses(model, { messages: [hi, first, again], tools }, options).result();

			// The strict request, the non-strict fallback retry, and the second turn's request.
			const strictFlags = bodies.map(body => (body.tools as Array<{ strict?: boolean }>)[0].strict);
			expect(strictFlags[0]).toBe(true);
			expect(strictFlags.slice(1).every(strict => strict !== true)).toBe(true);
			expect(bodies.some(body => Array.isArray(body.input) && body.input.length > 1)).toBe(true);
			for (const body of bodies) {
				expect(body.store).toBe(false);
				expect(body.previous_response_id).toBeUndefined();
			}
		});
	});
});

describe("pollOpenAIResponsesResultForCompletion", () => {
	const poll = (fetchImpl: FetchImpl, extra: { signal?: AbortSignal; wait?: (ms: number) => Promise<void> } = {}) =>
		pollOpenAIResponsesResultForCompletion({
			fetchImpl,
			url: "https://api.meta.ai/v1/responses/resp_poll1",
			headers: { authorization: "Bearer test-key" },
			responseId: "resp_poll1",
			wait: noWait,
			...extra,
		});
	const completed = completedResult("resp_poll1");

	it.each([
		["returns the completed result after in-flight 404s", [status(404), status(404), ok(completed)], "completed", 3],
		[
			"adopts an incomplete result that already has output",
			[ok({ ...completed, status: "incomplete" })],
			"incomplete",
			1,
		],
		[
			"gives up at once on a failed run",
			[ok({ ...completed, status: "failed", error: { message: "boom" } })],
			undefined,
			1,
		],
		["gives up at once on a rejection", [status(403)], undefined, 1],
		["gives up at once on a mismatched id", [ok({ ...completed, id: "resp_other" })], undefined, 1],
		["stops after the request backstop when the run never finishes", [status(404)], undefined, 24],
	] as const)("%s", async (_label, responses, resultStatus, callCount) => {
		const { fetch, bodies } = scriptedFetch(...responses);
		const result = await poll(fetch);
		if (resultStatus) expect(result).toMatchObject({ id: "resp_poll1", status: resultStatus });
		else expect(result).toBeUndefined();
		expect(bodies).toHaveLength(callCount);
	});

	it("bounds recovery by wall-clock time when each request stalls", async () => {
		// Each GET burns its full 30s timeout; 24 stalled requests would hold the turn ~14 minutes,
		// so the deadline must end recovery within the 2-minute budget instead.
		let now = 0;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const calls: number[] = [];
		const fetchImpl = (async () => {
			calls.push(now);
			now += 30_000;
			return new Response("", { status: 404 });
		}) as FetchImpl;
		const result = await poll(fetchImpl, {
			wait: async ms => {
				now += ms;
			},
		});
		expect(result).toBeUndefined();
		expect(calls).toEqual([0, 35_000, 70_000, 105_000]);
	});

	it("does not poll once the caller has aborted", async () => {
		const { fetch, bodies } = scriptedFetch(status(404));
		expect(await poll(fetch, { signal: AbortSignal.abort() })).toBeUndefined();
		expect(bodies).toHaveLength(0);
	});
});

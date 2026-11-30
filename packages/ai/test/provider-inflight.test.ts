import { afterEach, describe, expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import {
	__providerInFlightForTesting,
	configureProviderMaxInFlightRequests,
	configureProviderSlotBroker,
	stream,
	streamSimple,
} from "@oh-my-pi/pi-ai/stream";
import type { Context, Model, RawSseEvent } from "@oh-my-pi/pi-ai/types";
import { textEvents } from "./helpers/tai10-anthropic";
import { testModel } from "./helpers/uai2";

function context(): Context {
	return {
		systemPrompt: [],
		messages: [{ role: "user", content: "hi", timestamp: 0 }],
	};
}

afterEach(() => {
	clearCustomApis();
	configureProviderMaxInFlightRequests(undefined);
	configureProviderSlotBroker(undefined);
	__providerInFlightForTesting.setWaitObserver(undefined);
});

function nextLimiterWait(provider = "tests"): Promise<void> {
	const waiting = Promise.withResolvers<void>();
	__providerInFlightForTesting.setWaitObserver(waitingProvider => {
		if (waitingProvider === provider) waiting.resolve();
	});
	return waiting.promise;
}

/** Mock whose first call blocks until released; each call answers `reply <n>`. */
function gatedMock() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let calls = 0;
	let active = 0;
	let maxActive = 0;
	const mock = createMockModel({
		provider: "tests",
		handler: async () => {
			const call = ++calls;
			maxActive = Math.max(maxActive, ++active);
			try {
				if (call === 1) {
					started.resolve();
					await release.promise;
				}
				return { content: [`reply ${call}`] };
			} finally {
				active--;
			}
		},
	});
	return { mock, started: started.promise, release: () => release.resolve(), maxActive: () => maxActive };
}

/**
 * With a cap of 1, streams two requests where the first response parks before its `tail` until the
 * `terminal` SSE event has been seen; the second request must not reach fetch until the tail is sent.
 */
async function expectPermitHeldUntilTail(
	model: Model,
	bodies: { first: string; tail: string; second: string },
	terminal: (event: RawSseEvent) => boolean,
) {
	configureProviderMaxInFlightRequests({ tests: 1 });
	const encoder = new TextEncoder();
	const terminalSeen = Promise.withResolvers<void>();
	const releaseTail = Promise.withResolvers<void>();
	let calls = 0;
	let tailSent = false;
	let overlapped = false;
	const fetch = async () => {
		const first = ++calls === 1;
		if (!first && !tailSent) overlapped = true;
		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				controller.enqueue(encoder.encode(first ? bodies.first : bodies.second));
				if (first) {
					await releaseTail.promise;
					tailSent = true;
					if (bodies.tail) controller.enqueue(encoder.encode(bodies.tail));
				}
				controller.close();
			},
		});
		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	};
	const options = {
		apiKey: "test",
		fetch,
		onSseEvent: (event: RawSseEvent) => {
			if (terminal(event)) terminalSeen.resolve();
		},
	};
	const firstResult = stream(model, context(), options).result();
	await terminalSeen.promise;
	const secondResult = stream(model, context(), options).result();
	// Give the queued request time to start early while the first transport is still draining.
	await Bun.sleep(150);
	releaseTail.resolve();
	const [first, second] = await Promise.all([firstResult, secondResult]);
	expect(first.content).toEqual([{ type: "text", text: "first" }]);
	expect(second.content).toEqual([{ type: "text", text: "second" }]);
	expect(overlapped).toBe(false);
}

describe("provider in-flight request limits", () => {
	test("serializes concurrent streamSimple calls for the same provider", async () => {
		registerMockApi();
		const gated = gatedMock();
		const first = streamSimple(gated.mock.model, context(), { maxInFlightRequests: { tests: 1 } }).result();
		await gated.started;
		const secondWaiting = nextLimiterWait();
		const second = streamSimple(gated.mock.model, context(), { maxInFlightRequests: { tests: 1 } }).result();
		await secondWaiting;
		gated.release();
		const results = await Promise.all([first, second]);
		expect(results.map(message => message.content)).toEqual([
			[{ type: "text", text: "reply 1" }],
			[{ type: "text", text: "reply 2" }],
		]);
		expect(gated.maxActive()).toBe(1);
		expect(gated.mock.calls).toHaveLength(2);
	});

	test("refuses a queued non-fetch provider attempt when the cap closes before dispatch", async () => {
		registerMockApi();
		const { mock, started, release } = gatedMock();
		const first = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } }).result();
		await started;

		let capped = false;
		const waiting = nextLimiterWait();
		const second = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			beforeDispatch: () => {
				if (capped) throw new Error("Cost cap reached");
			},
		})
			.result()
			.then(
				message => message.errorMessage,
				error => String(error),
			);
		await waiting;
		capped = true;
		release();
		await first;

		expect(await second).toContain("Cost cap reached");
		expect(mock.calls).toHaveLength(1);
	});

	test("holds a completions permit until a trailing [DONE] reaches the gateway", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel<"openai-completions">("openai", "gpt-4o-mini"),
			provider: "tests",
			api: "openai-completions",
			baseUrl: "https://example.test/v1",
		};
		const chunk = (choices: unknown[], usage?: object) =>
			`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices, usage })}\n\n`;
		const done = "data: [DONE]\n\n";
		await expectPermitHeldUntilTail(
			model,
			{
				first:
					chunk([{ index: 0, delta: { content: "first" } }]) +
					chunk([{ index: 0, delta: {}, finish_reason: "stop" }]) +
					chunk([], { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
				tail: done,
				second: chunk([{ index: 0, delta: { content: "second" }, finish_reason: "stop" }]) + done,
			},
			event => event.data.includes('"choices":[]'),
		);
	}, 10_000);

	test("holds an Anthropic permit until the body after message_stop reaches its end", async () => {
		const model = testModel("anthropic-messages", "tests", "claude-sonnet-4-5", {
			baseUrl: "https://example.test",
			reasoning: false,
		});
		const sse = (text: string) =>
			textEvents(text)
				.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
				.join("");
		await expectPermitHeldUntilTail(
			model,
			{ first: sse("first"), tail: "", second: sse("second") },
			event => event.event === "message_stop",
		);
	}, 10_000);

	test("frees its slot before the caller sees the result", async () => {
		registerMockApi();
		const mock = createMockModel({ provider: "tests", responses: [{ content: ["first"] }, { content: ["second"] }] });
		let waited = false;
		__providerInFlightForTesting.setWaitObserver(() => {
			waited = true;
		});

		await streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } }).result();
		// A follow-up issued from the result never queues behind the request that produced it.
		const second = await streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } }).result();

		expect(second.content).toEqual([{ type: "text", text: "second" }]);
		expect(waited).toBe(false);
	});

	test("dispatches once the slot broker grants the request and gives the slot back after", async () => {
		registerMockApi();
		const asked = Promise.withResolvers<void>();
		const grant = Promise.withResolvers<void>();
		const released: string[] = [];
		configureProviderSlotBroker({
			async acquire(provider, limit) {
				asked.resolve();
				await grant.promise;
				return () => released.push(`${provider}/${limit}`);
			},
		});
		const mock = createMockModel({ provider: "tests", responses: [{ content: ["reply"] }] });

		const result = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 2 } }).result();
		await asked.promise;
		expect(mock.calls).toHaveLength(0);
		grant.resolve();

		expect((await result).content).toEqual([{ type: "text", text: "reply" }]);
		expect(released).toEqual(["tests/2"]);
	});

	test("frees this process's slot when a request is aborted while the broker holds it back", async () => {
		registerMockApi();
		const asked = Promise.withResolvers<void>();
		configureProviderSlotBroker({
			acquire(_provider, _limit, signal) {
				asked.resolve();
				const held = Promise.withResolvers<() => void>();
				signal?.addEventListener("abort", () => held.reject(signal.reason), { once: true });
				return held.promise;
			},
		});
		const mock = createMockModel({ provider: "tests", responses: [{ content: ["reply"] }] });
		const controller = new AbortController();
		const held = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		}).result();
		await asked.promise;
		controller.abort(new Error("cancel brokered request"));
		await expect(held).rejects.toThrow("cancel brokered request");

		configureProviderSlotBroker(undefined);
		let waited = false;
		__providerInFlightForTesting.setWaitObserver(() => {
			waited = true;
		});
		const next = await streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } }).result();
		expect(next.content).toEqual([{ type: "text", text: "reply" }]);
		expect(waited).toBe(false);
		expect(mock.calls).toHaveLength(1);
	});

	test("removes an aborted queued request without dispatching it", async () => {
		registerMockApi();
		const { mock, started, release } = gatedMock();
		const firstResult = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } }).result();
		await started;

		const controller = new AbortController();
		const second = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		});
		controller.abort(new Error("cancel queued request"));

		await expect(second.result()).rejects.toThrow("cancel queued request");
		expect(mock.calls).toHaveLength(1);

		release();
		await firstResult;
		expect(mock.calls).toHaveLength(1);
	});

	test("does not dispatch when aborted immediately after slot acquisition", async () => {
		registerMockApi();
		const controller = new AbortController();
		const mock = createMockModel({ provider: "tests", responses: [{ content: ["reply"] }] });
		const stream = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		});

		controller.abort(new Error("cancel acquired request"));

		await expect(stream.result()).rejects.toThrow("cancel acquired request");
		expect(mock.calls).toHaveLength(0);
	});
});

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
function gatedMock(provider = "tests") {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let calls = 0;
	let active = 0;
	let maxActive = 0;
	const mock = createMockModel({
		provider,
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

	test("reports the wait observer for a request queued at the broker", async () => {
		registerMockApi();
		// Under broker-first ordering a request whose local lane is full queues at
		// the broker before it ever reaches the local wait queue; the wait observer
		// must still report it (upstream's cost-gate skill-compression fixture
		// drives a queued request's refusal through exactly this observer).
		const { mock, started, release } = gatedMock();
		let acquires = 0;
		configureProviderSlotBroker({
			acquire(_provider, _limit, signal) {
				if (++acquires === 1) return Promise.resolve(() => {});
				const held = Promise.withResolvers<() => void>();
				signal?.addEventListener("abort", () => held.reject(signal!.reason), { once: true });
				return held.promise;
			},
		});
		const first = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } }).result();
		await started;

		const observed = nextLimiterWait();
		const controller = new AbortController();
		const second = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		}).result();
		// The request is waiting — at the broker — and is reported as such.
		await observed;

		controller.abort(new Error("cancel broker-queued request"));
		await expect(second).rejects.toThrow("cancel broker-queued request");
		expect(mock.calls).toHaveLength(1);
		release();
		await first;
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

	test("applies a plan cap in a credential-scoped lane through the configured broker", async () => {
		registerMockApi();
		const scopes: string[] = [];
		const providers: string[] = [];
		const released: string[] = [];
		configureProviderSlotBroker({
			async acquire(provider, _limit, _signal, options) {
				providers.push(provider);
				const scope = options?.scope ?? "";
				scopes.push(scope);
				return () => released.push(scope);
			},
		});
		const mock = createMockModel({
			provider: "coralbricks-subscription",
			handler: () => ({ content: ["reply"] }),
		});

		const first = await streamSimple(mock.model, context(), { apiKey: "cb-test" }).result();
		const second = await streamSimple(mock.model, context(), { apiKey: "cb-test" }).result();
		const otherKey = await streamSimple(mock.model, context(), { apiKey: "cb-other" }).result();

		expect(first.content).toEqual([{ type: "text", text: "reply" }]);
		expect(second.content).toEqual([{ type: "text", text: "reply" }]);
		expect(otherKey.content).toEqual([{ type: "text", text: "reply" }]);
		expect(providers).toEqual(["coralbricks-subscription", "coralbricks-subscription", "coralbricks-subscription"]);
		expect(scopes).toHaveLength(3);
		expect(scopes[0]).toMatch(/^shared:coralbricks-subscription:/);
		expect(scopes[1]).toBe(scopes[0]);
		expect(scopes[2]).not.toBe(scopes[0]);
		expect(released).toEqual(scopes);
	});

	test("surfaces a broker rejection instead of dispatching", async () => {
		registerMockApi();
		configureProviderSlotBroker({
			async acquire() {
				throw new Error("broker unavailable");
			},
		});
		const mock = createMockModel({
			provider: "coralbricks-subscription",
			handler: () => ({ content: ["reply"] }),
		});

		await expect(streamSimple(mock.model, context(), { apiKey: "cb-test" }).result()).rejects.toThrow(
			"broker unavailable",
		);
		expect(mock.calls).toHaveLength(0);
	});

	test("runs different subscription credentials in parallel lanes", async () => {
		registerMockApi();
		configureProviderSlotBroker({
			async acquire() {
				return () => {};
			},
		});
		const entered = Promise.withResolvers<void>();
		const bothEntered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let active = 0;
		const mock = createMockModel({
			provider: "coralbricks-subscription",
			handler: async () => {
				active++;
				if (active === 1) entered.resolve();
				if (active === 2) bothEntered.resolve();
				await gate.promise;
				return { content: ["reply"] };
			},
		});

		const first = streamSimple(mock.model, context(), { apiKey: "cb-one" }).result();
		await entered.promise;
		const second = streamSimple(mock.model, context(), { apiKey: "cb-two" }).result();
		await bothEntered.promise;
		expect(active).toBe(2);
		gate.resolve();
		await Promise.all([first, second]);
	});

	test("keys the shared lane by the environment credential", async () => {
		registerMockApi();
		const previous = process.env.CORAL_SUBSCRIPTION_KEY;
		process.env.CORAL_SUBSCRIPTION_KEY = "cb-env";
		try {
			const scopes: string[] = [];
			configureProviderSlotBroker({
				async acquire(_provider, _limit, _signal, options) {
					scopes.push(options?.scope ?? "");
					return () => {};
				},
			});
			const mock = createMockModel({
				provider: "coralbricks-subscription",
				handler: () => ({ content: ["reply"] }),
			});

			await streamSimple(mock.model, context()).result();
			await streamSimple(mock.model, context(), { apiKey: "cb-env" }).result();
			await stream(mock.model, context(), { apiKey: "" }).result();

			expect(scopes).toHaveLength(3);
			expect(scopes[0]).toBe(scopes[1]);
			expect(scopes[2]).toBe(scopes[0]);
		} finally {
			if (previous === undefined) delete process.env.CORAL_SUBSCRIPTION_KEY;
			else process.env.CORAL_SUBSCRIPTION_KEY = previous;
		}
	});

	test("releases the shared lane when aborting after acquisition", async () => {
		registerMockApi();
		const scopes: string[] = [];
		const released: string[] = [];
		const controller = new AbortController();
		configureProviderSlotBroker({
			async acquire(_provider, _limit, _signal, options) {
				const scope = options?.scope ?? "";
				scopes.push(scope);
				controller.abort(new Error("cancel acquired shared request"));
				return () => released.push(scope);
			},
		});
		const mock = createMockModel({
			provider: "coralbricks-subscription",
			handler: () => ({ content: ["reply"] }),
		});

		await expect(
			streamSimple(mock.model, context(), { apiKey: "cb-test", signal: controller.signal }).result(),
		).rejects.toThrow("cancel acquired shared request");
		expect(mock.calls).toHaveLength(0);
		expect(released).toEqual(scopes);
	});

	test("dispatches under the local lane when no broker is configured", async () => {
		registerMockApi();
		configureProviderSlotBroker(undefined);
		const entered = Promise.withResolvers<void>();
		const bothEntered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let active = 0;
		const mock = createMockModel({
			provider: "coralbricks-subscription",
			handler: async () => {
				active++;
				if (active === 1) entered.resolve();
				if (active === 2) bothEntered.resolve();
				await gate.promise;
				return { content: ["reply"] };
			},
		});

		const first = streamSimple(mock.model, context(), { apiKey: "cb-one" }).result();
		await entered.promise;
		const queuedWait = nextLimiterWait("coralbricks-subscription");
		const queued = streamSimple(mock.model, context(), { apiKey: "cb-one" }).result();
		await queuedWait;
		const other = streamSimple(mock.model, context(), { apiKey: "cb-two" }).result();
		await bothEntered.promise;
		expect(active).toBe(2);
		gate.resolve();
		await Promise.all([first, queued, other]);
		expect(mock.calls).toHaveLength(3);
	});

	test("caps a settings override at the plan's limit", async () => {
		registerMockApi();
		const { mock, started, release, maxActive } = gatedMock("coralbricks-subscription");
		const options = {
			apiKey: "cb-test",
			maxInFlightRequests: { "coralbricks-subscription": 4 },
		};

		const first = streamSimple(mock.model, context(), options).result();
		await started;
		const secondQueued = nextLimiterWait("coralbricks-subscription");
		const second = streamSimple(mock.model, context(), options).result();
		await secondQueued;
		expect(mock.calls).toHaveLength(1);

		release();
		await Promise.all([first, second]);
		expect(maxActive()).toBe(1);
		expect(mock.calls).toHaveLength(2);
	});

	test("does not take the client broker lane for a pi-native request under an auth plan cap", async () => {
		configureProviderSlotBroker(undefined);
		const model = {
			...testModel("openai-completions", "coralbricks-subscription", "deepseek-v4.1-flash-value", {
				baseUrl: "https://gateway.test",
			}),
			transport: "pi-native" as const,
		};
		const message = {
			role: "assistant",
			content: [{ type: "text", text: "reply" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		};
		const body = `data: ${JSON.stringify({ type: "done", reason: "stop", message })}\n\ndata: [DONE]\n\n`;
		const entered = Promise.withResolvers<void>();
		const bothEntered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let calls = 0;
		let active = 0;
		let maxActive = 0;
		const fetch = async () => {
			const call = ++calls;
			maxActive = Math.max(maxActive, ++active);
			if (call === 1) entered.resolve();
			if (call === 2) bothEntered.resolve();
			try {
				if (call === 1) await gate.promise;
				return new Response(body, { headers: { "content-type": "text/event-stream" } });
			} finally {
				active--;
			}
		};
		const options = { apiKey: "gw-bearer", fetch };

		const first = streamSimple(model, context(), options).result();
		await entered.promise;
		const second = streamSimple(model, context(), options).result();
		await bothEntered.promise;
		gate.resolve();
		const results = await Promise.all([first, second]);

		expect(results.map(result => result.content)).toEqual([
			[{ type: "text", text: "reply" }],
			[{ type: "text", text: "reply" }],
		]);
		expect(maxActive).toBe(2);
		expect(calls).toBe(2);
	});

	test("scopes the shared lane by the credential a resolver returns", async () => {
		registerMockApi();
		const scopes: string[] = [];
		configureProviderSlotBroker({
			async acquire(_provider, _limit, _signal, options) {
				scopes.push(options?.scope ?? "");
				return () => {};
			},
		});
		const mock = createMockModel({
			provider: "coralbricks-subscription",
			handler: () => ({ content: ["reply"] }),
		});

		await streamSimple(mock.model, context(), { apiKey: async () => "cb-resolved-one" }).result();
		await streamSimple(mock.model, context(), { apiKey: "cb-resolved-one" }).result();
		await streamSimple(mock.model, context(), { apiKey: async () => "cb-resolved-two" }).result();

		expect(scopes).toHaveLength(3);
		expect(scopes[1]).toBe(scopes[0]);
		expect(scopes[2]).not.toBe(scopes[0]);
		expect(scopes[0]).toMatch(/^shared:coralbricks-subscription:/);
	});

	test("dispatches through a legacy broker that ignores the scope option", async () => {
		registerMockApi();
		let acquireCalls = 0;
		configureProviderSlotBroker({
			async acquire() {
				acquireCalls++;
				return () => {};
			},
		});
		const mock = createMockModel({
			provider: "coralbricks-subscription",
			handler: () => ({ content: ["reply"] }),
		});

		const result = await streamSimple(mock.model, context(), { apiKey: "cb-test" }).result();
		expect(result.content).toEqual([{ type: "text", text: "reply" }]);
		expect(acquireCalls).toBe(1);
		expect(mock.calls).toHaveLength(1);
	});

	test("scopes the shared lane by an explicit Authorization header bearer", async () => {
		registerMockApi();
		const scopes: string[] = [];
		configureProviderSlotBroker({
			async acquire(_provider, _limit, _signal, options) {
				scopes.push(options?.scope ?? "");
				return () => {};
			},
		});
		const mock = createMockModel({
			provider: "coralbricks-subscription",
			handler: () => ({ content: ["reply"] }),
		});
		const shared = { headers: { Authorization: "Bearer cb-header-shared" } };

		await streamSimple(mock.model, context(), { apiKey: "cb-one", ...shared }).result();
		await streamSimple(mock.model, context(), { apiKey: "cb-two", ...shared }).result();
		await streamSimple(mock.model, context(), {
			apiKey: "cb-one",
			headers: { authorization: "Bearer cb-header-other" },
		}).result();

		expect(scopes).toHaveLength(3);
		expect(scopes[1]).toBe(scopes[0]);
		expect(scopes[2]).not.toBe(scopes[0]);
	});

	test("keeps the last Authorization when one header bag repeats it in another casing", async () => {
		registerMockApi();
		const scopes: string[] = [];
		configureProviderSlotBroker({
			async acquire(_provider, _limit, _signal, options) {
				scopes.push(options?.scope ?? "");
				return () => {};
			},
		});
		const mock = createMockModel({
			provider: "coralbricks-subscription",
			handler: () => ({ content: ["reply"] }),
		});

		await streamSimple(mock.model, context(), {
			apiKey: "cb-one",
			headers: { authorization: "Bearer cb-old", Authorization: "Bearer cb-live" },
		}).result();
		await streamSimple(mock.model, context(), {
			apiKey: "cb-two",
			headers: { Authorization: "Bearer cb-live" },
		}).result();

		expect(scopes).toHaveLength(2);
		expect(scopes[1]).toBe(scopes[0]);
	});

	test("serializes raw stream() calls on a pi-native model under the plan cap", async () => {
		configureProviderSlotBroker(undefined);
		const model = {
			...testModel("openai-completions", "coralbricks-subscription", "deepseek-v4.1-flash-value", {
				baseUrl: "https://gateway.test",
			}),
			transport: "pi-native" as const,
		};
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let fetches = 0;
		const fetchMock = async () => {
			fetches++;
			if (fetches === 1) {
				started.resolve();
				await release.promise;
			}
			return new Response(
				`data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: "deepseek-v4.1-flash-value", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 0, model: "deepseek-v4.1-flash-value", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		};

		const first = stream(model, context(), { apiKey: "gw-bearer", fetch: fetchMock })
			.result()
			.catch(() => undefined);
		await started.promise;
		const waiting = nextLimiterWait("coralbricks-subscription");
		const second = stream(model, context(), { apiKey: "gw-bearer", fetch: fetchMock })
			.result()
			.catch(() => undefined);
		await waiting;
		expect(fetches).toBe(1);
		release.resolve();
		await Promise.all([first, second]);
		expect(fetches).toBe(2);
	});
});

describe("provider in-flight request priority", () => {
	test("grants a higher-priority waiter before an earlier low-priority one", async () => {
		registerMockApi();
		const gated = gatedMock();
		const opts = { maxInFlightRequests: { tests: 1 } };
		const first = streamSimple(gated.mock.model, context(), opts).result();
		await gated.started;
		const lowWaiting = nextLimiterWait();
		const low = streamSimple(gated.mock.model, context(), { ...opts, requestPriority: 0 }).result();
		await lowWaiting;
		const highWaiting = nextLimiterWait();
		const high = streamSimple(gated.mock.model, context(), { ...opts, requestPriority: 1 }).result();
		await highWaiting;
		gated.release();
		const [firstReply, lowReply, highReply] = await Promise.all([first, low, high]);
		// The gated first call is reply 1; the priority-1 waiter takes the freed
		// slot before the earlier priority-0 waiter, so it sees call 2.
		expect(firstReply.content).toEqual([{ type: "text", text: "reply 1" }]);
		expect(highReply.content).toEqual([{ type: "text", text: "reply 2" }]);
		expect(lowReply.content).toEqual([{ type: "text", text: "reply 3" }]);
	});

	test("keeps FIFO within the same priority", async () => {
		registerMockApi();
		const gated = gatedMock();
		const opts = { maxInFlightRequests: { tests: 1 }, requestPriority: 0 };
		const first = streamSimple(gated.mock.model, context(), opts).result();
		await gated.started;
		const aWaiting = nextLimiterWait();
		const a = streamSimple(gated.mock.model, context(), opts).result();
		await aWaiting;
		const bWaiting = nextLimiterWait();
		const b = streamSimple(gated.mock.model, context(), opts).result();
		await bWaiting;
		gated.release();
		const [, aReply, bReply] = await Promise.all([first, a, b]);
		expect(aReply.content).toEqual([{ type: "text", text: "reply 2" }]);
		expect(bReply.content).toEqual([{ type: "text", text: "reply 3" }]);
	});

	test("sustained high-priority arrivals keep beating an older low-priority waiter", async () => {
		registerMockApi();
		const gated = gatedMock();
		const opts = { maxInFlightRequests: { tests: 1 } };
		const first = streamSimple(gated.mock.model, context(), opts).result();
		await gated.started;
		const lowWaiting = nextLimiterWait();
		const low = streamSimple(gated.mock.model, context(), { ...opts, requestPriority: 0 }).result();
		await lowWaiting;
		const high1Waiting = nextLimiterWait();
		const high1 = streamSimple(gated.mock.model, context(), { ...opts, requestPriority: 1 }).result();
		await high1Waiting;
		const high2Waiting = nextLimiterWait();
		const high2 = streamSimple(gated.mock.model, context(), { ...opts, requestPriority: 1 }).result();
		await high2Waiting;
		gated.release();
		const [, lowReply, high1Reply, high2Reply] = await Promise.all([first, low, high1, high2]);
		// Strict priority: both priority-1 waiters (FIFO between them) complete
		// before the earlier-arrived priority-0 waiter — no silent override.
		expect(high1Reply.content).toEqual([{ type: "text", text: "reply 2" }]);
		expect(high2Reply.content).toEqual([{ type: "text", text: "reply 3" }]);
		expect(lowReply.content).toEqual([{ type: "text", text: "reply 4" }]);
	});

	test("passes priority to the cross-process broker, defaulting to 1", async () => {
		registerMockApi();
		// Plain non-gated mock: every call answers immediately, so nothing parks
		// (the gated mock without release was the timeout the first run caught).
		const mock = createMockModel({
			provider: "tests",
			handler: async () => ({ content: [{ type: "text", text: "ok" }] }),
		});
		const priorities: Array<number | undefined> = [];
		configureProviderSlotBroker({
			acquire: (_provider, _limit, _signal, options) => {
				priorities.push(options?.priority);
				return Promise.resolve(() => {});
			},
		});
		const opts = { maxInFlightRequests: { tests: 2 } };
		await streamSimple(mock.model, context(), { ...opts, requestPriority: 5 }).result();
		// 0 is forwarded, not dropped as falsy — a subagent session's backgrounded
		// priority arrives from the coding-agent settings layer as an explicit 0.
		await streamSimple(mock.model, context(), { ...opts, requestPriority: 0 }).result();
		// No priority set: the pi-ai default is 1 (the coding-agent layer always
		// resolves providers.requestPriority explicitly, so this default only
		// covers direct pi-ai callers).
		await streamSimple(mock.model, context(), opts).result();
		expect(priorities).toEqual([5, 0, 1]);
	});

	test("forwards requestPriority through the default provider path's option mapping", async () => {
		// streamSimple's default api path maps SimpleStreamOptions onto the api's
		// own options (a field whitelist) BEFORE streamUnguarded runs the limiter,
		// so a field the whitelist drops would silently fall back to the default
		// priority for every real provider. The mock-api path keeps raw options,
		// which is why the tests above cannot catch it; this one goes through the
		// real openai-completions mapping with a stubbed fetch.
		configureProviderSlotBroker(undefined);
		const model = testModel("openai-completions", "tests", "gpt-4o-mini", {
			baseUrl: "https://example.test/v1",
		});
		const chunk = (text: string) =>
			`data: ${JSON.stringify({
				id: "chatcmpl-test",
				object: "chat.completion.chunk",
				created: 0,
				model: "gpt-4o-mini",
				choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
			})}\n\n`;
		const done = `data: ${JSON.stringify({
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 0,
			model: "gpt-4o-mini",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		})}\n\ndata: [DONE]\n\n`;
		const priorities: Array<number | undefined> = [];
		configureProviderSlotBroker({
			acquire: (_provider, _limit, _signal, options) => {
				priorities.push(options?.priority);
				return Promise.resolve(() => {});
			},
		});
		const opts = {
			apiKey: "test",
			fetch: async () => new Response(chunk("ok") + done, { headers: { "content-type": "text/event-stream" } }),
			maxInFlightRequests: { tests: 2 },
		};
		await streamSimple(model, context(), { ...opts, requestPriority: 0 }).result();
		await streamSimple(model, context(), { ...opts, requestPriority: 5 }).result();
		await streamSimple(model, context(), opts).result();
		expect(priorities).toEqual([0, 5, 1]);
	});
});

describe("provider slot broker-first acquire", () => {
	test("releases the broker's grant when the request aborts after the grant but before its local slot", async () => {
		registerMockApi();
		const gated = gatedMock();
		const opts = { maxInFlightRequests: { tests: 1 } };
		// The broker grants instantly; only the local lane queues the second
		// request — the exact window broker-first acquire opens: a request can
		// hold its shared grant while still waiting for its process's own slot.
		let granted = 0;
		const released: number[] = [];
		configureProviderSlotBroker({
			acquire: async () => {
				const id = ++granted;
				return () => released.push(id);
			},
		});

		const first = streamSimple(gated.mock.model, context(), opts).result();
		await gated.started;
		const secondWaiting = nextLimiterWait();
		const controller = new AbortController();
		const second = streamSimple(gated.mock.model, context(), { ...opts, signal: controller.signal }).result();
		await secondWaiting;
		expect(granted).toBe(2);

		controller.abort(new Error("user cancelled"));
		await expect(second).rejects.toThrow("user cancelled");
		// The aborted request gave its shared grant straight back: the broker's
		// lane is free again even though the local slot stays busy streaming.
		expect(released).toEqual([2]);

		gated.release();
		await first;
		// The lane is whole again: a later request acquires both halves and runs.
		const third = await streamSimple(gated.mock.model, context(), opts).result();
		expect(third.content).toEqual([{ type: "text", text: "reply 2" }]);
		expect(released.sort((a, b) => a - b)).toEqual([1, 2, 3]);
	});

	test("an abort while the broker holds the request pending takes no local slot", async () => {
		registerMockApi();
		const mock = createMockModel({
			provider: "tests",
			handler: async () => ({ content: [{ type: "text", text: "ok" }] }),
		});
		const opts = { maxInFlightRequests: { tests: 1 } };
		const acquired = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		configureProviderSlotBroker({
			acquire: (_provider, _limit, signal) => {
				acquired.resolve();
				return new Promise((_resolve, reject) => {
					void gate.promise.then(_resolve, () => {});
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				}).then(() => () => {});
			},
		});

		const controller = new AbortController();
		const first = streamSimple(mock.model, context(), { ...opts, signal: controller.signal })
			.result()
			.then(
				message => message.errorMessage,
				error => String(error),
			);
		await acquired.promise;
		controller.abort(new Error("user cancelled"));
		expect(await first).toContain("user cancelled");
		// The request never reached its local slot (broker-first), so the local
		// lane is untouched: the next request dispatches as soon as its grant lands.
		gate.resolve();
		const second = await streamSimple(mock.model, context(), opts).result();
		expect(second.content).toEqual([{ type: "text", text: "ok" }]);
		expect(mock.calls).toHaveLength(1);
	});
});

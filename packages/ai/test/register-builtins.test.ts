import { afterEach, describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as BedrockProvider from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { setBedrockProviderModule, streamBedrock } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { assistant } from "./helpers/uai5";

// The transport override is process-global: put the built-in back so later files stream for real.
afterEach(() => {
	setBedrockProviderModule(BedrockProvider);
	vi.useRealTimers();
});

async function drainMicrotasksUntil(predicate: () => boolean, errorMessage: string): Promise<void> {
	for (let i = 0; i < 1000; i++) {
		if (predicate()) return;
		await Promise.resolve();
	}
	throw new Error(errorMessage);
}

function createModel(
	overrides: { reasoning?: boolean; compat?: { streamIdleTimeoutMs?: number } } = {},
): Model<"bedrock-converse-stream"> {
	return buildModel({
		id: "mock-bedrock",
		name: "Mock Bedrock",
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: "https://example.invalid",
		reasoning: overrides.reasoning ?? false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
		compat: overrides.compat,
	});
}

const baseContext: Context = { messages: [] };
const stallMessage = "Provider stream stalled while waiting for the next event";

function message(text = "ok"): AssistantMessage {
	return assistant([{ type: "text", text }], {
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		model: "mock-bedrock",
	});
}

function stalledProvider(progress = true) {
	const parked = Promise.withResolvers<void>();
	let signal: AbortSignal | undefined;
	setBedrockProviderModule({
		streamBedrock: (_model, _context, options) => {
			signal = options.signal;
			return {
				async *[Symbol.asyncIterator]() {
					const partial = message();
					yield { type: "start", partial } as const;
					if (progress) yield { type: "text_delta", contentIndex: 0, delta: "hello", partial } as const;
					const pending = Promise.withResolvers<never>();
					const abort = () => pending.reject(new Error("Request was aborted"));
					if (signal?.aborted) abort();
					else signal?.addEventListener("abort", abort, { once: true });
					parked.resolve();
					await pending.promise;
				},
			} as unknown as AssistantMessageEventStream;
		},
	});
	return {
		parked: parked.promise,
		get signal() {
			return signal;
		},
	};
}

async function resultAfterCallerAbort(reason: unknown): Promise<AssistantMessage> {
	const abortController = new AbortController();
	const partialMessage = message("stop");
	let providerSignal: AbortSignal | undefined;
	const source = {
		async *[Symbol.asyncIterator]() {
			yield { type: "start", partial: partialMessage } as const;
			const { promise, reject } = Promise.withResolvers<never>();
			if (providerSignal?.aborted) {
				reject(new Error("transport stopped"));
			}
			providerSignal?.addEventListener("abort", () => reject(new Error("transport stopped")), {
				once: true,
			});
			await promise;
		},
	} as unknown as AssistantMessageEventStream;

	setBedrockProviderModule({
		streamBedrock: (_model, _context, options) => {
			providerSignal = options.signal;
			return source;
		},
	});

	const stream = streamBedrock(createModel(), baseContext, {
		signal: abortController.signal,
		streamIdleTimeoutMs: 500,
	});
	const iterator = stream[Symbol.asyncIterator]();
	const firstEvent = await iterator.next();
	expect(firstEvent.value?.type).toBe("start");

	abortController.abort(reason);
	return stream.result();
}

describe("register-builtins lazy streams", () => {
	it.each([false, true])(
		"forwards a nonterminal iterator's result or thrown error (throws=%s)",
		async throws => {
			const finalMessage = message("final");
			const source = {
				async *[Symbol.asyncIterator]() {
					yield { type: "start", partial: message("partial") } as const;
					if (throws) throw new Error("bedrock exploded");
				},
				result: async () => finalMessage,
			} as unknown as AssistantMessageEventStream;
			setBedrockProviderModule({ streamBedrock: () => source });
			const result = await streamBedrock(createModel(), baseContext, {}).result();
			if (throws) {
				expect(result.stopReason).toBe("error");
				expect(result.errorMessage).toContain("bedrock exploded");
			} else expect(result).toEqual(finalMessage);
		},
		1_000,
	);

	it("finishes a built-in stream when the transport error points back at itself", async () => {
		// The old cause walk never returned, and it never yielded to the event loop, so calling it in this
		// process would wedge the runner. A child we can stop turns that hang into a failed assertion.
		const script = `
				import * as AIError from "@oh-my-pi/pi-ai/error";
				import { setBedrockProviderModule, streamBedrock } from "@oh-my-pi/pi-ai/providers/register-builtins";
				import { buildModel } from "@oh-my-pi/pi-catalog/build";

				const model = buildModel({
					id: "mock-bedrock",
					name: "Mock Bedrock",
					api: "bedrock-converse-stream",
					provider: "amazon-bedrock",
					baseUrl: "https://example.invalid",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 2048,
				});

				async function settle(error) {
					setBedrockProviderModule({
						streamBedrock() {
							return {
								async *[Symbol.asyncIterator]() {
									throw error;
								},
							};
						},
					});
					const result = await streamBedrock(model, { messages: [] }, { streamIdleTimeoutMs: 60000 }).result();
					return {
						stopReason: result.stopReason,
						errorMessage: result.errorMessage,
						errorStatus: result.errorStatus ?? null,
						transient: AIError.is(result.errorId, AIError.Flag.Transient),
						retriesExhausted: AIError.is(result.errorId, AIError.Flag.RetriesExhausted),
					};
				}

				const cyclic = new Error("fetch failed");
				cyclic.cause = cyclic;
				const inner = new Error("upstream");
				Object.assign(inner, { headers: { "x-should-retry": "false" } });
				const outer = new Error("fetch failed", { cause: inner });
				inner.cause = outer;
				console.log(JSON.stringify({ bare: await settle(cyclic), headed: await settle(outer) }));
			`;
		const child = Bun.spawn([process.execPath, "--eval", script], {
			cwd: import.meta.dir,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const finished = await Promise.race([
			child.exited.then(code => ({ kind: "exit" as const, code })),
			Bun.sleep(8_000).then(() => ({ kind: "timeout" as const })),
		]);
		if (finished.kind === "timeout") {
			child.kill("SIGKILL");
			await child.exited;
			throw new Error("built-in stream stayed pending on a cyclic transport error");
		}
		const [stdout, stderr] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(finished.code, stderr || stdout).toBe(0);
		const reported = JSON.parse(stdout) as {
			bare: {
				stopReason: string;
				errorMessage: string;
				errorStatus: number | null;
				transient: boolean;
				retriesExhausted: boolean;
			};
			headed: {
				stopReason: string;
				errorMessage: string;
				errorStatus: number | null;
				transient: boolean;
				retriesExhausted: boolean;
			};
		};
		expect(reported.bare).toEqual({
			stopReason: "error",
			errorMessage: "fetch failed",
			errorStatus: null,
			transient: true,
			retriesExhausted: false,
		});
		expect(reported.headed).toEqual({
			stopReason: "error",
			errorMessage: "fetch failed",
			errorStatus: null,
			transient: true,
			retriesExhausted: true,
		});
	}, 15_000);

	it("finishes a built-in stream when an error hides its response headers", async () => {
		function hide(error: Error, key: "headers" | "response", read: () => unknown): Error {
			Object.defineProperty(error, key, { get: read });
			return error;
		}

		async function settle(error: Error): Promise<AssistantMessage> {
			setBedrockProviderModule({
				streamBedrock() {
					return {
						async *[Symbol.asyncIterator]() {
							yield { type: "start", partial: message("stop") } as const;
							throw error;
						},
					} as unknown as AssistantMessageEventStream;
				},
			});
			const result = await Promise.race([
				streamBedrock(createModel(), baseContext, { streamIdleTimeoutMs: 60_000 }).result(),
				Bun.sleep(1_000).then(() => "timeout" as const),
			]);
			expect(result).not.toBe("timeout");
			if (result === "timeout") throw new Error("built-in stream stayed pending when error header lookup threw");
			return result;
		}

		const exploded = () => {
			throw new Error("headers getter exploded");
		};
		const bare = await settle(hide(new Error("fetch failed"), "headers", exploded));
		expect(bare.stopReason).toBe("error");
		expect(bare.errorMessage).toBe("fetch failed");
		expect(bare.errorStatus).toBeUndefined();
		expect(AIError.is(bare.errorId, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(bare.errorId, AIError.Flag.RetriesExhausted)).toBe(false);

		const inner = new Error("upstream");
		Object.assign(inner, { headers: { "x-should-retry": "false" } });
		const headed = await settle(hide(new Error("fetch failed", { cause: inner }), "headers", exploded));
		expect(headed.stopReason).toBe("error");
		expect(headed.errorMessage).toBe("fetch failed");
		expect(AIError.is(headed.errorId, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(headed.errorId, AIError.Flag.RetriesExhausted)).toBe(true);

		const responseHidden = await settle(
			hide(new Error("fetch failed", { cause: inner }), "response", () => ({
				get headers() {
					throw new Error("response headers getter exploded");
				},
			})),
		);
		expect(responseHidden.stopReason).toBe("error");
		expect(AIError.is(responseHidden.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
	});

	it.each(["per-call option", "model compatibility"] as const)(
		"classifies a retryable stall driven by %s",
		async source => {
			const provider = stalledProvider();
			const model =
				source === "model compatibility"
					? createModel({ reasoning: true, compat: { streamIdleTimeoutMs: 20 } })
					: createModel();
			const options = source === "per-call option" ? { streamIdleTimeoutMs: 20 } : {};
			const result = await streamBedrock(model, baseContext, options).result();
			expect(provider.signal?.aborted).toBe(true);
			expect(result).toMatchObject({ stopReason: "error", errorMessage: stallMessage });
			expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
			expect(AIError.is(result.errorId, AIError.Flag.Timeout)).toBe(true);
			expect(AIError.retriable(result.errorId)).toBe(true);
		},
		2_000,
	);

	it("disables idle expiry when model compatibility is explicitly zero", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const provider = stalledProvider();
		const model = createModel({ reasoning: true, compat: { streamIdleTimeoutMs: 0 } });
		const result = streamBedrock(model, baseContext, {
			signal: controller.signal,
			streamFirstEventTimeoutMs: 0,
		}).result();
		await provider.parked;
		vi.advanceTimersByTime(400_000);
		await drainMicrotasksUntil(() => vi.getTimerCount() === 0, "lazy watchdog did not drain");
		expect(provider.signal?.aborted).toBe(false);
		controller.abort();
		expect(await result).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
	});

	it("preserves caller aborts before the first progress event", async () => {
		const controller = new AbortController();
		const provider = stalledProvider(false);
		const stream = streamBedrock(createModel(), baseContext, { signal: controller.signal, streamIdleTimeoutMs: 500 });
		const first = await stream[Symbol.asyncIterator]().next();
		expect(first.value?.type).toBe("start");
		await provider.parked;
		controller.abort();
		expect(await stream.result()).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
	});

	it.each([true, false])(
		"restores a full but finite idle budget once local work settles (replies=%s)",
		async replies => {
			vi.useFakeTimers();
			const idleMs = 1_000;
			const work = Promise.withResolvers<void>();
			const source = new AssistantMessageEventStream();
			let signal: AbortSignal | undefined;
			setBedrockProviderModule({
				streamBedrock: (_model, _context, options) => {
					signal = options.signal;
					const partial = message();
					source.push({ type: "start", partial });
					source.push({ type: "text_delta", contentIndex: 0, delta: "running a local tool", partial });
					void source.trackLocalWork(work.promise);
					return source;
				},
			});
			const advance = async (ms: number) => {
				vi.advanceTimersByTime(ms);
				for (let i = 0; i < 50; i++) await Promise.resolve();
			};
			const result = streamBedrock(createModel(), baseContext, { streamIdleTimeoutMs: idleMs }).result();
			await advance(0);
			await advance(idleMs - 100);
			work.resolve();
			await advance(0);
			await advance(idleMs - 1);
			expect(signal?.aborted).toBe(false);
			if (replies) {
				source.push({ type: "done", reason: "stop", message: message() });
				const settled = await result;
				expect(settled.stopReason).toBe("stop");
				expect(settled.errorMessage).toBeUndefined();
			} else {
				await advance(2);
				expect(signal?.aborted).toBe(true);
				expect(await result).toMatchObject({ stopReason: "error", errorMessage: stallMessage });
			}
		},
	);

	it("forwards a caller's abort label instead of replacing it with generic text", async () => {
		const result = await resultAfterCallerAbort("Interrupted by user");

		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Interrupted by user");
		expect(AIError.is(result.errorId, AIError.Flag.Abort)).toBe(false);
	});

	it("keeps structural flags from the original caller abort reason, even with an empty message", async () => {
		const labelled = await resultAfterCallerAbort(new AIError.StreamTimeoutError("budget spent"));
		expect(labelled.stopReason).toBe("aborted");
		expect(labelled.errorMessage).toBe("budget spent");
		expect(AIError.is(labelled.errorId, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(labelled.errorId, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(labelled.errorId, AIError.Flag.Abort)).toBe(false);

		const emptyMessage = await resultAfterCallerAbort(new AIError.StreamTimeoutError(""));
		expect(emptyMessage.stopReason).toBe("aborted");
		expect(emptyMessage.errorMessage).toBe("Request was aborted");
		expect(AIError.is(emptyMessage.errorId, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(emptyMessage.errorId, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(emptyMessage.errorId, AIError.Flag.Abort)).toBe(false);
	});

	it("does not fabricate an HTTP status from a status-looking caller abort label", async () => {
		const result = await resultAfterCallerAbort("Stopped after HTTP 404");

		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Stopped after HTTP 404");
		expect(result.errorStatus).toBeUndefined();
		expect(result.errorId).toBeUndefined();
	});

	it("preserves an already-settled terminal HTTP result during an iterator abort race without waiting on a pending provider", async () => {
		const partialMessage = message("stop");

		// 1. Abort while iterator.next() is pending and source.result() already published a 404 AssistantMessage.
		const abortFulfilled = new AbortController();
		const terminalMessage: AssistantMessage = {
			...message("404 Not Found"),
			stopReason: "error",
			errorMessage: "404 Not Found",
			errorStatus: 404,
		};
		const fulfilledSource = {
			async *[Symbol.asyncIterator]() {
				yield { type: "start", partial: partialMessage } as const;
				await Promise.withResolvers<never>().promise;
			},
			result: () => Promise.resolve(terminalMessage),
		} as unknown as AssistantMessageEventStream;
		setBedrockProviderModule({ streamBedrock: () => fulfilledSource });

		const fulfilledStream = streamBedrock(createModel(), baseContext, {
			signal: abortFulfilled.signal,
			streamIdleTimeoutMs: 500,
		});
		const fulfilledIterator = fulfilledStream[Symbol.asyncIterator]();
		expect((await fulfilledIterator.next()).value?.type).toBe("start");
		abortFulfilled.abort();
		const fulfilledResult = await Promise.race([
			fulfilledStream.result(),
			Bun.sleep(500).then(() => "timeout" as const),
		]);
		expect(fulfilledResult).not.toBe("timeout");
		if (fulfilledResult === "timeout") throw new Error("Timed out waiting for aborted race result");
		expect(fulfilledResult.stopReason).toBe("aborted");
		expect(fulfilledResult.errorMessage).toBe("Request was aborted");
		expect(fulfilledResult.errorStatus).toBe(404);
		expect(AIError.is(fulfilledResult.errorId, AIError.Flag.Abort)).toBe(true);

		// 2. Abort while iterator.next() is pending and source.result() already rejected with ProviderHttpError(404).
		const abortRejected = new AbortController();
		const rejectedPromise = Promise.reject(new AIError.ProviderHttpError("missing model", 404));
		rejectedPromise.catch(() => {});
		const rejectedSource = {
			async *[Symbol.asyncIterator]() {
				yield { type: "start", partial: partialMessage } as const;
				await Promise.withResolvers<never>().promise;
			},
			result: () => rejectedPromise,
		} as unknown as AssistantMessageEventStream;
		setBedrockProviderModule({ streamBedrock: () => rejectedSource });

		const rejectedStream = streamBedrock(createModel(), baseContext, {
			signal: abortRejected.signal,
			streamIdleTimeoutMs: 500,
		});
		const rejectedIterator = rejectedStream[Symbol.asyncIterator]();
		expect((await rejectedIterator.next()).value?.type).toBe("start");
		abortRejected.abort();
		const rejectedResult = await Promise.race([
			rejectedStream.result(),
			Bun.sleep(500).then(() => "timeout" as const),
		]);
		expect(rejectedResult).not.toBe("timeout");
		if (rejectedResult === "timeout") throw new Error("Timed out waiting for aborted rejected-result race");
		expect(rejectedResult.stopReason).toBe("aborted");
		expect(rejectedResult.errorMessage).toBe("Request was aborted");
		expect(rejectedResult.errorStatus).toBe(404);
		expect(AIError.is(rejectedResult.errorId, AIError.Flag.Abort)).toBe(true);

		// 3. Abort while both iterator.next() and source.result() stay pending: settles without waiting on the provider.
		const abortPending = new AbortController();
		const pendingSource = {
			async *[Symbol.asyncIterator]() {
				yield { type: "start", partial: partialMessage } as const;
				await Promise.withResolvers<never>().promise;
			},
			result: () => Promise.withResolvers<AssistantMessage>().promise,
		} as unknown as AssistantMessageEventStream;
		setBedrockProviderModule({ streamBedrock: () => pendingSource });

		const pendingStream = streamBedrock(createModel(), baseContext, {
			signal: abortPending.signal,
			streamIdleTimeoutMs: 500,
		});
		const pendingIterator = pendingStream[Symbol.asyncIterator]();
		expect((await pendingIterator.next()).value?.type).toBe("start");
		abortPending.abort();
		const pendingResult = await Promise.race([pendingStream.result(), Bun.sleep(500).then(() => "timeout" as const)]);
		expect(pendingResult).not.toBe("timeout");
		if (pendingResult === "timeout") throw new Error("Timed out waiting for still-running provider abort");
		expect(pendingResult.stopReason).toBe("aborted");
		expect(pendingResult.errorMessage).toBe("Request was aborted");
		expect(pendingResult.errorStatus).toBeUndefined();
		expect(AIError.is(pendingResult.errorId, AIError.Flag.Abort)).toBe(true);
	});

	it("keeps the provider's quota classification when a bare cancel wins the race against a settled usage limit", async () => {
		const controller = new AbortController();
		const quota: AssistantMessage = {
			...message("429 insufficient_quota: You exceeded your current quota"),
			stopReason: "error",
			errorMessage: "429 insufficient_quota: You exceeded your current quota",
			errorStatus: 429,
			errorId: AIError.create(AIError.Flag.Transient, AIError.Flag.UsageLimit),
		};
		const source = {
			async *[Symbol.asyncIterator]() {
				yield { type: "start", partial: message("stop") } as const;
				await Promise.withResolvers<never>().promise;
			},
			result: () => Promise.resolve(quota),
		} as unknown as AssistantMessageEventStream;
		setBedrockProviderModule({ streamBedrock: () => source });

		const stream = streamBedrock(createModel(), baseContext, {
			signal: controller.signal,
			streamIdleTimeoutMs: 500,
		});
		expect((await stream[Symbol.asyncIterator]().next()).value?.type).toBe("start");
		controller.abort();
		const result = await stream.result();

		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Request was aborted");
		expect(result.errorStatus).toBe(429);
		expect(AIError.is(result.errorId, AIError.Flag.UsageLimit)).toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.Abort)).toBe(false);
	});

	it("keeps a provider retry veto when a bare caller cancel wins the error race", async () => {
		const controller = new AbortController();
		const partialMessage = message("stop");
		const rejected = Promise.reject(
			new AIError.ProviderHttpError("Service Unavailable", 503, {
				headers: new Headers({ "x-should-retry": "false" }),
			}),
		);
		rejected.catch(() => {});
		const source = {
			async *[Symbol.asyncIterator]() {
				yield { type: "start", partial: partialMessage } as const;
				await Promise.withResolvers<never>().promise;
			},
			result: () => rejected,
		} as unknown as AssistantMessageEventStream;
		setBedrockProviderModule({ streamBedrock: () => source });

		const stream = streamBedrock(createModel(), baseContext, {
			signal: controller.signal,
			streamIdleTimeoutMs: 500,
		});
		expect((await stream[Symbol.asyncIterator]().next()).value?.type).toBe("start");
		controller.abort();
		const result = await stream.result();

		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Request was aborted");
		expect(result.errorStatus).toBe(503);
		expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.Abort)).toBe(false);
	});

	it("does not read an HTTP status out of a cancellation cause that is the caller's reason", async () => {
		const controller = new AbortController();
		const callerError = new Error("Stopped after HTTP 404");
		const partialMessage = message("stop");
		// Node's `scheduler.wait(…, { signal })` shape: a generic AbortError whose cause is the caller's reason.
		const rejected = Promise.reject(new AIError.AbortError("The operation was aborted", { cause: callerError }));
		rejected.catch(() => {});
		const source = {
			async *[Symbol.asyncIterator]() {
				yield { type: "start", partial: partialMessage } as const;
				await Promise.withResolvers<never>().promise;
			},
			result: () => rejected,
		} as unknown as AssistantMessageEventStream;
		setBedrockProviderModule({ streamBedrock: () => source });

		const stream = streamBedrock(createModel(), baseContext, {
			signal: controller.signal,
			streamIdleTimeoutMs: 500,
		});
		expect((await stream[Symbol.asyncIterator]().next()).value?.type).toBe("start");
		controller.abort(callerError);
		const result = await stream.result();

		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Stopped after HTTP 404");
		expect(result.errorStatus).toBeUndefined();
		expect(result.errorId).toBeUndefined();
	});

	it("reads a tool-scoped caller reason and settles even if its cause getter throws", async () => {
		const toolScopedResult = await resultAfterCallerAbort({
			kind: "tool-scoped-abort",
			message: "Streaming edit preview failed",
			toolCallMessages: {},
			defaultToolCallMessage: "Streaming edit preview failed",
		});
		expect(toolScopedResult.errorMessage).toBe("Streaming edit preview failed");
		expect(AIError.is(toolScopedResult.errorId, AIError.Flag.Abort)).toBe(false);

		const throwingCauseResult = await Promise.race([
			resultAfterCallerAbort({
				kind: "tool-scoped-abort",
				message: "Streaming edit preview failed",
				toolCallMessages: {},
				defaultToolCallMessage: "Streaming edit preview failed",
				get cause() {
					throw new Error("boom");
				},
			}),
			Bun.sleep(500).then(() => "timeout" as const),
		]);
		expect(throwingCauseResult).not.toBe("timeout");
		if (throwingCauseResult === "timeout")
			throw new Error("Stream result stayed pending after throwing cause getter");
		expect(throwingCauseResult.stopReason).toBe("aborted");
		expect(throwingCauseResult.errorMessage).toBe("Streaming edit preview failed");
		expect(AIError.is(throwingCauseResult.errorId, AIError.Flag.Abort)).toBe(false);
	});

	it("preserves caller aborts while forwarding lazy provider streams", async () => {
		const abortController = new AbortController();
		const partialMessage = message("stop");
		let providerSignal: AbortSignal | undefined;
		const source = {
			async *[Symbol.asyncIterator]() {
				yield { type: "start", partial: partialMessage } as const;
				const { promise, reject } = Promise.withResolvers<never>();
				if (providerSignal?.aborted) {
					reject(new Error("Request was aborted"));
				}
				providerSignal?.addEventListener("abort", () => reject(new Error("Request was aborted")), {
					once: true,
				});
				await promise;
			},
		} as unknown as AssistantMessageEventStream;

		setBedrockProviderModule({
			streamBedrock: (_model, _context, options) => {
				providerSignal = options.signal;
				return source;
			},
		});

		const stream = streamBedrock(createModel(), baseContext, {
			signal: abortController.signal,
			streamIdleTimeoutMs: 500,
		});
		const iterator = stream[Symbol.asyncIterator]();
		const firstEvent = await iterator.next();
		expect(firstEvent.value?.type).toBe("start");

		abortController.abort();
		const result = await Promise.race([stream.result(), Bun.sleep(500).then(() => "timeout" as const)]);

		expect(result).not.toBe("timeout");
		if (result === "timeout") {
			throw new Error("Timed out waiting for forwarded caller abort result");
		}
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Request was aborted");
		expect(result.errorId).toBe(AIError.create(AIError.Flag.Abort));
	});

	it("surfaces a thrown abort string unquoted, so the generic abort sentinel still matches exactly", async () => {
		// Recovery matches "Request was aborted" byte for byte; JSON-quoting the thrown string would end
		// the transport's abort instead of entering reasonless recovery.
		setBedrockProviderModule({
			streamBedrock: () =>
				({
					async *[Symbol.asyncIterator]() {
						yield { type: "start", partial: message("stop") } as const;
						throw "Request was aborted";
					},
				}) as unknown as AssistantMessageEventStream,
		});

		const result = await streamBedrock(createModel(), baseContext, { streamIdleTimeoutMs: 60_000 }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Request was aborted");
	});

	it("settles the stream when a provider error throws from its errorModelScoped getter", async () => {
		const error = new Error("fetch failed");
		Object.defineProperty(error, "errorModelScoped", {
			get() {
				throw new Error("getter exploded");
			},
		});
		setBedrockProviderModule({
			streamBedrock: () =>
				({
					async *[Symbol.asyncIterator]() {
						throw error;
					},
				}) as unknown as AssistantMessageEventStream,
		});

		const result = await streamBedrock(createModel(), baseContext, {
			streamIdleTimeoutMs: 0,
			streamFirstEventTimeoutMs: 0,
		}).result();
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "fetch failed",
		});
	});

	it("carries a model-scoped usage limit from the provider error onto the synthesized message", async () => {
		setBedrockProviderModule({
			streamBedrock: () =>
				({
					async *[Symbol.asyncIterator]() {
						yield { type: "start", partial: message("stop") } as const;
						throw AIError.markModelScopedLimit(new Error("You have reached the rate limit for this model"));
					},
				}) as unknown as AssistantMessageEventStream,
		});

		const result = await streamBedrock(createModel(), baseContext, { streamIdleTimeoutMs: 60_000 }).result();
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "You have reached the rate limit for this model",
			errorModelScoped: true,
		});
	});

	describe("stallSignal", () => {
		function hungProvider() {
			const parked = Promise.withResolvers<void>();
			setBedrockProviderModule({
				streamBedrock: () =>
					({
						async *[Symbol.asyncIterator]() {
							yield { type: "start", partial: message() } as const;
							parked.resolve();
							// Ignores its abort signal entirely: only the forwarder's race can end the stream.
							await new Promise<never>(() => {});
						},
					}) as unknown as AssistantMessageEventStream,
			});
			return parked.promise;
		}

		it("fails a hung request as a retriable stall", async () => {
			const parked = hungProvider();
			const stall = new AbortController();
			const result = streamBedrock(createModel(), baseContext, {
				stallSignal: stall.signal,
				streamIdleTimeoutMs: 0,
				streamFirstEventTimeoutMs: 0,
			}).result();
			await parked;
			stall.abort();
			const final = await result;
			expect(final).toMatchObject({
				stopReason: "error",
				errorMessage: "Provider stream stalled while waiting for the next event",
			});
			expect(final.errorId).toBeDefined();
			expect(AIError.retriable(final.errorId)).toBe(true);
		});

		it("still reports a caller abort as aborted", async () => {
			const parked = hungProvider();
			const controller = new AbortController();
			const stall = new AbortController();
			const result = streamBedrock(createModel(), baseContext, {
				signal: controller.signal,
				stallSignal: stall.signal,
				streamIdleTimeoutMs: 0,
				streamFirstEventTimeoutMs: 0,
			}).result();
			await parked;
			controller.abort();
			expect(await result).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
		});

		it("settles on caller cancel even when a provider stream has a throwing result getter", async () => {
			const parked = Promise.withResolvers<void>();
			setBedrockProviderModule({
				streamBedrock: () => {
					const stream: Record<string | symbol, unknown> = {
						async *[Symbol.asyncIterator]() {
							yield { type: "start", partial: message() } as const;
							parked.resolve();
							await Promise.withResolvers<never>().promise;
						},
					};
					Object.defineProperty(stream, "result", {
						get() {
							throw new Error("result getter exploded");
						},
					});
					return stream as unknown as AssistantMessageEventStream;
				},
			});
			const controller = new AbortController();
			const result = streamBedrock(createModel(), baseContext, {
				signal: controller.signal,
				streamIdleTimeoutMs: 0,
				streamFirstEventTimeoutMs: 0,
			}).result();
			await parked.promise;
			controller.abort();
			expect(await result).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
		});

		it("settles on caller cancel even when an already-settled provider result has a throwing errorStatus getter", async () => {
			const parked = Promise.withResolvers<void>();
			const poisonedMessage = { ...message("upstream error"), stopReason: "error" as const };
			Object.defineProperty(poisonedMessage, "errorStatus", {
				get() {
					throw new Error("errorStatus getter exploded");
				},
			});
			setBedrockProviderModule({
				streamBedrock: () =>
					({
						async *[Symbol.asyncIterator]() {
							yield { type: "start", partial: message() } as const;
							parked.resolve();
							await Promise.withResolvers<never>().promise;
						},
						result: () => Promise.resolve(poisonedMessage),
					}) as unknown as AssistantMessageEventStream,
			});
			const controller = new AbortController();
			const result = streamBedrock(createModel(), baseContext, {
				signal: controller.signal,
				streamIdleTimeoutMs: 0,
				streamFirstEventTimeoutMs: 0,
			}).result();
			await parked.promise;
			controller.abort();
			const settled = await Promise.race([result, Bun.sleep(500).then(() => "timeout" as const)]);
			expect(settled).not.toBe("timeout");
			expect(settled).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
		});
	});
});

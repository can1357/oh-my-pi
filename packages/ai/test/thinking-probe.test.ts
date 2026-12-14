import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { describe, expect, it, spyOn } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { sseResponse } from "./helpers/tai8";
import { mockFetch } from "./helpers/fetch-mock";
import { readThinkingCapability, withThinkingCapability } from "@oh-my-pi/pi-catalog/thinking-capability";
import type { ModelSpec, ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { isRecord, TempDir, untilAborted } from "@oh-my-pi/pi-utils";

const context: Context = { messages: [{ role: "user", content: "the real task", timestamp: 1 }] };

function unknownModel<TApi extends Api>(api: TApi, thinking?: ThinkingConfig): Model<TApi> {
	return buildModel({
		id: "unlisted-reasoner",
		name: "Unlisted reasoner",
		provider: "thinking-probe-test",
		api,
		baseUrl: "https://thinking-probe.example/v1",
		...(thinking && { reasoning: true, thinking }),
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 65_536,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
}

function bodyRecord(init: RequestInit | undefined): Record<string, unknown> {
	if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
	const parsed: unknown = JSON.parse(init.body);
	if (!isRecord(parsed)) throw new Error("Expected a request object");
	return parsed;
}

function rejection(): Response {
	return Response.json(
		{
			error: {
				message: "reasoning effort not supported; allowed levels: low, high, max",
				type: "invalid_request_error",
			},
		},
		{ status: 400 },
	);
}

function transientFailure(): Response {
	return Response.json({ error: { message: "too many requests" } }, { status: 429 });
}

function isCapabilityProbe(body: Record<string, unknown>): boolean {
	return JSON.stringify(body.messages ?? "").includes("17 times 23");
}

function chatSuccess(reasoningTokens = 0): Response {
	const chunks = [
		{ id: "probe", choices: [{ index: 0, delta: { content: "391" } }] },
		{
			id: "probe",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: {
				prompt_tokens: 10,
				completion_tokens: 3,
				completion_tokens_details: { reasoning_tokens: reasoningTokens },
			},
		},
	];
	return sseResponse(chunks);
}

function anthropicSuccess(): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "probe",
				type: "message",
				role: "assistant",
				content: [],
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "391" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function googleSuccess(): Response {
	return new Response(
		`data: ${JSON.stringify({
			candidates: [{ content: { parts: [{ text: "391" }] }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
		})}\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function nested(body: Record<string, unknown>, key: string): Record<string, unknown> {
	const value = body[key];
	return isRecord(value) ? value : {};
}

/** A DeepSeek V4.1 Flash row as a models.yml reference supplies it, on a custom host of unknown engine. */
function deepseekModel(spec: Partial<ModelSpec<"openai-completions">> = {}): Model<"openai-completions"> {
	return buildModel({
		id: "deepseek-ai/DeepSeek-V4.1-Flash",
		name: "DeepSeek V4.1 Flash",
		provider: "hosted-deepseek",
		api: "openai-completions",
		baseUrl: "https://hosted-app.example/v1",
		reasoning: true,
		input: ["text"],
		contextWindow: 128_000,
		maxTokens: 65_536,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...spec,
	});
}

/** Which off encoding a chat-completions body carries. */
function offEncoding(body: Record<string, unknown>): string {
	const kwargs = nested(body, "chat_template_kwargs");
	if (kwargs.thinking === false && kwargs.enable_thinking === false) return "chat-template-thinking-false";
	if (body.enable_thinking === false) return "qwen-enable-thinking-false";
	if (nested(body, "reasoning").enabled === false) return "openrouter-enabled-false";
	if (body.reasoning_effort === "none") return "none-effort";
	if (body.reasoning_effort === "low") return "lowest-effort";
	return "omit";
}

/** Probes stop reasoning only for the given encodings; real requests always succeed. */
function honoring(...encodings: string[]) {
	return (body: Record<string, unknown>) =>
		!isCapabilityProbe(body) || encodings.includes(offEncoding(body)) ? chatSuccess() : chatSuccess(8);
}

function probe(
	temp: TempDir,
	respond: (body: Record<string, unknown>, signal?: AbortSignal) => Response | Promise<Response>,
	api: Api = "openai-completions",
) {
	return harness(temp, respond, unknownModel(api));
}

function harness(
	temp: TempDir,
	respond: (body: Record<string, unknown>, signal?: AbortSignal) => Response | Promise<Response>,
	model: Model<Api>,
) {
	const dbPath = temp.join("models.db");
	const requests: Record<string, unknown>[] = [];
	const fetch = mockFetch((_url, init) => {
		const body = bodyRecord(init);
		requests.push(body);
		return respond(body, init?.signal ?? undefined);
	});
	const run = (reasoning: Effort | undefined, options: SimpleStreamOptions = {}) =>
		streamSimple(model, context, {
			apiKey: "test",
			fetch,
			reasoning,
			thinkingCapabilityDbPath: dbPath,
			...options,
		}).result();
	return {
		requests,
		probes: () => requests.filter(isCapabilityProbe),
		saved: () => readThinkingCapability(model, dbPath)?.enable,
		stored: () => readThinkingCapability(model, dbPath),
		sent() {
			const body = requests.at(-1);
			if (!body) throw new Error("Missing real request");
			return body;
		},
		run,
		off: () => run(undefined, { disableReasoning: true }),
	};
}

describe("unknown-dialect thinking off switch", () => {
	it("learns the template-kwargs switch a host honors, sends it on the real turn, and caches it", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = harness(temp, honoring("chat-template-thinking-false"), deepseekModel());
		expect((await test.off()).stopReason).toBe("stop");
		expect(test.probes().map(offEncoding).sort()).toEqual([
			"chat-template-thinking-false",
			"lowest-effort",
			"none-effort",
			"openrouter-enabled-false",
			"qwen-enable-thinking-false",
		]);
		const sent = test.sent();
		expect(isCapabilityProbe(sent)).toBe(false);
		expect(sent.chat_template_kwargs).toEqual({ thinking: false, enable_thinking: false });
		expect(sent.reasoning_effort).toBeUndefined();
		expect(test.stored()?.disable).toMatchObject({ mode: "chat-template-thinking-false" });
		expect(test.stored()?.disable?.partial).toBeUndefined();

		const probes = test.probes().length;
		await test.off();
		expect(test.probes()).toHaveLength(probes);
		expect(offEncoding(test.sent())).toBe("chat-template-thinking-false");
	});

	it("prefers a top-level none effort when the host honors it as well as template kwargs", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = harness(temp, honoring("none-effort", "chat-template-thinking-false"), deepseekModel());
		await test.off();
		expect(test.stored()?.disable?.mode).toBe("none-effort");
		expect(test.sent().reasoning_effort).toBe("none");
		expect(test.sent().chat_template_kwargs).toBeUndefined();
	});

	it("records that nothing stops reasoning and keeps the resolved off request", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = harness(temp, honoring(), deepseekModel());
		await test.off();
		expect(test.stored()?.disable?.mode).toBe("none");
		expect(offEncoding(test.sent())).toBe("lowest-effort");
		const probes = test.probes().length;
		await test.off();
		expect(test.probes()).toHaveLength(probes);
		expect(offEncoding(test.sent())).toBe("lowest-effort");
	});

	it("caches a winner behind an unfinished preferred encoding only as partial", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const kwargs = honoring("chat-template-thinking-false");
		const test = harness(
			temp,
			body => (isCapabilityProbe(body) && offEncoding(body) === "none-effort" ? transientFailure() : kwargs(body)),
			deepseekModel(),
		);
		await test.off();
		expect(test.stored()?.disable).toMatchObject({ mode: "chat-template-thinking-false", partial: true });
		expect(offEncoding(test.sent())).toBe("chat-template-thinking-false");
	});

	it.each([
		["an endpoint type", { providerType: "sglang" }, { disableReasoning: true }],
		["a configured off switch", { compat: { reasoningDisableMode: "none-effort" } }, { disableReasoning: true }],
		["a forced-off utility request", {}, { forceReasoningOff: true }],
	] satisfies [string, Partial<ModelSpec<"openai-completions">>, SimpleStreamOptions][])(
		"sends no probes for %s",
		async (_case, spec, options) => {
			await using temp = await TempDir.create("thinking-probe-");
			const test = harness(temp, honoring(), deepseekModel(spec));
			await test.run(undefined, options);
			expect(test.requests).toHaveLength(1);
			expect(test.stored()).toBeUndefined();
		},
	);

	it("keeps a learned off switch when a later effort request learns the on controls within the known ladder", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = harness(temp, honoring("chat-template-thinking-false"), deepseekModel());
		await test.off();
		const offProbes = test.probes().length;
		await test.run(Effort.High);
		const onProbes = test.probes().slice(offProbes);
		expect(new Set(onProbes.map(body => body.reasoning_effort))).toEqual(new Set(["high", "low", "max", undefined]));
		expect(test.stored()).toMatchObject({
			enable: { format: "openai", efforts: [Effort.Low, Effort.High, Effort.Max] },
			disable: { mode: "chat-template-thinking-false" },
		});
	});
});

describe("unknown-model thinking negotiation", () => {
	it("offers and probes a newly declared tier, then remembers actual rejections on that ladder (#22803)", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const dbPath = temp.join("models.db");
		const previous = unknownModel("openai-completions", {
			mode: "effort",
			efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
		});
		const first = harness(temp, () => chatSuccess(), previous);
		await first.run(Effort.XHigh);
		expect(first.saved()?.efforts).toEqual(previous.thinking?.efforts);

		const current = unknownModel("openai-completions", {
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.Max,
			requiresEffort: true,
		});
		const projected = withThinkingCapability(current, dbPath);
		expect(projected.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		const next = harness(temp, body => (body.reasoning_effort === "high" ? rejection() : chatSuccess()), projected);
		await next.run(Effort.Max);
		expect(next.probes().some(body => body.reasoning_effort === "max")).toBe(true);
		expect(next.sent().reasoning_effort).toBe("max");
		expect(withThinkingCapability(current, dbPath).thinking?.efforts).toEqual([Effort.Low, Effort.Max]);

		const count = next.probes().length;
		await next.run(Effort.High);
		expect(next.probes()).toHaveLength(count);
		expect(next.sent().reasoning_effort).toBe("low");
	});

	it("retries a partial probe for a newly declared tier but not for the rate-limited tier", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const model = (efforts: Effort[]) => unknownModel("openai-completions", { mode: "effort", efforts });
		const first = harness(
			temp,
			body => (body.reasoning_effort === "high" ? transientFailure() : chatSuccess()),
			model([Effort.Low, Effort.High]),
		);
		await first.run(Effort.Low);
		const count = first.probes().length;
		await first.run(Effort.High);
		expect(first.probes()).toHaveLength(count);
		expect(first.sent().reasoning_effort).toBe("low");

		const next = harness(temp, () => chatSuccess(), model([Effort.Low, Effort.High, Effort.Max]));
		await next.run(Effort.Max);
		expect(next.probes().some(body => body.reasoning_effort === "max")).toBe(true);
		expect(next.sent().reasoning_effort).toBe("max");
	});

	it("does not clamp a concurrent request to a different ladder for the same wire model", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const run = (efforts: Effort[]) =>
			harness(temp, () => chatSuccess(), unknownModel("openai-completions", { mode: "effort", efforts }));
		const narrow = run([Effort.Low, Effort.High]);
		const wide = run([Effort.Low, Effort.High, Effort.Max]);
		await Promise.all([narrow.run(Effort.High), wide.run(Effort.Max)]);
		expect(wide.sent().reasoning_effort).toBe("max");
	});

	it("tests the full string ladder concurrently, persists rejections, and clamps later turns without probing again", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const gate = Promise.withResolvers<void>();
		let seen = 0;
		const test = probe(temp, async (body, signal) => {
			if (++seen === STANDARD_EFFORTS.length + 1) gate.resolve();
			await untilAborted(signal, () => gate.promise);
			const effort = body.reasoning_effort;
			return effort === undefined || effort === "low" || effort === "high" || effort === "max"
				? chatSuccess()
				: rejection();
		});
		const options = { signal: AbortSignal.timeout(4000) };
		expect((await test.run(Effort.XHigh, options)).stopReason).toBe("stop");
		const efforts = test.requests
			.slice(0, 7)
			.map(body => body.reasoning_effort)
			.filter(Boolean);
		expect(efforts.sort()).toEqual([...STANDARD_EFFORTS].sort());
		expect(test.requests).toHaveLength(8);
		expect(test.sent().reasoning_effort).toBe("high");
		const saved = test.saved();
		expect(saved).toMatchObject({ efforts: [Effort.Low, Effort.High, Effort.Max], observed: false });
		expect(
			saved?.attempts
				.filter(attempt => !attempt.accepted)
				.map(attempt => attempt.effort)
				.sort(),
		).toEqual([Effort.Medium, Effort.Minimal, Effort.XHigh]);
		expect((await test.run(Effort.Max, options)).stopReason).toBe("stop");
		expect(test.requests).toHaveLength(9);
		expect(test.sent().reasoning_effort).toBe("max");
	});

	it("falls back from Anthropic adaptive effort to budget thinking and retains answer room", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = probe(
			temp,
			body => {
				return nested(body, "thinking").type === "adaptive" ? rejection() : anthropicSuccess();
			},
			"anthropic-messages",
		);
		const result = await test.run(Effort.High, { maxTokens: 256 });
		expect(result.stopReason).toBe("stop");
		expect(test.saved()?.format).toBe("anthropic-budget");
		const sent = test.sent();
		expect(nested(sent, "thinking")).toMatchObject({ type: "enabled", budget_tokens: 16384 });
		expect(Number(sent.max_tokens)).toBeGreaterThan(16384);
		expect(sent.output_config).toBeUndefined();
	});

	it("falls back from Google levels to thinkingBudget and sends the learned budget on the real turn", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = probe(
			temp,
			body => {
				const thinking = nested(nested(body, "generationConfig"), "thinkingConfig");
				return thinking.thinkingLevel === undefined ? googleSuccess() : rejection();
			},
			"google-generative-ai",
		);
		const result = await test.run(Effort.Medium);
		expect(result.stopReason).toBe("stop");
		expect(test.saved()?.format).toBe("google-budget");
		const sent = test.sent();
		expect(nested(nested(sent, "generationConfig"), "thinkingConfig")).toMatchObject({ thinkingBudget: 8192 });
	});

	it("does not save a rate-limit failure as lack of thinking support", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		let calls = 0;
		const test = probe(temp, () => (++calls <= 7 ? transientFailure() : chatSuccess()));
		expect((await test.run(Effort.High)).stopReason).toBe("stop");
		expect(test.sent().reasoning_effort).toBe("high");
		expect(test.saved()).toBeUndefined();
	});

	it("learns plain requests when a relay answers thinking fields with 5xx but serves the plain control (#21656)", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const thinkingFields = (body: Record<string, unknown>) =>
			/reasoning|thinking|chat_template/.test(JSON.stringify({ ...body, messages: undefined }));
		const crash = () =>
			Response.json({ error: { message: "unexpected keyword argument 'reasoning'" } }, { status: 500 });
		const test = probe(temp, body => (thinkingFields(body) ? crash() : chatSuccess()));
		expect((await test.run(Effort.High)).stopReason).toBe("stop");
		expect(thinkingFields(test.sent())).toBe(false);
		expect(test.saved()?.format).toBe("none");
	});

	it("does not learn plain requests from an overloaded host that serves the plain control", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const thinkingFields = (body: Record<string, unknown>) =>
			/reasoning|thinking|chat_template/.test(JSON.stringify({ ...body, messages: undefined }));
		const overloaded = () => Response.json({ error: { message: "Service overloaded" } }, { status: 503 });
		const test = probe(temp, body =>
			isCapabilityProbe(body) && thinkingFields(body) ? overloaded() : chatSuccess(),
		);
		await test.run(Effort.High);
		expect(test.saved()).toBeUndefined();
	});

	it("does not learn anything from 5xx answers when the plain control fails too", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = probe(temp, body =>
			isCapabilityProbe(body) ? Response.json({ error: { message: "down" } }, { status: 503 }) : chatSuccess(),
		);
		await test.run(Effort.High);
		expect(test.saved()).toBeUndefined();
	});

	it("shares one probe across simultaneous turns without letting one caller's abort cancel the other", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const ready = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const controller = new AbortController();
		let calls = 0;
		const test = probe(temp, async (_body, signal) => {
			if (++calls === 7) ready.resolve();
			await untilAborted(signal, () => gate.promise);
			return chatSuccess();
		});
		const first = test.run(Effort.High, { signal: controller.signal });
		const second = test.run(Effort.High, { signal: AbortSignal.timeout(4000) });
		await ready.promise;
		controller.abort(new Error("first caller cancelled"));
		await expect(first).rejects.toThrow("first caller cancelled");
		gate.resolve();
		expect((await second).stopReason).toBe("stop");
		expect(calls).toBe(8);
		expect(test.saved()?.efforts).toEqual(STANDARD_EFFORTS);
	});

	it("saves a finished alternate format when another format in the batch fails transiently", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		let sawTransient = false;
		const test = probe(temp, body => {
			if (!isCapabilityProbe(body)) return chatSuccess();
			if (typeof body.reasoning_effort === "string") return rejection();
			const effort = nested(body, "reasoning").effort;
			if (typeof effort === "string") return chatSuccess();
			const kwargs = body.chat_template_kwargs;
			if (isRecord(kwargs) && kwargs.thinking === true) {
				if (kwargs.reasoning_effort === "minimal") {
					sawTransient = true;
					return transientFailure();
				}
				return rejection();
			}
			if (body.thinking || body.enable_thinking || body.chat_template_kwargs) return rejection();
			return chatSuccess();
		});
		const result = await test.run(Effort.Max);
		expect(result.stopReason).toBe("stop");
		expect(sawTransient).toBe(true);
		expect(test.saved()?.format).toBe("openrouter");
		expect(test.sent().reasoning).toEqual({ effort: "max" });
		expect(test.sent().reasoning_effort).toBeUndefined();
	});

	it("caches accepted tiers of a partially failed ladder briefly instead of reprobing every turn", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = probe(temp, body => {
			if (isCapabilityProbe(body) && body.reasoning_effort === "medium") {
				return Response.json({ error: { message: "bad gateway" } }, { status: 502 });
			}
			return chatSuccess();
		});
		expect((await test.run(Effort.Low)).stopReason).toBe("stop");
		expect(test.requests).toHaveLength(8);
		expect(test.saved()).toMatchObject({
			format: "openai",
			efforts: [Effort.Minimal, Effort.Low, Effort.High, Effort.XHigh, Effort.Max],
			partial: true,
		});

		expect((await test.run(Effort.Low)).stopReason).toBe("stop");
		expect(test.requests).toHaveLength(9);
		expect(test.sent().reasoning_effort).toBe("low");
	});

	it.each([true, false])(
		"reprobes an unfinished preferred format after the retry window with accepted tiers=%s",
		async alreadyAccepted => {
			await using temp = await TempDir.create("thinking-probe-");
			const incomplete = alreadyAccepted ? "medium" : "high";
			let failedOnce = false;
			const test = probe(temp, body => {
				if (!isCapabilityProbe(body)) return chatSuccess();
				if (body.reasoning_effort !== undefined) return rejection();
				const effort = nested(body, "reasoning").effort;
				if (effort === incomplete && !failedOnce) {
					failedOnce = true;
					return transientFailure();
				}
				if (typeof effort === "string")
					return effort === "high" || effort === incomplete ? chatSuccess() : rejection();
				if (isRecord(body.thinking)) return chatSuccess();
				return body.enable_thinking || body.chat_template_kwargs ? rejection() : chatSuccess();
			});
			expect((await test.run(Effort.Max)).stopReason).toBe("stop");
			expect(failedOnce).toBe(true);
			expect(test.saved()).toMatchObject({ format: alreadyAccepted ? "openrouter" : "zai", partial: true });
			expect(test.sent().reasoning).toEqual(alreadyAccepted ? { effort: "high" } : undefined);
			expect(test.sent().thinking).toEqual(alreadyAccepted ? undefined : { type: "enabled" });
			expect(test.sent().reasoning_effort).toBeUndefined();

			const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
			try {
				expect((await test.run(alreadyAccepted ? Effort.Medium : Effort.Max)).stopReason).toBe("stop");
				const saved = test.saved();
				expect(saved).toMatchObject({
					format: "openrouter",
					efforts: alreadyAccepted ? [Effort.Medium, Effort.High] : [Effort.High],
				});
				expect(saved?.partial).toBeUndefined();
			} finally {
				clock.mockRestore();
			}
			expect(test.sent().reasoning).toEqual({ effort: incomplete });
			expect(test.sent().thinking).toBeUndefined();
		},
	);

	it("uses an accepted effort from an unfinished ladder and does not repeat a rejected format", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		let sawTransient = false;
		const test = probe(temp, body => {
			if (!isCapabilityProbe(body)) return chatSuccess();
			if (typeof body.reasoning_effort === "string") return rejection();
			const effort = nested(body, "reasoning").effort;
			if (typeof effort === "string") {
				if (effort === "high") return chatSuccess();
				if (effort === "medium") {
					sawTransient = true;
					return transientFailure();
				}
				return rejection();
			}
			if (body.thinking || body.enable_thinking || body.chat_template_kwargs) return rejection();
			return chatSuccess();
		});
		const result = await test.run(Effort.Max);
		expect(result.stopReason).toBe("stop");
		expect(sawTransient).toBe(true);
		expect(test.saved()).toMatchObject({ format: "openrouter", efforts: [Effort.High], partial: true });
		expect(test.sent().reasoning).toEqual({ effort: "high" });
		expect(test.sent().reasoning_effort).toBeUndefined();
	});

	it("skips thinking formats the probe already rejected when a later one did not finish", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = probe(temp, body => {
			if (!isCapabilityProbe(body)) return chatSuccess();
			if (typeof body.reasoning_effort === "string") return rejection();
			if (typeof nested(body, "reasoning").effort === "string") return rejection();
			if (isRecord(body.thinking)) return rejection();
			if (body.enable_thinking || body.chat_template_kwargs) return transientFailure();
			return chatSuccess();
		});
		const result = await test.run(Effort.High);
		expect(result.stopReason).toBe("stop");
		expect(test.saved()).toBeUndefined();
		expect(test.sent().enable_thinking).toBe(true);
		expect(test.sent().thinking).toBeUndefined();
		expect(test.sent().reasoning_effort).toBeUndefined();
		expect(test.sent().reasoning).toBeUndefined();
	});

	it("does not send an effort the probe already rejected when the rest of that ladder is inconclusive", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = probe(temp, body => {
			if (!isCapabilityProbe(body)) return chatSuccess();
			if (typeof body.reasoning_effort === "string") return rejection();
			const effort = nested(body, "reasoning").effort;
			if (effort === "max") return rejection();
			if (typeof effort === "string") return transientFailure();
			if (body.thinking || body.enable_thinking || body.chat_template_kwargs) return transientFailure();
			return chatSuccess();
		});
		const result = await test.run(Effort.Max);
		expect(result.stopReason).toBe("stop");
		expect(test.saved()).toBeUndefined();
		expect(test.sent().reasoning).toEqual({ effort: "xhigh" });
		expect(test.sent().reasoning_effort).toBeUndefined();
	});

	it.each([true, false])(
		"sends a plain request after all controls are rejected; completed plain probe=%s",
		async plainSucceeded => {
			await using temp = await TempDir.create("thinking-probe-");
			const hasControl = (body: Record<string, unknown>) =>
				Boolean(
					body.reasoning_effort ||
					body.reasoning ||
					body.thinking ||
					body.enable_thinking ||
					body.chat_template_kwargs,
				);
			let plainProbe = false;
			const test = probe(temp, body => {
				if (!isCapabilityProbe(body)) return chatSuccess(2);
				if (hasControl(body)) return rejection();
				plainProbe = true;
				return plainSucceeded ? chatSuccess(2) : transientFailure();
			});
			const result = await test.run(Effort.High);
			expect(result.stopReason).toBe("stop");
			expect(result.usage.reasoningTokens).toBe(2);
			expect(plainProbe).toBe(true);
			expect(test.requests.some(body => typeof body.reasoning_effort === "string")).toBe(true);
			const sent = test.sent();
			expect(isCapabilityProbe(sent)).toBe(false);
			expect(hasControl(sent)).toBe(false);
			if (plainSucceeded) expect(test.saved()).toMatchObject({ format: "none", observed: true, efforts: [] });
			else expect(test.saved()).toBeUndefined();
		},
	);
});

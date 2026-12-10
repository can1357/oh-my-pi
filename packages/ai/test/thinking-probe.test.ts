import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { describe, expect, it, spyOn } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { sseResponse } from "./helpers/tai8";
import { mockFetch } from "./helpers/fetch-mock";
import { refusingAdmission } from "./helpers/refusing-admission";
import { readThinkingCapability } from "@oh-my-pi/pi-catalog/thinking-capability";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { isRecord, TempDir, untilAborted } from "@oh-my-pi/pi-utils";

const context: Context = { messages: [{ role: "user", content: "the real task", timestamp: 1 }] };

function unknownModel<TApi extends Api>(api: TApi): Model<TApi> {
	return buildModel({
		id: "unlisted-reasoner",
		name: "Unlisted reasoner",
		provider: "thinking-probe-test",
		api,
		baseUrl: "https://thinking-probe.example/v1",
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
	it("tests the full string ladder concurrently, persists rejections, and clamps later turns without probing again", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const gate = Promise.withResolvers<void>();
		let seen = 0;
		const test = probe(temp, async (body, signal) => {
			if (++seen === THINKING_EFFORTS.length + 1) gate.resolve();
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
		expect(efforts.sort()).toEqual([...THINKING_EFFORTS].sort());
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
		expect(test.saved()?.efforts).toEqual(THINKING_EFFORTS);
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

describe("thinking negotiation under the request's admission", () => {
	// Failure mode: a probe the admission refused is read as an inconclusive probe, so negotiation sends the other
	// probes and the real request once the admission passes, and may save a capability learned around the refusal.
	it.each([
		["an Error", new RangeError("publication withdrawn")],
		["a string", "publication withdrawn"],
		["undefined", undefined],
	])(
		"ends a request whose probe its admission refused with %s, probing no further and learning nothing",
		async (_, refusal) => {
			await using temp = await TempDir.create("thinking-probe-");
			const test = probe(temp, () => chatSuccess());
			const hold = refusingAdmission(refusal);
			let rejected: { error: unknown } | undefined;
			await test.run(Effort.High, { beforeDispatch: hold.beforeDispatch }).catch((error: unknown) => {
				rejected = { error };
			});
			expect(test.requests).toHaveLength(0);
			expect(hold.calls()).toBe(1);
			expect(test.stored()).toBeUndefined();
			expect(rejected).toBeDefined();
			expect(rejected?.error).toBe(refusal);
			// A later explicit request is a new request: it negotiates, learns and sends.
			expect((await test.run(Effort.High, { beforeDispatch: hold.beforeDispatch })).stopReason).toBe("stop");
			expect(test.probes().length).toBeGreaterThan(0);
			expect(isCapabilityProbe(test.sent())).toBe(false);
			expect(test.saved()).toBeDefined();
		},
	);

	// Failure mode: the refusal of the request that started a shared probe fails every turn waiting on it, or is
	// swallowed so the refused request still sends.
	it("ends only the refused request when another turn shares its probe, which still learns and answers", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = probe(temp, () => chatSuccess());
		const refusal = new RangeError("publication withdrawn");
		const hold = refusingAdmission(refusal);
		const refused = test.run(Effort.High, { beforeDispatch: hold.beforeDispatch }).then(
			() => undefined,
			(error: unknown) => ({ error }),
		);
		const other = test.run(Effort.High, { signal: AbortSignal.timeout(4000) });
		expect(await refused).toEqual({ error: refusal });
		expect(hold.calls()).toBe(1);
		expect((await other).stopReason).toBe("stop");
		expect(test.saved()).toBeDefined();
		expect(isCapabilityProbe(test.sent())).toBe(false);
	});

	// Failure mode: a shared probe's sends follow the cancellation of the request that started the flight, whose root
	// they are sent under, so the turn still waiting on the flight sends an unverified guess and nothing is learned.
	it("lets the turn still waiting on a shared probe negotiate again under its own admission when the starter's caller cancels", async () => {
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
		const admit = () => {};
		const first = test.run(Effort.High, { signal: controller.signal, beforeDispatch: admit });
		const second = test.run(Effort.High, { signal: AbortSignal.timeout(4000), beforeDispatch: admit });
		await ready.promise;
		controller.abort(new Error("first caller cancelled"));
		await expect(first).rejects.toThrow("first caller cancelled");
		gate.resolve();
		expect((await second).stopReason).toBe("stop");
		expect(test.saved()?.efforts).toEqual(THINKING_EFFORTS);
		expect(isCapabilityProbe(test.sent())).toBe(false);
	});

	/** An admission bound to its request's signal, as a session hold is: once that request is cancelled it throws so. */
	function signalBoundAdmission() {
		const controller = new AbortController();
		let callsAfterCancel = 0;
		return {
			signal: controller.signal,
			beforeDispatch: () => {
				if (controller.signal.aborted) callsAfterCancel++;
				controller.signal.throwIfAborted();
			},
			cancel: () => controller.abort(new Error("first caller cancelled")),
			callsAfterCancel: () => callsAfterCancel,
		};
	}

	// Failure mode: the next batch of a shared probe is sent under the admission of the request that started the flight
	// after that request was cancelled. The admission throws the cancellation, the batch reads as inconclusive, and the
	// turn still waiting sends an unverified guess it never negotiated under its own admission, learning nothing.
	it("negotiates again under the waiting turn's admission when the starter is cancelled between enable batches", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const starter = signalBoundAdmission();
		let probesAnswered = 0;
		let requestsAtCancel = 0;
		const test = probe(temp, body => {
			if (!isCapabilityProbe(body)) return chatSuccess();
			// openai's tiers and the plain control make the first batch; the starter is cancelled as its last is answered.
			if (++probesAnswered === THINKING_EFFORTS.length + 1) {
				requestsAtCancel = test.requests.length;
				starter.cancel();
			}
			if (typeof body.reasoning_effort === "string") return rejection();
			if (typeof nested(body, "reasoning").effort === "string") return chatSuccess();
			if (body.thinking || body.enable_thinking || body.chat_template_kwargs) return rejection();
			return chatSuccess();
		});
		let waitingAdmissions = 0;
		const first = test.run(Effort.High, { signal: starter.signal, beforeDispatch: starter.beforeDispatch });
		const second = test.run(Effort.High, {
			signal: AbortSignal.timeout(4000),
			beforeDispatch: () => {
				waitingAdmissions++;
			},
		});
		await expect(first).rejects.toThrow("first caller cancelled");
		expect((await second).stopReason).toBe("stop");
		// Nothing is sent under the cancelled starter's admission; every send after it is the waiting turn's own.
		expect(starter.callsAfterCancel()).toBe(0);
		expect(waitingAdmissions).toBe(test.requests.length - requestsAtCancel);
		expect(test.saved()).toMatchObject({ format: "openrouter", efforts: THINKING_EFFORTS });
		expect(test.saved()?.partial).toBeUndefined();
		expect(isCapabilityProbe(test.sent())).toBe(false);
		expect(test.sent().reasoning).toEqual({ effort: "high" });
	});

	// Failure mode: the off-switch probes of a shared flight still unsent when the request that started it is cancelled
	// go to that request's admission, which throws the cancellation; the flight saves a partial off switch learned from
	// the one probe sent, and the turn still waiting sends it, negotiated under no admission of its own.
	it("negotiates the off switch again under the waiting turn's admission when the starter is cancelled mid-flight", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const starter = signalBoundAdmission();
		const honors = honoring("chat-template-thinking-false");
		let requestsAtCancel: number | undefined;
		const test = harness(
			temp,
			body => {
				// The starter is cancelled as its first off-switch probe is answered, before the others are sent.
				if (isCapabilityProbe(body) && requestsAtCancel === undefined) {
					requestsAtCancel = test.requests.length;
					starter.cancel();
				}
				return honors(body);
			},
			deepseekModel(),
		);
		let waitingAdmissions = 0;
		const first = test.run(undefined, {
			disableReasoning: true,
			signal: starter.signal,
			beforeDispatch: starter.beforeDispatch,
		});
		const second = test.run(undefined, {
			disableReasoning: true,
			signal: AbortSignal.timeout(4000),
			beforeDispatch: () => {
				waitingAdmissions++;
			},
		});
		await expect(first).rejects.toThrow("first caller cancelled");
		expect((await second).stopReason).toBe("stop");
		expect(starter.callsAfterCancel()).toBe(0);
		expect(waitingAdmissions).toBe(test.requests.length - (requestsAtCancel ?? 0));
		expect(test.stored()?.disable).toMatchObject({ mode: "chat-template-thinking-false" });
		expect(test.stored()?.disable?.partial).toBeUndefined();
		expect(offEncoding(test.sent())).toBe("chat-template-thinking-false");
	});

	// Failure mode: a shared probe keeps sending once every turn waiting on it is cancelled, or stays shared, so a later
	// turn joins the cancelled flight and fails with its abort instead of negotiating.
	it("stops a shared probe once every turn waiting on it is cancelled, and a later turn negotiates afresh", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const ready = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let probes = 0;
		const test = probe(temp, async (body, signal) => {
			if (!isCapabilityProbe(body)) return chatSuccess();
			if (++probes === THINKING_EFFORTS.length + 1) ready.resolve();
			await untilAborted(signal, () => gate.promise);
			return chatSuccess();
		});
		const callers = [new AbortController(), new AbortController()];
		const runs = callers.map(caller => test.run(Effort.High, { signal: caller.signal }));
		await ready.promise;
		for (const caller of callers) caller.abort(new Error("caller cancelled"));
		for (const run of runs) await expect(run).rejects.toThrow("caller cancelled");
		expect(test.saved()).toBeUndefined();
		gate.resolve();
		expect((await test.run(Effort.High)).stopReason).toBe("stop");
		expect(test.probes()).toHaveLength(2 * (THINKING_EFFORTS.length + 1));
		expect(test.saved()?.efforts).toEqual(THINKING_EFFORTS);
	});

	// Failure mode: an admission that throws once the caller cancelled is read as a refusal of the request.
	it("ends a request cancelled before its admission throws as cancelled, telling no refusal", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = probe(temp, () => chatSuccess());
		const controller = new AbortController();
		const reason = new Error("caller cancelled");
		const told: unknown[] = [];
		let rejected: { error: unknown } | undefined;
		await test
			.run(Effort.High, {
				signal: controller.signal,
				beforeDispatch: () => {
					controller.abort(reason);
					throw new RangeError("publication withdrawn");
				},
				onDispatchRefusal: error => told.push(error),
			})
			.catch((error: unknown) => {
				rejected = { error };
			});
		// The request ends as its caller's cancellation, which a shared probe's wait reports as an abort of it.
		expect(rejected?.error).toMatchObject({ message: expect.stringContaining("caller cancelled") });
		expect(told).toEqual([]);
		expect(test.stored()).toBeUndefined();
	});

	it("still learns from a real format rejection while the admission admits every send", async () => {
		await using temp = await TempDir.create("thinking-probe-");
		const test = probe(temp, body =>
			typeof body.reasoning_effort === "string" && body.reasoning_effort !== "high" ? rejection() : chatSuccess(),
		);
		let admissions = 0;
		const result = await test.run(Effort.High, {
			beforeDispatch: () => {
				admissions++;
			},
		});
		expect(result.stopReason).toBe("stop");
		expect(test.saved()).toMatchObject({ efforts: [Effort.High] });
		expect(admissions).toBe(test.requests.length);
	});
});

import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { describe, expect, it, spyOn } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { sseResponse } from "./helpers/tai8";
import { mockFetch } from "./helpers/fetch-mock";
import { readThinkingCapability } from "@oh-my-pi/pi-catalog/thinking-capability";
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

function probe(
	temp: TempDir,
	respond: (body: Record<string, unknown>, signal?: AbortSignal) => Response | Promise<Response>,
	api: Api = "openai-completions",
) {
	const model = unknownModel(api);
	const dbPath = temp.join("models.db");
	const requests: Record<string, unknown>[] = [];
	const fetch = mockFetch((_url, init) => {
		const body = bodyRecord(init);
		requests.push(body);
		return respond(body, init?.signal ?? undefined);
	});
	return {
		requests,
		saved: () => readThinkingCapability(model, dbPath),
		sent() {
			const body = requests.at(-1);
			if (!body) throw new Error("Missing real request");
			return body;
		},
		run: (reasoning: Effort, options: SimpleStreamOptions = {}) =>
			streamSimple(unknownModel(api), context, {
				apiKey: "test",
				fetch,
				reasoning,
				thinkingCapabilityDbPath: dbPath,
				...options,
			}).result(),
	};
}

describe("unknown-model thinking negotiation", () => {
	it("tests the full string ladder concurrently, persists rejections, and clamps later turns without probing again", async () => {
		await using temp = await TempDir.create("@thinking-probe-");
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
		await using temp = await TempDir.create("@thinking-probe-");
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
		await using temp = await TempDir.create("@thinking-probe-");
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
		await using temp = await TempDir.create("@thinking-probe-");
		let calls = 0;
		const test = probe(temp, () => (++calls <= 7 ? transientFailure() : chatSuccess()));
		expect((await test.run(Effort.High)).stopReason).toBe("stop");
		expect(test.sent().reasoning_effort).toBe("high");
		expect(test.saved()).toBeUndefined();
	});

	it("shares one probe across simultaneous turns without letting one caller's abort cancel the other", async () => {
		await using temp = await TempDir.create("@thinking-probe-");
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
		await using temp = await TempDir.create("@thinking-probe-");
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
		await using temp = await TempDir.create("@thinking-probe-");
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
			await using temp = await TempDir.create("@thinking-probe-");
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
		await using temp = await TempDir.create("@thinking-probe-");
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
		await using temp = await TempDir.create("@thinking-probe-");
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
		await using temp = await TempDir.create("@thinking-probe-");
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
			await using temp = await TempDir.create("@thinking-probe-");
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

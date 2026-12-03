import { describe, expect, it, spyOn } from "bun:test";
import { scheduler } from "node:timers/promises";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { startMockGateway } from "./helpers/tai7";

/** A degenerate near-duplicate reasoning loop (the gemini-3.5-flash shape). */
function loopThinking(): string {
	const variants = [
		"I am now verifying the test module to guarantee there are no compile errors and the code is completely safe.",
		"I am now verifying the test module once more to ensure there are no compile errors and the code stays completely safe.",
		"I am now re-verifying the test module to confirm there are no compile errors and the code remains completely safe.",
	];
	return Array.from({ length: 12 }, (_, i) => `**Confirming Safety ${i}**\n\n${variants[i % variants.length]}`).join(
		"\n\n\n",
	);
}
const chat = (model: string, extra: object = {}) => ({
	model,
	messages: [{ role: "user", content: "hi" }],
	stream: false,
	...extra,
});

describe("auth-gateway non-streaming thinking-loop retries", () => {
	it("returns an error after three guarded looping attempts", async () => {
		await using gw = await startMockGateway({ provider: "openrouter", id: "google/gemini-3.5-flash" });
		for (let i = 0; i < 7; i++) {
			gw.mock.push({ content: [{ type: "thinking", thinking: loopThinking() }, "Unreachable cooked answer."] });
		}
		const waitSpy = spyOn(scheduler, "wait").mockResolvedValue(undefined);
		try {
			const res = await gw.post("/v1/chat/completions", chat("google/gemini-3.5-flash"));
			expect(res.status).toBe(502);
			expect(await res.json()).toHaveProperty("error");
			// Each attempt is a request plus its one continuation.
			expect(gw.mock.calls).toHaveLength(6);
			expect(gw.mock.calls.every(call => call.options?.loopGuard?.enabled !== false)).toBe(true);
		} finally {
			waitSpy.mockRestore();
		}
	});

	it("still surfaces a non-loop upstream error as a single 502", async () => {
		await using gw = await startMockGateway({ provider: "openrouter", id: "google/gemini-3.5-flash" });
		gw.mock.push({ throw: "upstream exploded" });
		expect((await gw.post("/v1/chat/completions", chat("google/gemini-3.5-flash"))).status).toBe(502);
		expect(gw.mock.calls).toHaveLength(1);
	});
});

describe("auth-gateway auth retry", () => {
	it("treats structured generic quota errors as usage-limit blocks before invalidating credentials", async () => {
		let attempt = 0;
		await using gw = await startMockGateway(
			{
				id: "gateway-quota-model",
				handler: (_context, options) => {
					if (++attempt === 1)
						throw new ProviderHttpError("Generic provider failure", 429, { code: "insufficient_quota" });
					return { content: [`ok:${options?.apiKey ?? "missing"}`] };
				},
			},
			{ keys: {} },
		);
		const { storage } = gw;
		await storage.credentials.set("mock", [
			{ type: "api_key", key: "quota-key" },
			{ type: "api_key", key: "healthy-key" },
		]);
		const markUsageLimit = spyOn(storage.limits, "markReached");
		const invalidate = spyOn(storage.limits, "invalidateMatching");
		try {
			const res = await gw.post(
				"/v1/chat/completions",
				chat("gateway-quota-model", { prompt_cache_key: "gw-quota-rotation" }),
			);
			expect(res.status).toBe(200);
			const [failedKey, retriedKey] = gw.mock.calls.map(call => call.options?.apiKey);
			expect(gw.mock.calls).toHaveLength(2);
			if (typeof failedKey !== "string" || typeof retriedKey !== "string")
				throw new Error("expected static API keys");
			expect(failedKey).not.toBe(retriedKey);
			expect(await res.json()).toMatchObject({ choices: [{ message: { content: `ok:${retriedKey}` } }] });
			expect(markUsageLimit.mock.calls).toHaveLength(1);
			expect(markUsageLimit.mock.calls[0]?.slice(0, 2)).toEqual(["mock", "gw-quota-rotation"]);
			expect(markUsageLimit.mock.calls[0]?.[2]?.apiKey).toBe(failedKey);
			expect(invalidate).not.toHaveBeenCalled();
			expect(storage.credentials.list("mock")).toHaveLength(2);
			expect(await storage.keys.get("mock", "gw-quota-rotation")).toBe(retriedKey);
		} finally {
			markUsageLimit.mockRestore();
			invalidate.mockRestore();
		}
	});
});

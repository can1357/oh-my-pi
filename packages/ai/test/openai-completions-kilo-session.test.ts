import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { deltaStream, recordingFetch } from "./helpers/tai8";

const baseSpec = getBundledModel<"openai-responses">("openai", "gpt-5.6");
const { compat: _compat, remoteCompaction: _remote, ...spec } = baseSpec;
const kiloModel: Model<"openai-completions"> = {
	...spec,
	provider: "kilo",
	id: "google/gemini-4-neon",
	baseUrl: "https://api.kilo.ai/api/gateway",
	api: "openai-completions",
	compat: resolveModelPolicy({ ...spec, provider: "kilo", id: "google/gemini-4-neon", api: "openai-completions" }).compat,
};

const ctx: Context = {
	messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
};

describe("Kilo Gateway x-kilo-session header", () => {
	it("sends x-kilo-session from sessionId on openai-completions requests", async () => {
		const fetchImpl = recordingFetch(deltaStream([{ content: "ok" }]));
		await streamOpenAICompletions(kiloModel, ctx, {
			apiKey: "test-key",
			sessionId: "kilo-sess-1",
			fetch: fetchImpl,
		}).result();
		const headers = new Headers(fetchImpl.calls[0]?.init?.headers);
		expect(headers.get("x-kilo-session")).toBe("kilo-sess-1");
	});

	it("omits x-kilo-session when neither promptCacheKey nor sessionId is provided", async () => {
		const fetchImpl = recordingFetch(deltaStream([{ content: "ok" }]));
		await streamOpenAICompletions(kiloModel, ctx, {
			apiKey: "test-key",
			fetch: fetchImpl,
		}).result();
		const headers = new Headers(fetchImpl.calls[0]?.init?.headers);
		expect(headers.get("x-kilo-session")).toBeNull();
	});
});

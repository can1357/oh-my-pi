import { environment } from "./helpers/Umnemopi1";
import { afterEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { extractFacts } from "@oh-my-pi/pi-mnemopi/core/extraction";
import { type ChatMessage, ExtractionClient } from "@oh-my-pi/pi-mnemopi/core/extraction/client";
import { getExtractionStats, resetExtractionStats } from "@oh-my-pi/pi-mnemopi/core/extraction/diagnostics";
import { resetHostLlmBackendForTests } from "@oh-my-pi/pi-mnemopi/core/llm-backends";

afterEach(() => {
	resetHostLlmBackendForTests();
	resetExtractionStats();
});

const llmResponse = (content: string) => Response.json({ choices: [{ message: { content } }] });

describe("extraction integration", () => {
	it("uses a fake OpenAI-compatible remote endpoint for extractFacts", async () => {
		using _env = environment({ MNEMOPI_LLM_ENABLED: "true", MNEMOPI_LLM_BASE_URL: "http://fake-remote/v1" });
		let payloadJson = "";
		const fetchMock: FetchImpl = async (_input, init) => {
			payloadJson = String(init?.body);
			return llmResponse('{"facts":["Ada prefers deterministic tests"]}');
		};

		const facts = await extractFacts("I prefer deterministic tests.", { fetch: fetchMock });
		expect(facts).toEqual(["Ada prefers deterministic tests"]);
		const payload = JSON.parse(payloadJson) as {
			temperature?: number;
			messages?: Array<{ content: string }>;
		};
		expect(payload.temperature).toBe(0);
		const firstMessage = payload.messages?.[0];
		if (firstMessage === undefined) throw new Error("expected first request message");
		expect(firstMessage.content).toContain("I prefer deterministic tests");
		expect(getExtractionStats().by_tier.remote.successes).toBe(1);
	});

	it.each(["valid", "malformed"])("reports diagnostics for %s cloud responses", async mode => {
		const fact = {
			subject: "Ada",
			predicate: "prefers",
			object: "deterministic tests",
			timestamp: "",
			source: 0,
			confidence: 0.95,
		};
		const client = new ExtractionClient({
			apiKey: "sk-test",
			baseUrl: "http://openrouter.test/api/v1",
			fetch: async url => {
				expect(String(url)).toBe("http://openrouter.test/api/v1/chat/completions");
				return llmResponse(mode === "valid" ? JSON.stringify([fact]) : "Here: [oops, not json]");
			},
		});
		const facts = await client.extractFacts([{ role: "user", content: "Ada prefers deterministic tests." }]);
		const cloud = getExtractionStats().by_tier.cloud;
		if (mode === "valid") {
			expect(facts).toMatchObject([{ subject: fact.subject, predicate: fact.predicate, object: fact.object }]);
			expect(cloud.successes).toBe(1);
		} else {
			expect(facts).toEqual([]);
			expect(cloud.failures).toBe(1);
			expect(cloud.error_samples.map(sample => sample.reason)).toContain("json_parse_failed");
		}
	});

	it("uses millisecond-scale rate-limit and fallback backoff delays", async () => {
		const originalSetTimeout = globalThis.setTimeout;
		const delays: number[] = [];
		globalThis.setTimeout = ((handler: Parameters<typeof setTimeout>[0], timeout?: number, ...args: unknown[]) => {
			delays.push(Number(timeout ?? 0));
			if (typeof handler === "function") {
				const callback = handler as (...callbackArgs: unknown[]) => void;
				queueMicrotask(() => callback(...args));
			}
			return 0 as unknown as Timer;
		}) as typeof setTimeout;

		class RateLimitedClient extends ExtractionClient {
			override callApi(
				_model: string,
				_messages: readonly ChatMessage[],
				_temperature: number,
				_maxTokens: number,
			): Promise<string> {
				return Promise.reject(new Error("429 rate limited"));
			}
		}

		try {
			const client = new RateLimitedClient({ model: "primary", apiKey: "sk-test", baseUrl: "http://remote.test" });
			expect(await client.chat([{ role: "user", content: "Ada prefers deterministic tests." }])).toBe("");
		} finally {
			globalThis.setTimeout = originalSetTimeout;
		}

		expect(delays.slice(0, 3)).toEqual([1000, 2000, 4000]);
		expect(delays.every(delay => delay >= 1000)).toBe(true);
	});
});

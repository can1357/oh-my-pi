import { describe, expect, it, vi } from "bun:test";
import { claudeUsage, jsonResponse, plainUsageUrls, recordingFetch } from "./helpers/tai12";

const VALID_PAYLOAD = { five_hour: { utilization: 42, resets_at: new Date(Date.now() + 5 * 60_000).toISOString() } };

describe("claudeUsageProvider retry contract", () => {
	it("does NOT retry a 429 — rate_limit_error is terminal for this poll", async () => {
		const retryWait = vi.fn(async () => {});
		const { fetch, urls } = recordingFetch(() =>
			urls.length === 1
				? jsonResponse(429, { error: "rate_limited" }, { "retry-after": "1" })
				: jsonResponse(200, VALID_PAYLOAD),
		);

		expect(await claudeUsage(fetch, { retryWait })).toBeNull();
		expect(urls).toHaveLength(1);
		expect(retryWait).not.toHaveBeenCalled();
	});

	it("retries a 503 after its Retry-After delay, then succeeds", async () => {
		const retryWait = vi.fn(async (_delayMs: number) => {});
		const { fetch, urls } = recordingFetch(url =>
			plainUsageUrls([url]).length > 0 && plainUsageUrls(urls).length === 1
				? jsonResponse(503, {}, { "retry-after": "1" })
				: jsonResponse(200, VALID_PAYLOAD),
		);

		expect(await claudeUsage(fetch, { retryWait })).not.toBeNull();
		expect(plainUsageUrls(urls)).toHaveLength(2);
		expect(retryWait.mock.calls.map(call => call[0])).toEqual([1000]);
	});

	it("does not treat the organization response header as account identity", async () => {
		const { fetch } = recordingFetch(() =>
			jsonResponse(200, VALID_PAYLOAD, { "anthropic-organization-id": "org_header" }),
		);
		const report = await claudeUsage(fetch);
		expect(report?.metadata?.accountId).toBe("account_test");
		expect(report?.metadata?.orgId).toBeUndefined();
	});

	it("aborts the retry sleep when the signal fires mid-backoff", async () => {
		const controller = new AbortController();
		const { fetch, urls } = recordingFetch((_url, init) => {
			if (init?.signal?.aborted) throw new Error("AbortError");
			return urls.length === 1 ? jsonResponse(503, {}, { "retry-after": "60" }) : jsonResponse(200, VALID_PAYLOAD);
		});
		const retryWait = vi.fn(async (delayMs: number, signal?: AbortSignal) => {
			expect(delayMs).toBe(60_000);
			const { promise, reject } = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => reject(new Error("AbortError")), { once: true });
			queueMicrotask(() => controller.abort());
			await promise;
		});

		expect(await claudeUsage(fetch, { signal: controller.signal, retryWait })).toBeNull();
		expect(retryWait).toHaveBeenCalledTimes(1);
		expect(urls).toHaveLength(1);
	});

	it("keeps polling past a 200 without usage data and reports nothing once retries are exhausted", async () => {
		const { fetch, urls } = recordingFetch(url =>
			!url.includes("?") && urls.length === 1 ? jsonResponse(200, {}) : jsonResponse(503, {}),
		);
		expect(await claudeUsage(fetch)).toBeNull();
		expect(urls.filter(url => !url.includes("?"))).toHaveLength(3);
	});
});

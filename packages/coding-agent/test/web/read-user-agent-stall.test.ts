import { afterEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { PAGE_STALL_MS, readUrl } from "@oh-my-pi/pi-coding-agent/web/read";

const ARTICLE = `<html><head><title>Filing</title></head><body><main><h1>Quarterly report</h1>
<p>${"Revenue grew in the quarter while operating costs held steady across every segment. ".repeat(4)}</p>
</main></body></html>`;

const article = () => new Response(ARTICLE, { headers: { "content-type": "text/html" } });

/** A request left unanswered until its signal aborts, as some servers treat a refused user agent. */
function unanswered(init: RequestInit | undefined): Promise<Response> {
	const response = Promise.withResolvers<Response>();
	init?.signal?.addEventListener("abort", () => response.reject(init.signal?.reason));
	return response.promise;
}

describe("read URL a server never answers for one user agent", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("tries the next user agent once the stall budget passes, long before the read's timeout", async () => {
		vi.useFakeTimers();
		const agents: (string | null)[] = [];
		const curlSent = Promise.withResolvers<void>();
		const fetchImpl: FetchImpl = (_input, init) => {
			const agent = new Headers(init?.headers).get("user-agent");
			agents.push(agent);
			if (!agent?.startsWith("curl/")) return Promise.resolve(article());
			curlSent.resolve();
			return unanswered(init);
		};
		const pending = readUrl("https://silent.test/filing.htm", {
			raw: true,
			browser: false,
			fetch: fetchImpl,
			timeoutMs: 60_000,
		});
		await curlSent.promise;

		vi.advanceTimersByTime(PAGE_STALL_MS);
		const result = await pending;

		expect(result.kind).not.toBe("failed");
		expect(result.content).toContain("Revenue grew in the quarter");
		expect(agents).toHaveLength(2);
		expect(agents[0]).toStartWith("curl/");
	});

	it("waits past the stall budget for the ladder's last user agent", async () => {
		vi.useFakeTimers();
		const lastSent = Promise.withResolvers<RequestInit | undefined>();
		const answer = Promise.withResolvers<Response>();
		let calls = 0;
		const fetchImpl: FetchImpl = (_input, init) => {
			// The default ladder has three agents; the first two are refused.
			if (++calls < 3) return Promise.resolve(new Response("Forbidden", { status: 403 }));
			lastSent.resolve(init);
			return answer.promise;
		};
		const pending = readUrl("https://slow.test/filing.htm", {
			raw: true,
			browser: false,
			fetch: fetchImpl,
			timeoutMs: 60_000,
		});
		const init = await lastSent.promise;

		vi.advanceTimersByTime(PAGE_STALL_MS * 2);
		expect(init?.signal?.aborted).toBe(false);
		answer.resolve(article());
		const result = await pending;

		expect(result.content).toContain("Revenue grew in the quarter");
	});

	it("rotates on the first attempt of a ladder whose last agent repeats it", async () => {
		vi.useFakeTimers();
		const firstSent = Promise.withResolvers<void>();
		const lastSent = Promise.withResolvers<RequestInit | undefined>();
		const answer = Promise.withResolvers<Response>();
		let calls = 0;
		const fetchImpl: FetchImpl = (_input, init) => {
			calls++;
			if (calls === 1) {
				firstSent.resolve();
				return unanswered(init);
			}
			if (calls === 2) return Promise.resolve(new Response("Forbidden", { status: 403 }));
			lastSent.resolve(init);
			return answer.promise;
		};
		const pending = readUrl("https://repeat.test/filing.htm", {
			raw: true,
			browser: false,
			fetch: fetchImpl,
			timeoutMs: 60_000,
			userAgents: ["curl/8.0", "omp/other", "curl/8.0"],
		});
		await firstSent.promise;

		vi.advanceTimersByTime(PAGE_STALL_MS);
		const init = await lastSent.promise;
		vi.advanceTimersByTime(PAGE_STALL_MS * 2);
		expect(init?.signal?.aborted).toBe(false);
		answer.resolve(article());
		const result = await pending;

		expect(result.content).toContain("Revenue grew in the quarter");
	});

	it("tries the next user agent when a refresh target never answers", async () => {
		vi.useFakeTimers();
		const targetSent = Promise.withResolvers<void>();
		const requests: string[] = [];
		const fetchImpl: FetchImpl = (input, init) => {
			const url = new URL(String(input));
			const agent = new Headers(init?.headers).get("user-agent") ?? "";
			requests.push(`${url.pathname} ${agent.startsWith("curl/") ? "curl" : "other"}`);
			if (url.pathname === "/start") {
				return Promise.resolve(
					new Response("<html><body>Moved</body></html>", {
						headers: { "content-type": "text/html", refresh: "0; url=https://refresh.test/next" },
					}),
				);
			}
			if (!agent.startsWith("curl/")) return Promise.resolve(article());
			targetSent.resolve();
			return unanswered(init);
		};
		const pending = readUrl("https://refresh.test/start", {
			raw: true,
			browser: false,
			fetch: fetchImpl,
			timeoutMs: 60_000,
		});
		await targetSent.promise;

		vi.advanceTimersByTime(PAGE_STALL_MS);
		const result = await pending;

		expect(result.content).toContain("Revenue grew in the quarter");
		expect(requests).toEqual(["/start curl", "/next curl", "/next other"]);
	});

	it("leaves a caller's POST its full timeout and never reissues it as a bodyless GET", async () => {
		vi.useFakeTimers();
		const sent = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<Response>();
		const requests: { method: string | undefined; body: unknown }[] = [];
		const fetchImpl: FetchImpl = (_input, init) => {
			requests.push({ method: init?.method, body: init?.body });
			sent.resolve();
			return answer.promise;
		};
		const pending = readUrl("https://post.test/submit", {
			raw: true,
			browser: false,
			fetch: fetchImpl,
			timeoutMs: 60_000,
			method: "POST",
			body: "a=1",
		});
		await sent.promise;

		vi.advanceTimersByTime(PAGE_STALL_MS + 1_000);
		answer.resolve(article());
		const result = await pending;

		expect(result.content).toContain("Revenue grew in the quarter");
		expect(requests).toEqual([{ method: "POST", body: "a=1" }]);
	});

	it("leaves a caller's bodyless POST its full timeout", async () => {
		vi.useFakeTimers();
		const sent = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<Response>();
		const requests: { method: string | undefined; body: unknown }[] = [];
		const fetchImpl: FetchImpl = (_input, init) => {
			requests.push({ method: init?.method, body: init?.body });
			sent.resolve();
			return answer.promise;
		};
		const pending = readUrl("https://post.test/trigger", {
			raw: true,
			browser: false,
			fetch: fetchImpl,
			timeoutMs: 60_000,
			method: "POST",
		});
		await sent.promise;

		vi.advanceTimersByTime(PAGE_STALL_MS + 1_000);
		answer.resolve(article());
		const result = await pending;

		expect(result.content).toContain("Revenue grew in the quarter");
		expect(requests).toEqual([{ method: "POST", body: undefined }]);
	});

	it("stops at a caller abort during the stall window without trying another user agent", async () => {
		vi.useFakeTimers();
		const firstSent = Promise.withResolvers<void>();
		const controller = new AbortController();
		let calls = 0;
		const fetchImpl: FetchImpl = (_input, init) => {
			calls++;
			firstSent.resolve();
			return unanswered(init);
		};
		const pending = readUrl("https://abort.test/filing.htm", {
			raw: true,
			browser: false,
			fetch: fetchImpl,
			timeoutMs: 60_000,
			signal: controller.signal,
		});
		await firstSent.promise;

		vi.advanceTimersByTime(PAGE_STALL_MS - 1);
		controller.abort();
		await expect(pending).rejects.toThrow();
		vi.advanceTimersByTime(PAGE_STALL_MS * 2);
		// A next attempt dispatched from a promise continuation would land during these turns.
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(calls).toBe(1);
	});
});

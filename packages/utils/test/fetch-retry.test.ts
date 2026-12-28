import { describe, expect, it } from "bun:test";
import {
	extractRetryHint,
	type FetchRetry,
	type FetchWithRetryOptions,
	fetchWithRetry,
	isUnexpectedSocketCloseMessage,
} from "@oh-my-pi/pi-utils/fetch-retry";

/** Await a rejection and narrow it to `Error` without asserting a shape. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
	const value = await promise.then(
		() => undefined,
		(err: unknown) => err,
	);
	if (!(value instanceof Error)) throw new Error(`Expected a rejected Error, got ${String(value)}`);
	return value;
}

describe("isUnexpectedSocketCloseMessage", () => {
	it.each([
		"Socket is closed",
		"Error: Socket is closed.",
		"The socket connection was closed unexpectedly",
		"connection lost after 41.0s, 32.0MB request body, no response received (ECONNRESET)",
		"connection lost after 2.0s, no response received (ECONNRESET)",
	])("recognizes %s", message => expect(isUnexpectedSocketCloseMessage(message)).toBe(true));

	it("does not match socket wording embedded in an application error", () => {
		expect(isUnexpectedSocketCloseMessage("validation failed because socket is closed to remote control")).toBe(
			false,
		);
	});
});

const endpoint = "https://example.invalid/retry";

function runFetch(fetch: FetchWithRetryOptions["fetch"], options: Omit<FetchWithRetryOptions, "fetch"> = {}) {
	return fetchWithRetry(endpoint, { fetch, defaultDelayMs: 1, maxAttempts: 3, ...options });
}

it("retries transient responses through the override and preserves the request", async () => {
	const requests: Array<[string | URL | Request, RequestInit | undefined]> = [];
	const result = await runFetch(
		async (input, init) => {
			requests.push([input, init]);
			return requests.length === 1 ? new Response("retry", { status: 503 }) : new Response("done");
		},
		{ method: "POST", body: "hi" },
	);
	expect(await result.text()).toBe("done");
	expect(requests).toEqual(
		Array.from({ length: 2 }, () => [endpoint, expect.objectContaining({ method: "POST", body: "hi" })]),
	);
});

it.each([
	[
		"custom veto",
		500,
		{},
		{ shouldRetryResponse: (_response: Response, body: string) => !body.includes("deterministic") },
	],
	["retry cap", 429, { "Retry-After": "3600" }, { maxDelayMs: 10 }],
	["last-gate veto", 429, {}, { beforeRetry: () => false }],
] as const)("returns the original response without a retry after %s", async (_label, status, headers, options) => {
	let attempts = 0;
	const response = await runFetch(async () => {
		attempts++;
		return new Response("deterministic failure", { status, headers: new Headers(headers as Record<string, string>) });
	}, options);
	expect(response.status).toBe(status);
	expect(await response.text()).toBe("deterministic failure");
	expect(attempts).toBe(1);
});

// `beforeRetry` sees only a response every other check would retry.
it.each([
	["a retry hint past the cap", 429, { "Retry-After": "3600" }, { maxDelayMs: 10 }, 0],
	["a vetoed status", 500, {}, { shouldRetryResponse: () => false }, 0],
	["the last attempt", 429, {}, { maxAttempts: 1 }, 0],
	["a retryable response", 429, {}, {}, 1],
] as const)(
	"asks beforeRetry only about a response it would retry: %s",
	async (_label, status, headers, options, asked) => {
		let calls = 0;
		await runFetch(
			async () => new Response("refused", { status, headers: new Headers(headers as Record<string, string>) }),
			{
				...options,
				beforeRetry: () => {
					calls++;
					return false;
				},
			},
		);
		expect(calls).toBe(asked);
	},
);

it.each([
	["response", async () => new Response("retry", { status: 503 })],
	[
		"network error",
		async () => {
			throw new TypeError("connection reset");
		},
	],
] as const)("normalizes an abort during %s backoff", async (_label, fetch) => {
	const signal = AbortSignal.timeout(10);
	await expect(runFetch(fetch, { signal, defaultDelayMs: 1_000 })).rejects.toMatchObject({
		name: "Error",
		message: "Request was aborted",
	});
});

it("preserves the underlying network cause and flattens its direct message", async () => {
	const errno = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), { code: "ECONNREFUSED" });
	const dns = new Error("getaddrinfo ENOTFOUND api.openai.com");
	for (const cause of [new AggregateError([errno]), dns]) {
		const failure = new TypeError("fetch failed", { cause });
		const error = await rejectionOf(
			runFetch(
				async () => {
					throw failure;
				},
				{ maxAttempts: 1 },
			),
		);
		expect(error.cause).toBe(failure);
		if (cause === dns) expect(error.message).toBe(`Network error: ${dns.message}`);
	}
});

const minute = 60_000;
const hour = 60 * minute;
const chinese = "已达到使用上限。您的限额将在 2099-09-01 09:44:51 重置。";
const offset = { naiveResetTimezoneOffset: "+08:00" };

it.each([
	["Your limit will reset in 13 minutes", 13 * minute],
	["429 5-hour usage limit reached. Resets in 45min.", 45 * minute],
	["429 5-hour usage limit reached. Resets in 2hr 15min.", 2 * hour + 15 * minute],
	["429 usage limit reached. Resets in 2h15m.", 2 * hour + 15 * minute],
	["429 usage limit reached. Resets in 2h0m.", 2 * hour],
	["429 Rate limit reached. Please try again in 6m50.832s. Need more tokens?", 6 * minute + 50_832],
	["429 OpenCode Go usage limit reached (monthly, resets in 9d 7h).", (9 * 24 + 7) * hour],
	["429 Quota exceeded. Please retry in 1h28m19s or upgrade your tier.", hour + 28 * minute + 19_000],
	["Please try again in 5m3s. Try again in 1h2m4s.", hour + 2 * minute + 4_000],
	[`Resets in 1h ${"9".repeat(309)}m. Retry-After: 30`, hour],
	['{"message":"Resets in 3h 20m. Please retry in 1m30s.","metadata":{"quotaResetDelay":"1m"}}', 90_000],
	["429 Weekly usage limit reached. Resets in 3 days.", 3 * 24 * hour],
	["API error (429): Individual quota reached. Resets in 71h48m47s.", 71 * hour + 48 * minute + 47_000],
	['{"metadata":{"quotaResetDelay":"17h48m25.5s"}}', 64_105_500],
	['{"metadata":{"quotaResetDelay":"835.150299ms"}}', 835],
	['{"error":{"message":"Resets in 3h.","metadata":{"quotaResetDelay":"1.5h"}}}', 1.5 * hour],
	['{"details":[{"retryDelay":"5s"},{"metadata":{"quotaResetDelay":"3600s"}}]}', hour],
	['{"details":[{"metadata":{"quotaResetDelay":"3600s"}},{"retryDelay":"5s"}]}', hour],
	["Please retry in 5s. Your limit will reset in 13 minutes", 13 * minute],
	["429 quota exceeded. reset in 5 minutes. retry-after-ms: 3600000", hour],
	["429 quota exceeded. reset in 5 minutes; retry-after=3600", hour],
	['429 {"error":{"code":"1310"}} retry-after-ms=98497000', 98_497_000],
	["429 quota exceeded. retry-after-ms = 7200000", 7_200_000],
	["429 quota exceeded. retry-after-ms=0", 0],
	["rate limited; retry-after=0", 0],
	["429 quota exceeded. reset in 5 minutes. retry-after-ms=0", 5 * minute],
] as const)("extracts the relative retry hint from %j", (body, wait) => {
	expect(extractRetryHint(undefined, body)).toBe(wait);
});

it("uses both seconds and millisecond rate limit reset epochs", () => {
	const now = Date.now();
	const future = Math.floor(now / 1000) + 60;
	expect(extractRetryHint(undefined, `rate limited, x-ratelimit-reset=${future}`)).toBeGreaterThan(58_000);
	expect(extractRetryHint(undefined, `rate limited, x-ratelimit-reset=${future - 120}`)).toBe(0);
	expect(extractRetryHint(undefined, `rate limited, x-ratelimit-reset-ms=${now - minute}`)).toBe(0);
});

it.each([
	["Your limit will reset at 2099-09-01 09:44:51", "2099-09-01T09:44:51Z", undefined],
	["Your limit will reset at 2099-09-01T09:44:51", "2099-09-01T09:44:51Z", undefined],
	["Your limit will reset at 2099-09-01 09:44:51+08:00", "2099-09-01T09:44:51+08:00", undefined],
	[chinese, "2099-09-01T09:44:51Z", undefined],
	[chinese, "2099-09-01T09:44:51+08:00", offset],
	["429 rests until 2099-09-01T09:44:51Z (quota)", "2099-09-01T09:44:51Z", undefined],
] as const)("parses %j with expected UTC conversion %s", (body, target, options) => {
	const hint = extractRetryHint(undefined, body, options);
	expect(Math.abs((hint ?? NaN) - (Date.parse(target) - Date.now()))).toBeLessThan(100);
});

it("only trusts an absolute reset over a relative hint when its timezone is known", () => {
	const now = Date.now();
	const explicit = new Date(now + hour).toISOString();
	const naive = new Date(now + 9 * hour).toISOString().slice(0, 19).replace("T", " ");
	const body = (stamp: string) => `Your limit will reset at ${stamp} retry-after-ms=5000`;
	expect(extractRetryHint(undefined, body(naive))).toBe(5_000);
	for (const hint of [extractRetryHint(undefined, body(explicit)), extractRetryHint(undefined, body(naive), offset)]) {
		expect(hint).toBeGreaterThan(3_500_000);
		expect(hint).toBeLessThanOrEqual(hour);
	}
});

it("ignores elapsed absolute account reset timestamps", () => {
	const past = new Date(Date.now() - minute).toISOString();
	expect(extractRetryHint(undefined, `Your limit will reset at ${past}`)).toBeUndefined();
	expect(extractRetryHint(undefined, `429 rests until ${past} (quota)`)).toBeUndefined();
});

it.each([
	["429 Too Many Requests; Retry-After: Wed, 21 Oct 2099 07:28:00 GMT; request-id=abc", "2099-10-21T07:28:00Z"],
	["Retry-After: Sunday, 06-Nov-2099 08:49:37 GMT", "2099-11-06T08:49:37Z"],
	["Retry-After: Sun Nov  6 08:49:37 2099", "2099-11-06T08:49:37Z"],
	['{"error":"rate_limited","retry-after":"Wed, 21 Oct 2099 07:28:00 GMT"}', "2099-10-21T07:28:00Z"],
	["Rate limited (retry-after: 2099-10-21 07:28:00Z)", "2099-10-21T07:28:00Z"],
] as const)("parses body retry-after date %j as UTC %s", (body, target) => {
	const hint = extractRetryHint(undefined, body);
	expect(Math.abs((hint ?? NaN) - (Date.parse(target) - Date.now()))).toBeLessThan(100);
});

it("parses obsolete asctime Retry-After headers in GMT regardless of host timezone", () => {
	const hint = extractRetryHint(new Headers({ "retry-after": "Sun Nov  6 08:49:37 2099" }));
	expect(Math.abs((hint ?? NaN) - (Date.parse("2099-11-06T08:49:37Z") - Date.now()))).toBeLessThan(100);
});

it("clamps elapsed retry-after HTTP dates and accepts delimited numeric values without matching garbage", () => {
	expect(extractRetryHint(undefined, "429 Too Many Requests. Retry-After: Wed, 21 Oct 2020 07:28:00 GMT")).toBe(0);
	expect(
		extractRetryHint(undefined, "429 quota exceeded. reset in 5 minutes; Retry-After: Wed, 21 Oct 2020 07:28:00 GMT"),
	).toBe(5 * minute);
	expect(extractRetryHint(undefined, "Rate limited (retry-after=60)")).toBe(60_000);
	expect(extractRetryHint(undefined, '{"error":"rate_limited","retry-after":"60"}')).toBe(60_000);
	expect(extractRetryHint(undefined, '{"error":"rate_limited","retry-after":""}')).toBeUndefined();
	expect(extractRetryHint(undefined, "Retry-After:\n500")).toBeUndefined();
	expect(extractRetryHint(undefined, "retry-after: 30-60")).toBeUndefined();
});

it("honors a body Retry-After HTTP date when deciding whether to fail fast in fetchWithRetry", async () => {
	let attempts = 0;
	const response = await runFetch(
		async () => {
			attempts++;
			return new Response("429 Too Many Requests. Retry-After: Wed, 21 Oct 2099 07:28:00 GMT", { status: 429 });
		},
		{ maxDelayMs: 1_000 },
	);
	expect(response.status).toBe(429);
	expect(attempts).toBe(1);
});

it("reports each retry to onRetry without forwarding it to fetch", async () => {
	const retries: FetchRetry[] = [];
	const inits: Array<RequestInit | undefined> = [];
	let calls = 0;
	const result = await runFetch(
		async (_input, init) => {
			inits.push(init);
			calls++;
			if (calls === 1) throw new Error("connection reset");
			if (calls === 2) return new Response("slow down", { status: 429, statusText: "Too Many Requests" });
			return new Response("done");
		},
		{ onRetry: retry => retries.push(retry) },
	);
	expect(await result.text()).toBe("done");
	expect(retries).toEqual([
		{ attempt: 1, maxAttempts: 3, reason: expect.stringContaining("connection reset"), delayMs: 1 },
		{ attempt: 2, maxAttempts: 3, status: 429, reason: "Too Many Requests", delayMs: 1 },
	]);
	expect(inits.every(init => init === undefined || !("onRetry" in init))).toBe(true);
});

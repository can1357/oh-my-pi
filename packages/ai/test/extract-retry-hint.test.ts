import { expect, it } from "bun:test";
import { extractRetryHint } from "@oh-my-pi/pi-utils";

it.each([
	[{ "retry-after": "5" }, 5_000],
	[{ "x-ratelimit-reset-after": "30" }, 30_000],
	[{ "retry-after": "5", "x-ratelimit-reset-after": "30" }, 5_000],
] as const)("resolves Retry-After headers %j to %d ms", (headers, ms) => {
	expect(extractRetryHint(new Headers(headers))).toBe(ms);
});

it.each([
	['"retryDelay": "3s"', 3_000],
	['"retryDelay": "500ms"', 500],
	["Please retry in 5s", 5_000],
	["Your quota will reset after 1h30m10s", 5_410_000],
	["try again in 250ms", 250],
	["try again in 12s", 12_000],
	["Try again in ~158 min.", 158 * 60_000],
	["try again in 90 minutes", 90 * 60_000],
	["try again in 3 hours", 3 * 3_600_000],
	["Quota exceeded, please try again later", undefined],
	["", undefined],
])("parses retry guidance %j as %s ms", (body, ms) => {
	expect(extractRetryHint(undefined, body)).toBe(ms);
});

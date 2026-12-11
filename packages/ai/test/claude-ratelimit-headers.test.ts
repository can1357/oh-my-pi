import { expect, it } from "bun:test";
import { parseClaudeRateLimitHeaders } from "@oh-my-pi/pi-ai/usage/claude";

const now = 1_780_400_000_000;
const prefix = "anthropic-ratelimit-unified-";
const fiveHour = 1780405800;
const sevenDay = 1780531200;
const fable = 1780617600;
const hour = 3_600_000;
const week = 7 * 24 * hour;

function parse(fields: Record<string, string | number>) {
	const headers = Object.fromEntries(
		Object.entries(fields).map(([name, value]) => [`${prefix}${name}`, String(value)]),
	);
	return parseClaudeRateLimitHeaders(headers, now);
}

it("maps shared OAuth windows and the live 7d_oi Fable overage without model context", () => {
	const report = parse({
		"5h-utilization": 0.02,
		"5h-reset": fiveHour,
		"5h-status": "allowed",
		"7d-utilization": 0.3,
		"7d-reset": sevenDay,
		"7d-status": "allowed",
		"7d_oi-utilization": 0.55,
		"7d_oi-reset": fable,
		"7d_oi-status": "allowed",
	});
	expect(report).toMatchObject({ provider: "anthropic", fetchedAt: now, metadata: { source: "ratelimit-headers" } });
	expect(report?.limits.map(limit => limit.id)).toEqual(["anthropic:5h", "anthropic:7d", "anthropic:7d:fable"]);
	const cases = [
		["5h", "5 Hour", undefined, true, fiveHour, 5 * hour, 2, 0.02],
		["7d", "7 Day", undefined, true, sevenDay, week, 30, 0.3],
		["7d", "7 Day", "fable", undefined, fable, week, 55, 0.55],
	] as const;
	for (const [index, [windowId, label, tier, shared, reset, durationMs, used, fraction]] of cases.entries()) {
		const limit = report?.limits[index];
		expect(limit).toMatchObject({
			label: `Claude ${label}${tier ? " (Fable)" : ""}`,
			scope: { provider: "anthropic", windowId },
			window: { label, durationMs, resetsAt: reset * 1000 },
			amount: { limit: 100, unit: "percent" },
			status: "ok",
		});
		expect(limit?.scope.tier).toBe(tier);
		expect(limit?.scope.shared).toBe(shared);
		expect(limit?.amount.used).toBeCloseTo(used);
		expect(limit?.amount.usedFraction).toBeCloseTo(fraction);
		expect(limit?.amount.remaining).toBeCloseTo(100 - used);
		expect(limit?.amount.remainingFraction).toBeCloseTo(1 - fraction);
	}
});

it.each([
	[{ "5h-utilization": 0.25, "5h-reset": fiveHour }, "anthropic:5h", 25],
	[{ "5h-reset": fiveHour, "7d-utilization": 0.4, "7d-reset": sevenDay }, "anthropic:7d", 40],
] as const)("only creates windows whose headers actually report utilization: %j", (headers, id, used) => {
	const limits = parse(headers)?.limits;
	expect(limits?.map(limit => limit.id)).toEqual([id]);
	expect(limits?.[0]?.amount.used).toBe(used);
});

it("returns no usage if all utilization fields are absent", () => {
	expect(parse({ status: "allowed" })).toBeNull();
});

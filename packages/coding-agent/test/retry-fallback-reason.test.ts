import { expect, test, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { resolveProviderModelReference } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	describeFallbackApplied,
	describeUsageFallback,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-reason";

test("names a literal target id ending in an effort word whole, and splits an alias of the same shape", () => {
	const model = (id: string, thinking?: ThinkingConfig) =>
		buildModel({
			id,
			name: id,
			api: "openai-completions",
			provider: "test",
			baseUrl: "https://test.example.com",
			reasoning: thinking !== undefined,
			thinking,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
	const models = [
		model("router"),
		model("router:high"),
		// Its per-effort wire ids resolve to it, though no model has such an id.
		model("tier", {
			mode: "effort",
			efforts: [Effort.High, Effort.Max],
			effortRouting: { [Effort.High]: "tier:high", [Effort.Max]: "tier:max" },
		}),
	];
	const modelLookup = {
		find: (provider: string, id: string) => resolveProviderModelReference(provider, id, models),
	};
	const notice = (to: string) => describeFallbackApplied({ from: "test/source", to }, modelLookup);
	expect(notice("test/router:low")).toBe("Fallback: test/source -> test/router · low");
	expect(notice("test/router:high")).toBe("Fallback: test/source -> test/router:high");
	expect(notice("test/tier:max")).toBe("Fallback: test/source -> test/tier · max");
});

test("names the effort that runs over the one the target entry asks for", () => {
	const event = { from: "test/source", to: "test/target:max", toLabel: "test/target · xhigh" };
	expect(describeFallbackApplied(event, { find: () => undefined })).toBe(
		"Fallback: test/source -> test/target · xhigh",
	);
});

test("does not describe plan-ineligible accounts as exhausted quota", () => {
	// Health drops plan-ineligible accounts before computing the depleted state.
	const reason = describeUsageFallback({ state: "depleted", accounts: [] }, 30);
	expect(reason).toMatch(/eligible.*plan/);
	expect(reason).not.toMatch(/quota-exhausted|temporarily blocked/);
});

test("reports the earliest future reset instead of an expired or invalid account reset", () => {
	const now = 1_900_000_000_000;
	using _clock = vi.spyOn(Date, "now").mockReturnValue(now);
	const accounts = [now - 60_000, Infinity, NaN, now + 120_000, now + 60_000].map((resetsAt, credentialId) => ({
		credentialId,
		credentialType: "oauth" as const,
		state: "depleted" as const,
		resetsAt,
	}));
	const reason = describeUsageFallback({ state: "depleted", accounts }, 30);
	expect(reason).toMatch(/reset in 1m\b/);
	expect(reason).not.toMatch(/2m|0ms|NaN|Infinity/);
});

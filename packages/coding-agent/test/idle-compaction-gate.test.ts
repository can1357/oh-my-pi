import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PromptCacheStatus } from "../src/modes/view-model/status-line/host";
import {
	computeIdleCompactionDelayMs,
	evaluateIdleCompactionGate,
	minimumIdleSavings,
} from "../src/session/compaction/idle-gate";
import { cfgCompaction, type CompactionSettings } from "../src/session/context-settings";

const persistent = buildModel({
	id: "gpt-5.5",
	name: "Codex",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: null,
	maxTokens: null,
});
const nowMs = 5_000_000;
const settings: CompactionSettings = {
	...cfgCompaction.get(Settings.isolated({})),
	idleEnabled: true,
	idleThresholdTokens: 100,
	idleTimeoutSeconds: 300,
	idleMethodOrder: ["handoff", "shake"],
};
const base = { model: undefined, settings, contextTokens: 100, nowMs };
const timer = { ...base, mode: "idle-timer" } as const;
const resume = { ...base, mode: "cold-resume", isUserTurn: true, lastAssistantTimestamp: nowMs - 300_000 } as const;
const warm: PromptCacheStatus = {
	state: "warm",
	tier: "long",
	touchedAt: nowMs - 400_000,
	cachedTokens: 100,
	nextTokens: 100,
	inferred: false,
};

describe("idle compaction gate", () => {
	for (const input of [timer, resume]) {
		it(`${input.mode} checks settings, persistence, and context size before allowing work`, () => {
			expect(
				evaluateIdleCompactionGate({
					...input,
					settings: { ...settings, idleEnabled: false, idleThresholdTokens: 0 },
				}),
			).toEqual({ shouldRun: false, reason: "disabled" });
			expect(
				evaluateIdleCompactionGate({
					...input,
					model: persistent,
					settings: { ...settings, idleThresholdTokens: 0 },
				}),
			).toEqual({ shouldRun: false, reason: "invalid-threshold" });
			expect(evaluateIdleCompactionGate({ ...input, model: persistent, contextTokens: 99 })).toEqual({
				shouldRun: false,
				reason: "persistent-cache",
			});
			expect(evaluateIdleCompactionGate({ ...input, contextTokens: 99 })).toEqual({
				shouldRun: false,
				reason: "below-threshold",
			});
		});
	}

	it("arms the warm-prefix fallback only when the preferred Spotlight method is unavailable", () => {
		const mixed: CompactionSettings = {
			...settings,
			idleMethodOrder: ["spotlight", "remote"],
			remoteEndpoint: "https://example.test/compact",
		};
		expect(evaluateIdleCompactionGate({ ...timer, settings: mixed })).toEqual({
			shouldRun: false,
			reason: "no-eligible-methods",
		});
		expect(evaluateIdleCompactionGate({ ...timer, settings: mixed, spotlightAvailable: false })).toEqual({
			shouldRun: true,
			mode: "idle-timer",
			methods: ["remote"],
			delayMs: 300_000,
			contextTokens: 100,
			thresholdTokens: 100,
		});
	});

	it("omits unavailable Spotlight from cold-resume methods and skips if that leaves none", () => {
		expect(
			evaluateIdleCompactionGate({
				...resume,
				spotlightAvailable: false,
				settings: { ...settings, idleMethodOrder: ["spotlight", "shake"] },
			}),
		).toEqual({
			shouldRun: true,
			mode: "cold-resume",
			methods: ["shake"],
			coldReason: "idle-timeout",
			contextTokens: 100,
			thresholdTokens: 100,
		});
		expect(
			evaluateIdleCompactionGate({
				...resume,
				spotlightAvailable: false,
				settings: { ...settings, idleMethodOrder: ["spotlight"] },
			}),
		).toEqual({ shouldRun: false, reason: "no-eligible-methods" });
	});

	it("schedules live long entries five seconds before the warmer would refresh, immediately if already due", () => {
		const entry = { tier: "long", touchedAt: nowMs - 100_000, ttlMs: 3_600_000 } as const;
		expect(evaluateIdleCompactionGate({ ...timer, promptCacheEntry: entry })).toMatchObject({
			shouldRun: true,
			delayMs: 3_135_000,
		});
		expect(computeIdleCompactionDelayMs(entry, 300, entry.touchedAt + entry.ttlMs - 1)).toBe(0);
		expect(computeIdleCompactionDelayMs(entry, 300, entry.touchedAt + entry.ttlMs)).toBe(300_000);
	});

	it("clamps the configured delay for short or missing entries", () => {
		expect(computeIdleCompactionDelayMs({ tier: "short", touchedAt: nowMs, ttlMs: 300_000 }, 10, nowMs)).toBe(60_000);
		expect(computeIdleCompactionDelayMs(undefined, 7200, nowMs)).toBe(3_600_000);
	});

	it("skips non-user turns and still-warm entries even after the timeout", () => {
		expect(evaluateIdleCompactionGate({ ...resume, isUserTurn: false })).toEqual({
			shouldRun: false,
			reason: "not-user-turn",
		});
		for (const inferred of [false, true]) {
			expect(evaluateIdleCompactionGate({ ...resume, promptCacheStatus: { ...warm, inferred } })).toEqual({
				shouldRun: false,
				reason: "cache-warm",
			});
		}
	});

	for (const reason of [{ kind: "expired", at: nowMs }, { kind: "refresh-missed" }] as const) {
		it(`uses ${reason.kind} as a cold trigger without a last-assistant timestamp`, () => {
			expect(
				evaluateIdleCompactionGate({
					...resume,
					lastAssistantTimestamp: undefined,
					promptCacheStatus: { ...warm, state: "cold", reason },
				}),
			).toMatchObject({ shouldRun: true, coldReason: reason.kind });
		});
	}

	it("runs a switched submission below the idle threshold once the model's own compaction trigger is crossed", () => {
		const under = { ...resume, contextTokens: 99, compactionTriggerTokens: 50 };
		expect(evaluateIdleCompactionGate({ ...under, modelSwitched: true })).toMatchObject({
			shouldRun: true,
			methods: ["shake"],
			coldReason: "model-switch",
			thresholdTokens: 50,
		});
		expect(evaluateIdleCompactionGate(under)).toEqual({ shouldRun: false, reason: "below-threshold" });
	});

	it("runs only prefix-free methods on a switched user submission, even before a persistent target has cached anything", () => {
		const switched = { ...resume, model: persistent, lastAssistantTimestamp: nowMs, modelSwitched: true };
		expect(evaluateIdleCompactionGate(switched)).toMatchObject({
			shouldRun: true,
			methods: ["shake"],
			coldReason: "model-switch",
		});
		expect(evaluateIdleCompactionGate({ ...switched, promptCacheStatus: warm })).toEqual({
			shouldRun: false,
			reason: "cache-warm",
		});
		expect(evaluateIdleCompactionGate({ ...switched, promptCacheStatus: { ...warm, inferred: true } })).toMatchObject(
			{
				shouldRun: true,
				coldReason: "model-switch",
			},
		);
		expect(evaluateIdleCompactionGate({ ...switched, contextTokens: 99 })).toEqual({
			shouldRun: false,
			reason: "below-threshold",
		});
		expect(evaluateIdleCompactionGate({ ...switched, model: undefined, isUserTurn: false })).toEqual({
			shouldRun: false,
			reason: "not-user-turn",
		});
		expect(
			evaluateIdleCompactionGate({ ...switched, settings: { ...settings, idleMethodOrder: ["handoff"] } }),
		).toEqual({ shouldRun: false, reason: "no-eligible-methods" });
	});

	it("prefers the account order over a simultaneous model switch, even with a confirmed warm prefix", () => {
		const input = {
			...resume,
			model: { ...persistent, input: ["text", "image"] } as typeof persistent,
			accountChanged: true,
			modelSwitched: true,
			promptCacheStatus: warm,
		};
		expect(evaluateIdleCompactionGate(input)).toEqual({ shouldRun: false, reason: "cache-warm" });
		const enabled = { ...settings, idleOnAccountChange: true };
		expect(evaluateIdleCompactionGate({ ...input, settings: enabled })).toMatchObject({
			shouldRun: true,
			coldReason: "account-switch",
			methods: ["snapcompact", "spotlight", "shake"],
		});
		expect(evaluateIdleCompactionGate({ ...input, settings: enabled, contextTokens: 99 })).toEqual({
			shouldRun: false,
			reason: "below-threshold",
		});
	});

	it("filters account methods independently without falling back to warm-prefix or regular idle methods", () => {
		const policy: CompactionSettings = {
			...settings,
			idleOnAccountChange: true,
			idleAccountMethodOrder: ["handoff", "snapcompact", "spotlight", "smolscan", "soft", "smolscan"],
		};
		const input = { ...resume, model: persistent, accountChanged: true, spotlightAvailable: false, settings: policy };
		expect(evaluateIdleCompactionGate(input)).toMatchObject({
			shouldRun: true,
			coldReason: "account-switch",
			methods: ["smolscan"],
		});
		expect(
			evaluateIdleCompactionGate({ ...input, settings: { ...policy, idleAccountMethodOrder: ["soft"] } }),
		).toEqual({ shouldRun: false, reason: "no-eligible-methods" });
	});

	it("requires both account and request opt-ins between tool calls, and never uses a generic timeout or model switch", () => {
		const input = { ...resume, isUserTurn: false, beforeRequest: true, accountChanged: true, modelSwitched: true };
		const enabled = { ...settings, idleBeforeRequest: true, idleOnAccountChange: true };
		expect(evaluateIdleCompactionGate({ ...input, settings: { ...enabled, idleBeforeRequest: false } })).toEqual({
			shouldRun: false,
			reason: "not-user-turn",
		});
		expect(evaluateIdleCompactionGate({ ...input, settings: { ...enabled, idleOnAccountChange: false } })).toEqual({
			shouldRun: false,
			reason: "below-timeout",
		});
		expect(evaluateIdleCompactionGate({ ...input, settings: enabled, beforeRequest: false })).toEqual({
			shouldRun: false,
			reason: "not-user-turn",
		});
		expect(evaluateIdleCompactionGate({ ...input, settings: enabled })).toMatchObject({
			shouldRun: true,
			coldReason: "account-switch",
		});
	});

	it.each([
		[118_016, 115_417, false],
		[118_000, 98_000, false],
		[118_000, 90_000, true],
		[150_000, 110_000, true],
		[180_000, 170_000, false],
		[75_000, 60_000, true],
		[75_001, 60_001, false],
		[60_000, 45_001, false],
	] as const)("checks both savings floors for %i → %i tokens", (before, after, accepted) => {
		const policy = { ...settings, idleMinSavingsPercent: 20, idleMinSavingsTokens: 15_000 };
		expect(before - after >= minimumIdleSavings(policy, before)).toBe(accepted);
	});

	it("does not expire a 93-minute Codex pause under a two-hour override, but still detects a switch", () => {
		const input = {
			...resume,
			nowMs: 10_000_000,
			lastAssistantTimestamp: 10_000_000 - 93 * 60_000,
			model: persistent,
			settings: {
				...settings,
				idleOnAccountChange: true,
				idleCacheTtlSeconds: { "openai-codex": 7200 },
				idleAccountMethodOrder: ["shake"] as CompactionSettings["idleAccountMethodOrder"],
			},
		};
		expect(evaluateIdleCompactionGate(input).shouldRun).toBe(false);
		expect(evaluateIdleCompactionGate({ ...input, accountChanged: true })).toMatchObject({
			shouldRun: true,
			coldReason: "account-switch",
		});
		expect(evaluateIdleCompactionGate({ ...input, lastAssistantTimestamp: input.nowMs - 7_200_000 })).toMatchObject({
			shouldRun: true,
			coldReason: "expired",
		});
	});

	const ttlPolicy = {
		...settings,
		idleBeforeRequest: true,
		idleCacheTtlSeconds: { "openai-codex": 3600, anthropic: 3600 },
	};

	it("expires a persistent entry on its last touch, without arming a timer or trusting a stale warm marker", () => {
		const input = {
			...resume,
			settings: ttlPolicy,
			model: persistent,
			isUserTurn: false,
			beforeRequest: true,
			lastAssistantTimestamp: nowMs - 4_000_000,
		};
		expect(evaluateIdleCompactionGate({ ...timer, settings: ttlPolicy, model: persistent })).toEqual({
			shouldRun: false,
			reason: "persistent-cache",
		});
		expect(
			evaluateIdleCompactionGate({ ...input, promptCacheStatus: { ...warm, touchedAt: nowMs - 3_599_999 } }),
		).toEqual({ shouldRun: false, reason: "cache-warm" });
		expect(
			evaluateIdleCompactionGate({ ...input, promptCacheStatus: { ...warm, touchedAt: nowMs - 3_600_000 } }),
		).toMatchObject({ shouldRun: true, coldReason: "expired", methods: ["shake"] });
	});

	it("uses the provider lifetime instead of a shorter idle timeout when only the transcript is available", () => {
		const input = { ...resume, model: getBundledModel("anthropic", "claude-sonnet-4-5")!, settings: ttlPolicy };
		expect(evaluateIdleCompactionGate(input)).toEqual({ shouldRun: false, reason: "below-timeout" });
		expect(evaluateIdleCompactionGate({ ...input, lastAssistantTimestamp: nowMs - 3_600_000 })).toMatchObject({
			shouldRun: true,
			coldReason: "expired",
		});
		expect(
			evaluateIdleCompactionGate({ ...input, settings: { ...ttlPolicy, idleCacheTtlSeconds: { other: 3600 } } }),
		).toMatchObject({ shouldRun: true, coldReason: "idle-timeout" });
	});

	it("replaces a nonpersistent provider's expired five-minute estimate up to the exact override boundary", () => {
		const touchedAt = nowMs - 3_600_000;
		const promptCacheStatus: PromptCacheStatus = {
			...warm,
			tier: "short",
			touchedAt,
			ttlMs: 300_000,
			state: "cold",
			reason: { kind: "expired", at: touchedAt + 300_000 },
		};
		const input = {
			...resume,
			model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
			settings: ttlPolicy,
			promptCacheStatus,
		};
		expect(evaluateIdleCompactionGate({ ...input, nowMs: nowMs - 1 }).shouldRun).toBe(false);
		expect(evaluateIdleCompactionGate(input)).toMatchObject({ shouldRun: true, coldReason: "expired" });
		expect(evaluateIdleCompactionGate({ ...input, nowMs: nowMs - 1, settings })).toMatchObject({
			shouldRun: true,
			coldReason: "expired",
		});
	});

	it("honors a missed refresh between requests before the override elapses", () => {
		const input = {
			...resume,
			model: persistent,
			isUserTurn: false,
			beforeRequest: true,
			promptCacheStatus: { ...warm, state: "cold", reason: { kind: "refresh-missed" } },
		} as const;
		expect(evaluateIdleCompactionGate({ ...input, settings: ttlPolicy })).toMatchObject({
			shouldRun: true,
			coldReason: "refresh-missed",
		});
		expect(evaluateIdleCompactionGate({ ...input, settings: { ...ttlPolicy, idleBeforeRequest: false } })).toEqual({
			shouldRun: false,
			reason: "not-user-turn",
		});
	});

	it("rejects invalid provider lifetimes rather than silently disabling cold maintenance", () => {
		for (const seconds of [0, Number.POSITIVE_INFINITY, "3600"]) {
			expect(() => Settings.isolated({ "compaction.idleCacheTtlSeconds": { example: seconds } })).toThrow(
				"compaction.idleCacheTtlSeconds.example",
			);
		}
	});

	it("rejects invalid minimum savings settings instead of silently changing the policy", () => {
		for (const [id, value] of [
			["compaction.idleMinSavingsPercent", 101],
			["compaction.idleMinSavingsTokens", -1],
			["compaction.idleMinSavingsTokens", 1.5],
		] as const) {
			expect(() => Settings.isolated({ [id]: value })).toThrow(id);
		}
	});

	const modelSwitch: PromptCacheStatus = { ...warm, state: "cold", reason: { kind: "model", from: "old", to: "new" } };
	for (const promptCacheStatus of [modelSwitch, undefined]) {
		it(`${promptCacheStatus ? "a stale model cache mismatch" : "an unknown cache status"} alone requires a full idle interval`, () => {
			const input = { ...resume, promptCacheStatus };
			expect(evaluateIdleCompactionGate({ ...input, lastAssistantTimestamp: undefined })).toEqual({
				shouldRun: false,
				reason: "below-timeout",
			});
			expect(evaluateIdleCompactionGate({ ...input, lastAssistantTimestamp: nowMs - 299_999 })).toEqual({
				shouldRun: false,
				reason: "below-timeout",
			});
			expect(evaluateIdleCompactionGate(input)).toMatchObject({ shouldRun: true, coldReason: "idle-timeout" });
		});
	}
});

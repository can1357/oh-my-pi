import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PromptCacheStatus } from "../src/modes/view-model/status-line/host";
import { computeIdleCompactionDelayMs, evaluateIdleCompactionGate } from "../src/session/compaction/idle-gate";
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

	it("drops shake and spotlight when a trim would not pay off, planning one only after every other check", () => {
		const asked: number[] = [];
		const wasteful = {
			...resume,
			spotlightAvailable: true,
			settings: { ...settings, idleMethodOrder: ["spotlight", "shake", "smolscan"] },
			trimPaysOff: (tokens: number) => {
				asked.push(tokens);
				return false;
			},
		} satisfies Parameters<typeof evaluateIdleCompactionGate>[0];
		expect(evaluateIdleCompactionGate({ ...wasteful, promptCacheStatus: warm })).toEqual({
			shouldRun: false,
			reason: "cache-warm",
		});
		expect(evaluateIdleCompactionGate({ ...wasteful, lastAssistantTimestamp: nowMs })).toEqual({
			shouldRun: false,
			reason: "below-timeout",
		});
		expect(asked).toEqual([]);
		expect(evaluateIdleCompactionGate(wasteful)).toMatchObject({ shouldRun: true, methods: ["smolscan"] });
		expect(
			evaluateIdleCompactionGate({
				...wasteful,
				settings: { ...settings, idleMethodOrder: ["spotlight", "shake"] },
			}),
		).toEqual({ shouldRun: false, reason: "low-savings" });
		expect(asked).toEqual([100, 100]);
	});

	it("lets a warm entry veto a switch back only while the context added since stays under the threshold", () => {
		const back = { ...resume, promptCacheStatus: warm, modelSwitched: true };
		expect(evaluateIdleCompactionGate({ ...back, contextTokens: 199 })).toEqual({
			shouldRun: false,
			reason: "cache-warm",
		});
		expect(evaluateIdleCompactionGate({ ...back, contextTokens: 200 })).toMatchObject({
			shouldRun: true,
			coldReason: "model-switch",
		});
		// The target's own lower trigger sets the limit when its threshold pass would compact anyway.
		expect(evaluateIdleCompactionGate({ ...back, contextTokens: 150, compactionTriggerTokens: 50 })).toMatchObject({
			shouldRun: true,
			coldReason: "model-switch",
		});
		// Without a switch the entry is the conversation's own, so it keeps the resume warm.
		expect(evaluateIdleCompactionGate({ ...back, modelSwitched: false, contextTokens: 200 })).toEqual({
			shouldRun: false,
			reason: "cache-warm",
		});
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

describe("cold-resume idle timeout settle anchor (#23263)", () => {
	it("counts user idle time from the reply's settle time (completedAt), not the request's send time", () => {
		// A reply that settled just inside the idle window: the fallback must not
		// treat the long turn as already idle, even though its request left long ago.
		const settledFresh = nowMs - 10_000;
		expect(evaluateIdleCompactionGate({ ...resume, lastAssistantTimestamp: settledFresh })).toEqual({
			shouldRun: false,
			reason: "below-timeout",
		});
		// SessionMaintenance feeds `lastAssistantTimestamp` as
		// `completedAt ?? timestamp`, so a reply without a settle stamp falls
		// back to the request-start timestamp: a long turn then reads as idle.
		expect(
			evaluateIdleCompactionGate({ ...resume, promptCacheStatus: undefined, lastAssistantTimestamp: nowMs - 300_000 }),
		).toMatchObject({ shouldRun: true, coldReason: "idle-timeout" });
	});
});

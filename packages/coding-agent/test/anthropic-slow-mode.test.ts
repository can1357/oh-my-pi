import { beforeEach, describe, expect, it } from "bun:test";
import type { AnthropicSlowModeFailure, AnthropicSlowModeHooks, AnthropicSlowModeSignal, Model } from "@oh-my-pi/pi-ai";
import { Settings } from "../src/config/settings";
import {
	type AnthropicSlowModeLane,
	AnthropicSlowModeLanes,
	formatUsageLimitLabel,
} from "../src/session/anthropic-slow-mode";
import { createSettingsAwareStreamFn } from "../src/session/settings-stream-fn";

const LANE = "cred:1";
const OTHER_LANE = "cred:2";
const nowSec = () => Math.floor(Date.now() / 1000);

function signal(overrides: Partial<AnthropicSlowModeSignal>): AnthropicSlowModeSignal {
	return { unifiedLimitClaim: false, overageInUse: false, ...overrides };
}

function wall(resetsAtSec: number, lane = LANE): AnthropicSlowModeFailure {
	return {
		lane,
		httpStatus: 429,
		overloaded: false,
		sentSlow: false,
		waitedMs: 0,
		attempts: 0,
		signal: signal({ offer: "treatment", unifiedResetAtSec: resetsAtSec, unifiedLimitClaim: true }),
	};
}

function slowFailure(overrides: Partial<AnthropicSlowModeFailure>): AnthropicSlowModeFailure {
	return { lane: LANE, httpStatus: 429, overloaded: false, sentSlow: true, waitedMs: 0, attempts: 0, ...overrides };
}

describe("AnthropicSlowModeController", () => {
	let lanes: AnthropicSlowModeLanes;
	let controller: AnthropicSlowModeLane;
	let notices: string[];
	beforeEach(() => {
		lanes = new AnthropicSlowModeLanes();
		controller = lanes.lane(LANE);
		notices = [];
	});
	const hooks = (canAutoAccept?: () => boolean | Promise<boolean>) =>
		lanes.hooks({ canAutoAccept, notify: (_level, message) => notices.push(message) });
	const start = (at = nowSec() + 3_600) => hooks().onFailure(wall(at));
	const failSlow = (details: Partial<AnthropicSlowModeFailure>) => hooks().onFailure(slowFailure(details));

	it("auto-accepts a treatment offer at the session-limit wall and resends immediately", async () => {
		const resetsAt = nowSec() + 3_600;
		const retry = await start(resetsAt);

		expect(retry).toEqual({ delayMs: 0, capacityWait: false });
		expect(controller.isActive()).toBe(true);
		expect(controller.activeResetsAtSec()).toBe(resetsAt);
		expect(notices[0]).toContain("Claude session limit reached — continuing at low priority");
		hooks().observe(signal({ status: "active", budgetUtilization: 0.38 }), LANE);
		// Structured state, no host-formatted time.
		expect(controller.status()).toEqual({ stage: "low_priority", resetsAtSec: resetsAt, allowanceLeftPercent: 62 });
	});

	it("keeps each Claude account's lane separate", async () => {
		await hooks().onFailure(wall(nowSec() + 3_600, LANE));
		expect(hooks().isActive(LANE)).toBe(true);
		expect(hooks().isActive(OTHER_LANE)).toBe(false);

		// The other account's terminal status must not end this account's lane.
		await failSlow({ lane: OTHER_LANE, signal: signal({ status: "weekly_limit" }) });
		expect(hooks().isActive(LANE)).toBe(true);
	});

	it("does not take the lane for a control-arm account or when the sibling gate declines", async () => {
		const resetsAt = nowSec() + 3_600;
		const control = wall(resetsAt);
		control.signal = signal({ offer: "control", unifiedResetAtSec: resetsAt, unifiedLimitClaim: true });
		expect(await hooks().onFailure(control)).toBeUndefined();

		expect(await hooks(() => false).onFailure(wall(resetsAt))).toBeUndefined();
		expect(controller.isActive()).toBe(false);
		// The declined offer is still remembered, so `/slow on` can take it right away.
		expect(controller.accept()).toEqual({ kind: "available", resetsAtSec: resetsAt, resume: false });
		expect(controller.isActive()).toBe(true);
	});

	it("resends with the slow header when a concurrent request wins the auto-accept race", async () => {
		const resetsAt = nowSec() + 3_600;
		const gate = Promise.withResolvers<boolean>();
		const slow = hooks(() => gate.promise).onFailure(wall(resetsAt));
		expect(await start(resetsAt)).toEqual({ delayMs: 0, capacityWait: false });
		gate.resolve(true);
		expect(await slow).toEqual({ delayMs: 0, capacityWait: false });
	});

	it("paces slot_busy and pre-content 529 retries as capacity waits within max-wait, then ends the lane", async () => {
		await start();
		expect(await failSlow({ httpStatus: 529, overloaded: true })).toMatchObject({ capacityWait: true });
		const busy = signal({ status: "slot_busy", retryAfterMs: 10_000, maxWaitMs: 120_000 });

		const retry = await failSlow({ signal: busy });
		expect(retry?.capacityWait).toBe(true);
		expect(retry?.delayMs).toBeGreaterThanOrEqual(7_000);
		expect(retry?.delayMs).toBeLessThanOrEqual(13_000);
		// Never scheduled past the remaining budget.
		const long = signal({ status: "slot_busy", retryAfterMs: 600_000, maxWaitMs: 120_000 });
		expect(await failSlow({ signal: long, waitedMs: 119_000, attempts: 3 })).toEqual({
			delayMs: 1_000,
			capacityWait: true,
		});

		expect(await failSlow({ signal: busy, waitedMs: 120_000, attempts: 6 })).toBeUndefined();
		expect(controller.isActive()).toBe(false);
		const availability = controller.availability();
		expect(availability.kind).toBe("unavailable");
		expect(availability.kind === "unavailable" && availability.reason).toContain("taking a break");
	});

	it.each([
		["weekly_limit", "weekly Claude limit"],
		["budget_exhausted", "allowance is used up"],
		["off", ""],
		["ineligible", ""],
	] as const)("ends the lane when the server reports %s", async (status, reason) => {
		const resetsAt = nowSec() + 3_600;
		const tomorrow = nowSec() + 86_400;
		await start(resetsAt);
		await failSlow({ signal: signal({ status, weeklyResetAtSec: tomorrow, budgetResetAtSec: tomorrow }) });
		expect(controller.isActive()).toBe(false);
		expect(controller.accept()).toMatchObject({ kind: "unavailable", reason: expect.stringContaining(reason) });
		expect(controller.isActive()).toBe(false);
		// A weekly or budget wall also refuses the next session-limit offer.
		if (reason) expect(await start(resetsAt)).toBeUndefined();
	});

	it("honors a user stop for the rest of that window but lets /slow on resume it", async () => {
		const resetsAt = nowSec() + 3_600;
		await start(resetsAt);
		expect(controller.stop("user")).toBe(true);

		expect(await start(resetsAt)).toBeUndefined();
		expect(controller.isActive()).toBe(false);
		expect(controller.accept()).toEqual({ kind: "available", resetsAtSec: resetsAt, resume: true });
		expect(controller.isActive()).toBe(true);
	});

	it("ends when the 5-hour window rolls over or the accepted reset passes", async () => {
		const resetsAt = nowSec() + 3_600;
		await start(resetsAt);
		hooks().observe(signal({ status: "active", fiveHourResetAtSec: resetsAt + 18_000 }), LANE);
		expect(controller.isActive()).toBe(false);

		await hooks().onFailure(wall(nowSec() + 7_200));
		expect(controller.isActive(Date.now() + 7_300_000)).toBe(false);
	});

	describe("wrap-up allowance", () => {
		const graceSignal = (overrides: Partial<AnthropicSlowModeSignal> = {}) =>
			signal({
				graceUtilization: { fiveHour: 0.2, sevenDay: 0 },
				fiveHourResetAtSec: nowSec() + 3_600,
				weeklyResetAtSec: nowSec() + 400_000,
				...overrides,
			});

		it("reports structured wrap-up state and hints only when low priority cannot pick the work up", () => {
			hooks().observe(graceSignal(), LANE);
			expect(controller.status()).toEqual({
				stage: "wrap_up",
				resetsAtSec: expect.any(Number),
				extraUsage: false,
			});
			expect(notices).toHaveLength(1);
			// `/slow on` and the lane is still offerable: low priority carries on, no hint.
			expect(controller.wrapUpHintKey(true)).toBeUndefined();
			// `/slow off`: nothing continues past the allowance.
			const key = controller.wrapUpHintKey(false);
			expect(key).toBeDefined();
			// Later responses in the same window keep its key and stay quiet.
			hooks().observe(graceSignal({ graceUtilization: { fiveHour: 0.6, sevenDay: 0 } }), LANE);
			expect(controller.wrapUpHintKey(false)).toBe(key);
			expect(notices).toHaveLength(1);
		});

		it("hints even with /slow on past the weekly limit, and never when extra usage follows", () => {
			hooks().observe(graceSignal({ graceUtilization: { fiveHour: 0, sevenDay: 0.1 } }), LANE);
			expect(controller.wrapUpHintKey(true)).toBeDefined();
			expect(formatUsageLimitLabel(controller.status())).toContain("wrapping up");

			const extra = new AnthropicSlowModeLanes();
			extra.hooks({}).observe(graceSignal({ overageAllowed: true }), LANE);
			expect(extra.lane(LANE).wrapUpHintKey(false)).toBeUndefined();
			expect(formatUsageLimitLabel(extra.lane(LANE).status())).toBe("limit reached · wrap-up, then extra usage");
		});

		it("closes on a zero reading, and at the wall hands over to low priority", async () => {
			hooks().observe(graceSignal(), LANE);
			hooks().observe(graceSignal({ graceUtilization: { fiveHour: 0, sevenDay: 0 } }), LANE);
			expect(formatUsageLimitLabel(controller.status())).toBeUndefined();

			hooks().observe(graceSignal(), LANE);
			await start();
			expect(controller.isActive()).toBe(true);
			expect(controller.wrapUpHintKey(false)).toBeUndefined();
			expect(notices.at(-1)).toContain("Wrap-up allowance used — continuing at low priority");
			expect(formatUsageLimitLabel(controller.status())).toStartWith("low priority until ");
		});

		it("with /slow off records the offer without taking the lane or sending the slow header", async () => {
			const off = lanes.hooks({ lowPriority: () => false });
			hooks().observe(graceSignal(), LANE);
			expect(await off.onFailure(wall(nowSec() + 3_600))).toBeUndefined();
			expect(controller.isActive()).toBe(false);
			expect(formatUsageLimitLabel(controller.status())).toBeUndefined();
			// A later `/slow on` enters the recorded offer right away.
			expect(controller.accept().kind).toBe("available");
			expect(off.isActive(LANE)).toBe(false);
			expect(hooks().isActive(LANE)).toBe(true);
		});
	});
});

describe("createSettingsAwareStreamFn slow-mode wiring", () => {
	const anthropicModel = { api: "anthropic-messages", provider: "anthropic", id: "claude-sonnet-4-5" } as Model;
	const openaiModel = { api: "openai-responses", provider: "openai", id: "gpt-5" } as Model;

	function capture(mode: "off" | "auto" | undefined) {
		const calls: Array<{ model: Model; hooks: AnthropicSlowModeHooks | undefined }> = [];
		const lanes = new AnthropicSlowModeLanes();
		const seenLanes: string[] = [];
		const fn = createSettingsAwareStreamFn(
			Settings.isolated(mode === undefined ? {} : { "providers.anthropic.slowMode": mode }),
			((model: Model, _context: unknown, options?: { anthropicSlowMode?: AnthropicSlowModeHooks }) => {
				calls.push({ model, hooks: options?.anthropicSlowMode });
				return undefined as never;
			}) as never,
			{ lanes, onLane: lane => seenLanes.push(lane) },
		);
		fn(anthropicModel, { messages: [] }, undefined);
		fn(openaiModel, { messages: [] }, undefined);
		return { calls, lanes, seenLanes };
	}

	it.each([undefined, "off", "auto"] as const)(
		"observes Claude limits and enters the lane only in auto mode (%s)",
		async mode => {
			const { calls, lanes, seenLanes } = capture(mode);
			expect(calls[1]?.hooks).toBeUndefined();
			const hooks = calls[0]?.hooks;
			if (!hooks) throw new Error("Expected Claude's observation hook");
			const retry = await hooks.onFailure(wall(nowSec() + 3_600));
			const active = mode === "auto";
			expect(retry).toEqual(active ? { delayMs: 0, capacityWait: false } : undefined);
			expect(lanes.lane(LANE).isActive()).toBe(active);
			if (active) expect(seenLanes).toEqual([LANE]);
		},
	);
});

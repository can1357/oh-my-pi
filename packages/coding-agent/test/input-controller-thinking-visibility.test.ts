import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { cfgHideThinkingBlock } from "@oh-my-pi/pi-coding-agent/session/settings";

const OFF_STATUS = "Thinking is off — enable thinking to show blocks";

describe("InputController thinking visibility", () => {
	// With thinking off, blocks stay hidden regardless of the preference: the toggle refuses instead of
	// corrupting it — also when the persisted preference is already true from a session where thinking was on.
	it.each([
		["thinking off", { hide: false, level: "off" }],
		["the focused view session has thinking off", { hide: false, level: "high", viewLevel: "off" }],
		["thinking off with hideThinkingBlock already true", { hide: true, level: "off" }],
		["thinking off after reasoning content was received", { hide: false, level: "off", received: true }],
	] as const)("toggles only with displayable thinking: %s", (_name, opts) => {
		const settings = Settings.isolated();
		if (opts.hide) cfgHideThinkingBlock.set(settings, true);
		const showStatus = vi.fn();
		const replayHistory = vi.fn();
		const ctx = {
			hideThinkingBlock: opts.hide,
			hasDisplayableThinkingContent: "received" in opts,
			settings,
			session: { thinkingLevel: opts.level },
			viewSession: "viewLevel" in opts ? { thinkingLevel: opts.viewLevel } : undefined,
			shell: { host: { replayHistory } },
			showStatus,
		} as unknown as InteractiveModeContext;

		new InputController(ctx).toggleThinkingBlockVisibility();

		if ("received" in opts) {
			// The flag is reactive; retired rows need the scrollback rebuilt (#10177).
			expect(ctx.hideThinkingBlock).toBe(true);
			expect(cfgHideThinkingBlock.get(settings)).toBe(true);
			expect(replayHistory).toHaveBeenCalledTimes(1);
			expect(showStatus).toHaveBeenCalledWith("Thinking blocks: hidden");
			return;
		}
		expect(ctx.hideThinkingBlock).toBe(opts.hide);
		expect(cfgHideThinkingBlock.isConfigured(settings)).toBe(opts.hide);
		expect(replayHistory).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith(OFF_STATUS);
	});
});

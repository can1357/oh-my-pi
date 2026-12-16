import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { signal } from "@oh-my-pi/pi-tui";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import {
	STREAMING_REVEAL_FRAME_MS,
	StreamingRevealController,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/streaming-reveal";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { feedback } from "@oh-my-pi/pi-coding-agent/modes/view-model/chrome/status-notice";
import { cfgHideThinkingBlock } from "@oh-my-pi/pi-coding-agent/session/settings";

/** The revealed text of the answer block in a rendered assistant message. */
function answerText(message: AssistantMessage): string {
	const block = message.content[1];
	if (block?.type !== "text") throw new Error("Expected a text block at index 1");
	return block.text;
}

const OFF_STATUS = "Thinking is off — enable thinking to show blocks";

describe("InputController thinking visibility", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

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
			return;
		}
		expect(ctx.hideThinkingBlock).toBe(opts.hide);
		expect(cfgHideThinkingBlock.isConfigured(settings)).toBe(opts.hide);
		expect(replayHistory).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith(OFF_STATUS);
	});

	it("keeps the answer at its reveal position when Ctrl+T hides thinking mid-reveal", () => {
		// Ctrl+T mid-reveal regression: the toggle must hand the in-flight render
		// back to the reveal controller instead of pushing the raw cumulative
		// message, which bypasses the truncating view so the text snaps to 100%
		// and re-types. The answer must stay exactly where the user watched it.
		//
		// The reveal controller is the real one here, not a spy: the contract is
		// the DISPLAYED message, so a resync that snapped or retyped the answer
		// has to fail this test.
		const rendered: AssistantMessage[] = [];
		const target = {
			transient: signal(false),
			message: signal<AssistantMessage | undefined>(undefined),
		};
		const set = target.message.set;
		target.message.set = (message: AssistantMessage | undefined) => {
			if (message) rendered.push(message);
			set(message);
		};
		const answer = "the visible answer tail that the user is reading. ".repeat(6);
		const streamingMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "reasoning through the answer.", thinkingSignature: "sig" },
				{ type: "text", text: answer },
			],
		} as unknown as AssistantMessage;
		const settings = Settings.isolated();
		const showStatus = vi.fn();
		const replayHistory = vi.fn();
		const revealRef: { controller?: StreamingRevealController } = {};
		const resyncStreamingReveal = vi.fn(() => revealRef.controller?.resyncVisibility());
		const ctx = {
			hideThinkingBlock: false,
			// Mirrors InteractiveMode.effectiveHideThinkingBlock: the helper writes
			// ctx.hideThinkingBlock before resyncing, so the fake must derive the
			// effective value instead of freezing it.
			get effectiveHideThinkingBlock(): boolean {
				return this.hideThinkingBlock;
			},
			hasDisplayableThinkingContent: true,
			settings,
			session: { thinkingLevel: "high" },
			streaming: {},
			streamingMessage,
			eventController: { resyncStreamingReveal },
			shell: { host: { replayHistory } },
			showStatus,
		} as unknown as InteractiveModeContext;
		revealRef.controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => ctx.effectiveHideThinkingBlock,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		revealRef.controller.begin(target, streamingMessage, false);
		// Let the reveal pace part of the answer out, so the frontier sits inside
		// the answer rather than at its end.
		for (let frame = 0; frame < 3; frame++) {
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		}
		const framesBefore = rendered.length;
		const answerBefore = answerText(rendered.at(-1)!);
		expect(answerBefore.length).toBeGreaterThan(0);
		expect(answerBefore.length).toBeLessThan(answer.length);

		new InputController(ctx).toggleThinkingBlockVisibility();

		// The reveal controller — never the toggle — owns the in-flight render.
		expect(resyncStreamingReveal).toHaveBeenCalledTimes(1);
		// The resync ran and produced a frame of its own.
		expect(rendered.length).toBeGreaterThan(framesBefore);
		// The answer stays exactly where the user watched it: hiding the
		// reasoning must not snap the answer to 100% or re-type it.
		expect(answerText(rendered.at(-1)!)).toBe(answerBefore);
		// Retired rows need the scrollback rebuilt (#10177).
		expect(replayHistory).toHaveBeenCalledTimes(1);
		expect(ctx.hideThinkingBlock).toBe(true);
		expect(cfgHideThinkingBlock.get(settings)).toBe(true);
		expect(showStatus).toHaveBeenCalledWith("Thinking blocks: hidden", feedback.state);
	});
});

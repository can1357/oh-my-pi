/**
 * Reconciliation contract for the optimistic `/skill:` row (issue #11217).
 *
 * A user-invoked `/skill:` submission paints an optimistic transcript row before
 * its awaited preflight (issue #8895). When the canonical `message_start`
 * arrives the row must be swapped in place — never left behind alongside an
 * appended copy — even when the optimistic row already retired into native
 * scrollback during a slow preflight.
 */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "@oh-my-pi/pi-coding-agent/session/messages";
import { isSettled } from "@oh-my-pi/pi-tui";
import { useModeHarness } from "./helpers/tcodingagen19";

function skillMessage(timestamp: number): AgentMessage {
	return {
		role: "custom",
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content: "run the skill",
		display: true,
		attribution: "user",
		details: { name: "test-skill", path: "/skills/test-skill/SKILL.md", lineCount: 12 } satisfies SkillPromptDetails,
		timestamp,
	} as AgentMessage;
}

describe("InteractiveMode optimistic skill reconcile (#11217)", () => {
	const h = useModeHarness({}, "all");

	beforeEach(() => {
		h.mode.shell.transcript.clear();
		vi.spyOn(h.mode, "ensureWorkingRow").mockImplementation(() => {});
	});

	/** The transcript's skill blocks. */
	const skillCards = () =>
		h.mode.shell.transcript.blocks().filter(block => {
			const entry = h.mode.transcriptEntry(block);
			return entry?.kind === "message" && "customType" in entry.message
				? entry.message.customType === SKILL_PROMPT_MESSAGE_TYPE
				: false;
		});

	it("keeps the optimistic row live so a retirement pass cannot commit it before reconcile", () => {
		h.mode.renderOptimisticSkillMessage(skillMessage(1));
		const [card] = skillCards();
		// Unsettled while pending: only settled blocks retire into scrollback, so it stays removable.
		expect(isSettled(card!.node)).toBe(false);

		h.mode.reconcileOptimisticSkillMessage(skillMessage(2));
		const cards = skillCards();
		expect(cards).toHaveLength(1);
		expect(cards[0]).not.toBe(card);
	});

	it("adopts the optimistic row in place instead of duplicating it when it already retired", () => {
		h.mode.renderOptimisticSkillMessage(skillMessage(1));
		const [card] = skillCards();
		// Residual race: the row reached immutable scrollback before the canonical message_start arrived.
		vi.spyOn(h.mode.shell.transcript, "retired").mockImplementation(block => block === card);

		const canonical = skillMessage(2);
		h.mode.reconcileOptimisticSkillMessage(canonical);

		expect(skillCards()).toEqual([card!]);
		expect(isSettled(card!.node)).toBe(true);
		// The adopted row stands for the canonical message (rewind, presenters and link lookups find it).
		expect(h.mode.transcriptBlocks.get(canonical)).toBe(card);
	});

	it("appends the canonical card when a transcript rebuild detached the optimistic row", () => {
		h.mode.renderOptimisticSkillMessage(skillMessage(1));
		expect(skillCards()).toHaveLength(1);
		// A mid-preflight rebuild (e.g. a display-setting toggle) clears the transcript without
		// replaying the UI-only optimistic row, which stays tracked for reconcile.
		h.mode.shell.transcript.clear();

		h.mode.reconcileOptimisticSkillMessage(skillMessage(2));
		expect(skillCards()).toHaveLength(1);
	});
});

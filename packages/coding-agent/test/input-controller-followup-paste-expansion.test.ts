/**
 * Regression (#3737): queuing a follow-up (`app.message.followUp`) with a collapsed paste (a
 * text chip) must expand the chip to its stored text before dispatch, like the Enter path;
 * `handleFollowUp` once sent the chip's literal label and dropped the paste.
 */
import { describe, expect, it } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { chipLabel } from "../src/ui/composer/attachments";
import { createInputContext } from "./helpers/tcodingagen16";

const LINES = Array.from({ length: 12 }, (_, i) => `line${i + 1}`).join("\n");

describe("InputController.handleFollowUp collapsed-paste expansion", () => {
	it.each([
		[true, "followUp"],
		[false, undefined],
	] as const)(
		"expands a collapsed paste to its stored text before dispatch (streaming=%p)",
		async (isStreaming, behavior) => {
			const t = createInputContext({ ctx: { loopModeEnabled: false }, session: { isStreaming } });
			// A paste over the collapse threshold lands as a text chip.
			expect(t.editor.field.handlers.onPaste?.({ text: LINES })).toBe(true);
			expect(t.editor.text()).toBe(`${chipLabel("paste", 1)} `);

			await new InputController(t.ctx).handleFollowUp();

			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			const [text, options] = t.session.prompt.mock.calls[0]!;
			expect(text).toBe(LINES);
			expect(options?.streamingBehavior).toBe(behavior);
			expect(t.editor.text()).toBe("");
		},
	);
});

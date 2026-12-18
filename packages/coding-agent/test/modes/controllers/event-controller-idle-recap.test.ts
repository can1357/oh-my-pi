import { describe, expect, it } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { transcriptText } from "../../helpers/transcript-text";
import { useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

describe("EventController idle recap presentation", () => {
	it.each([
		["Where\tthings\nstand;  next step", 1],
		["\n \t", 0],
	])("presents %p as %p normalized notice(s)", (recap, count) => {
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		controller.presentIdleRecap(recap);
		expect(ctx.shell.transcript.blocks()).toHaveLength(count);
		if (count) expect(transcriptText(ctx.shell, 200)).toContain("Where things stand; next step");
		controller.dispose();
	});
});

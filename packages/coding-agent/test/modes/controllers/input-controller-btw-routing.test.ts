import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BtwSpanMessage } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, submitDraft } from "../../helpers/tcodingagen16";

/** An editor wired for Enter, with the /btw side taking `takes` when main is streaming. */
function editorContext(target?: "steer" | "aside", takes = true, isStreaming = true) {
	const askBtwWhileWorking = vi.fn(async (_message: BtwSpanMessage) => takes);
	const t = createInputContext({
		ctx: {
			settings: target ? Settings.isolated({ steeringTarget: target }) : Settings.isolated(),
			askBtwWhileWorking,
		},
		session: { isStreaming },
	});
	new InputController(t.ctx).setupEditorSubmitHandler();
	const submit = (text: string) => submitDraft(t.editor, text);
	return { ...t, askBtwWhileWorking, submit };
}

describe("Enter steering", () => {
	it("by default (aside), hands a plain message to the side conversation as typed, and main gets nothing", async () => {
		const t = editorContext();
		await t.submit("also add new arrivals");
		expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
		expect(t.askBtwWhileWorking.mock.calls[0]![0]).toMatchObject({
			question: "also add new arrivals",
			draft: { text: "also add new arrivals" },
		});
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("steers as before with steer, for slash input, and when no side turn took the message", async () => {
		for (const [t, text] of [
			[editorContext("steer"), "also add new arrivals"],
			[editorContext("aside"), "/unknown thing"],
			[editorContext("aside", false), "also add new arrivals"],
		] as const) {
			await t.submit(text);
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
		}
	});

	it.each(["aside", "steer"] as const)("routes /steer only to main with steeringTarget %s", async target => {
		const t = editorContext(target);
		await t.submit("/steer   also add new arrivals");
		expect(t.session.steer).toHaveBeenCalledTimes(1);
		expect(t.session.steer).toHaveBeenCalledWith("also add new arrivals", undefined, {
			richText: ["also add new arrivals"],
		});
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("shows usage instead of sending a whitespace-only /steer during a turn", async () => {
		const t = editorContext();
		await t.submit("/steer   ");
		expect(t.fn.showStatus).toHaveBeenCalledWith("Usage: /steer <message>");
		expect(t.session.steer).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("keeps the idle /steer draft without sending it or starting a turn", async () => {
		const t = editorContext("aside", true, false);
		const draft = "/steer also add new arrivals";
		await t.submit(draft);
		expect(t.fn.showStatus).toHaveBeenCalledWith("No active turn to steer");
		expect(t.editor.text()).toBe(draft);
		expect(t.session.steer).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});
});

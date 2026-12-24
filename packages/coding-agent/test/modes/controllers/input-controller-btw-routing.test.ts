import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BtwSpanMessage } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, submitDraft } from "../../helpers/tcodingagen16";

/**
 * An editor wired for Enter while main streams, `ranMs` into its run (null: still being set up), with
 * `overrides` on `steeringTarget: aside` and the /btw side taking `takes`.
 */
function streaming(
	overrides: Parameters<typeof Settings.isolated>[0] = {},
	{ takes = true, ranMs = 60_000 }: { takes?: boolean; ranMs?: number | null } = {},
) {
	const askBtwWhileWorking = vi.fn(async (_message: BtwSpanMessage) => takes);
	const t = createInputContext({
		ctx: {
			settings: Settings.isolated({ steeringTarget: "aside", ...overrides }),
			askBtwWhileWorking,
		},
		session: { isStreaming: true, runStartedAt: ranMs === null ? undefined : Date.now() - ranMs },
	});
	new InputController(t.ctx).setupEditorSubmitHandler();
	const submit = (text: string) => submitDraft(t.editor, text);
	return { ...t, askBtwWhileWorking, submit };
}

describe("Enter while main works", () => {
	it("with aside, hands a plain message to the side conversation as typed, and main gets nothing", async () => {
		const t = streaming();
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
			[streaming({ steeringTarget: "steer" }), "also add new arrivals"],
			[streaming(), "/unknown thing"],
			[streaming({}, { takes: false }), "also add new arrivals"],
		] as const) {
			await t.submit(text);
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
		}
	});

	it.each(["aside", "steer"] as const)("routes /steer only to main with steeringTarget %s", async target => {
		const t = streaming({ steeringTarget: target });
		await t.submit("/steer   also add new arrivals");
		expect(t.session.steer).toHaveBeenCalledTimes(1);
		expect(t.session.steer).toHaveBeenCalledWith("also add new arrivals", undefined, {
			richText: ["also add new arrivals"],
		});
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("shows usage instead of sending a whitespace-only /steer during a turn", async () => {
		const t = streaming();
		await t.submit("/steer   ");
		expect(t.fn.showStatus).toHaveBeenCalledWith("Usage: /steer <message>");
		expect(t.session.steer).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("keeps the idle /steer draft without sending it or starting a turn", async () => {
		const t = streaming();
		t.session.isStreaming = false;
		const draft = "/steer also add new arrivals";
		await t.submit(draft);
		expect(t.fn.showStatus).toHaveBeenCalledWith("No active turn to steer");
		expect(t.editor.text()).toBe(draft);
		expect(t.session.steer).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("steers a follow-up sent before asides arm, without asking the side conversation", async () => {
		for (const t of [
			streaming({}, { ranMs: 15_000 }),
			streaming({}, { ranMs: null }),
			streaming({ "aside.armDelayMs": 120_000 }),
		]) {
			await t.submit("also add new arrivals");
			expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
			expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
		}
	});

	it("takes messages as asides once the configured delay passed, from the start with 0", async () => {
		for (const t of [
			streaming({}, { ranMs: 25_000 }),
			streaming({ "aside.armDelayMs": 5_000 }, { ranMs: 10_000 }),
			streaming({ "aside.armDelayMs": 0 }, { ranMs: null }),
		]) {
			await t.submit("also add new arrivals");
			expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
			expect(t.session.prompt).not.toHaveBeenCalled();
		}
	});
});

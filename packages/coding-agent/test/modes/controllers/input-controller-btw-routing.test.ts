import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BtwSpanMessage } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext } from "../../helpers/tcodingagen16";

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
		session: {
			isStreaming: true,
			hasInterruptibleInput: true,
			runStartedAt: ranMs === null ? undefined : Date.now() - ranMs,
		},
	});
	const controller = new InputController(t.ctx);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	const submit = async (text: string) => {
		t.editor.setText(text);
		t.press("enter");
		await controller.waitForSubmissionDispatches();
	};
	return { ...t, askBtwWhileWorking, controller, submit };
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

	it("F8 still steers after waiting for attachments, and the next Enter goes to the aside", async () => {
		const t = streaming();
		t.editor.setText("steer main directly");
		const release = t.editor.reserveAttachments();
		t.press("f8");
		expect(t.editor.text()).toBe("steer main directly");
		release();
		await t.controller.waitForSubmissionDispatches();

		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).toHaveBeenCalledWith(
			"steer main directly",
			expect.objectContaining({
				streamingBehavior: "steer",
			}),
		);
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();

		await t.submit("aside question");
		expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
	});

	it("F8 on an empty draft does not interrupt queued work", async () => {
		const t = streaming();
		t.press("f8");
		await t.controller.waitForSubmissionDispatches();
		expect(t.session.abort).not.toHaveBeenCalled();
	});

	it.each(["idle", "steer"] as const)("F8 leaves the draft alone in %s", async mode => {
		const t = streaming({ steeringTarget: mode === "steer" ? "steer" : "aside" });
		t.session.isStreaming = mode !== "idle";
		t.editor.setText("unsent draft");
		t.press("f8");
		await t.controller.waitForSubmissionDispatches();
		expect(t.editor.text()).toBe("unsent draft");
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

import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BtwAsideStage, BtwSpanMessage } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, submitDraft } from "../../helpers/tcodingagen16";

/**
 * An editor wired for Enter while main streams, with `overrides` on `steeringTarget: aside` and the /btw side
 * taking `takes`.
 */
function streaming(
	overrides: Parameters<typeof Settings.isolated>[0] = {},
	{ takes = true }: { takes?: boolean } = {},
) {
	const askBtwWhileWorking = vi.fn(async (_message: BtwSpanMessage) => takes);
	const t = createInputContext({
		ctx: {
			settings: Settings.isolated({ steeringTarget: "aside", ...overrides }),
			askBtwWhileWorking,
		},
		session: { isStreaming: true, hasInterruptibleInput: true },
	});
	const controller = new InputController(t.ctx);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	const submit = async (text: string) => {
		t.editor.setText(text);
		await submitDraft(t.editor, text);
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

	it("F8 steers main once attachments load, and the next Enter still goes to the aside", async () => {
		const t = streaming();
		t.editor.setText("steer main directly");
		const release = t.editor.reserveAttachments();
		t.press("f8");
		expect(t.editor.text()).toBe("steer main directly");
		release();
		await t.controller.waitForSubmissionDispatches();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt.mock.calls[0]![0]).toBe("steer main directly");
		expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();

		await t.submit("aside question");
		expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
	});

	it("F8 keeps the draft when the run ends while an attachment loads", async () => {
		const t = streaming();
		t.editor.setText("steer main directly");
		const release = t.editor.reserveAttachments();
		t.press("f8");
		t.session.isStreaming = false;
		release();
		await t.controller.waitForSubmissionDispatches();
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("steer main directly");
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

	it("steers once, without asking the side conversation, on a quick second Enter", async () => {
		const t = streaming();
		const first = t.submit("also add new arrivals");
		await t.submit("");
		await first;
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt.mock.calls[0]![0]).toBe("also add new arrivals");
		expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer" });
	});

	it("keeps the aside when the second Enter comes late", async () => {
		const t = streaming();
		await t.submit("also add new arrivals");
		await t.submit("");
		expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("keeps two messages sent in quick succession as two asides, in order", async () => {
		const t = streaming();
		await Promise.all([t.submit("first"), t.submit("second")]);
		expect(t.askBtwWhileWorking.mock.calls.map(([message]) => message.question)).toEqual(["first", "second"]);
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it("prompts main when the run ends while the message is held", async () => {
		const t = streaming();
		const sent = t.submit("also add new arrivals");
		t.session.isStreaming = false;
		await sent;
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
	});

	it("stages an optimistic aside immediately on Enter and cancels it without committing on double-Enter", async () => {
		const staged = Promise.withResolvers<void>();
		const cancel = vi.fn();
		const commit = vi.fn(async () => true);
		const stageBtwAside = vi.fn((_message: BtwSpanMessage): BtwAsideStage => {
			staged.resolve();
			return {
				runEnded: Promise.withResolvers<"finished" | "stopped">().promise,
				cancel,
				commit,
			};
		});
		const t = createInputContext({
			ctx: { settings: Settings.isolated({ steeringTarget: "aside" }), stageBtwAside },
			session: { isStreaming: true },
		});
		new InputController(t.ctx).setupEditorSubmitHandler();

		const first = submitDraft(t.editor, "also add new arrivals");
		await staged.promise;
		// Staged immediately before the double-Enter window elapses.
		expect(stageBtwAside).toHaveBeenCalledTimes(1);
		expect(commit).not.toHaveBeenCalled();

		await submitDraft(t.editor, "");
		await first;
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(commit).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt.mock.calls[0]![0]).toBe("also add new arrivals");
	});

	it("cancels a staged aside and restores the draft when the run stops during the double-Enter window", async () => {
		const runEnded = Promise.withResolvers<"finished" | "stopped">();
		const cancel = vi.fn();
		const commit = vi.fn(async () => true);
		const stageBtwAside = vi.fn((_message: BtwSpanMessage): BtwAsideStage => ({
			runEnded: runEnded.promise,
			cancel,
			commit,
		}));
		const t = createInputContext({
			ctx: { settings: Settings.isolated({ steeringTarget: "aside" }), stageBtwAside },
			session: { isStreaming: true },
		});
		new InputController(t.ctx).setupEditorSubmitHandler();

		const first = submitDraft(t.editor, "also add new arrivals");
		await Promise.resolve();
		runEnded.resolve("stopped");
		await first;
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(commit).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("also add new arrivals");
	});

	it("wakes immediately and prompts main when the run finishes during the double-Enter window", async () => {
		const staged = Promise.withResolvers<void>();
		const runEnded = Promise.withResolvers<"finished" | "stopped">();
		const cancel = vi.fn();
		const commit = vi.fn(async () => true);
		const stageBtwAside = vi.fn((_message: BtwSpanMessage): BtwAsideStage => {
			staged.resolve();
			return {
				runEnded: runEnded.promise,
				cancel,
				commit,
			};
		});
		const t = createInputContext({
			ctx: { settings: Settings.isolated({ steeringTarget: "aside" }), stageBtwAside },
			session: { isStreaming: true },
		});
		new InputController(t.ctx).setupEditorSubmitHandler();

		const start = Date.now();
		const first = submitDraft(t.editor, "also add new arrivals");
		await staged.promise;
		t.session.isStreaming = false;
		runEnded.resolve("finished");
		await first;
		expect(Date.now() - start).toBeLessThan(250);
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(commit).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
	});
});

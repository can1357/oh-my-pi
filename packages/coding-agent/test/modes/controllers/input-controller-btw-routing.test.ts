import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BtwSpanMessage } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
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
		session: { isStreaming: true },
	});
	new InputController(t.ctx).setupEditorSubmitHandler();
	const submit = async (text: string) => {
		t.editor.setText(text);
		await submitDraft(t.editor, text);
	};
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

	describe("app.message.aside", () => {
		/** Main streaming with Alt+Enter bound to the aside key; `press` settles once the message is routed. */
		const bound = (...args: Parameters<typeof streaming>) => {
			const t = streaming(...args);
			t.setKeys({ "app.message.aside": "alt+enter" });
			const controller = new InputController(t.ctx);
			controller.setupKeyHandlers();
			controller.setupEditorSubmitHandler();
			const handled = vi.spyOn(controller, "handleAside");
			return {
				...t,
				send: async (text: string) => {
					t.editor.setText(text);
					t.press("alt+enter");
					await handled.mock.results.at(-1)!.value;
				},
			};
		};

		it("asks the side conversation at once with steeringTarget: steer, and Enter still steers", async () => {
			const t = bound({ steeringTarget: "steer" });
			await t.send("why this approach?");
			expect(t.askBtwWhileWorking.mock.calls.map(([message]) => message.question)).toEqual(["why this approach?"]);
			expect(t.editor.text()).toBe("");
			expect(t.session.prompt).not.toHaveBeenCalled();

			await t.submit("use the other parser");
			expect(t.askBtwWhileWorking).toHaveBeenCalledTimes(1);
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
		});

		it("asks a /btw question when idle, while an approval waits, and when no side turn took it", async () => {
			const idle = bound();
			idle.session.isStreaming = false;
			const approval = bound();
			approval.ctx.approvalOwnsComposer = true;
			for (const t of [idle, approval, bound({}, { takes: false })]) {
				await t.send("what does this do?");
				expect(t.ctx.handleBtwCommand).toHaveBeenCalledWith("what does this do?", undefined);
				expect(t.session.prompt).not.toHaveBeenCalled();
			}
			expect(approval.askBtwWhileWorking).not.toHaveBeenCalled();
		});

		it("gives the draft back when nothing took it", async () => {
			const t = bound({}, { takes: false });
			t.ctx.handleBtwCommand = async () => false;
			await t.send("what does this do?");
			expect(t.editor.text()).toBe("what does this do?");
			expect(t.session.prompt).not.toHaveBeenCalled();
		});

		it("does not interrupt queued work on an empty draft", async () => {
			const t = bound();
			Object.assign(t.session, { hasInterruptibleInput: true });
			await t.send("");
			expect(t.session.abort).not.toHaveBeenCalled();
			expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		});
	});

	it("prompts main when the run ends while the message is held", async () => {
		const t = streaming();
		const sent = t.submit("also add new arrivals");
		t.session.isStreaming = false;
		await sent;
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
	});
});

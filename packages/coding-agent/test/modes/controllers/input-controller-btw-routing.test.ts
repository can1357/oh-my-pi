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

	it.each(["aside", "steer"] as const)("steers main with only the /steer message under %s", async target => {
		const t = streaming({ steeringTarget: target });
		await t.submit("/steer   also add new arrivals");
		expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.session.prompt.mock.calls[0]![0]).toBe("also add new arrivals");
		expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({
			streamingBehavior: "steer",
			richText: ["also add new arrivals"],
		});
	});

	it("sends a recording with /steer, and gives it back when no turn is active", async () => {
		for (const isStreaming of [true, false]) {
			const t = streaming();
			t.session.isStreaming = isStreaming;
			const audio = { type: "audio" as const, data: "UklGRg==", mimeType: "audio/wav" };
			t.editor.insertRichText(["/steer listen to ", { type: "audio", n: 1 }], undefined, undefined, [audio]);
			const text = t.editor.text();
			const draft = t.editor.richText();
			t.editor.setText("");
			await t.editor.onSubmit?.(text, draft);
			if (isStreaming) {
				expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ streamingBehavior: "steer", audios: [audio] });
				expect(t.editor.pendingAudios).toEqual([]);
			} else {
				expect(t.session.prompt).not.toHaveBeenCalled();
				expect(t.fn.showStatus).toHaveBeenCalledWith("No active turn to steer");
				expect(t.editor.richText()).toEqual(draft);
				expect(t.editor.pendingAudios).toEqual([audio]);
			}
		}
	});

	it("queues the /steer message for after a blocking compaction, with or without a stream", async () => {
		for (const isStreaming of [true, false]) {
			const t = streaming();
			const queueCompactionMessage = vi.fn();
			Object.assign(t.session, { isStreaming, isCompacting: true });
			Object.assign(t.ctx, { queueCompactionMessage });
			await t.submit("/steer also add new arrivals");
			expect(queueCompactionMessage).toHaveBeenCalledWith("also add new arrivals", "steer", undefined, {
				richText: ["also add new arrivals"],
			});
			expect(t.session.prompt).not.toHaveBeenCalled();
		}
	});

	it("shows usage instead of sending a whitespace-only /steer", async () => {
		const t = streaming();
		await t.submit("/steer   ");
		expect(t.fn.showStatus).toHaveBeenCalledWith("Usage: /steer <message>");
		expect(t.session.prompt).not.toHaveBeenCalled();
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

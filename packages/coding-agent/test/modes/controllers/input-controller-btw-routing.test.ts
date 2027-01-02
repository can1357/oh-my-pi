import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BtwAsideStage, BtwSpanMessage } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SecretObfuscator } from "../../../src/secrets/obfuscator";
import { createInputContext, submitDraft } from "../../helpers/tcodingagen16";

/**
 * An editor wired for Enter while main streams, with `overrides` on `steeringTarget: aside` and the /btw side
 * taking `takes`.
 */
function streaming(
	overrides: Parameters<typeof Settings.isolated>[0] = {},
	{ takes = true, obfuscator }: { takes?: boolean; obfuscator?: SecretObfuscator } = {},
) {
	const askBtwWhileWorking = vi.fn(async (_message: BtwSpanMessage) => takes);
	const t = createInputContext({
		ctx: {
			settings: Settings.isolated({ steeringTarget: "aside", ...overrides }),
			askBtwWhileWorking,
		},
		session: { isStreaming: true, obfuscator },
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

	it("with aside, keeps math and masks secrets in the side question", async () => {
		const secrets = new SecretObfuscator([], "K".repeat(43));
		const token = secrets.registerNamedSecret("staging", "invented-value-57");
		const t = streaming({}, { obfuscator: secrets });
		await t.submit("In $$2026$$ use invented-value-57");
		expect(t.askBtwWhileWorking.mock.calls[0]![0]).toMatchObject({ question: `In $$2026$$ use ${token}` });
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

	describe("with a subagent on screen", () => {
		/** Enter goes to a focused `Worker`, whose own `isStreaming` decides. */
		function focused(isStreaming: boolean, overrides: Parameters<typeof streaming>[0] = {}) {
			const t = streaming(overrides);
			const prompt = vi.fn(async (_text: string, _options?: object) => true);
			const worker = { isStreaming, isCompacting: false, prompt, sessionManager: { getSessionId: () => "worker" } };
			Object.defineProperty(t.ctx, "viewSession", { value: worker, configurable: true });
			Object.defineProperty(t.ctx, "focusedAgentId", { value: "Worker", configurable: true });
			Object.assign(t.ctx, { withLocalSubmission: async (_text: string, run: () => Promise<unknown>) => run() });
			return { ...t, prompt };
		}

		it("hands a plain message to the side conversation", async () => {
			const t = focused(true);
			await t.submit("check the footer");
			expect(t.askBtwWhileWorking.mock.calls.map(([message]) => message.question)).toEqual(["check the footer"]);
			expect(t.prompt).not.toHaveBeenCalled();
			expect(t.session.prompt).not.toHaveBeenCalled();
		});

		it("steers main with a message sent there when a subagent takes the screen before it is offered", async () => {
			const t = streaming();
			const sent = t.submit("for main");
			Object.defineProperty(t.ctx, "viewSession", { value: { isStreaming: true }, configurable: true });
			await sent;
			expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]![0]).toBe("for main");
		});

		it("steers the subagent on a quick second Enter, with steer, and when it is idle", async () => {
			const quick = focused(true);
			const first = quick.submit("check the footer");
			await quick.submit("");
			await first;
			const steer = focused(true, { steeringTarget: "steer" });
			await steer.submit("check the footer");
			const idle = focused(false);
			await idle.submit("check the footer");
			for (const t of [quick, steer, idle]) {
				expect(t.askBtwWhileWorking).not.toHaveBeenCalled();
				expect(t.prompt).toHaveBeenCalledTimes(1);
				expect(t.prompt.mock.calls[0]).toMatchObject(["check the footer", { streamingBehavior: "steer" }]);
				expect(t.session.prompt).not.toHaveBeenCalled();
			}
		});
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

	it("leaves a staged aside to its card, and the editor alone, when the run stops during the double-Enter window", async () => {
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
		expect(cancel).not.toHaveBeenCalled();
		expect(commit).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("");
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

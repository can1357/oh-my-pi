/**
 * Contract: in an SDK session, the dialogs a turn opens for the user's answer (`ask` through the tool UI context, a
 * tool approval through the extension runner's) end the computer turn's display hold while they wait, and the turn
 * holds again after the answer.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { trackUserWaits } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/user-wait";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { computerTurnInFlight, registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { initTheme } from "../src/ui/theme/service";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const GO_ON_FORM =
	'<form><p>Go on?</p><label><input type="radio" name="go" value="yes"> Yes</label><label><input type="radio" name="go" value="no"> No</label></form>';
const call = (name: string, args: Record<string, unknown>): MockResponse => ({
	content: [{ type: "toolCall", name, arguments: args }],
	stopReason: "toolUse",
});

describe("SDK session dialogs and the computer display hold", () => {
	initTheme();
	const kit = new LeanSessionKit("pi-computer-user-wait-", { keys: ["openai"] });
	let unregister: (() => void) | undefined;
	afterEach(async () => {
		unregister?.();
		await kit.disposeSessions();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	it.each([
		{ lane: "`ask` waits", settings: {}, step: call("ask", { html: GO_ON_FORM }), answer: "Yes", held: false },
		{
			lane: "a tool approval waits",
			settings: { "tools.approvalMode": "always-ask" },
			step: call("bash", { command: "echo hi" }),
			answer: "Deny",
			held: false,
		},
		// The turn goes on unattended past an `ask.timeout` deadline, so it keeps the hold.
		{
			lane: "a timed `ask` waits",
			settings: { "ask.timeout": 30 },
			step: call("ask", { html: GO_ON_FORM }),
			answer: "Yes",
			held: true,
		},
	])("ends the hold only while $lane for the user (held: $held)", async ({ settings, step, answer, held }) => {
		/** Turns whose end, or wait for the user, released the display on the session's computer controller. */
		const releases: number[] = [];
		const dialog = Promise.withResolvers<{
			turn: number | undefined;
			releases: number;
			answer(label: string): void;
		}>();
		let owner = "";
		const ui = {
			select: () => {
				const answered = Promise.withResolvers<string | undefined>();
				dialog.resolve({ turn: computerTurnInFlight(owner), releases: releases.length, answer: answered.resolve });
				return answered.promise;
			},
			notify: () => {},
		} as unknown as ExtensionUIContext;
		const created = await kit.create({
			settings: Settings.isolated({ ...settings }),
			hasUI: true,
			toolNames: ["ask", "bash"],
		});
		const session = created.session;
		created.setToolUIContext(ui, true);
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {}, uiContext: ui });
		session.agent.streamFn = createMockModel({ responses: [step, { content: ["done"] }] }).stream;
		owner = session.getEvalKernelOwnerId();
		unregister = registerComputerController(owner, {
			run: async () => {
				throw new Error("not used");
			},
			capabilities: async () => undefined,
			releaseDisplay: turn => releases.push(turn),
			reset: async () => {},
			close: async () => {},
		});

		const running = session.prompt("go");
		const open = await dialog.promise;
		expect(open).toMatchObject(held ? { turn: 1, releases: 0 } : { turn: undefined, releases: 1 });
		open.answer(answer);
		await running;
		// Without the hold, the answer began turn 2, which ended with the prompt.
		expect(releases).toEqual(held ? [1] : [1, 2]);
	});
});

describe("trackUserWaits", () => {
	it("re-reads an optional dialog getter on every access", async () => {
		// Like the RPC UI context's `askDialog`, which `set_ask_dialog` turns off: once off, the ask must fall back to
		// `select`, not keep the wrapper of the dialog it read while on.
		const tracked: string[] = [];
		const rpcLike = {
			enabled: true,
			get askDialog(): ExtensionUIContext["askDialog"] {
				return this.enabled ? async () => undefined : undefined;
			},
		};
		const ui = trackUserWaits(rpcLike as unknown as ExtensionUIContext, dialog => {
			tracked.push("ask");
			return dialog();
		});
		await ui.askDialog?.([]);
		expect(tracked).toEqual(["ask"]);
		rpcLike.enabled = false;
		expect(ui.askDialog).toBeUndefined();
		rpcLike.enabled = true;
		expect(ui.askDialog).toBeFunction();
	});

	it("calls a dialog the context replaced after the first access", async () => {
		const calls: string[] = [];
		const replaceable = { select: async () => calls.push("first") };
		const ui = trackUserWaits(replaceable as unknown as ExtensionUIContext, dialog => dialog());
		await ui.select("a", []);
		replaceable.select = async () => calls.push("second");
		await ui.select("b", []);
		expect(calls).toEqual(["first", "second"]);
	});

	it("bypasses trackUserWaits when nonBlocking is true", async () => {
		const tracked: string[] = [];
		const surface = { formDialog: async () => ({ data: { a: "1" } }) };
		const ui = trackUserWaits(surface as unknown as ExtensionUIContext, dialog => {
			tracked.push("tracked");
			return dialog();
		});
		await ui.formDialog?.("<form></form>", { nonBlocking: true });
		expect(tracked).toEqual([]);
		await ui.formDialog?.("<form></form>", {});
		expect(tracked).toEqual(["tracked"]);
	});
});

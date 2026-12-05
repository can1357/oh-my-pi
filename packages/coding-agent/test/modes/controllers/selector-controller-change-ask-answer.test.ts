/**
 * Change answer on an `ask` card reopens that call's form and branches the new answer beside the
 * old one, as `/tree` does (#5895), resuming the agent only after the transcript rebuild (#6483).
 * It asks /tree's branch summary question first. Nothing moves while the agent works, without a
 * form to reopen, or without a new answer.
 */
import { describe, expect, it, vi } from "bun:test";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { cfgBranchSummaryEnabled } from "../../../src/session/context-settings";
import { AskTool } from "../../../src/tools/ask";
import { ToolAbortError } from "../../../src/tools/tool-errors";
import { useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

const HTML = '<form><label><input type="radio" name="target" value="staging"> staging</label></form>';
const NEW_ANSWER = { content: [{ type: "text", text: "User answers: prod" }], details: { answers: [] } };

function entry(id: string, parentId: string | null, message: object): SessionEntry {
	return { type: "message", id, parentId, timestamp: "", message } as unknown as SessionEntry;
}

/** A branch where entry `answer-1` answered call `call-1`. */
const BRANCH = [
	entry("answer-1", "ask-1", {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "ask",
		content: [{ type: "text", text: "User answers: staging" }],
		isError: false,
		timestamp: 0,
	}),
];

function controller(options: { busy?: boolean; html?: string | null; summaryChoice?: string } = {}) {
	const order: string[] = [];
	const navigateTree = vi.fn(async () => ({ cancelled: false, askReanswerCommitted: true }) as never);
	const ctx = {
		settings: {},
		sessionManager: {
			getBranch: () => BRANCH,
			getLeafId: () => "answer-1",
			getCwd: () => "/",
			getSessionFile: () => undefined,
		},
		session: {
			isBusyForSnapshot: options.busy === true,
			navigateTree,
			askReanswerHtml: (id: string) =>
				id === "answer-1" && options.html !== null ? (options.html ?? HTML) : undefined,
			buildAskReanswerContext: () => ({}),
			getPlanModeState: () => undefined,
			resumeAfterAskReanswer: vi.fn(() => order.push("resume")),
		},
		getToolUIContext: () => ({}),
		showHookSelector: vi.fn(async () => options.summaryChoice),
		composer: { text: () => "", addKeyHandler: () => () => {} },
		keybindings: { matches: () => false },
		showWorking: vi.fn(),
		clearWorking: vi.fn(),
		maintenanceInterruptKey: () => "esc",
		renderInitialMessages: async () => order.push("render"),
		reloadTodos: async () => {},
		showStatus: vi.fn(),
		showError: vi.fn(),
	} as unknown as InteractiveModeContext;
	return { change: new SelectorController(ctx), ctx, navigateTree, order };
}

describe("SelectorController.changeAskAnswer", () => {
	it("reopens the card's form, branches the new answer, and resumes the agent after the rebuild", async () => {
		const execute = vi.spyOn(AskTool.prototype, "execute").mockResolvedValue(NEW_ANSWER as never);
		const { change, ctx, navigateTree, order } = controller();
		await change.changeAskAnswer("call-1");
		expect(execute).toHaveBeenCalledWith("tree-reanswer", { html: HTML }, undefined, undefined, {});
		expect(navigateTree).toHaveBeenCalledTimes(1);
		expect(navigateTree).toHaveBeenCalledWith("answer-1", {
			summarize: false,
			allowAskReopen: true,
			reanswerAskResult: NEW_ANSWER,
			requireIdle: true,
		});
		expect(order).toEqual(["render", "resume"]);
		expect(ctx.showStatus).toHaveBeenCalledWith("Answer changed");
	});

	it("opens no form while the agent works", async () => {
		const execute = vi.spyOn(AskTool.prototype, "execute");
		const { change, ctx, navigateTree } = controller({ busy: true });
		await change.changeAskAnswer("call-1");
		expect(execute).not.toHaveBeenCalled();
		expect(navigateTree).not.toHaveBeenCalled();
		expect(ctx.showStatus).toHaveBeenCalledWith("Stop the turn to change this answer");
	});

	it("moves nothing when the call's form cannot be recovered", async () => {
		const execute = vi.spyOn(AskTool.prototype, "execute");
		const { change, ctx, navigateTree } = controller({ html: null });
		await change.changeAskAnswer("call-1");
		expect(execute).not.toHaveBeenCalled();
		expect(navigateTree).not.toHaveBeenCalled();
		expect(ctx.showStatus).toHaveBeenCalledWith("This form can no longer be reopened");
	});

	it("moves nothing when the form is cancelled", async () => {
		vi.spyOn(AskTool.prototype, "execute").mockRejectedValue(
			new ToolAbortError("Ask tool was cancelled by the user"),
		);
		const { change, ctx, navigateTree } = controller();
		await change.changeAskAnswer("call-1");
		expect(navigateTree).not.toHaveBeenCalled();
		expect(ctx.showStatus).toHaveBeenCalledWith("Re-answer cancelled");
	});

	it("opens one form for a second click while the first is open", async () => {
		const pending = Promise.withResolvers<never>();
		const execute = vi.spyOn(AskTool.prototype, "execute").mockReturnValue(pending.promise);
		const { change, navigateTree } = controller();
		const first = change.changeAskAnswer("call-1");
		await change.changeAskAnswer("call-1");
		expect(execute).toHaveBeenCalledTimes(1);
		pending.resolve(NEW_ANSWER as never);
		await first;
		expect(navigateTree).toHaveBeenCalledTimes(1);
	});

	it("asks /tree's branch summary question first and summarizes the branch it leaves", async () => {
		vi.spyOn(cfgBranchSummaryEnabled, "get").mockReturnValue(true);
		vi.spyOn(AskTool.prototype, "execute").mockResolvedValue(NEW_ANSWER as never);
		const { change, ctx, navigateTree } = controller({ summaryChoice: "Summarize" });
		await change.changeAskAnswer("call-1");
		expect(ctx.showHookSelector).toHaveBeenCalledWith("Summarize branch?", expect.anything());
		expect(navigateTree).toHaveBeenCalledWith("answer-1", expect.objectContaining({ summarize: true }));
	});

	it("opens no form when the summary question is escaped", async () => {
		vi.spyOn(cfgBranchSummaryEnabled, "get").mockReturnValue(true);
		const execute = vi.spyOn(AskTool.prototype, "execute");
		const { change, navigateTree } = controller({ summaryChoice: undefined });
		await change.changeAskAnswer("call-1");
		expect(execute).not.toHaveBeenCalled();
		expect(navigateTree).not.toHaveBeenCalled();
	});
});

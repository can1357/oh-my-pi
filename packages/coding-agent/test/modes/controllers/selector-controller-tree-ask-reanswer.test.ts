/**
 * `/tree` must let the active leaf's `ask` toolResult fall through to the re-answer flow
 * (#5895) instead of the "already at this point" no-op, and resume a committed re-answer
 * only after the transcript rebuild (#6483).
 */
import { describe, expect, it, vi } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import type { AskToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/ask";
import { createRoot } from "@oh-my-pi/pi-tui";
import * as treeSelectorModule from "../../../src/ui/overlays/pickers/tree-selector";
import { useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

const ASK_RESULT = {
	role: "toolResult",
	toolCallId: "call-1",
	toolName: "ask",
	content: [{ type: "text", text: 'User answers:\n{\n  "deploy_target": "staging"\n}' }],
	details: { answers: [{ name: "deploy_target", question: "Which deploy target?", answer: "staging" }] },
	isError: false,
	timestamp: 0,
};
const ASSISTANT_MESSAGE = { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 0 };

/**
 * Opens `/tree` on a session whose leaf carries `message` beside an assistant entry `other`, then picks `entryId`. The
 * navigations answer `navigateTreeResults` in turn; with `reanswer`, the reopened `ask` form is answered with it.
 */
async function pick(
	message: object,
	entryId: string,
	navigateTreeResults: object[],
	reanswer?: AgentToolResult<AskToolDetails>,
) {
	const leaf = { type: "message", id: "leaf", parentId: null, timestamp: "", message } as unknown as SessionEntry;
	const other = {
		type: "message",
		id: "other",
		parentId: null,
		timestamp: "",
		message: ASSISTANT_MESSAGE,
	} as unknown as SessionEntry;
	let rewinding = false;
	const navigationsInsideRewind: boolean[] = [];
	const navigateTree = vi.fn(async () => {
		navigationsInsideRewind.push(rewinding);
		return navigateTreeResults.shift() as never;
	});
	const withRewind = vi.fn(async (_abort: boolean, move: () => Promise<unknown>) => {
		rewinding = true;
		try {
			return await move();
		} finally {
			rewinding = false;
		}
	});
	if (reanswer) vi.spyOn(AskTool.prototype, "execute").mockResolvedValue(reanswer);
	let picker: treeSelectorModule.TreeSelectorProps | undefined;
	vi.spyOn(treeSelectorModule, "TreeSelector").mockImplementation(props => {
		picker = props;
		return [];
	});
	const order: string[] = [];
	const ctx = {
		composer: { text: () => "", richText: () => [], pendingImages: [], pendingImageLinks: [], setText: vi.fn() },
		showEditorAreaDialog: vi.fn((factory: () => unknown) => {
			createRoot(factory);
			return { node: {}, closed: false, close: vi.fn() };
		}),
		sessionManager: {
			getTree: () => [
				{ entry: leaf, children: [] },
				{ entry: other, children: [] },
			],
			getLeafId: () => leaf.id,
			getEntry: (id: string) => [leaf, other].find(entry => entry.id === id),
			getBranch: () => [leaf],
			getSessionName: () => undefined,
			getCwd: () => "/",
			getSessionFile: () => undefined,
		},
		session: {
			navigateTree,
			withRewind,
			isBusyForSnapshot: false,
			resumeAfterAskReanswer: vi.fn(() => order.push("resume")),
			buildAskReanswerContext: () => ({}),
		},
		statusLine: { refresh: () => {} },
		shell: { size: () => ({ columns: 80, rows: 24 }), focused: () => null },
		renderInitialMessages: () => order.push("render"),
		reloadTodos: async () => order.push("reloadTodos"),
		showStatus: vi.fn(),
		showError: vi.fn(),
		// Without an answer, no tool UI: `#reanswerAsk` bails with "Ask tool UI is not ready"; reaching it is the point.
		getToolUIContext: () => (reanswer ? {} : undefined),
	} as unknown as InteractiveModeContext;
	await new SelectorController(ctx).showTreeSelector();
	await (picker!.onSelect(entryId, { summarize: false }) as unknown as Promise<void>);
	return { ctx, navigateTree, withRewind, navigationsInsideRewind, order };
}

describe("SelectorController.showTreeSelector re-answering the active ask leaf", () => {
	it("keeps the plain no-op for a non-ask current leaf", async () => {
		const { ctx, navigateTree } = await pick(ASSISTANT_MESSAGE, "leaf", [{ cancelled: false }]);
		expect(ctx.showStatus).toHaveBeenCalledWith("Already at this point");
		expect(navigateTree).not.toHaveBeenCalled();
	});

	it("falls through to navigateTree with allowAskReopen when the active leaf is an ask toolResult", async () => {
		const html =
			'<form><label><input type="radio" name="deploy_target" value="staging" checked> staging</label></form>';
		const { ctx, navigateTree } = await pick(ASK_RESULT, "leaf", [{ reopenAsk: { toolCallId: "call-1", html } }]);
		expect(ctx.showStatus).not.toHaveBeenCalledWith("Already at this point");
		expect(navigateTree).toHaveBeenCalledWith("leaf", expect.objectContaining({ allowAskReopen: true }));
		expect(ctx.showError).toHaveBeenCalledWith("Ask tool UI is not ready");
	});

	it("resumes the agent after rebuilding the transcript only for a committed re-answer", async () => {
		const committed = await pick(ASSISTANT_MESSAGE, "other", [{ cancelled: false, askReanswerCommitted: true }]);
		expect(committed.order.filter(step => step !== "reloadTodos")).toEqual(["render", "resume"]);

		const plain = await pick(ASSISTANT_MESSAGE, "other", [{ cancelled: false }]);
		expect(plain.order).not.toContain("resume");
	});

	// Failure mode: the re-answer's form waits between the rewind's abort and its move with queue drains running, so a
	// background delivery the abort left waiting is recorded on the branch the move then leaves.
	it("opens the re-answer form and makes the second navigation inside the session's rewind", async () => {
		const html =
			'<form><label><input type="radio" name="deploy_target" value="staging" checked> staging</label></form>';
		const answer = {
			content: [{ type: "text" as const, text: "User answers: production" }],
			details: { answers: [] },
		};
		const picked = await pick(
			ASK_RESULT,
			"leaf",
			[{ reopenAsk: { toolCallId: "call-1", html } }, { cancelled: false, askReanswerCommitted: true }],
			answer as AgentToolResult<AskToolDetails>,
		);

		expect(picked.withRewind).toHaveBeenCalledTimes(1);
		expect(picked.navigateTree).toHaveBeenLastCalledWith(
			"leaf",
			expect.objectContaining({ reanswerAskResult: answer }),
		);
		expect(picked.navigationsInsideRewind).toEqual([true, true]);
		expect(picked.order.filter(step => step !== "reloadTodos")).toEqual(["render", "resume"]);
	});
});

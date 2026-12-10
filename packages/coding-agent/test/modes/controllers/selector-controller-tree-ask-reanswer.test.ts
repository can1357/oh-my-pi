/**
 * `/tree` must let the active leaf's `ask` toolResult fall through to the re-answer flow
 * (#5895) instead of the "already at this point" no-op, and resume a committed re-answer
 * only after the transcript rebuild (#6483).
 */
import { describe, expect, it, vi } from "bun:test";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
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

/** Opens `/tree` on a session whose leaf carries `message` beside an assistant entry `other`, then picks `entryId`. */
async function pick(message: object, entryId: string, navigateTreeResult: object) {
	const leaf = { type: "message", id: "leaf", parentId: null, timestamp: "", message } as unknown as SessionEntry;
	const other = {
		type: "message",
		id: "other",
		parentId: null,
		timestamp: "",
		message: ASSISTANT_MESSAGE,
	} as unknown as SessionEntry;
	const navigateTree = vi.fn(async () => navigateTreeResult as never);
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
		},
		session: {
			navigateTree,
			isBusyForSnapshot: false,
			resumeAfterAskReanswer: vi.fn(() => order.push("resume")),
		},
		statusLine: { refresh: () => {} },
		shell: { size: () => ({ columns: 80, rows: 24 }) },
		renderInitialMessages: () => order.push("render"),
		reloadTodos: async () => order.push("reloadTodos"),
		showStatus: vi.fn(),
		showError: vi.fn(),
		// No tool UI: `#reanswerAsk` bails with "Ask tool UI is not ready"; reaching it is the point.
		getToolUIContext: () => undefined,
	} as unknown as InteractiveModeContext;
	await new SelectorController(ctx).showTreeSelector();
	await (picker!.onSelect(entryId, { summarize: false }) as unknown as Promise<void>);
	return { ctx, navigateTree, order };
}

describe("SelectorController.showTreeSelector re-answering the active ask leaf", () => {
	it("keeps the plain no-op for a non-ask current leaf", async () => {
		const { ctx, navigateTree } = await pick(ASSISTANT_MESSAGE, "leaf", { cancelled: false });
		expect(ctx.showStatus).toHaveBeenCalledWith("Already at this point");
		expect(navigateTree).not.toHaveBeenCalled();
	});

	it("falls through to navigateTree with allowAskReopen when the active leaf is an ask toolResult", async () => {
		const html =
			'<form><label><input type="radio" name="deploy_target" value="staging" checked> staging</label></form>';
		const { ctx, navigateTree } = await pick(ASK_RESULT, "leaf", { reopenAsk: { toolCallId: "call-1", html } });
		expect(ctx.showStatus).not.toHaveBeenCalledWith("Already at this point");
		expect(navigateTree).toHaveBeenCalledWith("leaf", expect.objectContaining({ allowAskReopen: true }));
		expect(ctx.showError).toHaveBeenCalledWith("Ask tool UI is not ready");
		expect(ctx.showStatus).toHaveBeenCalledWith("Re-answer cancelled");
	});

	it("resumes the agent after rebuilding the transcript only for a committed re-answer", async () => {
		const committed = await pick(ASSISTANT_MESSAGE, "other", { cancelled: false, askReanswerCommitted: true });
		expect(committed.ctx.showStatus).toHaveBeenCalledWith("Navigated to selected point");
		expect(committed.order.filter(step => step !== "reloadTodos")).toEqual(["render", "resume"]);

		const plain = await pick(ASSISTANT_MESSAGE, "other", { cancelled: false });
		expect(plain.order).not.toContain("resume");
	});
});

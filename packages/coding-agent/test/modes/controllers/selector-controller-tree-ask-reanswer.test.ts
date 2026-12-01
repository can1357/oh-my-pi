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
const USER_MESSAGE = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 };

/** Opens `/tree` on a one-entry session whose leaf carries `message`, then picks `entryId`. */
async function pick(message: object, entryId: string, navigateTreeResult: object) {
	const leaf = { type: "message", id: "leaf", parentId: null, timestamp: "", message } as unknown as SessionEntry;
	const navigateTree = vi.fn(async () => navigateTreeResult as never);
	let picker: treeSelectorModule.TreeSelectorProps | undefined;
	vi.spyOn(treeSelectorModule, "TreeSelector").mockImplementation(props => {
		picker = props;
		return [];
	});
	const order: string[] = [];
	const ctx = {
		composer: { text: () => "", setDraft: vi.fn() },
		showEditorAreaDialog: vi.fn((factory: () => unknown) => {
			createRoot(factory);
			return { node: {}, closed: false, close: vi.fn() };
		}),
		sessionManager: {
			getTree: () => [{ entry: leaf, children: [] }],
			getLeafId: () => leaf.id,
			getEntry: (id: string) => (id === leaf.id ? leaf : undefined),
			getSessionName: () => undefined,
		},
		session: { navigateTree, resumeAfterAskReanswer: vi.fn(() => order.push("resume")) },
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
	it("keeps the plain no-op for a non-ask tool result at the current leaf", async () => {
		const { ctx, navigateTree } = await pick({ ...ASK_RESULT, toolName: "read" }, "leaf", { cancelled: false });
		expect(ctx.showStatus).toHaveBeenCalledWith("Already at this point");
		expect(navigateTree).not.toHaveBeenCalled();
	});

	it("restores an image-only draft when the selected request is the current leaf", async () => {
		const image = { type: "image", mimeType: "image/png", data: "YQ==" };
		const { ctx } = await pick({ ...USER_MESSAGE, content: [image] }, "leaf", {
			cancelled: false,
			editorText: "",
			editorImages: [image],
		});
		expect(ctx.composer.setDraft).toHaveBeenCalledWith("", [image]);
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
		const committed = await pick(USER_MESSAGE, "other", { cancelled: false, askReanswerCommitted: true });
		expect(committed.ctx.showStatus).toHaveBeenCalledWith("Navigated to selected point");
		expect(committed.order.filter(step => step !== "reloadTodos")).toEqual(["render", "resume"]);

		const plain = await pick(USER_MESSAGE, "other", { cancelled: false });
		expect(plain.order).not.toContain("resume");
	});
});

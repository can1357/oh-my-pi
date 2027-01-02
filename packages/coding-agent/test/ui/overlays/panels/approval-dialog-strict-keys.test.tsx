/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `tools.approvalKeys: strict`: Enter and the arrows never answer an approval
 * prompt, and Enter never sends (and so denies with) a composer draft.
 */
import { describe, expect, it } from "bun:test";
import { createRoot, type KeyEvent, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import {
	type ApprovalChoice,
	ApprovalDialog,
	type ApprovalDialogOptions,
} from "../../../../src/ui/overlays/panels/approval-dialog";
import { keyFromRaw } from "../harness";

const ENTER = "\r";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const CTRL_Q = "\x11";

function mount(options: ApprovalDialogOptions) {
	const answers: (ApprovalChoice | "deny")[] = [];
	let root!: UiNode;
	let dispose!: () => void;
	createRoot(d => {
		dispose = d;
		root = resolveChildren(() => (
			<ApprovalDialog
				prompt={"Allow tool: bash\nCommand: ls"}
				options={options}
				onApprove={choice => void answers.push(choice)}
				onDeny={() => void answers.push("deny")}
			/>
		))()[0]!;
	});
	return { answers, press: (raw: string) => bubbleKey([root], keyFromRaw(raw)), dispose };
}

describe("approval Ctrl+O routing", () => {
	it("toggles its details but bubbles to the transcript toggle while focused", () => {
		let now = 1_700_000_000_000;
		const dialog = mount({
			now: () => now,
			fullPrompt: [
				"Allow tool: edit",
				...Array.from({ length: 20 }, (_, i) => `full ${i}`),
			].join("\n"),
		});
		try {
			// With prompt details available the dialog used to consume Ctrl+O, so the
			// global `app.tools.expand` handler never expanded the pending edit card's
			// streamed preview while the approval was focused (#22246).
			expect(dialog.press("\x0f")).toBe(false);
			expect(dialog.press("\x0f")).toBe(false);
		} finally {
			dialog.dispose();
		}
	});
});

describe("strict approval keys", () => {
	it("ignores Enter and the arrows, approves with the approve key", () => {
		let now = 1_700_000_000_000;
		const dialog = mount({ strictKeys: true, now: () => now });
		now += 10_000;
		try {
			dialog.press(ENTER);
			dialog.press(DOWN);
			dialog.press(ENTER);
			dialog.press(UP);
			expect(dialog.answers).toEqual([]);
			dialog.press(CTRL_Q);
			expect(dialog.answers).toEqual([{ kind: "once" }]);
		} finally {
			dialog.dispose();
		}
	});

	it("keeps Enter from sending a draft, leaves other keys to it", () => {
		let now = 1_700_000_000_000;
		const forwarded: KeyEvent[] = [];
		const hasDraft = signal(true);
		const dialog = mount({
			strictKeys: true,
			now: () => now,
			draft: { hasDraft, handleInput: key => void forwarded.push(key), handlePaste: () => {} },
		});
		now += 10_000;
		try {
			dialog.press(ENTER);
			dialog.press("a");
			dialog.press(UP);
			expect(forwarded.map(key => key.id)).toEqual(["a", "up"]);
			hasDraft.set(false);
			dialog.press(ENTER);
			dialog.press(DOWN);
			expect(forwarded.map(key => key.id)).toEqual(["a", "up", "down"]);
			expect(dialog.answers).toEqual([]);
		} finally {
			dialog.dispose();
		}
	});

	it("still lets Enter take the highlighted choice by default", () => {
		let now = 1_700_000_000_000;
		const dialog = mount({ now: () => now });
		now += 10_000;
		try {
			dialog.press(DOWN);
			dialog.press(ENTER);
			expect(dialog.answers).toEqual(["deny"]);
		} finally {
			dialog.dispose();
		}
	});
});

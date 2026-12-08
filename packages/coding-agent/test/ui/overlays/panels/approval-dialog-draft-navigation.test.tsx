/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Navigating an approval prompt while a composer draft is in flight: the
 * select up/down keys reach the choices; Enter first queues the draft and
 * only confirms the highlighted choice once the draft is empty.
 */
import { describe, expect, it } from "bun:test";
import { createRoot, type KeyEvent, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import {
	type ApprovalChoice,
	ApprovalDialog,
	type ApprovalDialogOptions,
} from "../../../../src/ui/overlays/panels/approval-dialog";
import { keyFromRaw } from "./harness";

const ENTER = "\r";
const DOWN = "\x1b[B";
const UP = "\x1b[A";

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

describe("approval navigation with a draft", () => {
	it.each([
		{ steps: [], expected: { kind: "once" } },
		{ steps: [DOWN], expected: { kind: "session" } },
		{ steps: [UP], expected: "deny" },
	])("queues a draft before confirming the highlighted choice: $expected", ({ steps, expected }) => {
		let now = 1_700_000_000_000;
		const forwarded: KeyEvent[] = [];
		const hasDraft = signal(true);
		const dialog = mount({
			now: () => now,
			session: { label: "Approve for session" },
			draft: {
				hasDraft,
				handleInput: key => {
					forwarded.push(key);
					if (key.id === "enter") hasDraft.set(false);
				},
				handlePaste: () => {},
			},
		});
		now += 10_000;
		try {
			dialog.press("a");
			for (const step of steps) dialog.press(step);
			dialog.press(ENTER);
			expect(dialog.answers).toEqual([]);
			expect(forwarded.map(key => key.id)).toEqual(["a", "enter"]);
			dialog.press(ENTER);
			expect(dialog.answers).toEqual([expected]);
		} finally {
			dialog.dispose();
		}
	});

	it("queues the draft when Enter lands on Deny, without selecting Deny", () => {
		let now = 1_700_000_000_000;
		const forwarded: KeyEvent[] = [];
		const hasDraft = signal(true);
		const dialog = mount({
			now: () => now,
			draft: { hasDraft, handleInput: key => void forwarded.push(key), handlePaste: () => {} },
		});
		now += 10_000;
		try {
			dialog.press(DOWN);
			// Back to the first choice, then to Deny: Enter still queues the draft.
			dialog.press(UP);
			dialog.press("b");
			dialog.press(UP);
			dialog.press(ENTER);
			// The composer receives the submit key; no approval choice has been made.
			expect(forwarded.map(key => key.id)).toEqual(["b", "enter"]);
			expect(dialog.answers).toEqual([]);
		} finally {
			dialog.dispose();
		}
	});

	it("keeps the navigated choice while the draft is edited", () => {
		let now = 1_700_000_000_000;
		const text = signal("a");
		const submitted: string[] = [];
		const dialog = mount({
			now: () => now,
			draft: {
				// Like the composer: the draft flag derives from text that changes on every keystroke.
				hasDraft: () => text().length > 0,
				handleInput: key => {
					if (key.id === "enter") {
						submitted.push(text.peek());
						text.set("");
					} else text.set(`${text.peek()}${key.id}`);
				},
				handlePaste: () => {},
			},
		});
		now += 10_000;
		try {
			dialog.press(DOWN);
			dialog.press(DOWN);
			dialog.press("b");
			dialog.press(ENTER);
			expect(dialog.answers).toEqual([]);
			expect(submitted).toEqual(["ab"]);
			dialog.press(ENTER);
			expect(dialog.answers).toEqual([{ kind: "once" }]);
			expect(text.peek()).toBe("");
		} finally {
			dialog.dispose();
		}
	});

	it("keeps strict mode's arrows inside the draft", () => {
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
			dialog.press(DOWN);
			dialog.press(UP);
			dialog.press(ENTER);
			// Strict leaves every key but the approve/cancel keys to the draft.
			expect(forwarded.map(key => key.id)).toEqual(["down", "up"]);
			expect(dialog.answers).toEqual([]);
		} finally {
			dialog.dispose();
		}
	});

	it("starts a new draft unnavigated after a pre-draft arrow", () => {
		let now = 1_700_000_000_000;
		const forwarded: KeyEvent[] = [];
		const hasDraft = signal(false);
		const dialog = mount({
			now: () => now,
			draft: { hasDraft, handleInput: key => void forwarded.push(key), handlePaste: () => {} },
		});
		now += 10_000;
		try {
			// No draft yet: the arrow only moves the highlight.
			dialog.press(UP);
			hasDraft.set(true);
			// A fresh draft queues on Enter, regardless of earlier navigation.
			dialog.press("x");
			dialog.press(ENTER);
			expect(dialog.answers).toEqual([]);
			expect(forwarded.map(key => key.id)).toEqual(["x", "enter"]);
		} finally {
			dialog.dispose();
		}
	});
});

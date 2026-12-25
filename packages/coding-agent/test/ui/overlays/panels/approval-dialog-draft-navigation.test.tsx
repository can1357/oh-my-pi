/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Navigating an approval prompt while a composer draft is in flight: the
 * select up/down keys reach the choices (no forced deny-and-send highlight),
 * Enter confirms the highlighted choice, and on Deny it submits the draft.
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
	it("moves the highlight with the arrows while editing and confirms with Enter", () => {
		let now = 1_700_000_000_000;
		const forwarded: KeyEvent[] = [];
		const hasDraft = signal(true);
		const dialog = mount({
			now: () => now,
			draft: {
				hasDraft,
				hasMessage: hasDraft,
				handleInput: key => void forwarded.push(key),
				queue: () => {},
				resting: () => undefined,
				endRest: () => {},
				handlePaste: () => {},
			},
		});
		now += 10_000;
		try {
			dialog.press("a");
			// Arrows navigate instead of landing in the draft.
			dialog.press(DOWN);
			dialog.press(DOWN);
			dialog.press(ENTER);
			expect(dialog.answers).toEqual([{ kind: "once" }]);
			// Only the plain key reached the draft; the arrows and Enter did not.
			expect(forwarded.map(key => key.id)).toEqual(["a"]);
		} finally {
			dialog.dispose();
		}
	});

	it("submits the draft (deny and steer) when Enter lands back on Deny", () => {
		let now = 1_700_000_000_000;
		const forwarded: KeyEvent[] = [];
		const hasDraft = signal(true);
		const dialog = mount({
			now: () => now,
			draft: {
				hasDraft,
				hasMessage: hasDraft,
				handleInput: key => void forwarded.push(key),
				queue: () => {},
				resting: () => undefined,
				endRest: () => {},
				handlePaste: () => {},
			},
		});
		now += 10_000;
		try {
			dialog.press(DOWN);
			// Back to the first choice, then to Deny: Enter sends the draft.
			dialog.press(UP);
			dialog.press("b");
			dialog.press(UP);
			dialog.press(ENTER);
			// The composer receives the submit key (and steers); the dialog stays open.
			expect(forwarded.map(key => key.id)).toEqual(["b", "enter"]);
			expect(dialog.answers).toEqual([]);
		} finally {
			dialog.dispose();
		}
	});

	it("keeps the navigated choice while the draft is edited", () => {
		let now = 1_700_000_000_000;
		const text = signal("a");
		const dialog = mount({
			now: () => now,
			draft: {
				// Like the composer: the draft flag derives from text that changes on every keystroke.
				hasDraft: () => text().length > 0,
				hasMessage: () => text().length > 0,
				handleInput: key => text.set(`${text.peek()}${key.id}`),
				queue: () => {},
				resting: () => undefined,
				endRest: () => {},
				handlePaste: () => {},
			},
		});
		now += 10_000;
		try {
			dialog.press(DOWN);
			dialog.press(DOWN);
			dialog.press("b");
			dialog.press(ENTER);
			expect(dialog.answers).toEqual([{ kind: "once" }]);
			expect(text.peek()).toBe("ab");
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
			draft: {
				hasDraft,
				hasMessage: hasDraft,
				handleInput: key => void forwarded.push(key),
				queue: () => {},
				resting: () => undefined,
				endRest: () => {},
				handlePaste: () => {},
			},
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
			draft: {
				hasDraft,
				hasMessage: hasDraft,
				handleInput: key => void forwarded.push(key),
				queue: () => {},
				resting: () => undefined,
				endRest: () => {},
				handlePaste: () => {},
			},
		});
		now += 10_000;
		try {
			// No draft yet: the arrow only moves the highlight.
			dialog.press(UP);
			hasDraft.set(true);
			// A fresh draft ignores the earlier navigation: Enter steers, not approves.
			dialog.press("x");
			dialog.press(ENTER);
			expect(dialog.answers).toEqual([]);
			expect(forwarded.map(key => key.id)).toEqual(["x", "enter"]);
		} finally {
			dialog.dispose();
		}
	});

	it("approves once with the arrows reaching Approve", () => {
		let now = 1_700_000_000_000;
		const hasDraft = signal(true);
		const dialog = mount({
			now: () => now,
			draft: {
				hasDraft,
				hasMessage: hasDraft,
				handleInput: () => {},
				queue: () => {},
				resting: () => undefined,
				endRest: () => {},
				handlePaste: () => {},
			},
		});
		now += 10_000;
		try {
			dialog.press(DOWN);
			dialog.press(UP);
			dialog.press(ENTER);
			expect(dialog.answers).toEqual([{ kind: "once" }]);
		} finally {
			dialog.dispose();
		}
	});
});

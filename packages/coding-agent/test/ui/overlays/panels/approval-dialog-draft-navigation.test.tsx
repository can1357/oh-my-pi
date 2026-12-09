/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Drafts default to deny-and-steer, with explicit choices reachable by arrows.
 * Queue mode submits the draft first and confirms a choice only on a fresh press.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createRoot, type KeyEvent, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import type { TspListProps } from "@oh-my-pi/pi-wire";
import { KeybindingsManager, setKeybindings } from "../../../../src/config/keybindings/keybindings";
import { propsOf } from "../../../../src/ui/styles/panels/common";
import {
	type ApprovalChoice,
	ApprovalDialog,
	type ApprovalDialogOptions,
} from "../../../../src/ui/overlays/panels/approval-dialog";
import { keyFromRaw, nodeAtKeypath } from "./harness";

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
	return {
		answers,
		press: (raw: string, kind: KeyEvent["kind"] = "press") => bubbleKey([root], { ...keyFromRaw(raw), kind }),
		selected: () => propsOf<TspListProps>(nodeAtKeypath(root, "choices")!).selected,
		dispose,
	};
}

afterEach(() => setKeybindings(KeybindingsManager.inMemory()));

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
			messageBehavior: "queue",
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
			dialog.press(ENTER, "repeat");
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
			messageBehavior: "queue",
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
			messageBehavior: "queue",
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

	it.each(["deny", "queue"] as const)("keeps strict mode's arrows inside the draft in %s mode", messageBehavior => {
		let now = 1_700_000_000_000;
		const forwarded: KeyEvent[] = [];
		const hasDraft = signal(true);
		const dialog = mount({
			messageBehavior,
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
			expect(dialog.selected()).toBe("deny");
			// Earlier navigation must not approve a fresh draft instead of steering.
			dialog.press("x");
			dialog.press(ENTER);
			expect(dialog.answers).toEqual([]);
			expect(forwarded.map(key => key.id)).toEqual(["x", "enter"]);
		} finally {
			dialog.dispose();
		}
	});

	it.each([
		{ steps: [], expected: undefined, selected: "deny" },
		{ steps: [DOWN], expected: { kind: "session" }, selected: "session" },
		{ steps: [UP], expected: { kind: "grant", index: 0, remember: false }, selected: "grant0" },
		{ steps: [UP, DOWN], expected: { kind: "once" }, selected: "once" },
		{ steps: [DOWN, DOWN], expected: undefined, selected: "deny" },
	])("preserves default deny navigation: $selected", ({ steps, expected, selected }) => {
		let now = 1_700_000_000_000;
		const text = signal("a");
		const submitted: string[] = [];
		const dialog = mount({
			now: () => now,
			grants: [{ label: "Allow this session", alwaysLabel: "Always allow" }],
			session: { label: "Approve for session" },
			draft: {
				hasDraft: () => text().length > 0,
				handleInput: key => {
					if (key.id === "enter") submitted.push(text.peek());
					else text.set(`${text.peek()}${key.id}`);
				},
				handlePaste: () => {},
			},
		});
		now += 10_000;
		try {
			expect(dialog.selected()).toBe("deny");
			for (const step of steps) dialog.press(step);
			dialog.press("b", "repeat");
			expect(dialog.selected()).toBe(selected);
			dialog.press(ENTER, "repeat");
			expect(submitted).toEqual([]);
			expect(dialog.answers).toEqual([]);
			dialog.press(ENTER);
			expect(dialog.answers).toEqual(expected ? [expected] : []);
			expect(submitted).toEqual(expected ? [] : ["ab"]);
		} finally {
			dialog.dispose();
		}
	});

	it.each(["deny", "queue"] as const)(
		"honors custom input and navigation bindings without settling repeats in %s mode",
		messageBehavior => {
			setKeybindings(
				KeybindingsManager.inMemory({
					"tui.input.submit": "ctrl+s",
					"tui.select.confirm": "ctrl+y",
					"tui.select.down": "ctrl+n",
				}),
			);
			let now = 1_700_000_000_000;
			const hasDraft = signal(true);
			const forwarded: string[] = [];
			const dialog = mount({
				messageBehavior,
				now: () => now,
				draft: {
					hasDraft,
					handleInput: key => {
						forwarded.push(key.id);
						if (key.id === "ctrl+s") hasDraft.set(false);
					},
					handlePaste: () => {},
				},
			});
			now += 10_000;
			try {
				dialog.press("\x0e", "repeat");
				expect(dialog.selected()).toBe("deny");
				dialog.press("\x13", "repeat");
				expect(forwarded).toEqual([]);
				dialog.press("\x13");
				expect(forwarded).toEqual(["ctrl+s"]);
				dialog.press("\x13", "repeat");
				dialog.press("\x19", "repeat");
				expect(dialog.answers).toEqual([]);
				expect(forwarded).toEqual(["ctrl+s"]);
				dialog.press("\x19");
				expect(dialog.answers).toEqual(["deny"]);
			} finally {
				dialog.dispose();
			}
		},
	);
});

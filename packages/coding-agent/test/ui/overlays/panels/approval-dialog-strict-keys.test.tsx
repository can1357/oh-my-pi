/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `tools.approvalKeys: strict`: Enter and the arrows never answer an approval
 * prompt, and Enter never submits a composer draft in either message mode.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createRoot, type KeyEvent, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { KeybindingsManager, setKeybindings } from "../../../../src/config/keybindings/keybindings";
import {
	type ApprovalChoice,
	ApprovalDialog,
	type ApprovalDialogOptions,
} from "../../../../src/ui/overlays/panels/approval-dialog";
import { keyFromRaw } from "./harness";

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
	return {
		answers,
		press: (raw: string, kind: KeyEvent["kind"] = "press") => bubbleKey([root], { ...keyFromRaw(raw), kind }),
		dispose,
	};
}

afterEach(() => setKeybindings(KeybindingsManager.inMemory()));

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

	it.each(["deny", "queue"] as const)(
		"keeps Enter from sending a %s draft, leaves other keys to it",
		messageBehavior => {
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
				dialog.press(ENTER);
				dialog.press(ENTER, "repeat");
				dialog.press("a");
				dialog.press(UP);
				expect(forwarded.map(key => key.id)).toEqual(["a", "up"]);
				hasDraft.set(false);
				dialog.press(ENTER);
				dialog.press(ENTER, "repeat");
				dialog.press(DOWN);
				expect(forwarded.map(key => key.id)).toEqual(["a", "up", "down"]);
				expect(dialog.answers).toEqual([]);
			} finally {
				dialog.dispose();
			}
		},
	);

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

	it.each([
		{ messageBehavior: "deny", strictKeys: false },
		{ messageBehavior: "queue", strictKeys: false },
		{ messageBehavior: "deny", strictKeys: true },
		{ messageBehavior: "queue", strictKeys: true },
	] as const)("ignores held confirmation keys in $messageBehavior mode (strict=$strictKeys)", options => {
		for (const custom of [false, true]) {
			setKeybindings(
				KeybindingsManager.inMemory(
					custom ? { "tui.select.confirm": "ctrl+y", "app.approval.approve": "ctrl+a" } : {},
				),
			);
			let now = 1_700_000_000_000;
			const dialog = mount({ ...options, now: () => now });
			now += 10_000;
			const confirm = custom ? "\x19" : ENTER;
			const approve = custom ? "\x01" : CTRL_Q;
			try {
				dialog.press(confirm, "repeat");
				expect(dialog.answers).toEqual([]);
				dialog.press(confirm);
				const confirmed: ApprovalChoice[] = options.strictKeys ? [] : [{ kind: "once" }];
				expect(dialog.answers).toEqual(confirmed);
				dialog.press(confirm, "repeat");
				expect(dialog.answers).toEqual(confirmed);
				dialog.press(confirm, "release");
				expect(dialog.answers).toEqual(confirmed);
				dialog.press(approve, "repeat");
				expect(dialog.answers).toEqual(confirmed);
				dialog.press(approve);
				expect(dialog.answers).toEqual([...confirmed, { kind: "once" }]);
				dialog.press(approve, "repeat");
				expect(dialog.answers).toEqual([...confirmed, { kind: "once" }]);
				dialog.press(approve);
				expect(dialog.answers).toEqual([...confirmed, { kind: "once" }, { kind: "once" }]);
			} finally {
				dialog.dispose();
			}
		}
	});

	it.each(["deny", "queue"] as const)("never submits a custom-bound strict %s draft", messageBehavior => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.input.submit": "ctrl+s", "tui.select.confirm": "ctrl+y" }));
		let now = 1_700_000_000_000;
		const forwarded: string[] = [];
		const hasDraft = signal(true);
		const dialog = mount({
			messageBehavior,
			strictKeys: true,
			now: () => now,
			draft: { hasDraft, handleInput: key => void forwarded.push(key.id), handlePaste: () => {} },
		});
		now += 10_000;
		try {
			dialog.press("\x13");
			dialog.press("\x13", "repeat");
			dialog.press("\x19", "repeat");
			dialog.press("a", "repeat");
			dialog.press(UP, "repeat");
			expect(forwarded).toEqual(["a", "up"]);
			hasDraft.set(false);
			dialog.press("\x13");
			dialog.press("\x19");
			dialog.press("\x19", "repeat");
			expect(dialog.answers).toEqual([]);
			expect(forwarded).toEqual(["a", "up"]);
		} finally {
			dialog.dispose();
		}
	});
});

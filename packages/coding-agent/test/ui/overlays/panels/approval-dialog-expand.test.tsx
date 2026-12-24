/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The expand key (Ctrl+O) on an approval prompt: the dialog takes it only when
 * its full details show more than the summary, as more rows or as a row the
 * terminal cut where it last painted the box; otherwise it reaches the
 * transcript, which expands the pending call's diff (#11638).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createRoot, resolveChildren, setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { type ApprovalSubject, buildApprovalPrompt } from "../../../../src/tools/approval";
import { singleNode } from "../../../../src/ui/extensions/render-output";
import { expandKeyLabel } from "../../../../src/ui/keys/hints";
import { ApprovalDialog } from "../../../../src/ui/overlays/panels/approval-dialog";
import { keyFromRaw } from "../harness";

const CTRL_O = "ctrl+o";
const ELLIPSIS = PLAIN_THEME.symbols.ellipsis;
const LONG_PATH = `File: src/${"components/approval/".repeat(5)}dialog.tsx`;

interface Prompt {
	readonly full: string;
	readonly compact: string;
}

function subject(name: string, details: string[]): ApprovalSubject {
	return {
		name,
		approval: undefined,
		approvalCacheTargets: undefined,
		approvalRestrictionPaths: undefined,
		formatApprovalDetails: () => details,
	};
}

/** A prompt whose summary is already the whole call: `rows` under its title. */
function whole(rows: readonly string[]): Prompt {
	const text = ["Allow tool: edit", ...rows].join("\n");
	return { full: text, compact: text };
}

/** The dialog painted in a terminal `columns` wide; `reached` collects the keys it left to the transcript. */
function open(prompt: Prompt, columns: number): { term: TestTerminal; reached: string[] } {
	const reached: string[] = [];
	let node!: UiNode;
	const term = createTestTerminal(
		() => ({
			main: [
				(node = singleNode(
					<ApprovalDialog
						prompt={prompt.compact}
						options={{ fullPrompt: prompt.full }}
						onApprove={() => {}}
						onDeny={() => {}}
					/>,
				)),
			],
		}),
		{
			columns,
			rows: 40,
			onKey: key => {
				reached.push(key.id);
				return true;
			},
		},
	);
	term.focus(node);
	return { term, reached };
}

/** The box's details hint as painted: `details`, `less`, or none. */
function hint(term: TestTerminal): string | undefined {
	const label = expandKeyLabel(PLAIN_THEME);
	const screen = term.screen().join("\n");
	if (screen.includes(`${label} details`)) return "details";
	if (screen.includes(`${label} less`)) return "less";
	return undefined;
}

/** Whether a painted row of the box ends in the ellipsis it was cut with (before any scrollbar cell). */
function cutRow(term: TestTerminal): boolean {
	const cut = new RegExp(`${ELLIPSIS}\\s*[│█]?\\s*│$`);
	return term.screen().some(row => cut.test(row));
}

/**
 * Paint, then press Ctrl+O twice. A prompt with a cut row shows the hint, and the dialog expands
 * then collapses it; a prompt that shows everything has no hint, and both presses reach the transcript.
 */
function expectExpandKey(prompt: Prompt, columns: number, cut: boolean): void {
	const { term, reached } = open(prompt, columns);
	try {
		expect(cutRow(term)).toBe(cut);
		expect(hint(term)).toBe(cut ? "details" : undefined);
		term.press(CTRL_O);
		expect(hint(term)).toBe(cut ? "less" : undefined);
		expect(cutRow(term)).toBe(false);
		term.press(CTRL_O);
		expect(hint(term)).toBe(cut ? "details" : undefined);
		expect(reached).toEqual(cut ? [] : [CTRL_O, CTRL_O]);
	} finally {
		term.dispose();
	}
}

afterEach(() => setNativeRenderingForTest(false));

describe("approval dialog expand key", () => {
	it("leaves Ctrl+O to the transcript for an edit, whose prompt only names the file", async () => {
		// The edit tool's approval details: one `File:` row, no diff.
		expectExpandKey(await buildApprovalPrompt(subject("edit", ["File: src/big.ts"]), {}), 140, false);
	});

	it("takes Ctrl+O when the full details show more than the summary", async () => {
		const write = subject("write", ["Path: a.ts", `Content:\n${"line\n".repeat(40)}`]);
		const prompt = await buildApprovalPrompt(write, {});
		expect(prompt.full).not.toBe(prompt.compact);
		const { term, reached } = open(prompt, 140);
		try {
			expect(hint(term)).toBe("details");
			term.press(CTRL_O);
			expect(hint(term)).toBe("less");
			term.press(CTRL_O);
			expect(hint(term)).toBe("details");
			expect(reached).toEqual([]);
		} finally {
			term.dispose();
		}
	});

	it("takes Ctrl+O for a one-line command the box cuts at its edge", async () => {
		const command = `curl -fsSL https://example.com/install.sh -o /tmp/install.sh && ${"echo step; ".repeat(24)}sh /tmp/install.sh`;
		const prompt = await buildApprovalPrompt(subject("bash", [`Command: ${command}`]), {});
		// One single-line detail: the summary is the full prompt, yet the row does not fit.
		expect(prompt.full).toBe(prompt.compact);
		expectExpandKey(prompt, 140, true);
	});

	// The box takes 4 cells (borders and padding): a row fits at its width + 4, and is cut one cell narrower.
	// Rows are long enough that the key hints still fit on their own row.
	for (const [label, row] of [
		["path", LONG_PATH],
		["CJK path", `File: src/${"日本語のファイル/".repeat(10)}名前.ts`],
	] as const) {
		const width = visibleWidth(row);
		it(`leaves Ctrl+O to the transcript while a ${label} fits exactly`, () => {
			expectExpandKey(whole([row]), width + 4, false);
		});
		it(`takes Ctrl+O once a ${label} is one cell too wide`, () => {
			expectExpandKey(whole([row]), width + 3, true);
		});
	}

	it("counts the scrollbar's cell once nine rows scroll", () => {
		const row = LONG_PATH;
		const rows = Array.from({ length: 9 }, () => row);
		const width = visibleWidth(row);
		expectExpandKey(whole(rows), width + 5, false);
		expectExpandKey(whole(rows), width + 4, true);
	});

	it("follows the width the box was last painted at", () => {
		const row = LONG_PATH;
		const { term, reached } = open(whole([row]), visibleWidth(row) + 3);
		try {
			term.press(CTRL_O);
			expect(hint(term)).toBe("less");
			// Wide enough now: the expanded box still collapses on Ctrl+O, then has nothing to reveal.
			term.resize(visibleWidth(row) + 10, 40);
			expect(hint(term)).toBe("less");
			term.press(CTRL_O);
			expect(hint(term)).toBeUndefined();
			expect(reached).toEqual([]);
			term.press(CTRL_O);
			expect(reached).toEqual([CTRL_O]);
		} finally {
			term.dispose();
		}
	});

	it("keeps Ctrl+O under the native renderer, which never paints the box", async () => {
		setNativeRenderingForTest(true);
		const prompt = await buildApprovalPrompt(subject("edit", ["File: src/big.ts"]), {});
		let root!: UiNode;
		let dispose!: () => void;
		createRoot(d => {
			dispose = d;
			root = resolveChildren(() => (
				<ApprovalDialog
					prompt={prompt.compact}
					options={{ fullPrompt: prompt.full }}
					onApprove={() => {}}
					onDeny={() => {}}
				/>
			))()[0]!;
		});
		try {
			expect(bubbleKey([root], keyFromRaw("\x0f"))).toBe(true);
		} finally {
			dispose();
		}
	});
});

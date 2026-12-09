/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The expand key (Ctrl+O) on an approval prompt: the dialog takes it only when
 * its full details show more than the summary, as more rows or as a row the
 * summary cuts at the dialog's edge; otherwise it reaches the transcript,
 * which expands the pending call's diff (#11638).
 */
import { describe, expect, it } from "bun:test";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { type ApprovalSubject, buildApprovalPrompt } from "../../../../src/tools/approval";
import { ApprovalDialog } from "../../../../src/ui/overlays/panels/approval-dialog";
import { keyFromRaw } from "./harness";

const CTRL_O = "\x0f";

function subject(name: string, details: string[]): ApprovalSubject {
	return {
		name,
		approval: undefined,
		approvalCacheTargets: undefined,
		approvalRestrictionPaths: undefined,
		formatApprovalDetails: () => details,
	};
}

/** Whether the dialog, in a terminal `columns` wide, takes Ctrl+O. */
function pressExpand(prompt: { full: string; compact: string }, columns: number): boolean {
	let root!: UiNode;
	let dispose!: () => void;
	createRoot(d => {
		dispose = d;
		root = resolveChildren(() => (
			<ApprovalDialog
				prompt={prompt.compact}
				options={{ fullPrompt: prompt.full, columns: () => columns }}
				onApprove={() => { }}
				onDeny={() => { }}
			/>
		))()[0]!;
	});
	try {
		return bubbleKey([root], keyFromRaw(CTRL_O));
	} finally {
		dispose();
	}
}

describe("approval dialog expand key", () => {
	it("leaves Ctrl+O to the transcript for an edit, whose prompt only names the file", async () => {
		// The edit tool's approval details: one `File:` row, no diff.
		const prompt = await buildApprovalPrompt(subject("edit", ["File: src/big.ts"]), {});
		expect(pressExpand(prompt, 140)).toBe(false);
	});

	it("takes Ctrl+O when the full details show more than the summary", async () => {
		const write = subject("write", ["Path: a.ts", `Content:\n${"line\n".repeat(40)}`]);
		const prompt = await buildApprovalPrompt(write, {});
		expect(prompt.full).not.toBe(prompt.compact);
		expect(pressExpand(prompt, 140)).toBe(true);
	});

	it("takes Ctrl+O for a one-line command the summary cuts at the dialog's edge", async () => {
		const command = `curl -fsSL https://example.com/install.sh -o /tmp/install.sh && ${"echo step; ".repeat(24)}sh /tmp/install.sh`;
		expect(command.length).toBeGreaterThan(300);
		const prompt = await buildApprovalPrompt(subject("bash", [`Command: ${command}`]), {});
		// One single-line detail: the summary is the full prompt, yet the row does not fit.
		expect(prompt.full).toBe(prompt.compact);
		expect(pressExpand(prompt, 140)).toBe(true);
	});

	it("takes Ctrl+O for an edit whose file name the dialog cuts", async () => {
		const prompt = await buildApprovalPrompt(subject("edit", [`File: src/${"nested/".repeat(10)}big.ts`]), {});
		expect(pressExpand(prompt, 60)).toBe(true);
	});
});

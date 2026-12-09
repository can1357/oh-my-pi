/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The expand key (Ctrl+O) on an approval prompt: the dialog takes it only when
 * its full details show more than the summary; otherwise it reaches the
 * transcript, which expands the pending call's diff (#11638).
 */
import { describe, expect, it } from "bun:test";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { buildApprovalPrompt } from "../../../../src/tools/approval";
import { ApprovalDialog } from "../../../../src/ui/overlays/panels/approval-dialog";
import { keyFromRaw } from "./harness";

const CTRL_O = "\x0f";

type Subject = Parameters<typeof buildApprovalPrompt>[0];

function subject(name: string, details: string[]): Subject {
	return {
		name,
		approval: undefined,
		approvalCacheTargets: undefined,
		approvalRestrictionPaths: undefined,
		formatApprovalDetails: () => details,
	};
}

function pressExpand(prompt: { full: string; compact: string }): boolean {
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
		return bubbleKey([root], keyFromRaw(CTRL_O));
	} finally {
		dispose();
	}
}

describe("approval dialog expand key", () => {
	it("leaves Ctrl+O to the transcript for an edit, whose prompt only names the file", async () => {
		// The edit tool's approval details: one `File:` row, no diff.
		const prompt = await buildApprovalPrompt(subject("edit", ["File: src/big.ts"]), {});
		expect(pressExpand(prompt)).toBe(false);
	});

	it("takes Ctrl+O when the full details show more than the summary", async () => {
		const write = subject("write", ["Path: a.ts", `Content:\n${"line\n".repeat(40)}`]);
		const prompt = await buildApprovalPrompt(write, {});
		expect(prompt.full).not.toBe(prompt.compact);
		expect(pressExpand(prompt)).toBe(true);
	});
});

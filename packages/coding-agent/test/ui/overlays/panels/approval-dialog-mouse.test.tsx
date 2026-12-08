/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { bgOpen } from "../../../../src/ui/styles/messages/fill";
import {
	type ApprovalChoice,
	ApprovalDialog,
	type ApprovalDialogOptions,
} from "../../../../src/ui/overlays/panels/approval-dialog";
import "../../../../src/ui/styles/panels/approval-dialog";

function rowOf(term: TestTerminal, needle: string): number {
	term.render();
	const row = term.screen().findIndex(line => line.includes(needle));
	expect(row).toBeGreaterThanOrEqual(0);
	return row;
}

function mouse(
	term: TestTerminal,
	action: MouseEvent["action"],
	row: number,
	col: number,
	button: MouseEvent["button"] = "left",
): void {
	term.mouse({ action, row, col, button, mods: [] });
	term.render();
}

function click(term: TestTerminal, row: number, col = 6): void {
	mouse(term, "press", row, col, "left");
	mouse(term, "release", row, col, "left");
}

describe("approval dialog mouse support", () => {
	it("toggles remember across sessions and approves grant on click after arming", () => {
		let now = 1_000_000;
		const approved: ApprovalChoice[] = [];
		const denied: number[] = [];
		const term = createTestTerminal(
			() => ({
				dock: (
					<ApprovalDialog
						prompt={"Allow tool: bash\nCommand: npm test"}
						options={{
							now: () => now,
							grants: [{ label: "Allow npm test this session", alwaysLabel: "Always allow npm test" }],
							session: { label: "Approve bash for session" },
						}}
						onApprove={choice => approved.push(choice)}
						onDeny={() => denied.push(1)}
					/>
				),
			}),
			{ columns: 80, rows: 20, theme: loadThemeSync("dark") },
		);
		try {
			term.render();
			const rememberRow = rowOf(term, "Remember across sessions");
			click(term, rememberRow);
			expect(term.screen().join("\n")).toContain("Always allow npm test");
			expect(approved).toEqual([]);

			// Before arming delay, approve clicks do not fire.
			const grantRow = rowOf(term, "Always allow npm test");
			click(term, grantRow);
			expect(approved).toEqual([]);

			// After arming delay, clicking the grant approves with remember: true.
			now += 600;
			click(term, grantRow);
			expect(approved).toEqual([{ kind: "grant", index: 0, remember: true }]);

			const sessionRow = rowOf(term, "Approve bash for session");
			click(term, sessionRow);
			expect(approved.at(-1)).toEqual({ kind: "session" });

			const onceRow = rowOf(term, "Approve Once");
			click(term, onceRow);
			expect(approved.at(-1)).toEqual({ kind: "once" });

			const denyRow = rowOf(term, "Deny");
			click(term, denyRow);
			expect(denied).toEqual([1]);
		} finally {
			term.dispose();
		}
	});

	it("supports hover highlighting, strict-key clicks, and clickable details toggle", () => {
		let now = 1_000_000;
		const approved: ApprovalChoice[] = [];
		const drafting = signal(true);
		const options: ApprovalDialogOptions = {
			now: () => now,
			strictKeys: true,
			fullPrompt: "Allow tool: write\nFull line 1\nFull line 2\nFull line 3",
			draft: { hasDraft: drafting, handleInput: () => {}, handlePaste: () => {} },
		};
		const term = createTestTerminal(
			() => ({
				dock: (
					<ApprovalDialog
						prompt={"Allow tool: write\nSummary line"}
						options={options}
						onApprove={choice => approved.push(choice)}
						onDeny={() => {}}
					/>
				),
			}),
			{ columns: 80, rows: 20, theme: loadThemeSync("dark") },
		);
		try {
			term.render();
			const denyRow = rowOf(term, "Deny");
			const rawBefore = term.rows()[denyRow]!;
			mouse(term, "move", denyRow, 6, "none");
			const rawHovered = term.rows()[denyRow]!;
			expect(rawHovered).not.toBe(rawBefore);
			// Moving to the top border clears the choice hover highlight.
			const topBorderRow = rowOf(term, "Allow tool: write");
			mouse(term, "move", topBorderRow, 4, "none");
			expect(term.rows()[denyRow]).toBe(rawBefore);

			// Clicking the details hint toggles expanded details and collapses back via less.
			const hintsRow = rowOf(term, "details");
			const detailsCol = term.screen()[hintsRow]!.indexOf("details");
			expect(detailsCol).toBeGreaterThan(0);
			click(term, hintsRow, detailsCol);
			expect(term.screen().join("\n")).toContain("Full line 2");

			const lessRow = rowOf(term, "less");
			const lessCol = term.screen()[lessRow]!.indexOf("less");
			expect(lessCol).toBeGreaterThan(0);
			click(term, lessRow, lessCol);
			expect(term.screen().join("\n")).toContain("Summary line");
			expect(term.screen().join("\n")).not.toContain("Full line 2");

			// Clicking Approve works in strictKeys mode even with a draft active.
			now += 600;
			click(term, rowOf(term, "Approve"));
			expect(approved).toEqual([{ kind: "once" }]);
		} finally {
			term.dispose();
		}
	});

	it("resets countdown on pointer actions, avoids wheel deadzone after resize, protects truncated hints, and preserves hover fill", () => {
		const theme = loadThemeSync("dark");
		const selectedBgOpen = bgOpen(theme, "selectedBg");
		let resets = 0;
		const wrappedDetails = Array.from(
			{ length: 9 },
			(_, i) => `item-${i} ${"x".repeat(42)}`,
		).join("\n");
		const term = createTestTerminal(
			() => ({
				dock: (
					<ApprovalDialog
						prompt={`Allow tool: bash\n${wrappedDetails}`}
						options={{
							now: () => 1_000_000,
							timeout: 5_000,
							onTimeoutReset: () => {
								resets += 1;
							},
							fullPrompt: `Allow tool: bash\n${wrappedDetails}\nExtra full line`,
							grants: [
								{
									label: "Allow very long scoped command pattern across multiple directories",
									alwaysLabel: "Always allow very long scoped command pattern across multiple directories",
								},
							],
						}}
						onApprove={() => {}}
						onDeny={() => {}}
					/>
				),
			}),
			{ columns: 34, rows: 22, theme },
		);
		try {
			term.focus(term.surface.dock()[0]!);
			term.render();
			// Move selection onto the long grant row so truncation inserts \x1b[0m before ellipsis; hover fill must resume selectedBg after it.
			term.press("up");
			term.render();
			const grantRow = rowOf(term, "Allow very long");
			mouse(term, "move", grantRow, 6, "none");
			const hoveredRaw = term.rows()[grantRow]!;
			expect(hoveredRaw).toContain(`\x1b[0m${selectedBgOpen}`);
			expect(hoveredRaw).toContain(`${selectedBgOpen}`);

			// Clicking Remember resets the countdown.
			const resetsBeforeRemember = resets;
			click(term, rowOf(term, "Remember across sessions"));
			expect(resets).toBe(resetsBeforeRemember + 1);

			// Exact truncation boundary: when inner equals the end of "Ctrl+O details" and more hints follow, the final cell becomes an ellipsis and clicking it must not expand.
			term.resize(120, 22);
			term.render();
			const wideHintRow = rowOf(term, "details");
			const wideHintLine = term.screen()[wideHintRow]!;
			const detailsEndCol = wideHintLine.indexOf("details") + "details".length;
			// Box chrome has 2 columns on the left ("│ ") and 2 on the right (" │"); set inner = detailsEndCol - 2.
			const boundaryCols = detailsEndCol + 2;
			term.resize(boundaryCols, 22);
			term.render();
			const truncatedHintRow = rowOf(term, "detail");
			const truncatedHintLine = term.screen()[truncatedHintRow]!;
			expect(truncatedHintLine).toContain(theme.symbols.ellipsis);
			const ellipsisCol = truncatedHintLine.indexOf(theme.symbols.ellipsis);
			click(term, truncatedHintRow, ellipsisCol);
			click(term, truncatedHintRow, truncatedHintLine.indexOf("detail"));
			expect(term.screen().join("\n")).not.toContain("less");

			// Widening reveals the full "details" hint; clicking it expands to wrapped rows and resets countdown.
			term.resize(90, 22);
			term.render();
			const expandRow = rowOf(term, "details");
			const expandCol = term.screen()[expandRow]!.indexOf("details");
			const resetsBeforeExpand = resets;
			click(term, expandRow, expandCol);
			expect(resets).toBe(resetsBeforeExpand + 1);
			expect(term.screen().join("\n")).toContain("less");

			term.resize(34, 22);
			term.render();
			const resetsBeforeWheel = resets;
			const firstDetailRow = rowOf(term, "item-0");
			for (let i = 0; i < 20; i++) mouse(term, "press", firstDetailRow, 6, "wheel-down");
			expect(resets).toBeGreaterThan(resetsBeforeWheel);
			expect(term.screen().join("\n")).toContain("Extra full line");

			// Widening reduces wrapped lines so maxOffset shrinks; a single wheel-up moves immediately with no deadzone.
			term.resize(90, 22);
			term.render();
			expect(term.screen().join("\n")).toContain("Extra full line");
			expect(term.screen().join("\n")).not.toContain("item-1");
			const wideDetailRow = rowOf(term, "Extra full line");
			mouse(term, "press", wideDetailRow, 6, "wheel-up");
			expect(term.screen().join("\n")).toContain("item-1");
			expect(term.screen().join("\n")).not.toContain("Extra full line");
		} finally {
			term.dispose();
		}
	});

	it("scrolls overflowing details with the wheel and blocks click/wheel penetration to fullscreen transcript", () => {
		const transcriptLines = Array.from({ length: 40 }, (_, i) => `transcript line ${i}`);
		const detailLines = Array.from({ length: 14 }, (_, i) => `detail line ${i}`);
		const copied: string[] = [];
		const term = createTestTerminal(
			() => ({
				main: <rows lines={transcriptLines} />,
				dock: (
					<ApprovalDialog
						prompt={`Allow tool: bash\n${detailLines.join("\n")}`}
						options={{ now: () => 1_000_000 }}
						onApprove={() => {}}
						onDeny={() => {}}
					/>
				),
			}),
			{
				columns: 70,
				rows: 22,
				screen: () => "fullscreen",
				copySelection: text => copied.push(text),
				theme: loadThemeSync("dark"),
			},
		);
		try {
			term.render();
			expect(term.backend.following).toBe(true);
			expect(term.screen().join("\n")).toContain("detail line 0");
			expect(term.screen().join("\n")).not.toContain("detail line 9");

			const detailRow = rowOf(term, "detail line 0");
			// Wheel down scrolls the approval details without scrolling the transcript behind it.
			mouse(term, "press", detailRow, 8, "wheel-down");
			mouse(term, "press", detailRow, 8, "wheel-down");
			expect(term.screen().join("\n")).toContain("detail line 9");
			expect(term.backend.following).toBe(true);

			// Wheel up over a choice row or title border also stays inside the approval dialog.
			const titleRow = rowOf(term, "Allow tool: bash");
			mouse(term, "press", titleRow, 6, "wheel-up");
			mouse(term, "press", titleRow, 6, "wheel-up");
			mouse(term, "press", titleRow, 6, "wheel-up");
			expect(term.screen().join("\n")).toContain("detail line 0");
			expect(term.backend.following).toBe(true);

			// Clicking/dragging non-option areas inside the approval dialog does not select or copy transcript text.
			mouse(term, "press", titleRow, 4, "left");
			mouse(term, "drag", detailRow, 15, "left");
			mouse(term, "release", detailRow, 15, "left");
			expect(copied).toEqual([]);
			expect(term.backend.copySelection()).toBe(false);
		} finally {
			term.dispose();
		}
	});
});

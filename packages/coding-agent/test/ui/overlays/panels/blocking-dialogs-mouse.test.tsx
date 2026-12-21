/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type {
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResult,
} from "../../../../src/modes/view-model/overlays/ask-dialog";
import {
	type ApprovalChoice,
	ApprovalDialog,
	type ApprovalDialogOptions,
} from "../../../../src/ui/overlays/panels/approval-dialog";
import { AskDialog, AskDialogModel } from "../../../../src/ui/overlays/panels/ask-dialog";
import { HookSelector } from "../../../../src/ui/overlays/pickers/hook-selector";

const TRANSCRIPT = Array.from({ length: 30 }, (_, i) => `transcript line ${i}`);
const DARK_THEME = loadThemeSync("dark");
const SELECTED_BG_SGR = DARK_THEME.bgSgr("selectedBg");

let term: TestTerminal;

function mouse(
	action: MouseEvent["action"],
	row: number,
	col: number,
	button: MouseEvent["button"] = "left",
	mods: MouseEvent["mods"] = [],
): void {
	term.mouse({ action, row, col, button, mods });
}

function click(row: number, col = 4): void {
	mouse("press", row, col);
	mouse("release", row, col);
}

function rowOf(text: string): number {
	const index = term.screen().findIndex(line => line.includes(text));
	if (index < 0) throw new Error(`Row containing ${JSON.stringify(text)} not found:\n${term.screen().join("\n")}`);
	return index;
}

afterEach(() => {
	term?.dispose();
});

describe("blocking dialog terminal mouse support", () => {
	it("ApprovalDialog: single click on Approve highlights without approving; second click or Enter approves, hover bands, and dock owns pointer", () => {
		let now = 1_700_000_000_000;
		const answers: (ApprovalChoice | "deny")[] = [];
		const copied: string[] = [];
		const hasDraft = signal(true);
		const options: ApprovalDialogOptions = {
			now: () => now,
			grants: [{ label: "Allow src/ this session", alwaysLabel: "Always allow src/" }],
			draft: { hasDraft, handleInput: () => {}, handlePaste: () => {} },
		};
		term = createTestTerminal(
			() => ({
				main: <rows lines={TRANSCRIPT} />,
				dock: (
					<col>
						<ApprovalDialog
							prompt={"Allow tool: write\nPath: src/a.ts"}
							options={options}
							onApprove={choice => void answers.push(choice)}
							onDeny={() => void answers.push("deny")}
						/>
						<rows lines={["composer"]} />
					</col>
				),
			}),
			{
				columns: 70,
				rows: 24,
				theme: DARK_THEME,
				screen: () => "fullscreen",
				copySelection: text => copied.push(text),
			},
		);
		now += 1_000;

		// Border wheel and drag never scroll or copy the transcript behind the dialog.
		const topBorder = rowOf("Allow tool: write");
		mouse("press", topBorder, 2, "wheel-up");
		expect(term.backend.following).toBe(true);
		mouse("press", topBorder, 1);
		mouse("drag", topBorder, 12);
		mouse("release", topBorder, 12);
		expect(copied).toEqual([]);

		// Hovering a choice row applies selectedBg.
		const approveRow = rowOf("Approve Once");
		mouse("move", approveRow, 5, "none");
		term.render();
		expect(term.rows()[approveRow]).toContain(SELECTED_BG_SGR);

		// While drafting, Deny is highlighted: a single click on Approve highlights it without approving.
		click(approveRow);
		expect(answers).toEqual([]);
		expect(term.screen()[approveRow]).toContain("Approve Once");

		// A single click on an unselected grant row moves the highlight without approving.
		const grantRow = rowOf("Allow src/ this session");
		click(grantRow);
		expect(answers).toEqual([]);

		// Clicking Approve once highlights it without approving; clicking Approve a second time approves.
		click(approveRow);
		expect(answers).toEqual([]);
		click(approveRow);
		expect(answers).toEqual([{ kind: "once" }]);
	});

	it("ApprovalDialog: Enter confirms after a single click highlights Approve", () => {
		let now = 1_700_000_000_000;
		const answers: (ApprovalChoice | "deny")[] = [];
		const hasDraft = signal(true);
		term = createTestTerminal(
			() => ({
				main: <rows lines={TRANSCRIPT} />,
				dock: (
					<ApprovalDialog
						prompt={"Allow tool: bash\nCommand: ls"}
						options={{
							now: () => now,
							draft: { hasDraft, handleInput: () => {}, handlePaste: () => {} },
						}}
						onApprove={choice => void answers.push(choice)}
						onDeny={() => void answers.push("deny")}
					/>
				),
			}),
			{ columns: 70, rows: 20, theme: DARK_THEME, screen: () => "fullscreen" },
		);
		term.surface.focus(term.surface.dock()[0]!);
		now += 1_000;

		click(rowOf("Approve"));
		expect(answers).toEqual([]);
		term.press("enter");
		expect(answers).toEqual([{ kind: "once" }]);
	});

	it("AskDialog: highlights on select/wheel, picks on activate, toggles multi-select, hovers, and blocks transcript click-through", () => {
		const submitted: ExtensionAskDialogResult[] = [];
		const questions: ExtensionAskDialogQuestion[] = [
			{
				id: "q1",
				question: "Pick several?",
				multi: true,
				options: [{ label: "Alpha" }, { label: "Beta" }],
			},
			{
				id: "q2",
				question: "Proceed?",
				options: [{ label: "Yes" }, { label: "No" }],
			},
		];
		const model = new AskDialogModel(
			questions,
			{
				onSubmit: result => void submitted.push(result),
				onCancel() {},
				onPrompt: async () => undefined,
			},
			{ terminalRows: () => 24 },
		);
		term = createTestTerminal(
			() => ({
				main: <rows lines={TRANSCRIPT} />,
				dock: <AskDialog model={model} />,
			}),
			{ columns: 70, rows: 24, theme: DARK_THEME, screen: () => "fullscreen" },
		);

		// Border wheel does not scroll transcript.
		mouse("press", rowOf("Ask · 0 of 2 answered"), 2, "wheel-up");
		expect(term.backend.following).toBe(true);

		// Hover highlights an option row.
		const betaRow = rowOf("Beta");
		mouse("move", betaRow, 5, "none");
		term.render();
		expect(term.rows()[betaRow]).toContain(SELECTED_BG_SGR);

		// Multi-select: click 1 highlights Beta, click 2 checks Beta without submitting.
		click(betaRow);
		expect(model.states[0]!.cursor).toBe(1);
		expect([...model.states[0]!.selected]).toEqual([]);
		click(betaRow);
		expect([...model.states[0]!.selected]).toEqual(["Beta"]);
		expect(submitted).toEqual([]);

		// Wheel moves cursor without committing.
		mouse("press", betaRow, 5, "wheel-up");
		expect(model.states[0]!.cursor).toBe(0);
		expect(submitted).toEqual([]);

		// Move to q2 (single-select): click 1 highlights No, click 2 submits.
		model.openAt(1);
		model.touch();
		term.render();
		const noRow = rowOf("No");
		click(noRow);
		expect(model.states[1]!.cursor).toBe(1);
		expect(submitted).toEqual([]);
		click(noRow);
		expect(submitted).toHaveLength(1);
		const results = submitted[0]?.kind === "submit" ? submitted[0].results : [];
		expect(results.map(r => r.selectedOptions)).toEqual([["Beta"], ["No"]]);
	});

	it("HookSelector (inline card & picker sheet & confirm): routes list/picker hits, respects disabled rows, and blocks click-through", () => {
		const chosen: string[] = [];
		const mode = signal<"card" | "sheet" | "confirm">("card");
		term = createTestTerminal(
			() => ({
				main: <rows lines={TRANSCRIPT} />,
				dock: () => (
					<col>
						{mode() === "card" ? (
							<HookSelector
								title="Pick one"
								options={["First", "Disabled", "Third"]}
								disabledIndices={[1]}
								inline
								onSelect={label => void chosen.push(label)}
								onCancel={() => {}}
							/>
						) : mode() === "sheet" ? (
							<HookSelector
								title="Sheet pick"
								options={["One", "Two"]}
								onSelect={label => void chosen.push(label)}
								onCancel={() => {}}
							/>
						) : (
							<HookSelector
								title="Confirm action"
								options={["Yes", "No"]}
								inline
								confirm
								onSelect={label => void chosen.push(label)}
								onCancel={() => {}}
							/>
						)}
					</col>
				),
			}),
			{ columns: 70, rows: 24, theme: DARK_THEME, screen: () => "fullscreen" },
		);

		// Card mode: border wheel does not scroll transcript.
		mouse("press", rowOf("Pick one"), 2, "wheel-up");
		expect(term.backend.following).toBe(true);

		// Card mode: hover bands unselected row; disabled row click does not activate; wheel skips disabled row.
		const thirdRow = rowOf("Third");
		mouse("move", thirdRow, 6, "none");
		term.render();
		expect(term.rows()[thirdRow]).toContain(SELECTED_BG_SGR);
		click(rowOf("Disabled"));
		click(rowOf("Disabled"));
		expect(chosen).toEqual([]);
		mouse("press", rowOf("First"), 6, "wheel-down");
		expect(chosen).toEqual([]);
		// Cursor moved to "Third" via wheel, so clicking "Third" now activates it.
		click(thirdRow);
		expect(chosen).toEqual(["Third"]);

		// Sheet mode (<picker>): click unselected highlights, second click confirms; border wheel blocked.
		mode.set("sheet");
		term.render();
		mouse("press", rowOf("Sheet pick"), 2, "wheel-up");
		expect(term.backend.following).toBe(true);
		const twoRow = rowOf("Two");
		click(twoRow);
		expect(chosen).toEqual(["Third"]);
		click(twoRow);
		expect(chosen).toEqual(["Third", "Two"]);

		// Confirm mode (omp.overlay.hook-confirm): clicking option picks it directly; border wheel blocked.
		mode.set("confirm");
		term.render();
		mouse("press", rowOf("Confirm action"), 2, "wheel-up");
		expect(term.backend.following).toBe(true);
		click(rowOf("No"));
		expect(chosen).toEqual(["Third", "Two", "No"]);
	});
});

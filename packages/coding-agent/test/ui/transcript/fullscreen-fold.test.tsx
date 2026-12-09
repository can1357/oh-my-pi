/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterAll, afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createRoot, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { anchoredRows } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { type PaintImages, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/figures/presented";
import "../../../src/ui/styles/messages";
import "../../../src/ui/styles/tools";
import "../../../src/ui/styles/transcript/exec-run";
import "../../../src/ui/styles/transcript/read-group";
import "../../../src/ui/tools";
import { RequestTrace } from "../../../src/session/request-trace";
import { Transcript } from "../../../src/ui/shell/transcript";
import { ExecRun, ExecRunBlock } from "../../../src/ui/transcript/exec-run";
import { PresentedBlock } from "../../../src/ui/transcript/figures";
import { AdvisorMessage } from "../../../src/ui/transcript/messages/advisor-message";
import { AssistantMessageBlock } from "../../../src/ui/transcript/messages/assistant-message";
import { HookMessageBlock } from "../../../src/ui/transcript/messages/frame";
import { LateDiagnostics } from "../../../src/ui/transcript/messages/late-diagnostics";
import { TtsrNotice } from "../../../src/ui/transcript/messages/notices";
import { ToolActivity } from "../../../src/ui/transcript/messages/panel";
import { SkillMessage } from "../../../src/ui/transcript/messages/skill-message";
import { CompactionSummaryBlock } from "../../../src/ui/transcript/messages/summaries";
import { ReadGroup, ReadGroupBlock } from "../../../src/ui/transcript/read-group";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { assistantMessage } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
const DARK = loadThemeSync("dark");
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
let activeTerm: TestTerminal | undefined;
const activeTranscripts: Transcript[] = [];
const activeTraces: RequestTrace[] = [];

function mouse(
	term: TestTerminal,
	action: MouseEvent["action"],
	row: number,
	col: number,
	button: MouseEvent["button"] = "left",
	mods: MouseEvent["mods"] = [],
): void {
	term.mouse({ action, row, col, button, mods });
}

function click(term: TestTerminal, row: number, col: number): void {
	mouse(term, "press", row, col);
	mouse(term, "release", row, col);
}

afterAll(() => setCurrentTheme(restoreTheme));

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	setCurrentTheme(DARK);
});

afterEach(() => {
	activeTerm?.dispose();
	activeTerm = undefined;
	for (const transcript of activeTranscripts.splice(0)) transcript.clear();
	for (const trace of activeTraces.splice(0)) trace.end();
	setSystemTime();
	resetSettingsForTest();
});

describe("fullscreen transcript click-to-fold", () => {
	it("folds and unfolds individual thinking blocks while keeping streaming state and selection intact", () => {
		const copied: string[] = [];
		const msg = signal<AssistantMessage>(
			assistantMessage(
				[
					{ type: "thinking", thinking: "first thought line one\nfirst thought line two", duration: 4000 },
					{ type: "text", text: "Middle prose." },
					{ type: "thinking", thinking: "second thought detail", duration: 2000 },
					{ type: "text", text: "Final answer." },
				],
				{ timestamp: 1_700_000_000_000 },
			),
		);
		const hideThinking = signal(false);
		const term = (activeTerm = createTestTerminal(
			() => ({
				main: <AssistantMessageBlock model={{ message: msg, finalized: true, hideThinking }} />,
				dock: <rows lines={["composer"]} />,
			}),
			{
				columns: 80,
				rows: 20,
				theme: DARK,
				screen: () => "fullscreen",
				copySelection: text => copied.push(text),
			},
		));

		// Expanded thinking shows a structured `▾ Thought` header row above italic prose; clicking prose selects without folding.
		const headerRow = term.screen().findIndex(line => line.includes("Thought for 4s"));
		const firstRow = term.screen().findIndex(line => line.includes("first thought line one"));
		expect(headerRow).toBeGreaterThanOrEqual(0);
		expect(firstRow).toBe(headerRow + 1);
		expect(term.screen().some(line => line.includes("second thought detail"))).toBe(true);

		// Dragging across thinking prose copies text without folding.
		const dragCol = term.screen()[firstRow]!.indexOf("first");
		mouse(term, "press", firstRow, dragCol);
		mouse(term, "drag", firstRow, dragCol + 12);
		mouse(term, "release", firstRow, dragCol + 12);
		expect(copied.at(-1)).toContain("first");
		expect(term.screen().some(line => line.includes("first thought line one"))).toBe(true);

		// Click while selection is active clears selection first without folding.
		click(term, headerRow, 4);
		expect(term.backend.copySelection()).toBe(false);
		expect(term.screen().some(line => line.includes("first thought line one"))).toBe(true);

		// Single/double/triple clicks on default-expanded thinking prose select words/lines and never fold.
		term.tick(600);
		const firstWordCol = term.screen()[firstRow]!.indexOf("thought") + 1;
		click(term, firstRow, firstWordCol);
		expect(term.screen().some(line => line.includes("first thought line one"))).toBe(true);
		click(term, firstRow, firstWordCol);
		expect(copied.at(-1)).toBe("thought");
		click(term, firstRow, firstWordCol);
		expect(copied.at(-1)).toContain("first thought line one");
		expect(term.screen().some(line => line.includes("first thought line one"))).toBe(true);
		term.backend.extendSelection("clear");
		term.render();

		// Clean click on the structured thinking header folds ONLY that block to a placeholder row.
		term.tick(600);
		const expandedHeaderText = term.screen()[headerRow]!;
		click(term, headerRow, 4);
		expect(term.screen().some(line => line.includes("first thought line one"))).toBe(false);
		expect(term.screen().some(line => line.includes("Thought for 4s"))).toBe(true);
		expect(term.screen().some(line => line.includes("second thought detail"))).toBe(true);

		// Clicking the collapsed placeholder expands it with the exact same structured header row.
		const placeholderRow = term.screen().findIndex(line => line.includes("Thought for 4s"));
		click(term, placeholderRow, 4);
		expect(term.screen().some(line => line.includes("first thought line one"))).toBe(true);
		const expandedHeaderRow = term.screen().findIndex(line => line.includes("Thought for 4s"));
		expect(expandedHeaderRow).toBeGreaterThanOrEqual(0);
		expect(term.screen()[expandedHeaderRow]).toBe(expandedHeaderText);

		// Double-clicking a word and triple-clicking in the manually-expanded thinking body selects without collapsing.
		const bodyRow = term.screen().findIndex(line => line.includes("first thought line two"));
		const wordCol = term.screen()[bodyRow]!.indexOf("thought") + 1;
		click(term, bodyRow, wordCol);
		click(term, bodyRow, wordCol);
		expect(copied.at(-1)).toBe("thought");
		click(term, bodyRow, wordCol);
		expect(copied.at(-1)).toContain("first thought line two");
		expect(term.screen().some(line => line.includes("first thought line two"))).toBe(true);
		term.backend.extendSelection("clear");
		term.render();

		// Clicking the expanded header collapses it again; global Ctrl+T (hideThinking) supersedes manual state.
		term.tick(600);
		click(term, expandedHeaderRow, 4);
		expect(term.screen().some(line => line.includes("first thought line one"))).toBe(false);
		hideThinking.set(true);
		term.render();
		expect(term.screen().some(line => line.includes("Thought for 4s"))).toBe(false);
		expect(term.screen().some(line => line.includes("second thought detail"))).toBe(false);
		hideThinking.set(false);
		term.render();
		expect(term.screen().some(line => line.includes("first thought line one"))).toBe(true);
	});

	it("keeps manual thinking fold state across streaming deltas and lets hidden live thinking expand on click", () => {
		const msg = signal<AssistantMessage>(
			assistantMessage([{ type: "thinking", thinking: "step 1 reasoning" }], { timestamp: 1_700_000_000_000 }),
		);
		const transient = signal(true);
		const finalized = signal(false);
		const hideThinking = signal(true);
		const term = (activeTerm = createTestTerminal(
			() => ({
				main: <AssistantMessageBlock model={{ message: msg, transient, finalized, hideThinking, now: () => 0 }} />,
				dock: <rows lines={["composer"]} />,
			}),
			{ columns: 80, rows: 16, theme: DARK, screen: () => "fullscreen" },
		));

		// Hidden live thinking draws the pulsing Thinking line; clicking it unfolds in place.
		const pulseRow = term.screen().findIndex(line => line.includes("Thinking"));
		expect(pulseRow).toBeGreaterThanOrEqual(0);
		expect(term.screen().some(line => line.includes("step 1 reasoning"))).toBe(false);

		click(term, pulseRow, 4);
		expect(term.screen().some(line => line.includes("step 1 reasoning"))).toBe(true);

		// Streaming deltas and finalization preserve the manually expanded state.
		msg.set(
			assistantMessage([{ type: "thinking", thinking: "step 1 reasoning\nstep 2 reasoning" }], {
				timestamp: 1_700_000_000_000,
			}),
		);
		term.render();
		expect(term.screen().some(line => line.includes("step 2 reasoning"))).toBe(true);

		msg.set(
			assistantMessage(
				[
					{ type: "thinking", thinking: "step 1 reasoning\nstep 2 reasoning", duration: 3000 },
					{ type: "text", text: "Done." },
				],
				{ timestamp: 1_700_000_000_000 },
			),
		);
		transient.set(false);
		finalized.set(true);
		term.render();
		expect(term.screen().some(line => line.includes("step 2 reasoning"))).toBe(true);

		// Clicking the expanded header collapses it to a clickable placeholder (rather than dropping it).
		const headRow = term.screen().findIndex(line => line.includes("Thought for 3s"));
		expect(headRow).toBeGreaterThanOrEqual(0);
		click(term, headRow, 4);
		expect(term.screen().some(line => line.includes("step 2 reasoning"))).toBe(false);
		expect(term.screen().some(line => line.includes("Thought for 3s"))).toBe(true);
	});

	it("expands and collapses bash, eval, and concise tool cards on click while preserving manual fold across partial updates", () => {
		const copied: string[] = [];
		const longOutput = Array.from({ length: 24 }, (_, i) => `out-line-${i}`).join("\n");

		const bashCall = new ToolCall({
			id: "b1",
			name: "bash",
			args: { command: "seq 0 23" },
			shellVisualization: false,
		});
		bashCall.setArgsComplete();
		bashCall.setExecutionStarted();
		bashCall.updateResult({ content: [{ type: "text", text: longOutput }] }, true);

		const evalCall = new ToolCall({
			id: "e1",
			name: "eval",
			args: { language: "python", code: "for i in range(24): print(i)" },
		});
		evalCall.setArgsComplete();
		evalCall.setExecutionStarted();
		evalCall.updateResult(
			{
				content: [{ type: "text", text: longOutput }],
				details: {
					cells: [
						{
							language: "python",
							title: "Eval Cell",
							code: "for i in range(24): print(i)",
							status: "complete",
							output: longOutput,
						},
					],
				},
			},
			false,
		);
		evalCall.seal();

		const conciseCall = new ToolCall({
			id: "c1",
			name: "bash",
			args: { command: "echo concise-target" },
			shellVisualization: false,
		});
		conciseCall.setArgsComplete();
		conciseCall.setExecutionStarted();
		conciseCall.updateResult({ content: [{ type: "text", text: "concise-output-body" }] }, false);
		conciseCall.seal();
		conciseCall.setPresentation("concise");

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: [<ToolBlock call={bashCall} />, <ToolBlock call={evalCall} />, <ToolBlock call={conciseCall} />],
				dock: <rows lines={["composer"]} />,
			}),
			{
				columns: 90,
				rows: 45,
				theme: DARK,
				screen: () => "fullscreen",
				copySelection: text => copied.push(text),
			},
		));

		// Bash card starts collapsed (out-line-0 hidden); double/triple-clicking the command selects text without expanding,
		// while clicking its `│ $ ` prefix (or top border) expands it.
		expect(term.screen().some(line => line.includes("out-line-0"))).toBe(false);
		const bashCmdRow = term.screen().findIndex(line => line.includes("$ seq 0 23"));
		expect(bashCmdRow).toBeGreaterThanOrEqual(0);
		const bashWordCol = term.screen()[bashCmdRow]!.indexOf("seq") + 1;
		click(term, bashCmdRow, bashWordCol);
		click(term, bashCmdRow, bashWordCol);
		expect(copied.at(-1)).toBe("seq");
		click(term, bashCmdRow, bashWordCol);
		expect(copied.at(-1)).toContain("$ seq 0 23");
		expect(term.screen().some(line => line.includes("out-line-0"))).toBe(false);
		term.backend.extendSelection("clear");
		term.render();
		term.tick(600);
		click(term, bashCmdRow, 2);
		expect(term.screen().some(line => line.includes("out-line-0"))).toBe(true);

		// A subsequent partial/final result does not reset the manual expanded state.
		bashCall.updateResult({ content: [{ type: "text", text: `${longOutput}\nout-line-24` }] }, false);
		bashCall.seal();
		term.render();
		expect(term.screen().some(line => line.includes("out-line-0"))).toBe(true);
		expect(term.screen().some(line => line.includes("out-line-24"))).toBe(true);

		// Double-clicking a word inside the bash output selects it without collapsing the card.
		const outRow = term.screen().findIndex(line => line.includes("out-line-0"));
		const outCol = term.screen()[outRow]!.indexOf("out-line-0") + 1;
		click(term, outRow, outCol);
		click(term, outRow, outCol);
		expect(copied.at(-1)).toBe("out-line-0");
		expect(term.screen().some(line => line.includes("out-line-0"))).toBe(true);
		term.backend.extendSelection("clear");
		term.render();

		// Clicking the bash prefix collapses it again; clicking its earlier-lines hint re-expands it.
		const bashHeaderAgain = term.screen().findIndex(line => line.includes("$ seq 0 23"));
		click(term, bashHeaderAgain, 2);
		expect(term.screen().some(line => line.includes("out-line-0"))).toBe(false);
		const bashHintRow = term.screen().findIndex(line => line.includes("earlier lines"));
		expect(bashHintRow).toBeGreaterThanOrEqual(0);
		click(term, bashHintRow, 6);
		expect(term.screen().some(line => line.includes("out-line-0"))).toBe(true);
		click(
			term,
			term.screen().findIndex(line => line.includes("$ seq 0 23")),
			2,
		);
		expect(term.screen().some(line => line.includes("out-line-0"))).toBe(false);

		// Eval card expands its cell output on header click and collapses back.
		const evalHeaderRow = term.screen().findIndex(line => line.includes("Eval Cell"));
		expect(evalHeaderRow).toBeGreaterThanOrEqual(0);
		expect(
			term
				.screen()
				.slice(evalHeaderRow)
				.some(line => line.includes("out-line-0")),
		).toBe(false);
		click(term, evalHeaderRow, 6);
		expect(
			term
				.screen()
				.slice(evalHeaderRow)
				.some(line => line.includes("out-line-0")),
		).toBe(true);
		click(term, evalHeaderRow, 6);
		expect(
			term
				.screen()
				.slice(evalHeaderRow)
				.some(line => line.includes("out-line-0")),
		).toBe(false);

		// Concise row unfolds into the full card on click and folds back to concise on header click.
		const conciseRow = term.screen().findIndex(line => line.includes("concise-target"));
		expect(conciseRow).toBeGreaterThanOrEqual(0);
		expect(term.screen().some(line => line.includes("concise-output-body"))).toBe(false);
		click(term, conciseRow, 6);
		expect(term.screen().some(line => line.includes("concise-output-body"))).toBe(true);
		const unfoldedCmdRow = term.screen().findIndex(line => line.includes("$ echo concise-target"));
		expect(unfoldedCmdRow).toBeGreaterThanOrEqual(0);
		click(term, unfoldedCmdRow, 2);
		expect(term.screen().some(line => line.includes("concise-output-body"))).toBe(false);
	});

	it("toggles individual previews, whole read groups, and concise read rows on click", () => {
		const copied: string[] = [];
		const codeA = Array.from({ length: 12 }, (_, i) => `const a${i} = ${i};`).join("\n");
		const codeB = Array.from({ length: 12 }, (_, i) => `const b${i} = ${i};`).join("\n");
		const group = new ReadGroup({ showContentPreview: true });
		group.updateArgs({ path: "src/a.ts" }, "a");
		group.updateResult(
			{ content: [{ type: "text", text: codeA }], details: { displayContent: { text: codeA } } },
			false,
			"a",
		);
		group.updateArgs({ path: "src/b.ts" }, "b");
		group.updateResult(
			{ content: [{ type: "text", text: codeB }], details: { displayContent: { text: codeB } } },
			false,
			"b",
		);

		const conciseGroup = new ReadGroup({ showContentPreview: false });
		conciseGroup.setPresenter(() => "concise");
		conciseGroup.updateArgs({ path: "src/concise.ts" }, "c1");
		conciseGroup.updateResult({ content: [{ type: "text", text: "ok" }] }, false, "c1");
		conciseGroup.seal();

		const singleGroup = new ReadGroup({ showContentPreview: true });
		singleGroup.updateArgs({ path: "src/single.ts" }, "s1");
		singleGroup.updateResult(
			{ content: [{ type: "text", text: codeA }], details: { displayContent: { text: codeA } } },
			false,
			"s1",
		);
		singleGroup.seal();

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: [
					() => ReadGroupBlock({ group })(),
					() => ReadGroupBlock({ group: conciseGroup })(),
					() => ReadGroupBlock({ group: singleGroup })(),
				],
				dock: <rows lines={["composer"]} />,
			}),
			{ columns: 80, rows: 45, theme: DARK, screen: () => "fullscreen", copySelection: text => copied.push(text) },
		));

		// Both previews start collapsed (line 11 hidden).
		expect(term.screen().some(line => line.includes("a11"))).toBe(false);
		expect(term.screen().some(line => line.includes("b11"))).toBe(false);

		// Double/triple-clicking file A's path text selects words/rows without expanding, while clicking its `✓` glyph expands ONLY file A.
		const aHeader = term.screen().findIndex(line => line.includes("Read src/a.ts"));
		expect(aHeader).toBeGreaterThanOrEqual(0);
		const aPathCol = term.screen()[aHeader]!.indexOf("src/a.ts") + 4;
		click(term, aHeader, aPathCol);
		click(term, aHeader, aPathCol);
		expect(copied.at(-1)).toBe("src/a.ts");
		click(term, aHeader, aPathCol);
		expect(copied.at(-1)).toContain("Read src/a.ts");
		expect(term.screen().some(line => line.includes("a11"))).toBe(false);
		term.backend.extendSelection("clear");
		term.render();
		term.tick(600);
		click(term, aHeader, 1);
		expect(term.screen().some(line => line.includes("a11"))).toBe(true);
		expect(term.screen().some(line => line.includes("b11"))).toBe(false);

		// Sealing/updating does not reset file A's manual expansion.
		group.seal();
		term.render();
		expect(term.screen().some(line => line.includes("a11"))).toBe(true);

		// Clicking the `Read (2)` group header collapses the whole group; clicking again expands both.
		const groupHeader = term.screen().findIndex(line => line.includes("Read (2)"));
		expect(groupHeader).toBeGreaterThanOrEqual(0);
		click(term, groupHeader, 4);
		expect(term.screen().some(line => line.includes("a11"))).toBe(false);
		expect(term.screen().some(line => line.includes("b11"))).toBe(false);
		click(term, groupHeader, 4);
		expect(term.screen().some(line => line.includes("a11"))).toBe(true);
		expect(term.screen().some(line => line.includes("b11"))).toBe(true);

		// Concise read opens on click and folds back to concise on icon click while path text stays selectable.
		const conciseRow = term.screen().findIndex(line => line.includes("concise.ts"));
		expect(conciseRow).toBeGreaterThanOrEqual(0);
		const conciseBefore = term.screen()[conciseRow]!;
		click(term, conciseRow, 4);
		expect(term.screen()[conciseRow]).toContain("Read src/concise.ts");
		expect(term.screen()[conciseRow]).not.toBe(conciseBefore);
		const conciseWordCol = term.screen()[conciseRow]!.indexOf("concise.ts") + 2;
		click(term, conciseRow, conciseWordCol);
		click(term, conciseRow, conciseWordCol);
		expect(copied.at(-1)).toBe("src/concise.ts");
		expect(term.screen()[conciseRow]).toContain("Read src/concise.ts");
		term.backend.extendSelection("clear");
		term.render();
		term.tick(600);
		click(term, conciseRow, 1);
		expect(term.screen()[conciseRow]).toBe(conciseBefore);

		// Single-file ReadGroup preview toggles via its top border/icon prefix while keeping path text selectable.
		const singleRow = term.screen().findIndex(line => line.includes("Read src/single.ts"));
		expect(singleRow).toBeGreaterThanOrEqual(0);
		click(term, singleRow, 5);
		expect(singleGroup.entries()[0]?.expanded).toBe(true);
		expect(term.screen().slice(singleRow).join("\n")).toContain("a5");
		click(term, singleRow, 5);
		expect(singleGroup.entries()[0]?.expanded).toBe(false);
		expect(term.screen().slice(singleRow).join("\n")).not.toContain("a5");
	});

	it("expands and collapses user ! exec runs on click while keeping manual state across streaming output", () => {
		const copied: string[] = [];
		const run = new ExecRun({ kind: "bash", source: "seq 0 29" });
		run.appendOutput(Array.from({ length: 25 }, (_, i) => `exec-row-${i}`).join("\n"));

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: <ExecRunBlock run={run} />,
				dock: <rows lines={["composer"]} />,
			}),
			{
				columns: 80,
				rows: 40,
				theme: DARK,
				screen: () => "fullscreen",
				copySelection: text => copied.push(text),
			},
		));

		// Collapsed run shows tail 20 lines (exec-row-0 hidden).
		expect(term.screen().some(line => line.includes("exec-row-0"))).toBe(false);
		const cmdRow = term.screen().findIndex(line => line.includes("$ seq 0 29"));
		expect(cmdRow).toBeGreaterThanOrEqual(0);

		// Double/triple-clicking the command text selects without toggling; clicking the ` $ ` prefix expands and stays expanded.
		const execWordCol = term.screen()[cmdRow]!.indexOf("seq") + 1;
		click(term, cmdRow, execWordCol);
		click(term, cmdRow, execWordCol);
		expect(copied.at(-1)).toBe("seq");
		click(term, cmdRow, execWordCol);
		expect(copied.at(-1)).toContain("$ seq 0 29");
		expect(term.screen().some(line => line.includes("exec-row-0"))).toBe(false);
		term.backend.extendSelection("clear");
		term.render();
		term.tick(600);
		click(term, cmdRow, 1);
		expect(term.screen().some(line => line.includes("exec-row-0"))).toBe(true);

		run.appendOutput("\nexec-row-25\nexec-row-26");
		run.setComplete(0, false);
		term.render();
		expect(term.screen().some(line => line.includes("exec-row-0"))).toBe(true);
		expect(term.screen().some(line => line.includes("exec-row-26"))).toBe(true);

		// Double-clicking a word in output selects text without collapsing.
		const outRow = term.screen().findIndex(line => line.includes("exec-row-0"));
		const outCol = term.screen()[outRow]!.indexOf("exec-row-0") + 1;
		click(term, outRow, outCol);
		click(term, outRow, outCol);
		expect(copied.at(-1)).toBe("exec-row-0");
		expect(term.screen().some(line => line.includes("exec-row-0"))).toBe(true);
		term.backend.extendSelection("clear");
		term.render();

		// Click prompt prefix to collapse, then click `… N more lines` hint to expand again.
		click(term, cmdRow, 1);
		expect(term.screen().some(line => line.includes("exec-row-0"))).toBe(false);
		const hintRow = term.screen().findIndex(line => line.includes("more lines"));
		expect(hintRow).toBeGreaterThanOrEqual(0);
		click(term, hintRow, 5);
		expect(term.screen().some(line => line.includes("exec-row-0"))).toBe(true);
	});

	it("keeps terminal-only fold metadata off the native TSP wire description", () => {
		const msg = signal<AssistantMessage>(
			assistantMessage(
				[
					{ type: "thinking", thinking: "wire check", duration: 1000 },
					{ type: "text", text: "hi" },
				],
				{
					timestamp: 1_700_000_000_000,
				},
			),
		);
		const conciseTool = new ToolCall({
			id: "wire-t1",
			name: "bash",
			args: { command: "echo wire" },
			shellVisualization: false,
		});
		conciseTool.setArgsComplete();
		conciseTool.setExecutionStarted();
		conciseTool.updateResult({ content: [{ type: "text", text: "wire-body" }] }, false);
		conciseTool.seal();
		conciseTool.setPresentation("concise");
		conciseTool.toggle(false);

		const readGroup = new ReadGroup({ showContentPreview: true });
		readGroup.setPresenter(() => "concise");
		readGroup.updateArgs({ path: "src/wire.ts" }, "rg1");
		readGroup.updateResult(
			{
				content: [{ type: "text", text: "line 1\nline 2" }],
				details: { displayContent: { text: "line 1\nline 2" } },
			},
			false,
			"rg1",
		);
		readGroup.seal();
		readGroup.toggle("crg1", false);

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: [
					<AssistantMessageBlock model={{ message: msg, finalized: true }} />,
					<ToolBlock call={conciseTool} />,
					() => ReadGroupBlock({ group: readGroup })(),
				],
				dock: <rows lines={["composer"]} />,
			}),
			{ columns: 80, rows: 20, theme: DARK, screen: () => "fullscreen" },
		));
		click(term, 0, 3);
		const env = staticEnvironment(DARK);
		const assistantDesc = describeTree(term.surface.main()[0]!, env, 80);
		const assistantJson = JSON.stringify(assistantDesc);
		expect(assistantJson).not.toContain('"manualFold"');
		expect(assistantJson).not.toContain('"label"');
		expect(assistantJson).toContain('"collapsible":true');
		expect(assistantJson).toContain('"collapsed":true');

		const toolJson = JSON.stringify(describeTree(term.surface.main()[1]!, env, 80));
		expect(toolJson).not.toContain('"foldable"');

		const readJson = JSON.stringify(describeTree(term.surface.main()[2]!, env, 80));
		expect(readJson).not.toContain('"foldable"');
		expect(readJson).not.toContain('"previews"');
	});

	it("toggles todo, streaming write/edit/ask, and running wait under Ctrl+O on the first click", () => {
		// 1. Todo tool (view.open = true natively, collapsed by term.expanded on terminal).
		const todoCall = new ToolCall({ id: "td1", name: "todo", args: { op: "init" } });
		todoCall.setArgsComplete();
		todoCall.setExecutionStarted();
		todoCall.updateResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: {
					phases: [
						{
							name: "Phase 1",
							tasks: Array.from({ length: 12 }, (_, i) => ({
								content: `todo-item-${i}`,
								status: i === 0 ? "in_progress" : "pending",
							})),
						},
					],
				},
			},
			false,
		);
		todoCall.seal();

		// 2. Streaming write tool (streamsBody = true).
		const writeLines = Array.from({ length: 20 }, (_, i) => `const writeLine${i} = ${i};`).join("\n");
		const writeCall = new ToolCall({
			id: "w1",
			name: "write",
			args: { path: "src/streamed.ts", content: writeLines },
		});
		writeCall.setExecutionStarted();

		// 3. Streaming edit tool (streamsBody = true with streamed diff preview).
		const diffLines = Array.from({ length: 18 }, (_, i) => `+${i + 1}|const editLine${i} = ${i};`).join("\n");
		const editCall = new ToolCall({
			id: "ed1",
			name: "edit",
			args: { path: "src/edited.ts", op: "update", diff: diffLines },
		});
		editCall.setExecutionStarted();

		// 4. Streaming ask tool (streamsBody = true with streamed HTML form draft).
		const askHtml = `<form>${Array.from({ length: 24 }, (_, i) => `<p>ask-draft-line-${i}</p>`).join("")}</form>`;
		const askCall = new ToolCall({ id: "ask1", name: "ask", args: { html: askHtml } });

		// 5. Running wait tool with global Ctrl+O enabled (view.folded = true natively, expanded by term.expanded).
		const waitCall = new ToolCall({ id: "wt1", name: "wait", args: {} });
		waitCall.setArgsComplete();
		waitCall.setExecutionStarted();
		waitCall.updateResult(
			{
				content: [{ type: "text", text: "waiting" }],
				details: {
					jobs: [
						{ id: "job-done", type: "bash", status: "completed", label: "build", durationMs: 1200, exitCode: 0 },
						{ id: "job-run", type: "bash", status: "running", label: "test", durationMs: 500 },
					],
					agents: [],
				},
			},
			true,
		);
		waitCall.setExpanded(true);

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: [
					<ToolBlock call={todoCall} />,
					<ToolBlock call={writeCall} />,
					<ToolBlock call={editCall} />,
					<ToolBlock call={askCall} />,
					<ToolBlock call={waitCall} />,
				],
				dock: <rows lines={["composer"]} />,
			}),
			{ columns: 90, rows: 120, theme: DARK, screen: () => "fullscreen" },
		));

		// Todo starts collapsed (todo-item-11 hidden); FIRST click on header expands it immediately.
		expect(term.screen().some(line => line.includes("todo-item-11"))).toBe(false);
		const todoHead = term.screen().findIndex(line => line.includes("Todo 12 tasks"));
		expect(todoHead).toBeGreaterThanOrEqual(0);
		click(term, todoHead, 6);
		expect(term.screen().some(line => line.includes("todo-item-11"))).toBe(true);
		// Second click collapses it back; clicking `… N more todos` expands again.
		click(term, todoHead, 6);
		expect(term.screen().some(line => line.includes("todo-item-11"))).toBe(false);
		const todoHint = term.screen().findIndex(line => line.includes("more todos"));
		expect(todoHint).toBeGreaterThan(todoHead);
		click(term, todoHint, 6);
		expect(term.screen().some(line => line.includes("todo-item-11"))).toBe(true);
		click(term, todoHead, 6);

		// Streaming write starts collapsed to last 12 lines (writeLine0 hidden); FIRST click on `╭─── ` border prefix expands immediately.
		expect(term.screen().some(line => line.includes("writeLine0"))).toBe(false);
		const writeHead = term.screen().findIndex(line => line.includes("Write:"));
		expect(writeHead).toBeGreaterThanOrEqual(0);
		click(term, writeHead, 2);
		expect(term.screen().some(line => line.includes("writeLine0"))).toBe(true);
		click(term, writeHead, 2);
		expect(term.screen().some(line => line.includes("writeLine0"))).toBe(false);
		const writeHint = term.screen().findIndex(line => line.includes("earlier lines"));
		expect(writeHint).toBeGreaterThan(writeHead);
		click(term, writeHint, 6);
		expect(term.screen().some(line => line.includes("writeLine0"))).toBe(true);
		click(term, writeHead, 2);

		// Streaming edit starts collapsed to last 10 lines (editLine0 hidden); FIRST click on `╭─── ` border prefix expands immediately.
		expect(term.screen().some(line => line.includes("editLine0"))).toBe(false);
		const editHead = term.screen().findIndex(line => line.includes("Edit:"));
		expect(editHead).toBeGreaterThanOrEqual(0);
		click(term, editHead, 2);
		expect(term.screen().some(line => line.includes("editLine0"))).toBe(true);
		click(term, editHead, 2);
		expect(term.screen().some(line => line.includes("editLine0"))).toBe(false);

		// Streaming ask starts collapsed to last 20 lines (ask-draft-line-0 hidden); FIRST click expands immediately.
		expect(term.screen().some(line => line.includes("ask-draft-line-0"))).toBe(false);
		const askHead = term.screen().findIndex(line => line.includes("Ask"));
		expect(askHead).toBeGreaterThanOrEqual(0);
		click(term, askHead, 6);
		expect(term.screen().some(line => line.includes("ask-draft-line-0"))).toBe(true);
		click(term, askHead, 6);
		expect(term.screen().some(line => line.includes("ask-draft-line-0"))).toBe(false);

		// Running wait with Ctrl+O on draws the expanded tree (`├─` / `└─` and `waiting on`); clicking its icon collapses to compact log.
		const waitHead = term.screen().findIndex(line => line.includes("waiting on"));
		expect(waitHead).toBeGreaterThanOrEqual(0);
		click(term, waitHead, 1);
		expect(term.screen().some(line => line.includes("still running"))).toBe(true);
	});

	it("folds individual concise tools back under global Ctrl+O and resets all blocks on global Ctrl+O toggle", () => {
		const bodyCall = new ToolCall({
			id: "co1",
			name: "bash",
			args: { command: "echo first-concise" },
			shellVisualization: false,
		});
		bodyCall.setArgsComplete();
		bodyCall.setExecutionStarted();
		bodyCall.updateResult({ content: [{ type: "text", text: "first-concise-body" }] }, false);
		bodyCall.seal();
		bodyCall.setPresentation("concise");

		// A concise tool whose full view has no body (relies on term.foldable to fold back).
		const bodylessCall = new ToolCall({
			id: "co2",
			name: "write",
			args: { path: "src/empty.ts", content: "" },
		});
		bodylessCall.setArgsComplete();
		bodylessCall.setExecutionStarted();
		bodylessCall.updateResult({ content: [{ type: "text", text: "ok" }] }, false);
		bodylessCall.seal();
		bodylessCall.setPresentation("concise");

		// Global Ctrl+O opens both to full cards.
		bodyCall.setExpanded(true);
		bodylessCall.setExpanded(true);

		const readGroup = new ReadGroup({ showContentPreview: true });
		readGroup.updateArgs({ path: "src/ctrl-o.ts" }, "r1");
		const readBody = Array.from({ length: 10 }, (_, i) => `read-line-${i}`).join("\n");
		readGroup.updateResult(
			{ content: [{ type: "text", text: readBody }], details: { displayContent: { text: readBody } } },
			false,
			"r1",
		);
		readGroup.seal();

		const run = new ExecRun({ kind: "eval", language: "python", source: "print('eval-run')" });
		run.appendOutput(Array.from({ length: 24 }, (_, i) => `eval-out-${i}`).join("\n"));
		run.setComplete(0, false);

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: [
					<ToolBlock call={bodyCall} />,
					<ToolBlock call={bodylessCall} />,
					() => ReadGroupBlock({ group: readGroup })(),
					<ExecRunBlock run={run} />,
				],
				dock: <rows lines={["composer"]} />,
			}),
			{ columns: 90, rows: 65, theme: DARK, screen: () => "fullscreen" },
		));

		// Both concise tools are expanded under Ctrl+O.
		expect(term.screen().some(line => line.includes("first-concise-body"))).toBe(true);
		expect(term.screen().some(line => line.includes("Write:"))).toBe(true);

		// Clicking ONLY bodyCall's prefix folds it back to concise while bodylessCall stays full.
		const firstHead = term.screen().findIndex(line => line.includes("$ echo first-concise"));
		click(term, firstHead, 2);
		expect(term.screen().some(line => line.includes("first-concise-body"))).toBe(false);
		expect(term.screen().some(line => line.includes("Write:"))).toBe(true);

		// Clicking bodylessCall's header folds it back to concise too.
		const secondHead = term.screen().findIndex(line => line.includes("Write:"));
		click(term, secondHead, 6);
		expect(term.screen().some(line => line.includes("Write:"))).toBe(false);

		// Clicking bodyCall's concise row re-expands it while Ctrl+O is still active.
		const firstConcise = term.screen().findIndex(line => line.includes("first-concise"));
		click(term, firstConcise, 6);
		expect(term.screen().some(line => line.includes("first-concise-body"))).toBe(true);

		// Global Ctrl+O off resets both concise tools uniformly back to concise.
		bodyCall.setExpanded(false);
		bodylessCall.setExpanded(false);
		term.render();
		expect(term.screen().some(line => line.includes("first-concise-body"))).toBe(false);
		expect(term.screen().some(line => line.includes("Write:"))).toBe(false);

		// ReadGroup and $ eval ExecRun: manual click state is superseded by global setExpanded (Ctrl+O).
		const readHead = term.screen().findIndex(line => line.includes("Read src/ctrl-o.ts"));
		click(term, readHead, 6);
		expect(term.screen().some(line => line.includes("read-line-9"))).toBe(true);
		readGroup.setExpanded(false);
		term.render();
		expect(term.screen().some(line => line.includes("read-line-9"))).toBe(false);

		// $ eval ExecRun toggles via `>>>` prefix and `more lines` hint, then resets on setExpanded.
		expect(term.screen().some(line => line.includes("eval-out-0"))).toBe(false);
		const evalCmdRow = term.screen().findIndex(line => line.includes(">>>"));
		expect(evalCmdRow).toBeGreaterThanOrEqual(0);
		click(term, evalCmdRow, 2);
		expect(term.screen().some(line => line.includes("eval-out-0"))).toBe(true);
		run.setExpanded(false);
		term.render();
		expect(term.screen().some(line => line.includes("eval-out-0"))).toBe(false);
		const evalHintRow = term.screen().findIndex((line, i) => i > evalCmdRow && line.includes("more lines"));
		expect(evalHintRow).toBeGreaterThan(evalCmdRow);
		click(term, evalHintRow, 6);
		expect(term.screen().some(line => line.includes("eval-out-0"))).toBe(true);
	});

	it("avoids false toggles on content matching hint text, supports multi-cell eval/edit, and keeps bottom-border toggles above inline images", () => {
		// 1. Source/output containing literal hint text must never trigger expansion on click.
		const trickyLines = [
			"const hint1 = 'Ctrl+O: Expand';",
			"const hint2 = '… 5 more lines (Ctrl+O to expand)';",
			"… 5 more lines",
			"line 4",
			"line 5",
			"line 6",
		].join("\n");
		const readGroup = new ReadGroup({ showContentPreview: true });
		readGroup.updateArgs({ path: "src/block.ts" }, "rg-tricky");
		readGroup.updateResult(
			{ content: [{ type: "text", text: trickyLines }], details: { displayContent: { text: trickyLines } } },
			false,
			"rg-tricky",
		);
		readGroup.seal();

		const bashCall = new ToolCall({
			id: "b-tricky",
			name: "bash",
			args: { command: "cat block.ts" },
			shellVisualization: false,
		});
		bashCall.setArgsComplete();
		bashCall.setExecutionStarted();
		const bashOut = [
			...Array.from({ length: 18 }, (_, i) => `earlier-${i}`),
			"const a = 'Ctrl+O: Expand';",
			"… 5 more lines",
		].join("\n");
		bashCall.updateResult({ content: [{ type: "text", text: bashOut }] }, false);
		bashCall.seal();

		// 2. Multi-cell eval: clicking the SECOND cell's header must expand and collapse.
		const multiEval = new ToolCall({ id: "me1", name: "eval", args: { language: "python", code: "x" } });
		multiEval.setArgsComplete();
		multiEval.setExecutionStarted();
		const cellLongOut = Array.from({ length: 16 }, (_, i) => `cell-out-${i}`).join("\n");
		multiEval.updateResult(
			{
				content: [{ type: "text", text: cellLongOut }],
				details: {
					cells: [
						{ language: "python", title: "Cell One", code: "print(1)", status: "complete", output: "one" },
						{
							language: "python",
							title: "Cell Two",
							code: "print(2)",
							status: "complete",
							output: cellLongOut,
						},
					],
				},
			},
			false,
		);
		multiEval.seal();

		// 3. Multi-file edit: clicking the SECOND file card's header must expand and collapse.
		const multiEdit = new ToolCall({
			id: "med1",
			name: "edit",
			args: { edits: [{ path: "a.ts" }, { path: "b.ts" }] },
		});
		multiEdit.setArgsComplete();
		multiEdit.setExecutionStarted();
		const longDiff = Array.from({ length: 50 }, (_, i) => `+${i + 1}|export const v${i} = ${i};`).join("\n");
		multiEdit.updateResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: {
					perFileResults: [
						{ path: "a.ts", diff: "+1|const a = 1;" },
						{ path: "b.ts", diff: longDiff },
					],
				},
			},
			false,
		);
		multiEdit.seal();

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: [
					() => ReadGroupBlock({ group: readGroup })(),
					<ToolBlock call={bashCall} />,
					<ToolBlock call={multiEval} />,
					<ToolBlock call={multiEdit} />,
				],
				dock: <rows lines={["composer"]} />,
			}),
			{ columns: 90, rows: 130, theme: DARK, screen: () => "fullscreen" },
		));

		// Clicking ReadGroup source lines that contain "Ctrl+O: Expand" or "… 5 more lines" must NOT expand.
		const rgHintCodeRow = term.screen().findIndex(line => line.includes("const hint1"));
		const rgEllipsisCodeRow = term
			.screen()
			.findIndex((line, i) => i > rgHintCodeRow && line.includes("… 5 more lines"));
		expect(rgHintCodeRow).toBeGreaterThanOrEqual(0);
		expect(rgEllipsisCodeRow).toBeGreaterThan(rgHintCodeRow);
		click(term, rgHintCodeRow, 8);
		click(term, rgEllipsisCodeRow, 8);
		expect(term.screen().some(line => line.includes("line 6"))).toBe(false);

		// Clicking the real generated hint row ("… 3 more lines") DOES expand ReadGroup.
		const rgRealHint = term.screen().findIndex((line, i) => i > rgEllipsisCodeRow && line.includes("3 more lines"));
		expect(rgRealHint).toBeGreaterThan(rgEllipsisCodeRow);
		click(term, rgRealHint, 8);
		expect(term.screen().some(line => line.includes("line 6"))).toBe(true);

		// Clicking bash output lines containing literal hint text must NOT expand bash.
		const bashCodeRow = term.screen().findIndex(line => line.includes("const a = 'Ctrl+O: Expand'"));
		const bashBareEllipsis = term.screen().findIndex((line, i) => i > bashCodeRow && line.includes("… 5 more lines"));
		expect(bashCodeRow).toBeGreaterThan(0);
		expect(bashBareEllipsis).toBeGreaterThan(bashCodeRow);
		click(term, bashCodeRow, 8);
		click(term, bashBareEllipsis, 8);
		expect(term.screen().some(line => line.includes("earlier-0"))).toBe(false);

		// Clicking the SECOND cell's header in multi-cell eval expands and collapses it.
		expect(term.screen().some(line => line.includes("cell-out-0"))).toBe(false);
		const cellTwoRow = term.screen().findIndex(line => line.includes("Cell Two"));
		expect(cellTwoRow).toBeGreaterThan(0);
		click(term, cellTwoRow, 8);
		expect(term.screen().some(line => line.includes("cell-out-0"))).toBe(true);
		click(term, cellTwoRow, 8);
		expect(term.screen().some(line => line.includes("cell-out-0"))).toBe(false);

		// Clicking the SECOND file card's icon/prefix in multi-file edit expands and collapses it while `b.ts` stays selectable.
		expect(term.screen().some(line => line.includes("v49"))).toBe(false);
		const fileTwoRow = term.screen().findIndex(line => line.includes("b.ts"));
		expect(fileTwoRow).toBeGreaterThan(0);
		click(term, fileTwoRow, 5);
		expect(term.screen().some(line => line.includes("v49"))).toBe(true);
		click(term, fileTwoRow, 5);
		expect(term.screen().some(line => line.includes("v49"))).toBe(false);

		// 4. withPictures: card bottom border toggle stays on the frame bottom row above appended inline images
		// (tested on both a defaultToolToggles framed look `todo` and an explicit-toggles look `bash`).
		const images: PaintImages = {
			rows: () => ({ rows: anchoredRows("\x1bPq~\x1b\\", 3), columns: 8, state: "image" }),
			cell: () => ({ w: 10, h: 20 }),
		};
		const todoImgCall = new ToolCall({ id: "tdimg1", name: "todo", args: { op: "init" } });
		todoImgCall.setArgsComplete();
		todoImgCall.setExecutionStarted();
		todoImgCall.updateResult(
			{
				content: [
					{ type: "text", text: "ok" },
					{ type: "image", data: PNG_1X1, mimeType: "image/png" },
				],
				details: {
					phases: [
						{
							name: "Phase 1",
							tasks: Array.from({ length: 12 }, (_, i) => ({
								content: `todo-img-${i}`,
								status: "pending",
							})),
						},
					],
				},
			},
			false,
		);
		todoImgCall.seal();

		const bashImgCall = new ToolCall({
			id: "bimg1",
			name: "bash",
			args: { command: "echo shot" },
			shellVisualization: false,
		});
		bashImgCall.setArgsComplete();
		bashImgCall.setExecutionStarted();
		bashImgCall.updateResult(
			{
				content: [
					{ type: "text", text: Array.from({ length: 24 }, (_, i) => `img-out-${i}`).join("\n") },
					{ type: "image", data: PNG_1X1, mimeType: "image/png" },
				],
			},
			false,
		);
		bashImgCall.seal();

		const env = staticEnvironment(DARK, { images });
		for (const call of [todoImgCall, bashImgCall]) {
			createRoot(dispose => {
				try {
					const [node] = resolveChildren(() => ToolBlock({ call }))();
					const painted = paintNode(env, node!, 80);
					const bottomRow = painted.rows.findIndex(line => Bun.stripANSI(line).trim().startsWith("╰"));
					expect(bottomRow).toBeGreaterThan(0);
					expect(bottomRow).toBeLessThan(painted.rows.length - 3);
					expect(painted.toggles?.some(t => t.row === bottomRow && t.collapsed === false)).toBe(true);
					expect(painted.toggles?.some(t => t.row > bottomRow)).toBe(false);
				} finally {
					dispose();
				}
			});
		}
	});

	it("truncates narrow thinking headers, toggles omp.skill/omp.hook/omp.assistant.request, and handles expandThinking/live-hide-fold", () => {
		// 1. Narrow thinking header truncation (cx.width contract).
		const longThought = signal<AssistantMessage>(
			assistantMessage([{ type: "thinking", thinking: "deep thought", duration: 83_000 }], {
				timestamp: 1_700_000_000_000,
			}),
		);
		const narrowTerm = (activeTerm = createTestTerminal(
			() => ({
				main: <AssistantMessageBlock model={{ message: longThought, finalized: true }} />,
				dock: <rows lines={["c"]} />,
			}),
			{ columns: 16, rows: 10, theme: DARK, screen: () => "fullscreen" },
		));
		click(narrowTerm, 0, 2);
		const foldedLine = narrowTerm.rows()[0]!;
		expect(visibleWidth(foldedLine)).toBeLessThanOrEqual(15);
		expect(Bun.stripANSI(foldedLine)).toContain("…");
		click(narrowTerm, 0, 2);
		const expandedLine = narrowTerm.rows()[0]!;
		expect(visibleWidth(expandedLine)).toBeLessThanOrEqual(15);
		expect(Bun.stripANSI(expandedLine)).toContain("…");
		narrowTerm.dispose();
		activeTerm = undefined;

		// 2. expandThinking change resets manual thinking fold; hideThinking live thinking folds back while still streaming.
		const msg = signal<AssistantMessage>(
			assistantMessage([{ type: "thinking", thinking: "live stream thought" }], {
				timestamp: 1_700_000_000_000,
			}),
		);
		const expandThinking = signal(false);
		const hideThinking = signal(true);
		const transient = signal(true);
		const finalized = signal(false);
		const term = (activeTerm = createTestTerminal(
			() => ({
				main: (
					<AssistantMessageBlock
						model={{ message: msg, transient, finalized, hideThinking, expandThinking, now: () => 0 }}
					/>
				),
				dock: <rows lines={["composer"]} />,
			}),
			{ columns: 80, rows: 16, theme: DARK, screen: () => "fullscreen" },
		));

		// HideThinking live: click pulse -> expands -> while STILL streaming, click header -> folds to ▸ Thinking…
		const pulseRow = term.screen().findIndex(line => line.includes("Thinking"));
		click(term, pulseRow, 3);
		expect(term.screen().some(line => line.includes("live stream thought"))).toBe(true);
		const liveHead = term.screen().findIndex(line => line.includes("Thinking…"));
		expect(liveHead).toBeGreaterThanOrEqual(0);
		click(term, liveHead, 3);
		expect(term.screen().some(line => line.includes("live stream thought"))).toBe(false);
		expect(term.screen().some(line => line.includes("Thinking…"))).toBe(true);
		// Click again while still live -> re-expands.
		click(term, liveHead, 3);
		expect(term.screen().some(line => line.includes("live stream thought"))).toBe(true);

		// Changing expandThinking resets manual fold state.
		hideThinking.set(false);
		finalized.set(true);
		transient.set(false);
		term.render();
		click(term, 0, 3);
		expect(term.screen().some(line => line.includes("live stream thought"))).toBe(false);
		expandThinking.set(true);
		term.render();
		expect(term.screen().some(line => line.includes("live stream thought"))).toBe(true);
		term.dispose();
		activeTerm = undefined;

		// 3. omp.skill (leading rail), omp.hook (framed tag), and omp.assistant.request (live request line).
		const skillExpanded = signal(false);
		const hookExpanded = signal(false);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const T = 1_800_000_000_000;
		setSystemTime(new Date(T));
		const reqTrace = RequestTrace.forModel(model);
		activeTraces.push(reqTrace);
		setSystemTime(new Date(T + 25_000));

		const blocksTerm = (activeTerm = createTestTerminal(
			() => ({
				main: [
					<SkillMessage
						content="Loaded skill prompt secret body"
						details={{
							name: "demo-skill",
							richText: [{ type: "skill", name: "demo-skill" }, " run it"],
							lineCount: 4,
						}}
						expanded={skillExpanded}
						onToggle={next => skillExpanded.set(next)}
					/>,
					<HookMessageBlock
						message={{
							customType: "my-hook",
							content: Array.from({ length: 8 }, (_, i) => `hook-line-${i}`).join("\n"),
						}}
						expanded={hookExpanded}
						onToggle={next => hookExpanded.set(next)}
					/>,
					<AssistantMessageBlock model={{ message: signal(undefined), request: signal(reqTrace) }} />,
				],
				dock: <rows lines={["composer"]} />,
			}),
			{ columns: 80, rows: 35, theme: DARK, screen: () => "fullscreen" },
		));

		// omp.skill: row 0 is decorative blank rail (must not toggle); row 1 is the skill pill header (must toggle).
		expect(blocksTerm.screen().some(line => line.includes("Loaded skill prompt secret body"))).toBe(false);
		click(blocksTerm, 0, 3);
		expect(skillExpanded()).toBe(false);
		const skillHeaderRow = blocksTerm.screen().findIndex(line => line.includes("demo-skill"));
		expect(skillHeaderRow).toBe(1);
		click(blocksTerm, skillHeaderRow, 3);
		expect(skillExpanded()).toBe(true);
		expect(blocksTerm.screen().some(line => line.includes("Loaded skill prompt secret body"))).toBe(true);
		click(blocksTerm, skillHeaderRow, 3);
		expect(skillExpanded()).toBe(false);

		// omp.hook: clicking the bold tag row (row 2 of card) toggles expansion; clicking `…` also expands.
		expect(blocksTerm.screen().some(line => line.includes("hook-line-7"))).toBe(false);
		const hookTagRow = blocksTerm.screen().findIndex(line => line.includes("my-hook"));
		expect(hookTagRow).toBeGreaterThan(0);
		click(blocksTerm, hookTagRow, 4);
		expect(hookExpanded()).toBe(true);
		expect(blocksTerm.screen().some(line => line.includes("hook-line-7"))).toBe(true);
		click(blocksTerm, hookTagRow, 4);
		expect(hookExpanded()).toBe(false);
		const hookEllipsis = blocksTerm.screen().findIndex((line, i) => i > hookTagRow && line.includes("…"));
		expect(hookEllipsis).toBeGreaterThan(hookTagRow);
		click(blocksTerm, hookEllipsis, 4);
		expect(hookExpanded()).toBe(true);

		// omp.assistant.request: clicking the live connection line expands details and collapses back.
		const reqRow = blocksTerm.screen().findIndex(line => line.includes("waiting for a response"));
		expect(reqRow).toBeGreaterThan(0);
		expect(blocksTerm.screen().some(line => line.includes("attempt 1"))).toBe(false);
		click(blocksTerm, reqRow, 6);
		expect(blocksTerm.screen().some(line => line.includes("attempt 1"))).toBe(true);
		click(blocksTerm, reqRow, 6);
		expect(blocksTerm.screen().some(line => line.includes("attempt 1"))).toBe(false);
	});

	it("anchors viewport top when expanding root-replacing ReadGroupBlock and PresentedBlock while tail-following", () => {
		// 1. Concise ReadGroupBlock at row 0 expanding into a tall preview (> viewport height).
		const tallCode = Array.from({ length: 24 }, (_, i) => `const readRow${i} = ${i};`).join("\n");
		const readGroup = new ReadGroup({ showContentPreview: true });
		readGroup.setPresenter(() => "concise");
		readGroup.updateArgs({ path: "src/tall.ts" }, "tall1");
		readGroup.updateResult(
			{ content: [{ type: "text", text: tallCode }], details: { displayContent: { text: tallCode } } },
			false,
			"tall1",
		);
		readGroup.seal();

		const rgTerm = (activeTerm = createTestTerminal(
			() => ({
				main: [() => ReadGroupBlock({ group: readGroup })()],
				dock: <rows lines={["composer"]} />,
			}),
			{ columns: 80, rows: 10, theme: DARK, screen: () => "fullscreen" },
		));

		expect(rgTerm.backend.following).toBe(true);
		click(rgTerm, 0, 4);
		// Must stay anchored at the expanded header row 0 instead of jumping to the bottom of the 24-line preview.
		expect(rgTerm.screen()[0]).toContain("Read src/tall.ts");
		expect(rgTerm.screen().some(line => line.includes("readRow0"))).toBe(true);
		expect(rgTerm.screen().some(line => line.includes("readRow23"))).toBe(false);

		// Click row 0 again to fold back and resume tail-following.
		click(rgTerm, 0, 4);
		expect(rgTerm.backend.following).toBe(true);
		expect(rgTerm.screen()[0]).toContain("tall.ts");
		rgTerm.dispose();
		activeTerm = undefined;

		// 2. PresentedBlock compact row at row 0 expanding to a tall full face (> viewport height).
		const expanded = signal(false);
		const faceLines = Array.from({ length: 20 }, (_, i) => `presented-detail-${i}`);
		const pTerm = (activeTerm = createTestTerminal(
			() => ({
				main: [
					<PresentedBlock
						block={{
							type: "message",
							id: "p1",
							message: { role: "custom", customType: "demo-notice", content: "hi", display: true, timestamp: 0 },
						}}
						presentation="compact"
						expanded={expanded}
						onToggle={collapsed => expanded.set(!collapsed)}
					>
						<section
							key="face"
							head="Presented Full Header"
							collapsible
							collapsed={() => !expanded()}
							onToggle={collapsed => expanded.set(!collapsed)}
						>
							<rows lines={faceLines} />
						</section>
					</PresentedBlock>,
				],
				dock: <rows lines={["composer"]} />,
			}),
			{ columns: 80, rows: 10, theme: DARK, screen: () => "fullscreen" },
		));

		expect(pTerm.backend.following).toBe(true);
		expect(pTerm.screen()[0]).toContain("demo-notice");
		click(pTerm, 0, 1);
		expect(expanded()).toBe(true);
		expect(pTerm.screen()[0]).toContain("Presented Full Header");
		expect(pTerm.screen().some(line => line.includes("presented-detail-0"))).toBe(true);
		expect(pTerm.screen().some(line => line.includes("presented-detail-19"))).toBe(false);
	});

	it("toggles margin:true tool cards, concise tools, and fallback compaction/advisor blocks through a real Transcript", () => {
		const transcript = new Transcript();
		activeTranscripts.push(transcript);

		const bashCall = new ToolCall({
			id: "tr-b1",
			name: "bash",
			args: { command: "seq 0 23" },
			shellVisualization: false,
		});
		bashCall.setArgsComplete();
		bashCall.setExecutionStarted();
		bashCall.updateResult(
			{ content: [{ type: "text", text: Array.from({ length: 24 }, (_, i) => `tr-bash-${i}`).join("\n") }] },
			false,
		);
		bashCall.seal();

		const todoCall = new ToolCall({ id: "tr-td1", name: "todo", args: { op: "init" } });
		todoCall.setArgsComplete();
		todoCall.setExecutionStarted();
		todoCall.updateResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: {
					phases: [
						{
							name: "Phase 1",
							tasks: Array.from({ length: 12 }, (_, i) => ({
								content: `tr-todo-${i}`,
								status: i === 0 ? "in_progress" : "pending",
							})),
						},
					],
				},
			},
			false,
		);
		todoCall.seal();

		const writeCall = new ToolCall({
			id: "tr-w1",
			name: "write",
			args: {
				path: "src/tr-write.ts",
				content: Array.from({ length: 20 }, (_, i) => `const trWrite${i} = ${i};`).join("\n"),
			},
		});
		writeCall.setExecutionStarted();

		const conciseBash = new ToolCall({
			id: "tr-cb1",
			name: "bash",
			args: { command: "echo tr-concise-cmd" },
			shellVisualization: false,
		});
		conciseBash.setArgsComplete();
		conciseBash.setExecutionStarted();
		conciseBash.updateResult({ content: [{ type: "text", text: "tr-concise-body" }] }, false);
		conciseBash.seal();
		conciseBash.setPresentation("concise");

		const compactionExpanded = signal(false);
		const advisorExpanded = signal(false);

		transcript.append(() => <ToolBlock call={bashCall} />);
		transcript.append(() => <ToolBlock call={todoCall} />);
		transcript.append(() => <ToolBlock call={writeCall} />);
		transcript.append(() => <ToolBlock call={conciseBash} />);
		transcript.append(() => (
			<CompactionSummaryBlock
				message={{
					summary: "Compacted transcript detail body.",
					tokensBefore: 12_000,
					tokensAfter: 3_000,
				}}
				expanded={compactionExpanded}
				onToggle={next => compactionExpanded.set(next)}
			/>
		));
		transcript.append(() => (
			<AdvisorMessage
				details={{
					notes: [
						{ severity: "concern", note: "advisor-note-1" },
						{ severity: "nit", note: "advisor-note-2" },
						{ severity: "nit", note: "advisor-note-3" },
						{ severity: "blocker", note: "advisor-note-4-hidden" },
					],
				}}
				expanded={advisorExpanded}
				onToggle={next => advisorExpanded.set(next)}
			/>
		));
		// Explicit empty toggles with leading/trailing blank rows must stay empty rather than falling back
		// (e.g. a narrow borderless collapsible card with an untruncated preview emits `toggles: []`).
		let emptyCardClicks = 0;
		const emptyTranscript = new Transcript();
		activeTranscripts.push(emptyTranscript);
		const emptyBlock = emptyTranscript.append(() => (
			<col>
				<spacer size="sm" />
				<card collapsible collapsed={true} preview={{ lines: 5 }} onToggle={() => emptyCardClicks++}>
					<text text="X" />
				</card>
				<spacer size="sm" />
			</col>
		));
		const directEmptyBlock = emptyTranscript.append(() => (
			<card collapsible collapsed={true} preview={{ lines: 5 }} onToggle={() => emptyCardClicks++}>
				<text text="Y" />
			</card>
		));
		// Column-bounded toggles inside a padded container keep their col/width bounds after paintBlock trimming.
		const leftCollapsed = signal(true);
		const rightCollapsed = signal(true);
		transcript.append(() => (
			<col>
				<spacer size="sm" />
				<row gap="sm">
					<section
						head="LeftSplit"
						collapsible
						collapsed={leftCollapsed}
						onToggle={next => leftCollapsed.set(next)}
					>
						<text text="left-split-body" />
					</section>
					<section
						head="RightSplit"
						collapsible
						collapsed={rightCollapsed}
						onToggle={next => rightCollapsed.set(next)}
					>
						<text text="right-split-body" />
					</section>
				</row>
				<spacer size="sm" />
			</col>
		));

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: transcript.nodes,
				dock: <rows lines={["composer"]} />,
			}),
			{
				columns: 90,
				rows: 130,
				theme: DARK,
				separator: transcript.separator,
				screen: () => "fullscreen",
			},
		));

		// 1. bash (margin: true) expands and collapses through Transcript's omp.block wrapper.
		expect(term.screen().some(line => line.includes("tr-bash-0"))).toBe(false);
		const bashRow = term.screen().findIndex(line => line.includes("$ seq 0 23"));
		expect(bashRow).toBeGreaterThanOrEqual(0);
		click(term, bashRow, 2);
		expect(term.screen().some(line => line.includes("tr-bash-0"))).toBe(true);
		click(term, bashRow, 2);
		expect(term.screen().some(line => line.includes("tr-bash-0"))).toBe(false);

		// 2. todo (margin: true) expands on FIRST click and collapses back through Transcript.
		expect(term.screen().some(line => line.includes("tr-todo-11"))).toBe(false);
		const todoRow = term.screen().findIndex(line => line.includes("Todo 12 tasks"));
		expect(todoRow).toBeGreaterThan(bashRow);
		click(term, todoRow, 6);
		expect(term.screen().some(line => line.includes("tr-todo-11"))).toBe(true);
		click(term, todoRow, 6);
		expect(term.screen().some(line => line.includes("tr-todo-11"))).toBe(false);

		// 3. streaming write (margin: true) expands on FIRST border-prefix click and collapses back through Transcript.
		expect(term.screen().some(line => line.includes("trWrite0"))).toBe(false);
		const writeRow = term.screen().findIndex(line => line.includes("Write:"));
		expect(writeRow).toBeGreaterThan(todoRow);
		click(term, writeRow, 2);
		expect(term.screen().some(line => line.includes("trWrite0"))).toBe(true);
		click(term, writeRow, 2);
		expect(term.screen().some(line => line.includes("trWrite0"))).toBe(false);

		// 4. concise bash unfolds to full margin:true card and folds back to concise (both normally and under Ctrl+O).
		const conciseRow = term.screen().findIndex(line => line.includes("tr-concise-cmd"));
		expect(conciseRow).toBeGreaterThan(writeRow);
		expect(term.screen().some(line => line.includes("tr-concise-body"))).toBe(false);
		click(term, conciseRow, 6);
		expect(term.screen().some(line => line.includes("tr-concise-body"))).toBe(true);
		const unfoldedBashRow = term.screen().findIndex(line => line.includes("$ echo tr-concise-cmd"));
		expect(unfoldedBashRow).toBeGreaterThan(writeRow);
		click(term, unfoldedBashRow, 2);
		expect(term.screen().some(line => line.includes("tr-concise-body"))).toBe(false);

		conciseBash.setExpanded(true);
		term.render();
		expect(term.screen().some(line => line.includes("tr-concise-body"))).toBe(true);
		click(
			term,
			term.screen().findIndex(line => line.includes("$ echo tr-concise-cmd")),
			2,
		);
		expect(term.screen().some(line => line.includes("tr-concise-body"))).toBe(false);

		// 5. CompactionSummary (omp.compaction, trimmed blank edges + fallback toggles on child).
		expect(term.screen().some(line => line.includes("Compacted transcript detail body."))).toBe(false);
		const compactionRow = term.screen().findIndex(line => line.includes("compacted"));
		expect(compactionRow).toBeGreaterThan(0);
		click(term, compactionRow, 10);
		expect(compactionExpanded()).toBe(true);
		expect(term.screen().some(line => line.includes("Compacted transcript detail body."))).toBe(true);
		click(term, compactionRow, 10);
		expect(compactionExpanded()).toBe(false);
		expect(term.screen().some(line => line.includes("Compacted transcript detail body."))).toBe(false);

		// 6. AdvisorMessage (omp.advisor, no edge blanks + fallback toggles on child: header & last row when collapsed).
		expect(term.screen().some(line => line.includes("advisor-note-4-hidden"))).toBe(false);
		const advisorMoreRow = term.screen().findIndex(line => line.includes("+1 more note"));
		expect(advisorMoreRow).toBeGreaterThan(compactionRow);
		click(term, advisorMoreRow, 8);
		expect(advisorExpanded()).toBe(true);
		expect(term.screen().some(line => line.includes("advisor-note-4-hidden"))).toBe(true);
		const advisorHeadRow = term.screen().findIndex(line => line.includes("Advisor"));
		expect(advisorHeadRow).toBeGreaterThan(compactionRow);
		click(term, advisorHeadRow, 6);
		expect(advisorExpanded()).toBe(false);
		expect(term.screen().some(line => line.includes("advisor-note-4-hidden"))).toBe(false);
		click(term, advisorHeadRow, 6);
		expect(advisorExpanded()).toBe(true);
		click(term, advisorHeadRow, 6);
		expect(advisorExpanded()).toBe(false);

		// 7. Column-bounded toggles survive paintBlock vertical trimming with columns intact.
		const splitRow = term.screen().findIndex(line => line.includes("LeftSplit"));
		expect(splitRow).toBeGreaterThan(advisorHeadRow);
		const rightTitleCol = term.screen()[splitRow]!.indexOf("RightSplit");
		// Clicking the title text leaves both sides collapsed; clicking RightSplit's chevron expands only RightSplit.
		click(term, splitRow, rightTitleCol + 1);
		expect(leftCollapsed()).toBe(true);
		expect(rightCollapsed()).toBe(true);
		term.tick(600);
		click(term, splitRow, rightTitleCol - 2);
		expect(leftCollapsed()).toBe(true);
		expect(rightCollapsed()).toBe(false);

		// 8. Explicit empty toggles: [] stays [] after blank-row trimming and does not trigger fallback.
		const narrowTerm = createTestTerminal(
			() => ({
				main: emptyTranscript.nodes,
				dock: <rows lines={["c"]} />,
			}),
			{
				columns: 4,
				rows: 8,
				theme: DARK,
				separator: emptyTranscript.separator,
				screen: () => "fullscreen",
			},
		);
		try {
			const emptyRow = narrowTerm.screen().findIndex(line => line.includes("X"));
			expect(emptyRow).toBeGreaterThanOrEqual(0);
			click(narrowTerm, emptyRow, 0);
			const directEmptyRow = narrowTerm.screen().findIndex(line => line.includes("Y"));
			expect(directEmptyRow).toBeGreaterThan(emptyRow);
			click(narrowTerm, directEmptyRow, 0);
			expect(emptyCardClicks).toBe(0);
		} finally {
			narrowTerm.dispose();
		}
		const env = staticEnvironment(DARK);
		expect(paintNode(env, emptyBlock.node, 3).toggles).toEqual([]);
		expect(paintNode(env, directEmptyBlock.node, 3).toggles).toEqual([]);
	});

	it("toggles AssistantMessageBlock thinking blocks, hidden live pulse, trailing-blank thinking, and request lines through a real Transcript", () => {
		const transcript = new Transcript();
		activeTranscripts.push(transcript);

		// 1. Standard assistant message with thinking + prose.
		const normalMsg = signal<AssistantMessage>(
			assistantMessage(
				[
					{ type: "thinking", thinking: "transcript-normal-thought", duration: 5000 },
					{ type: "text", text: "Transcript answer prose." },
				],
				{ timestamp: 1_700_000_000_000 },
			),
		);

		// 2. Hidden live thinking message (starts as pulse row, later carries a trailing blank row via spaceAfter).
		const liveMsg = signal<AssistantMessage>(
			assistantMessage([{ type: "thinking", thinking: "transcript-live-thought" }], {
				timestamp: 1_700_000_000_100,
			}),
		);
		const liveTransient = signal(true);
		const liveFinalized = signal(false);
		const liveHide = signal(true);

		// 3. Live provider request connection line (omp.assistant.request).
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const T = 1_800_000_000_000;
		setSystemTime(new Date(T));
		const reqTrace = RequestTrace.forModel(model);
		activeTraces.push(reqTrace);
		setSystemTime(new Date(T + 25_000));

		transcript.append(() => <AssistantMessageBlock model={{ message: normalMsg, finalized: true }} />);
		const liveBlock = transcript.append(() => (
			<AssistantMessageBlock
				model={{
					message: liveMsg,
					transient: liveTransient,
					finalized: liveFinalized,
					hideThinking: liveHide,
					now: () => 0,
				}}
			/>
		));
		transcript.append(() => (
			<AssistantMessageBlock model={{ message: signal(undefined), request: signal(reqTrace) }} />
		));

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: transcript.nodes,
				dock: <rows lines={["composer"]} />,
			}),
			{
				columns: 80,
				rows: 35,
				theme: DARK,
				separator: transcript.separator,
				screen: () => "fullscreen",
			},
		));

		// Normal thinking block keeps prose selectable and toggles via its `▾ Thought` header when event.key is "0/k0" under omp.block.
		const normalHeaderRow = term.screen().findIndex(line => line.includes("Thought for 5s"));
		const normalRow = term.screen().findIndex(line => line.includes("transcript-normal-thought"));
		expect(normalHeaderRow).toBeGreaterThanOrEqual(0);
		expect(normalRow).toBe(normalHeaderRow + 1);
		click(term, normalRow, 4);
		expect(term.screen().some(line => line.includes("transcript-normal-thought"))).toBe(true);
		term.tick(600);
		click(term, normalHeaderRow, 4);
		expect(term.screen().some(line => line.includes("transcript-normal-thought"))).toBe(false);
		const foldedNormalRow = term.screen().findIndex(line => line.includes("Thought for 5s"));
		expect(foldedNormalRow).toBeGreaterThanOrEqual(0);
		click(term, foldedNormalRow, 4);
		expect(term.screen().some(line => line.includes("transcript-normal-thought"))).toBe(true);
		click(term, foldedNormalRow, 4);
		expect(term.screen().some(line => line.includes("transcript-normal-thought"))).toBe(false);

		// Hidden live thinking pulse row toggles in place when event.key is "0/k0".
		const pulseRow = term.screen().findIndex(line => line.includes("Thinking"));
		expect(pulseRow).toBeGreaterThan(foldedNormalRow);
		expect(term.screen().some(line => line.includes("transcript-live-thought"))).toBe(false);
		click(term, pulseRow, 4);
		expect(term.screen().some(line => line.includes("transcript-live-thought"))).toBe(true);

		// Appending a second hidden thinking block gives k0 `spaceAfter: true` with no visible follower,
		// producing a trailing blank row that paintBlock trims while keeping k0's toggles intact.
		liveMsg.set(
			assistantMessage(
				[
					{ type: "thinking", thinking: "transcript-live-thought", duration: 2000 },
					{ type: "thinking", thinking: "later-hidden-thought" },
				],
				{ timestamp: 1_700_000_000_100 },
			),
		);
		liveTransient.set(false);
		liveFinalized.set(true);
		term.render();

		const trailingThoughtHead = term.screen().findIndex(line => line.includes("Thought for 2s"));
		expect(trailingThoughtHead).toBeGreaterThan(foldedNormalRow);
		expect(term.screen().some(line => line.includes("transcript-live-thought"))).toBe(true);
		click(term, trailingThoughtHead, 4);
		expect(term.screen().some(line => line.includes("transcript-live-thought"))).toBe(false);
		click(term, trailingThoughtHead, 4);
		expect(term.screen().some(line => line.includes("transcript-live-thought"))).toBe(true);

		// omp.assistant.request toggles cleanly when event.key is "0/request" under omp.block.
		const reqRow = term.screen().findIndex(line => line.includes("waiting for a response"));
		expect(reqRow).toBeGreaterThan(trailingThoughtHead);
		expect(term.screen().some(line => line.includes("attempt 1"))).toBe(false);
		click(term, reqRow, 6);
		expect(term.screen().some(line => line.includes("attempt 1"))).toBe(true);
		click(term, reqRow, 6);
		expect(term.screen().some(line => line.includes("attempt 1"))).toBe(false);

		// Confirm inner assistant painter genuinely emitted a trailing blank row that paintBlock trimmed.
		const env = staticEnvironment(DARK);
		const innerAssistant = liveBlock.node.children()[0]!;
		expect(paintNode(env, innerAssistant, 80).rows.at(-1)).toBe("");
	});

	it("anchors viewport top and folds back ReadGroupBlock and PresentedBlock through a real Transcript", () => {
		// 1. Concise ReadGroupBlock mounted in Transcript.
		const rgTranscript = new Transcript();
		activeTranscripts.push(rgTranscript);
		const tallCode = Array.from({ length: 24 }, (_, i) => `const trReadRow${i} = ${i};`).join("\n");
		const readGroup = new ReadGroup({ showContentPreview: true });
		readGroup.setPresenter(() => "concise");
		readGroup.updateArgs({ path: "src/tr-tall.ts" }, "tr-tall1");
		readGroup.updateResult(
			{ content: [{ type: "text", text: tallCode }], details: { displayContent: { text: tallCode } } },
			false,
			"tr-tall1",
		);
		readGroup.seal();
		rgTranscript.append(() => ReadGroupBlock({ group: readGroup }));

		const rgTerm = (activeTerm = createTestTerminal(
			() => ({
				main: rgTranscript.nodes,
				dock: <rows lines={["composer"]} />,
			}),
			{
				columns: 80,
				rows: 10,
				theme: DARK,
				separator: rgTranscript.separator,
				screen: () => "fullscreen",
			},
		));

		expect(rgTerm.backend.following).toBe(true);
		expect(rgTerm.screen()[0]).toContain("tr-tall.ts");
		click(rgTerm, 0, 4);
		expect(rgTerm.screen()[0]).toContain("Read src/tr-tall.ts");
		expect(rgTerm.screen().some(line => line.includes("trReadRow0"))).toBe(true);
		expect(rgTerm.screen().some(line => line.includes("trReadRow23"))).toBe(false);
		click(rgTerm, 0, 4);
		expect(rgTerm.backend.following).toBe(true);
		expect(rgTerm.screen()[0]).toContain("tr-tall.ts");

		// Clicking ReadGroup header via col 5 after ReadGroupBlock(presenter=full) expands preview in Transcript too.
		const singleTrGroup = new ReadGroup({ showContentPreview: true });
		singleTrGroup.updateArgs({ path: "src/tr-single.ts" }, "trs1");
		singleTrGroup.updateResult(
			{ content: [{ type: "text", text: tallCode }], details: { displayContent: { text: tallCode } } },
			false,
			"trs1",
		);
		singleTrGroup.seal();
		rgTranscript.append(() => ReadGroupBlock({ group: singleTrGroup }));
		rgTerm.render();
		const trSingleRow = rgTerm.screen().findIndex(line => line.includes("Read src/tr-single.ts"));
		expect(trSingleRow).toBeGreaterThanOrEqual(0);
		click(rgTerm, trSingleRow, 5);
		expect(singleTrGroup.entries()[0]?.expanded).toBe(true);
		expect(rgTerm.screen().some(line => line.includes("trReadRow5"))).toBe(true);
		expect(rgTerm.screen().some(line => line.includes("trReadRow23"))).toBe(false);
		click(rgTerm, trSingleRow, 5);
		expect(rgTerm.screen().some(line => line.includes("trReadRow5"))).toBe(false);
		rgTerm.dispose();
		activeTerm = undefined;

		// 2. Compact PresentedBlock mounted in Transcript.
		const pTranscript = new Transcript();
		activeTranscripts.push(pTranscript);
		const expanded = signal(false);
		const faceLines = Array.from({ length: 20 }, (_, i) => `tr-presented-detail-${i}`);
		pTranscript.append(() => (
			<PresentedBlock
				block={{
					type: "message",
					id: "tr-p1",
					message: { role: "custom", customType: "tr-demo-notice", content: "hi", display: true, timestamp: 0 },
				}}
				presentation="compact"
				expanded={expanded}
				onToggle={collapsed => expanded.set(!collapsed)}
			>
				<section
					key="face"
					head="Transcript Presented Header"
					collapsible
					collapsed={() => !expanded()}
					onToggle={collapsed => expanded.set(!collapsed)}
				>
					<rows lines={faceLines} />
				</section>
			</PresentedBlock>
		));

		const pTerm = (activeTerm = createTestTerminal(
			() => ({
				main: pTranscript.nodes,
				dock: <rows lines={["composer"]} />,
			}),
			{
				columns: 80,
				rows: 10,
				theme: DARK,
				separator: pTranscript.separator,
				screen: () => "fullscreen",
			},
		));

		expect(pTerm.backend.following).toBe(true);
		expect(pTerm.screen()[0]).toContain("tr-demo-notice");
		click(pTerm, 0, 1);
		expect(expanded()).toBe(true);
		expect(pTerm.screen()[0]).toContain("Transcript Presented Header");
		expect(pTerm.screen().some(line => line.includes("tr-presented-detail-0"))).toBe(true);
		expect(pTerm.screen().some(line => line.includes("tr-presented-detail-19"))).toBe(false);
		click(pTerm, 0, 1);
		expect(expanded()).toBe(false);
		expect(pTerm.backend.following).toBe(true);
		expect(pTerm.screen()[0]).toContain("tr-demo-notice");
	});

	it("folds back bodyless concise grep (call & 0 matches) and pending-only multi-file edit through a real Transcript", () => {
		const transcript = new Transcript();
		activeTranscripts.push(transcript);

		// 1. grep in call phase (no result body).
		const grepCallPhase = new ToolCall({
			id: "g-call-1",
			name: "grep",
			args: { pattern: "needleCall", path: "src" },
		});
		grepCallPhase.setArgsComplete();
		grepCallPhase.setExecutionStarted();
		grepCallPhase.setPresentation("concise");

		// 2. grep with detailed 0 matches and no notes (bodyless result).
		const grepZeroDetailed = new ToolCall({
			id: "g-zero-1",
			name: "grep",
			args: { pattern: "needleZero", path: "src" },
		});
		grepZeroDetailed.setArgsComplete();
		grepZeroDetailed.setExecutionStarted();
		grepZeroDetailed.updateResult(
			{
				content: [{ type: "text", text: "No matches found" }],
				details: { matchCount: 0, fileCount: 0, scopePath: "src" },
			},
			false,
		);
		grepZeroDetailed.seal();
		grepZeroDetailed.setPresentation("concise");

		// 3. grep with plain non-detailed empty result (`term.empty`).
		const grepZeroPlain = new ToolCall({
			id: "g-empty-1",
			name: "grep",
			args: { pattern: "needlePlain", path: "src" },
		});
		grepZeroPlain.setArgsComplete();
		grepZeroPlain.setExecutionStarted();
		grepZeroPlain.updateResult({ content: [{ type: "text", text: "No matches found" }] }, false);
		grepZeroPlain.seal();
		grepZeroPlain.setPresentation("concise");

		// 4. Multi-file edit partial result with 0 finished cards and pending > 0.
		const editPendingOnly = new ToolCall({
			id: "ed-pend-1",
			name: "edit",
			args: { edits: [{ path: "src/pending-a.ts" }, { path: "src/pending-b.ts" }] },
		});
		editPendingOnly.setArgsComplete();
		editPendingOnly.setExecutionStarted();
		editPendingOnly.updateResult({ content: [{ type: "text", text: "" }], details: { perFileResults: [] } }, true);
		editPendingOnly.setPresentation("concise");

		transcript.append(() => <ToolBlock call={grepCallPhase} />);
		transcript.append(() => <ToolBlock call={grepZeroDetailed} />);
		transcript.append(() => <ToolBlock call={grepZeroPlain} />);
		transcript.append(() => <ToolBlock call={editPendingOnly} />);

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: transcript.nodes,
				dock: <rows lines={["composer"]} />,
			}),
			{
				columns: 90,
				rows: 30,
				theme: DARK,
				separator: transcript.separator,
				screen: () => "fullscreen",
			},
		));

		// grep call phase: click concise -> expands to full Grep: -> click icon prefix -> folds back to concise.
		const callConciseRow = term.screen().findIndex(line => line.includes("needleCall"));
		expect(callConciseRow).toBeGreaterThanOrEqual(0);
		const callConciseBefore = term.screen()[callConciseRow]!;
		click(term, callConciseRow, 6);
		expect(term.screen()[callConciseRow]).toContain("Grep:");
		expect(term.screen()[callConciseRow]).not.toBe(callConciseBefore);
		click(term, callConciseRow, 1);
		expect(term.screen()[callConciseRow]).toBe(callConciseBefore);

		// Also folds back individually when global Ctrl+O opens grep call phase.
		grepCallPhase.setExpanded(true);
		term.render();
		expect(term.screen()[callConciseRow]).toContain("Grep:");
		click(term, callConciseRow, 1);
		expect(term.screen()[callConciseRow]).toBe(callConciseBefore);

		// grep detailed 0 matches: click concise -> expands to full Grep: ... 0 matches -> click icon -> folds back.
		const zeroConciseRow = term.screen().findIndex(line => line.includes("needleZero"));
		expect(zeroConciseRow).toBeGreaterThan(callConciseRow);
		const zeroConciseBefore = term.screen()[zeroConciseRow]!;
		click(term, zeroConciseRow, 6);
		expect(term.screen()[zeroConciseRow]).toContain("Grep:");
		expect(term.screen()[zeroConciseRow]).toContain("0 matches");
		click(term, zeroConciseRow, 1);
		expect(term.screen()[zeroConciseRow]).toBe(zeroConciseBefore);

		// grep plain empty: click concise -> expands to No matches found -> click warning icon -> folds back.
		const plainConciseRow = term.screen().findIndex(line => line.includes("needlePlain"));
		expect(plainConciseRow).toBeGreaterThan(zeroConciseRow);
		const plainConciseBefore = term.screen()[plainConciseRow]!;
		click(term, plainConciseRow, 6);
		expect(term.screen()[plainConciseRow]).toContain("No matches found");
		click(term, plainConciseRow, 1);
		expect(term.screen()[plainConciseRow]).toBe(plainConciseBefore);

		// edit pending-only: click concise -> expands to `Edit: 2 more files pending…` -> click pending row -> folds back.
		const editConciseRow = term.screen().findIndex((line, i) => i > plainConciseRow && line.includes("edit"));
		expect(editConciseRow).toBeGreaterThan(plainConciseRow);
		const editConciseBefore = term.screen()[editConciseRow]!;
		click(term, editConciseRow, 6);
		expect(term.screen()[editConciseRow]).toContain("2 more files pending");
		click(term, editConciseRow, 6);
		expect(term.screen()[editConciseRow]).toBe(editConciseBefore);
	});

	it("keeps click-to-toggle reliable across live animation ticks on thinking pulse, request line, and running tools in Transcript", () => {
		const copied: string[] = [];
		const transcript = new Transcript();
		activeTranscripts.push(transcript);

		const liveMsg = signal<AssistantMessage>(
			assistantMessage([{ type: "thinking", thinking: "streaming-thought-alpha" }], {
				timestamp: 1_700_000_000_000,
				usage: {
					input: 100,
					output: 120,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 220,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			}),
		);
		const liveRate = signal(40);
		const liveTransient = signal(true);
		const liveFinalized = signal(false);
		const liveHide = signal(true);

		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const T = 1_800_000_000_000;
		setSystemTime(new Date(T));
		const reqTrace = RequestTrace.forModel(model);
		activeTraces.push(reqTrace);
		setSystemTime(new Date(T + 25_000));

		const writeCall = new ToolCall({
			id: "live-w1",
			name: "write",
			args: {
				path: "src/live-anim.ts",
				content: Array.from({ length: 18 }, (_, i) => `export const liveAnim${i} = ${i};`).join("\n"),
			},
		});

		const bashCall = new ToolCall({
			id: "live-b1",
			name: "bash",
			args: { command: "tail -f live.log" },
			shellVisualization: false,
		});
		bashCall.setArgsComplete();
		bashCall.setExecutionStarted(0);
		bashCall.updateResult(
			{ content: [{ type: "text", text: Array.from({ length: 20 }, (_, i) => `live-bash-row-${i}`).join("\n") }] },
			true,
		);
		bashCall.setPresentation("concise");

		transcript.append(() => (
			<AssistantMessageBlock
				model={{
					message: liveMsg,
					transient: liveTransient,
					finalized: liveFinalized,
					hideThinking: liveHide,
					thinkingRate: liveRate,
					now: () => 0,
				}}
			/>
		));
		transcript.append(() => (
			<AssistantMessageBlock model={{ message: signal(undefined), request: signal(reqTrace) }} />
		));
		transcript.append(() => <ToolBlock call={writeCall} />);
		transcript.append(() => <ToolBlock call={bashCall} />);

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: transcript.nodes,
				dock: <rows lines={["composer"]} />,
			}),
			{
				columns: 90,
				rows: 50,
				theme: DARK,
				separator: transcript.separator,
				screen: () => "fullscreen",
				copySelection: text => copied.push(text),
			},
		));

		// 1. Live `✻ Thinking` pulse row: pulse frame ticks + token/rate suffix updates between press and release.
		const pulseRow = term.screen().findIndex(line => line.includes("Thinking"));
		expect(pulseRow).toBeGreaterThanOrEqual(0);
		expect(term.screen().some(line => line.includes("streaming-thought-alpha"))).toBe(false);
		const pulseBefore = term.screen()[pulseRow]!;
		mouse(term, "press", pulseRow, 4);
		liveMsg.set(
			assistantMessage([{ type: "thinking", thinking: "streaming-thought-alpha\nmore detail" }], {
				timestamp: 1_700_000_000_000,
				usage: {
					input: 100,
					output: 185,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 285,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			}),
		);
		liveRate.set(62.5);
		term.tick(150);
		expect(term.screen()[pulseRow]).not.toBe(pulseBefore);
		mouse(term, "release", pulseRow, 4);
		expect(term.screen().some(line => line.includes("streaming-thought-alpha"))).toBe(true);
		expect(copied).toEqual([]);

		// Click expanded header while ticking to fold back to the live collapsed header.
		const expandedHeadRow = term.screen().findIndex(line => line.includes("Thinking"));
		expect(expandedHeadRow).toBeGreaterThanOrEqual(0);
		mouse(term, "press", expandedHeadRow, 4);
		term.tick(150);
		mouse(term, "release", expandedHeadRow, 4);
		expect(term.screen().some(line => line.includes("streaming-thought-alpha"))).toBe(false);
		expect(copied).toEqual([]);

		// 2. Spinning `omp.assistant.request`: orbit spinner advances between press and release on both expand and fold-back.
		const reqRow = term.screen().findIndex(line => line.includes("waiting for a response"));
		expect(reqRow).toBeGreaterThan(expandedHeadRow);
		expect(term.screen().some(line => line.includes("attempt 1"))).toBe(false);
		const reqBefore = term.screen()[reqRow]!;
		mouse(term, "press", reqRow, 6);
		term.tick(80);
		expect(term.screen()[reqRow]).not.toBe(reqBefore);
		mouse(term, "release", reqRow, 6);
		expect(term.screen().some(line => line.includes("attempt 1"))).toBe(true);
		expect(copied).toEqual([]);

		const reqExpandedBefore = term.screen()[reqRow]!;
		mouse(term, "press", reqRow, 6);
		term.tick(80);
		expect(term.screen()[reqRow]).not.toBe(reqExpandedBefore);
		mouse(term, "release", reqRow, 6);
		expect(term.screen().some(line => line.includes("attempt 1"))).toBe(false);
		expect(copied).toEqual([]);

		// 3. Streaming tool card (`write`): header spinner advances between press and release on expand and fold-back.
		const writeRow = term.screen().findIndex(line => line.includes("Write:"));
		expect(writeRow).toBeGreaterThan(reqRow);
		expect(term.screen().some(line => line.includes("liveAnim0"))).toBe(false);
		const writeBefore = term.screen()[writeRow]!;
		mouse(term, "press", writeRow, 6);
		term.tick(80);
		expect(term.screen()[writeRow]).not.toBe(writeBefore);
		mouse(term, "release", writeRow, 6);
		expect(term.screen().some(line => line.includes("liveAnim0"))).toBe(true);
		expect(copied).toEqual([]);

		const writeExpandedBefore = term.screen()[writeRow]!;
		mouse(term, "press", writeRow, 6);
		term.tick(80);
		expect(term.screen()[writeRow]).not.toBe(writeExpandedBefore);
		mouse(term, "release", writeRow, 6);
		expect(term.screen().some(line => line.includes("liveAnim0"))).toBe(false);
		expect(copied).toEqual([]);

		// 4. Running concise tool row (`bash`): spinner frame and elapsed seconds tick between press and release.
		const bashConciseRow = term.screen().findIndex(line => line.includes("tail -f live.log"));
		expect(bashConciseRow).toBeGreaterThan(writeRow);
		expect(term.screen().some(line => line.includes("live-bash-row-0"))).toBe(false);
		const bashBefore = term.screen()[bashConciseRow]!;
		mouse(term, "press", bashConciseRow, 6);
		term.tick(1_040);
		expect(term.screen()[bashConciseRow]).not.toBe(bashBefore);
		mouse(term, "release", bashConciseRow, 6);
		expect(term.screen().some(line => line.includes("live-bash-row-0"))).toBe(true);
		expect(copied).toEqual([]);

		// Click unfolded running bash prefix to fold back to the live concise row.
		const bashCmdRow = term.screen().findIndex(line => line.includes("$ tail -f live.log"));
		expect(bashCmdRow).toBeGreaterThan(writeRow);
		mouse(term, "press", bashCmdRow, 2);
		term.tick(80);
		mouse(term, "release", bashCmdRow, 2);
		expect(term.screen().some(line => line.includes("live-bash-row-0"))).toBe(false);
		expect(copied).toEqual([]);
	});

	it("toggles ToolActivity-wrapped LateDiagnostics and TtsrNotice through a real Transcript", () => {
		const transcript = new Transcript();
		activeTranscripts.push(transcript);

		const diagExpanded = signal(false);
		const ttsrSingleExpanded = signal(false);
		const ttsrMultiExpanded = signal(false);

		const lateFiles = [
			{
				path: "src/late.ts",
				errored: true,
				summary: "7 errors",
				messages: Array.from({ length: 7 }, (_, i) => `src/late.ts:${i + 1}:1 [error] late-diag-message-${i}`),
			},
		];

		transcript.append(() => (
			<ToolActivity visible={true} chatPart="note">
				<LateDiagnostics files={lateFiles} expanded={diagExpanded} onToggle={next => diagExpanded.set(next)} />
			</ToolActivity>
		));
		transcript.append(() => (
			<TtsrNotice
				rules={[
					{
						name: "no-raw-sql",
						description: "first rule line\nsecond rule line\nthird-hidden-rule-line",
					},
				]}
				expanded={ttsrSingleExpanded}
				onToggle={next => ttsrSingleExpanded.set(next)}
			/>
		));
		transcript.append(() => (
			<TtsrNotice
				rules={[
					{ name: "rule-1", description: "desc 1" },
					{ name: "rule-2", description: "desc 2" },
					{ name: "rule-3", description: "desc 3" },
					{ name: "rule-4", description: "desc 4" },
					{ name: "rule-5", description: "fifth-hidden-rule-desc" },
				]}
				expanded={ttsrMultiExpanded}
				onToggle={next => ttsrMultiExpanded.set(next)}
			/>
		));

		const term = (activeTerm = createTestTerminal(
			() => ({
				main: transcript.nodes,
				dock: <rows lines={["composer"]} />,
			}),
			{
				columns: 90,
				rows: 60,
				theme: DARK,
				separator: transcript.separator,
				screen: () => "fullscreen",
			},
		));

		// 1. `<ToolActivity><LateDiagnostics>` expands via hint row, ignores body click, and folds/expands via header.
		expect(term.screen().some(line => line.includes("late-diag-message-6"))).toBe(false);
		const diagHintRow = term.screen().findIndex(line => line.includes("2 more"));
		expect(diagHintRow).toBeGreaterThan(0);
		click(term, diagHintRow, 8);
		expect(diagExpanded()).toBe(true);
		expect(term.screen().some(line => line.includes("late-diag-message-6"))).toBe(true);

		const diagBodyRow = term.screen().findIndex(line => line.includes("late-diag-message-6"));
		expect(diagBodyRow).toBeGreaterThan(0);
		click(term, diagBodyRow, 8);
		expect(diagExpanded()).toBe(true);

		const diagHeadRow = term.screen().findIndex(line => line.includes("Late diagnostics"));
		expect(diagHeadRow).toBeGreaterThanOrEqual(0);
		click(term, diagHeadRow, 8);
		expect(diagExpanded()).toBe(false);
		expect(term.screen().some(line => line.includes("late-diag-message-6"))).toBe(false);
		click(term, diagHeadRow, 8);
		expect(diagExpanded()).toBe(true);
		click(term, diagHeadRow, 8);
		expect(diagExpanded()).toBe(false);

		// 2. Single-rule `<TtsrNotice>` expands via hint row, ignores body click, and folds/expands via header.
		expect(term.screen().some(line => line.includes("third-hidden-rule-line"))).toBe(false);
		const ttsrSingleHead = term.screen().findIndex(line => line.includes("Injecting rule: no-raw-sql"));
		expect(ttsrSingleHead).toBeGreaterThan(diagHeadRow);
		const ttsrSingleHint = term.screen().findIndex((line, i) => i > ttsrSingleHead && line.includes("to expand"));
		expect(ttsrSingleHint).toBeGreaterThan(ttsrSingleHead);
		click(term, ttsrSingleHint, 8);
		expect(ttsrSingleExpanded()).toBe(true);
		expect(term.screen().some(line => line.includes("third-hidden-rule-line"))).toBe(true);

		const ttsrSingleBody = term.screen().findIndex(line => line.includes("third-hidden-rule-line"));
		click(term, ttsrSingleBody, 8);
		expect(ttsrSingleExpanded()).toBe(true);

		click(term, ttsrSingleHead, 1);
		expect(ttsrSingleExpanded()).toBe(false);
		expect(term.screen().some(line => line.includes("third-hidden-rule-line"))).toBe(false);
		click(term, ttsrSingleHead, 1);
		expect(ttsrSingleExpanded()).toBe(true);
		click(term, ttsrSingleHead, 1);
		expect(ttsrSingleExpanded()).toBe(false);

		// 3. Multi-rule `<TtsrNotice>` expands via `+1 more ... to expand` row and folds back via icon prefix.
		expect(term.screen().some(line => line.includes("fifth-hidden-rule-desc"))).toBe(false);
		const ttsrMultiHead = term.screen().findIndex(line => line.includes("Injecting 5 rules:"));
		expect(ttsrMultiHead).toBeGreaterThan(ttsrSingleHead);
		const ttsrMultiHint = term.screen().findIndex((line, i) => i > ttsrMultiHead && line.includes("+1 more"));
		expect(ttsrMultiHint).toBeGreaterThan(ttsrMultiHead);
		click(term, ttsrMultiHint, 8);
		expect(ttsrMultiExpanded()).toBe(true);
		expect(term.screen().some(line => line.includes("fifth-hidden-rule-desc"))).toBe(true);

		click(term, ttsrMultiHead, 1);
		expect(ttsrMultiExpanded()).toBe(false);
		expect(term.screen().some(line => line.includes("fifth-hidden-rule-desc"))).toBe(false);

		// 4. Narrow terminal wrapping: wrapped title/hint rows of LateDiagnostics and TtsrNotice remain clickable.
		term.resize(26, 100);
		const wrappedDiagHintRow = term.screen().findIndex(line => line.includes("Expand"));
		expect(wrappedDiagHintRow).toBeGreaterThan(0);
		click(term, wrappedDiagHintRow, 4);
		expect(diagExpanded()).toBe(true);
		const wrappedDiagHeadRow = term.screen().findIndex(line => line.includes("errors)"));
		expect(wrappedDiagHeadRow).toBeGreaterThan(0);
		click(term, wrappedDiagHeadRow, 4);
		expect(diagExpanded()).toBe(false);

		const wrappedTtsrHintRow = term.screen().findIndex(line => line.includes("expand)"));
		expect(wrappedTtsrHintRow).toBeGreaterThan(wrappedDiagHeadRow);
		click(term, wrappedTtsrHintRow, 4);
		expect(ttsrSingleExpanded()).toBe(true);
		const wrappedTtsrHeadRow = term
			.screen()
			.findIndex((line, i) => i > wrappedDiagHeadRow && line.includes("Injecting rule:"));
		expect(wrappedTtsrHeadRow).toBeGreaterThan(wrappedDiagHeadRow);
		click(term, wrappedTtsrHeadRow, 1);
		expect(ttsrSingleExpanded()).toBe(false);
	});
});

/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, test } from "bun:test";
import { createRoot, type Signal, signal, UiNode } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { sgrPair } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { AutocompleteItem as LiveAutocompleteItem } from "../../../src/autocomplete/autocomplete";
import { MATCH_TIER, type MentionItem, type MentionPaletteView } from "../../../src/autocomplete/mentions/types";
import type { AutocompleteProvider } from "../../../src/ui/composer/autocomplete";
import { Composer } from "../../../src/ui/composer/composer";
import "../../../src/ui/styles/composer/frame";
import "../../../src/ui/styles/composer/popup";
import { mountLayer } from "../../helpers/layer-terminal";

const WRAPPING = "Re-encode verbose prose into a dense telegraphic register with punctuation as connectives";
const NAMES = Array.from({ length: 12 }, (_, i) => `skill:entry-${String(i).padStart(2, "0")}`);

const mounted: { dispose(): void }[] = [];
afterEach(() => {
	for (const popup of mounted.splice(0)) popup.dispose();
});

function mountPopup(
	selected: Signal<string>,
	detail: string,
	{ names = NAMES, width }: { names?: string[]; width?: number } = {},
) {
	const popup = mountLayer(
		() => (
			<overlay key="complete" role="omp.autocomplete" term={{ columns: [12, 32], descriptionRows: 2, width }}>
				<col role="omp.select">
					<list key="list" max={{ lines: 10 }} selected={selected}>
						{names.map(name => (
							<item key={name} label={name} term={{ label: name, detail }} />
						))}
					</list>
				</col>
			</overlay>
		),
		{ columns: 100, focusKind: "list" },
	);
	mounted.push(popup);
	return popup;
}

/** Painted popup rows (each ends in the scrollbar column). */
function popupRows(lines: string[]): string[] {
	return lines.filter(line => /[█│]$/.test(line));
}

/** Label of the row carrying the cursor marker (unselected rows start with the label), or null when none is painted. */
function cursorLabel(rows: string[]): string | null {
	const row = rows
		.map(line => line.trimStart())
		.find(line => /^\S.*skill:entry-\d\d/.test(line) && !line.startsWith("skill:"));
	return row?.match(/skill:entry-\d\d/)?.[0] ?? null;
}

describe("composer completion popup", () => {
	test("keeps the selected entry painted while two-row entries scroll", () => {
		const selected = signal(NAMES[0]!);
		const popup = mountPopup(selected, WRAPPING);
		const thumbs: number[] = [];
		for (const name of NAMES) {
			selected.set(name);
			const rows = popupRows(popup.lines());
			expect(rows).toHaveLength(10);
			expect(cursorLabel(rows)).toBe(name);
			thumbs.push(rows.findIndex(row => row.endsWith("█")));
		}
		expect(thumbs[0]).toBe(0);
		// The thumb tracks the window down to the end instead of freezing midway.
		expect(thumbs.at(-1)).toBeGreaterThan(thumbs[6]!);
		expect(popupRows(popup.lines()).at(-1)).toEndWith("█");
	});

	test("one-row entries keep the window centred on the selection", () => {
		const selected = signal(NAMES[6]!);
		const popup = mountPopup(selected, "short desc");
		const rows = popupRows(popup.lines());
		expect(rows.flatMap(row => row.match(/skill:entry-\d\d/) ?? [])).toEqual(NAMES.slice(1, 11));
		expect(cursorLabel(rows)).toBe(NAMES[6]!);
	});

	test("omits the scrollbar when narrowing hides descriptions and all entries fit", () => {
		const names = NAMES.slice(0, 10);
		const selected = signal(names.at(-1)!);
		const popup = mountPopup(selected, WRAPPING, { names, width: 41 });
		const lines = popup.lines();
		expect(lines.flatMap(row => row.match(/skill:entry-\d\d/) ?? [])).toEqual(names);
		expect(cursorLabel(lines)).toBe(selected());
		expect(popupRows(lines)).toEqual([]);
	});
});

function slashProvider(commands: readonly LiveAutocompleteItem[]): AutocompleteProvider {
	return {
		trySyncSlashCompletion(before) {
			if (!before.startsWith("/")) return null;
			const query = before.slice(1).toLowerCase();
			const items = commands.filter(item => item.value.toLowerCase().startsWith(query));
			return items.length > 0 ? { items, prefix: before } : null;
		},
		trySyncModelMentionCompletion: () => ({ kind: "unhandled" }),
		trySyncInlineReplace: () => null,
		getForceFileSuggestions: async () => null,
		shouldTriggerFileCompletion: () => false,
		getSuggestions(lines, line, col) {
			const before = (lines[line] ?? "").slice(0, col);
			if (!before.startsWith("/")) return null;
			const query = before.slice(1).toLowerCase();
			const items = commands.filter(item => item.value.toLowerCase().startsWith(query));
			return items.length > 0 ? { items, prefix: before } : null;
		},
		applyCompletion(lines, line, col, item, prefix) {
			const current = lines[line] ?? "";
			const start = col - prefix.length;
			const inserted = `/${item.value} `;
			const nextLine = current.slice(0, start) + inserted + current.slice(col);
			const nextLines = [...lines];
			nextLines[line] = nextLine;
			return { lines: nextLines, cursorLine: line, cursorCol: start + inserted.length };
		},
	};
}

function mentionProvider(files: readonly string[]): AutocompleteProvider {
	const scopes = [
		{ id: "files" as const, label: "Files", icon: "file" },
		{ id: "models" as const, label: "Models", icon: "model" },
	];
	const makeFileItem = (file: string): MentionItem => ({
		value: file,
		label: file,
		category: "files",
		tier: MATCH_TIER.Exact,
		insertText: `@${file} `,
		pickerItem: { id: `file:${file}`, label: file, detail: "src" },
	});
	const makeModelItem = (): MentionItem => ({
		value: "anthropic/claude-sonnet",
		label: "claude-sonnet",
		category: "models",
		tier: MATCH_TIER.Exact,
		insertText: "@anthropic/claude-sonnet ",
		modelEffort: {
			provider: "anthropic",
			selector: "anthropic/claude-sonnet",
			displayName: "claude-sonnet",
			selected: Effort.Medium,
			supported: [Effort.Low, Effort.Medium, Effort.High],
		},
		pickerItem: { id: "model:claude-sonnet", label: "claude-sonnet", detail: "anthropic" },
	});
	const buildSnapshot = (before: string) => {
		const at = before.lastIndexOf("@");
		if (at === -1) return null;
		const prefix = before.slice(at);
		const isModelScope = prefix.startsWith("@m:");
		const typed = isModelScope ? prefix.slice(3) : prefix.slice(1);
		const items: MentionItem[] = isModelScope
			? [makeModelItem()]
			: files.filter(file => file.includes(typed)).map(makeFileItem);
		const palette: MentionPaletteView = {
			trigger: "@",
			prefix,
			query: typed,
			typed,
			scope: isModelScope ? "models" : undefined,
			scopes: scopes.map(scope => ({
				...scope,
				count: scope.id === "models" ? 1 : files.length,
			})),
			columns: [],
			pickerItems: items.map(item => item.pickerItem),
			order: [
				{ group: isModelScope ? "models" : "files", label: isModelScope ? "Models" : "Files", count: items.length },
				...items.map(item => item.pickerItem.id),
			],
			loading: false,
		};
		return {
			prefix,
			items,
			mention: palette,
			query: {
				trigger: "@" as const,
				prefix,
				query: typed,
				rawBody: prefix.slice(1),
				...(isModelScope ? { syntaxLock: "models" as const } : {}),
			},
			hasAsyncPending: false,
		};
	};
	return {
		trySyncSlashCompletion: () => null,
		trySyncModelMentionCompletion: () => ({ kind: "unhandled" }),
		trySyncInlineReplace: () => null,
		getForceFileSuggestions: async () => null,
		shouldTriggerFileCompletion: () => true,
		trySyncMentionCompletion(lines, line, col) {
			return buildSnapshot((lines[line] ?? "").slice(0, col));
		},
		async getMentionSuggestions(lines, line, col) {
			return buildSnapshot((lines[line] ?? "").slice(0, col));
		},
		getSuggestions: () => null,
		applyCompletion(lines, line, col, item, prefix) {
			const current = lines[line] ?? "";
			const start = col - prefix.length;
			const inserted = `@${item.value} `;
			const nextLines = [...lines];
			nextLines[line] = current.slice(0, start) + inserted + current.slice(col);
			return { lines: nextLines, cursorLine: line, cursorCol: start + inserted.length };
		},
		applyMentionCompletion(lines, line, col, item, prefix, effortOverride) {
			const current = lines[line] ?? "";
			const start = col - prefix.length;
			const suffix = effortOverride && effortOverride !== "auto" ? `:${effortOverride}` : "";
			const inserted = item.category === "models" ? `@${item.value}${suffix} ` : item.insertText;
			const nextLines = [...lines];
			nextLines[line] = current.slice(0, start) + inserted + current.slice(col);
			return { lines: nextLines, cursorLine: line, cursorCol: start + inserted.length };
		},
	};
}

describe("composer completion dropdown mouse interaction", () => {
	const theme = loadThemeSync("dark");
	const [selectedBgSgr] = sgrPair(text => theme.bg("selectedBg", text));

	test("slash completion supports hover, wheel without transcript leak, scrollbar track click and drag, click confirm, and outside click", () => {
		const commands: LiveAutocompleteItem[] = Array.from({ length: 20 }, (_, i) => ({
			value: `cmd-${String(i).padStart(2, "0")}`,
			label: `cmd-${String(i).padStart(2, "0")}`,
			description: `Run command ${i}`,
		}));
		const composer = createRoot(
			() => new Composer({ shape: "box", autocomplete: slashProvider(commands), autocompleteMaxVisible: 6 }),
		);
		const term = createTestTerminal(
			() => ({
				main: new UiNode("rows", { lines: Array.from({ length: 30 }, (_, i) => `transcript-${i}`) }),
				dock: composer.node,
			}),
			{ columns: 60, rows: 16, theme, screen: () => "fullscreen" },
		);
		mounted.push(term);

		term.focus(composer.field);
		term.type("/");
		term.render();
		expect(composer.completing()).toBe(true);

		const initial = term.screen();
		const row0 = initial.findIndex(line => line.includes("cmd-00"));
		const row2 = initial.findIndex(line => line.includes("cmd-02"));
		expect(row0).toBeGreaterThan(-1);
		expect(row2).toBe(row0 + 2);

		// Hover highlights candidate row cmd-02 and clears when moving to transcript.
		term.mouse({ action: "move", button: "none", row: row2, col: 6, mods: [] });
		term.render();
		expect(term.rows()[row2]).toContain(selectedBgSgr);
		term.mouse({ action: "move", button: "none", row: 0, col: 2, mods: [] });
		term.render();
		expect(term.rows()[row2]).not.toContain(selectedBgSgr);

		// Wheel down over popup scrolls candidates without scrolling the fullscreen transcript behind it.
		expect(term.backend.following).toBe(true);
		term.mouse({ action: "press", button: "wheel-down", row: row2, col: 6, mods: [] });
		term.mouse({ action: "press", button: "wheel-down", row: row2, col: 6, mods: [] });
		term.render();
		expect(term.backend.following).toBe(true);
		expect(term.screen().some(line => line.includes("cmd-07"))).toBe(true);

		// Scrollbar track click jumps to tail, then capturePointer drag pulls back toward top.
		const barCol = term.screen()[row0]!.length - 1;
		term.mouse({ action: "press", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("cmd-19"))).toBe(true);

		// Grab thumb and drag up while pointer moves outside scrollbar column.
		term.mouse({ action: "press", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: row0, col: 2, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0, col: 2, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("cmd-00"))).toBe(true);

		// Track click to bottom again, then press keyboard Down: snaps back to keyboard selection (cmd-01).
		term.mouse({ action: "press", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("cmd-19"))).toBe(true);
		term.press("down");
		term.render();
		expect(term.screen().some(line => line.includes("cmd-01"))).toBe(true);

		// Scroll back to bottom and left-click cmd-18 to immediately select and confirm it.
		term.mouse({ action: "press", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.render();
		const row18 = term.screen().findIndex(line => line.includes("cmd-18"));
		expect(row18).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: row18, col: 6, mods: [] });
		expect(composer.text()).toBe("/cmd-18 ");
		expect(composer.completing()).toBe(false);

		// Reopen popup and click earlier inside the editor input: moves caret and closes completion cleanly.
		composer.setText("/cmd");
		term.type("-");
		term.render();
		expect(composer.completing()).toBe(true);
		const editorRow = term.screen().findIndex(line => line.includes("/cmd-"));
		const slashCol = term.screen()[editorRow]!.indexOf("/cmd-");
		term.mouse({ action: "press", button: "left", row: editorRow, col: slashCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: editorRow, col: slashCol, mods: [] });
		expect(composer.cursor()).toBe(0);
		expect(composer.completing()).toBe(false);
	});

	test("@ mention picker supports hover, click accept, scope tab click, effort step click, wheel and scrollbar drag without transcript leak", () => {
		const files = Array.from({ length: 18 }, (_, i) => `file-${String(i).padStart(2, "0")}.ts`);
		const composer = createRoot(
			() => new Composer({ shape: "band", autocomplete: mentionProvider(files), autocompleteMaxVisible: 7 }),
		);
		const term = createTestTerminal(
			() => ({
				main: new UiNode("rows", { lines: Array.from({ length: 30 }, (_, i) => `history-${i}`) }),
				dock: composer.node,
			}),
			{ columns: 70, rows: 16, theme, screen: () => "fullscreen" },
		);
		mounted.push(term);

		term.focus(composer.field);
		term.type("@");
		term.render();
		expect(composer.completing()).toBe(true);

		// Clicking a group header row inside the mention popup does not leak through to the transcript.
		const screen0 = term.screen();
		const headerRow = screen0.findIndex(line => line.includes("Files (18)"));
		expect(headerRow).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: headerRow, col: 6, mods: [] });
		expect(composer.completing()).toBe(true);

		// Hover highlights file-01.ts.
		const file1Row = screen0.findIndex(line => line.includes("file-01.ts"));
		expect(file1Row).toBeGreaterThan(-1);
		term.mouse({ action: "move", button: "none", row: file1Row, col: 6, mods: [] });
		term.render();
		expect(term.rows()[file1Row]).toContain(selectedBgSgr);

		// Wheel down over mention popup scrolls files without scrolling the transcript.
		term.mouse({ action: "press", button: "wheel-down", row: file1Row, col: 6, mods: [] });
		term.mouse({ action: "press", button: "wheel-down", row: file1Row, col: 6, mods: [] });
		term.render();
		expect(term.backend.following).toBe(true);

		// Scrollbar track click jumps to bottom, then capturePointer drag pulls back to top and drags down to file-17.ts.
		const barCol = term.screen()[file1Row]!.lastIndexOf("│");
		const barColResolved = barCol >= 0 ? barCol : term.screen()[file1Row]!.lastIndexOf("█");
		expect(barColResolved).toBeGreaterThan(0);
		let barEnd = headerRow;
		while (barEnd + 1 < term.screen().length && /[█│]/.test(term.screen()[barEnd + 1]![barColResolved] ?? ""))
			barEnd++;
		term.mouse({ action: "press", button: "left", row: barEnd, col: barColResolved, mods: [] });
		term.mouse({ action: "release", button: "left", row: barEnd, col: barColResolved, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("file-17.ts"))).toBe(true);

		// Real capturePointer drag up outside scrollbar column back to top (file-00.ts), then drag down to tail (file-17.ts).
		term.mouse({ action: "press", button: "left", row: barEnd, col: barColResolved, mods: [] });
		term.mouse({ action: "drag", button: "left", row: headerRow, col: 2, mods: [] });
		term.mouse({ action: "release", button: "left", row: headerRow, col: 2, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("file-00.ts"))).toBe(true);
		const topThumbRow = term.screen().findIndex((line, i) => i >= headerRow && line[barColResolved] === "█");
		expect(topThumbRow).toBeGreaterThanOrEqual(headerRow);
		term.mouse({ action: "press", button: "left", row: topThumbRow, col: barColResolved, mods: [] });
		term.mouse({ action: "drag", button: "left", row: barEnd, col: 2, mods: [] });
		term.mouse({ action: "release", button: "left", row: barEnd, col: 2, mods: [] });
		term.render();
		const file17Row = term.screen().findIndex(line => line.includes("file-17.ts"));
		expect(file17Row).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: file17Row, col: 6, mods: [] });
		expect(composer.text()).toBe("@file-17.ts ");
		expect(composer.completing()).toBe(false);

		// Reopen @ and click the Models scope tab in the scope strip.
		composer.setText("");
		term.type("@");
		term.render();
		const scopeRow = term.screen().findIndex(line => line.includes("Models"));
		const modelsCol = term.screen()[scopeRow]!.indexOf("Models");
		expect(scopeRow).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: scopeRow, col: modelsCol + 1, mods: [] });
		term.render();
		expect(composer.text()).toBe("@m:");
		expect(term.screen().some(line => line.includes("claude-sonnet"))).toBe(true);

		// Click the effort step `high` in the level footer, then click the selected model row to insert with `:high`.
		const levelRow = term.screen().findIndex(line => line.includes("Thinking:"));
		const highCol = term.screen()[levelRow]!.indexOf("high");
		expect(levelRow).toBeGreaterThan(-1);
		expect(highCol).toBeGreaterThan(-1);
		term.mouse({ action: "press", button: "left", row: levelRow, col: highCol + 1, mods: [] });
		term.render();
		const modelRow = term.screen().findIndex(line => line.includes("claude-sonnet"));
		term.mouse({ action: "press", button: "left", row: modelRow, col: 6, mods: [] });
		expect(composer.text()).toBe("@anthropic/claude-sonnet:high ");
	});

	test("slash completion reaches the last item via scrollbar click and drag with mixed multiline descriptions and odd visible rows", () => {
		const longDesc = "Re-encode verbose prose into a dense telegraphic register with punctuation as connectives";
		const mixedCommands: LiveAutocompleteItem[] = Array.from({ length: 10 }, (_, i) => ({
			value: `cmd-${String(i).padStart(2, "0")}`,
			label: `cmd-${String(i).padStart(2, "0")}`,
			description: i < 9 ? longDesc : "short",
		}));
		const composer = createRoot(
			() => new Composer({ shape: "box", autocomplete: slashProvider(mixedCommands), autocompleteMaxVisible: 10 }),
		);
		const term = createTestTerminal(() => ({ dock: composer.node }), {
			columns: 80,
			rows: 20,
			theme,
			screen: () => "fullscreen",
		});
		mounted.push(term);

		term.focus(composer.field);
		term.type("/");
		term.render();
		const initial = term.screen();
		const row0 = initial.findIndex(line => line.includes("cmd-00"));
		expect(row0).toBeGreaterThan(-1);
		const barCol = initial[row0]!.length - 1;
		let barEnd = row0;
		while (barEnd + 1 < initial.length && /[█│]/.test(initial[barEnd + 1]![barCol] ?? "")) barEnd++;

		// Clicking bottom of scrollbar track reaches cmd-09 (final 1-row item after nine 2-row items).
		term.mouse({ action: "press", button: "left", row: barEnd, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: barEnd, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("cmd-09"))).toBe(true);

		// Dragging thumb back to top then all the way to bottom also reaches cmd-09.
		const tailThumb = term.screen().findIndex((line, i) => i >= row0 && line[barCol] === "█");
		term.mouse({ action: "press", button: "left", row: tailThumb, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: row0, col: 4, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0, col: 4, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("cmd-00"))).toBe(true);
		term.mouse({ action: "press", button: "left", row: row0, col: barCol, mods: [] });
		term.mouse({ action: "drag", button: "left", row: barEnd, col: 4, mods: [] });
		term.mouse({ action: "release", button: "left", row: barEnd, col: 4, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("cmd-09"))).toBe(true);

		// Odd visible budget (5 rows) with all 2-row descriptions also drags all the way to cmd-09 (both lines visible).
		const allTwoRow: LiveAutocompleteItem[] = Array.from({ length: 10 }, (_, i) => ({
			value: `odd-${String(i).padStart(2, "0")}`,
			label: `odd-${String(i).padStart(2, "0")}`,
			description: `${longDesc} tail-${i}`,
		}));
		const oddComposer = createRoot(
			() => new Composer({ shape: "box", autocomplete: slashProvider(allTwoRow), autocompleteMaxVisible: 5 }),
		);
		const oddTerm = createTestTerminal(() => ({ dock: oddComposer.node }), {
			columns: 80,
			rows: 16,
			theme,
			screen: () => "fullscreen",
		});
		mounted.push(oddTerm);
		oddTerm.focus(oddComposer.field);
		oddTerm.type("/");
		oddTerm.render();
		const oddRow0 = oddTerm.screen().findIndex(line => line.includes("odd-00"));
		const oddBarCol = oddTerm.screen()[oddRow0]!.length - 1;
		oddTerm.mouse({ action: "press", button: "left", row: oddRow0, col: oddBarCol, mods: [] });
		oddTerm.mouse({ action: "drag", button: "left", row: oddRow0 + 4, col: 4, mods: [] });
		oddTerm.mouse({ action: "release", button: "left", row: oddRow0 + 4, col: 4, mods: [] });
		oddTerm.render();
		expect(oddTerm.screen().some(line => line.includes("odd-09"))).toBe(true);
		expect(oddTerm.screen().some(line => line.includes("tail-9"))).toBe(true);
	});

	test("narrow @ mention picker stays within terminal columns and keeps scrollbar clickable and draggable", () => {
		const files = Array.from({ length: 18 }, (_, i) => `f-${String(i).padStart(2, "0")}.ts`);
		const composer = createRoot(
			() => new Composer({ shape: "box", autocomplete: mentionProvider(files), autocompleteMaxVisible: 6 }),
		);
		const term = createTestTerminal(() => ({ dock: composer.node }), {
			columns: 14,
			rows: 14,
			theme,
			screen: () => "fullscreen",
		});
		mounted.push(term);
		term.focus(composer.field);
		term.type("@");
		term.render();

		const screen = term.screen();
		for (const line of screen) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(14);
		}
		const topThumb = screen.findIndex(line => line[13] === "█");
		expect(topThumb).toBeGreaterThan(-1);
		let barEnd = topThumb;
		while (barEnd + 1 < screen.length && /[█│]/.test(screen[barEnd + 1]![13] ?? "")) barEnd++;
		expect(barEnd).toBeGreaterThan(topThumb);

		// Drag narrow scrollbar from top to bottom inside the 14-column terminal.
		term.mouse({ action: "press", button: "left", row: topThumb, col: 13, mods: [] });
		term.mouse({ action: "drag", button: "left", row: barEnd, col: 2, mods: [] });
		term.mouse({ action: "release", button: "left", row: barEnd, col: 2, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("f-17"))).toBe(true);

		// Keyboard Down then Up retires the stale mention scroll pin instead of teleporting back to f-17.
		term.press("down");
		term.render();
		expect(term.screen().some(line => line.includes("f-01"))).toBe(true);
		term.press("up");
		term.render();
		expect(term.screen().some(line => line.includes("f-00"))).toBe(true);
		expect(term.screen().some(line => line.includes("f-17"))).toBe(false);
	});

	test("slash autocomplete scroll pin retires permanently on keyboard Down/Up round-trip", () => {
		const commands: LiveAutocompleteItem[] = Array.from({ length: 18 }, (_, i) => ({
			value: `cmd-${String(i).padStart(2, "0")}`,
			label: `cmd-${String(i).padStart(2, "0")}`,
			description: `Command ${i}`,
		}));
		const composer = createRoot(
			() => new Composer({ shape: "box", autocomplete: slashProvider(commands), autocompleteMaxVisible: 6 }),
		);
		const term = createTestTerminal(() => ({ dock: composer.node }), {
			columns: 60,
			rows: 16,
			theme,
			screen: () => "fullscreen",
		});
		mounted.push(term);
		term.focus(composer.field);
		term.type("/");
		term.render();
		const row0 = term.screen().findIndex(line => line.includes("cmd-00"));
		const barCol = term.screen()[row0]!.length - 1;
		term.mouse({ action: "press", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.mouse({ action: "release", button: "left", row: row0 + 5, col: barCol, mods: [] });
		term.render();
		expect(term.screen().some(line => line.includes("cmd-17"))).toBe(true);
		expect(term.screen().some(line => line.includes("cmd-00"))).toBe(false);

		term.press("down");
		term.render();
		expect(term.screen().some(line => line.includes("cmd-01"))).toBe(true);
		term.press("up");
		term.render();
		expect(term.screen().some(line => line.includes("cmd-00"))).toBe(true);
		expect(term.screen().some(line => line.includes("cmd-17"))).toBe(false);
	});

	test("composer popup hits align across claude, pi, field, rail, imeSafeCursor, and suppress hits when faint", () => {
		const commands: LiveAutocompleteItem[] = Array.from({ length: 6 }, (_, i) => ({
			value: `item-${i}`,
			label: `item-${i}`,
			description: `Action ${i}`,
		}));
		for (const config of [
			{ shape: "claude", imeSafeCursor: false },
			{ shape: "pi", imeSafeCursor: false },
			{ shape: "field", imeSafeCursor: false },
			{ shape: "rail", imeSafeCursor: false },
			{ shape: "box", imeSafeCursor: true },
		] as const) {
			const composer = createRoot(
				() =>
					new Composer({
						shape: config.shape,
						imeSafeCursor: config.imeSafeCursor,
						autocomplete: slashProvider(commands),
						autocompleteMaxVisible: 6,
					}),
			);
			const term = createTestTerminal(() => ({ dock: composer.node }), {
				columns: 60,
				rows: 16,
				theme,
				screen: () => "fullscreen",
			});
			mounted.push(term);
			term.focus(composer.field);
			term.type("/");
			term.render();
			const row3 = term.screen().findIndex(line => line.includes("item-3"));
			expect(row3).toBeGreaterThan(-1);
			term.mouse({ action: "press", button: "left", row: row3, col: 6, mods: [] });
			expect(composer.text()).toBe("/item-3 ");
			expect(composer.completing()).toBe(false);
		}

		// When composer is faint, popup hits are suppressed so clicks do not confirm candidates.
		const faintComposer = createRoot(
			() => new Composer({ shape: "box", autocomplete: slashProvider(commands), autocompleteMaxVisible: 6 }),
		);
		const faintTerm = createTestTerminal(() => ({ dock: faintComposer.node }), {
			columns: 60,
			rows: 16,
			theme,
			screen: () => "fullscreen",
		});
		mounted.push(faintTerm);
		faintTerm.focus(faintComposer.field);
		faintTerm.type("/");
		faintComposer.setFaint(true);
		faintTerm.render();
		const row2 = faintTerm.screen().findIndex(line => line.includes("item-2"));
		expect(row2).toBeGreaterThan(-1);
		faintTerm.mouse({ action: "press", button: "left", row: row2, col: 6, mods: [] });
		expect(faintComposer.text()).toBe("/");
	});

	test("omp.autocomplete and omp.mention-picker survive width round-trips without losing scrollbars or resurrecting retired pins", () => {
		const locateBar = (screen: readonly string[]) => {
			const maxCol = Math.max(0, ...screen.map(line => line.length)) - 1;
			for (let col = maxCol; col >= 0; col--) {
				let first = -1;
				let end = -1;
				for (let row = 0; row < screen.length; row++) {
					const ch = screen[row]![col] ?? "";
					if (ch === "█") {
						if (first < 0) first = row;
						end = row;
					} else if (ch === "│" && first >= 0) {
						end = row;
					}
				}
				if (first >= 0) {
					while (first > 0 && screen[first - 1]![col] === "│") first--;
					return { col, first, end };
				}
			}
			return null;
		};

		// 1. omp.autocomplete: 6 commands with 2-row descriptions at 50x20 (overflow) <-> 1-row at 140x20 (no overflow).
		const desc = "Detailed command description that wraps to two rows on narrow width";
		const commands: LiveAutocompleteItem[] = Array.from({ length: 6 }, (_, i) => ({
			value: `command-${i}`,
			label: `command-${i}`,
			description: `${desc} #${i}`,
		}));
		const slashComposer = createRoot(
			() => new Composer({ shape: "box", autocomplete: slashProvider(commands), autocompleteMaxVisible: 6 }),
		);
		const slashTerm = createTestTerminal(() => ({ dock: slashComposer.node }), {
			columns: 50,
			rows: 20,
			theme,
			screen: () => "fullscreen",
		});
		mounted.push(slashTerm);
		slashTerm.focus(slashComposer.field);
		slashTerm.type("/");
		slashTerm.render();

		const bar50 = locateBar(slashTerm.screen());
		expect(bar50).not.toBeNull();

		// 1a. Unpinned 50x20 -> 140x20 (all 6 fit, no scrollbar) -> 50x20 (cache hit): clicking bottom reaches command-5.
		slashTerm.resize(140, 20);
		slashTerm.render();
		expect(locateBar(slashTerm.screen())).toBeNull();
		slashTerm.resize(50, 20);
		slashTerm.render();
		slashTerm.mouse({ action: "press", button: "left", row: bar50!.end, col: bar50!.col, mods: [] });
		slashTerm.mouse({ action: "release", button: "left", row: bar50!.end, col: bar50!.col, mods: [] });
		slashTerm.render();
		expect(slashTerm.screen().some(line => line.includes("command-5"))).toBe(true);
		expect(slashTerm.screen().some(line => line.includes("command-0"))).toBe(false);

		// 1b. Pinned at 50x20 -> 140x20 (retires pin reactively) -> 50x20: command-0 returns, command-5 does not resurrect.
		slashTerm.resize(140, 20);
		slashTerm.render();
		expect(locateBar(slashTerm.screen())).toBeNull();
		slashTerm.resize(50, 20);
		slashTerm.render();
		expect(slashTerm.screen().some(line => line.includes("command-0"))).toBe(true);
		expect(slashTerm.screen().some(line => line.includes("command-5"))).toBe(false);

		// 1c. Second cycle starting from warm 140x20 composer cache also retires a fresh pin cleanly.
		slashTerm.mouse({ action: "press", button: "left", row: bar50!.end, col: bar50!.col, mods: [] });
		slashTerm.mouse({ action: "release", button: "left", row: bar50!.end, col: bar50!.col, mods: [] });
		slashTerm.render();
		expect(slashTerm.screen().some(line => line.includes("command-5"))).toBe(true);
		slashTerm.resize(140, 20);
		slashTerm.render();
		slashTerm.resize(50, 20);
		slashTerm.render();
		expect(slashTerm.screen().some(line => line.includes("command-0"))).toBe(true);
		expect(slashTerm.screen().some(line => line.includes("command-5"))).toBe(false);

		// 2. omp.mention-picker: 60x16 (overflow) -> 1x16 (no scrollbar) -> 60x16 (unpinned cache hit & pinned retirement).
		const files = Array.from({ length: 16 }, (_, i) => `f-${String(i).padStart(2, "0")}.ts`);
		const mentionComposer = createRoot(
			() => new Composer({ shape: "box", autocomplete: mentionProvider(files), autocompleteMaxVisible: 6 }),
		);
		const mentionTerm = createTestTerminal(() => ({ dock: mentionComposer.node }), {
			columns: 60,
			rows: 16,
			theme,
			screen: () => "fullscreen",
		});
		mounted.push(mentionTerm);
		mentionTerm.focus(mentionComposer.field);
		mentionTerm.type("@");
		mentionTerm.render();

		const bar60 = locateBar(mentionTerm.screen());
		expect(bar60).not.toBeNull();

		// 2a. Unpinned 60x16 -> 1x16 -> 60x16: scrollbar still reaches f-15.ts.
		mentionTerm.resize(1, 16);
		mentionTerm.render();
		expect(locateBar(mentionTerm.screen())).toBeNull();
		mentionTerm.resize(60, 16);
		mentionTerm.render();
		mentionTerm.mouse({ action: "press", button: "left", row: bar60!.end, col: bar60!.col, mods: [] });
		mentionTerm.mouse({ action: "release", button: "left", row: bar60!.end, col: bar60!.col, mods: [] });
		mentionTerm.render();
		expect(mentionTerm.screen().some(line => line.includes("f-15.ts"))).toBe(true);
		expect(mentionTerm.screen().some(line => line.includes("f-00.ts"))).toBe(false);

		// 2b. Pinned at 60x16 -> 1x16 (retires pin reactively) -> 60x16: f-00.ts returns, f-15.ts does not resurrect.
		mentionTerm.resize(1, 16);
		mentionTerm.render();
		mentionTerm.resize(60, 16);
		mentionTerm.render();
		expect(mentionTerm.screen().some(line => line.includes("f-00.ts"))).toBe(true);
		expect(mentionTerm.screen().some(line => line.includes("f-15.ts"))).toBe(false);

		// Clicking bottom of scrollbar after round-trip still scrolls cleanly to f-15.ts.
		mentionTerm.mouse({ action: "press", button: "left", row: bar60!.end, col: bar60!.col, mods: [] });
		mentionTerm.mouse({ action: "release", button: "left", row: bar60!.end, col: bar60!.col, mods: [] });
		mentionTerm.render();
		expect(mentionTerm.screen().some(line => line.includes("f-15.ts"))).toBe(true);
	});

	test("wheel bursts before repaint advance by two steps and stationary thumb click preserves start=1 in slash and mention popups", () => {
		// 1. Slash autocomplete (20 items, 6 visible).
		const commands: LiveAutocompleteItem[] = Array.from({ length: 20 }, (_, i) => ({
			value: `cmd-${String(i).padStart(2, "0")}`,
			label: `cmd-${String(i).padStart(2, "0")}`,
			description: `Description ${i}`,
		}));
		const slashComposer = createRoot(
			() => new Composer({ shape: "box", autocomplete: slashProvider(commands), autocompleteMaxVisible: 6 }),
		);
		const slashTerm = createTestTerminal(() => ({ dock: slashComposer.node }), {
			columns: 60,
			rows: 16,
			theme,
			screen: () => "fullscreen",
		});
		mounted.push(slashTerm);
		slashTerm.focus(slashComposer.field);
		slashTerm.type("/");
		slashTerm.render();

		const slashRow0 = slashTerm.screen().findIndex(line => line.includes("cmd-00"));
		expect(slashRow0).toBeGreaterThan(-1);
		const slashBarCol = slashTerm.screen()[slashRow0]!.length - 1;

		// Wheel down once to start=1 (thumb still rounds to row 0); stationary thumb click must stay at cmd-01.
		slashTerm.mouse({ action: "press", button: "wheel-down", row: slashRow0, col: 6, mods: [] });
		slashTerm.render();
		expect(slashTerm.screen()[slashRow0]).toContain("cmd-01");
		expect(slashTerm.screen()[slashRow0]![slashBarCol]).toBe("█");
		slashTerm.mouse({ action: "press", button: "left", row: slashRow0, col: slashBarCol, mods: [] });
		slashTerm.mouse({ action: "release", button: "left", row: slashRow0, col: slashBarCol, mods: [] });
		slashTerm.render();
		expect(slashTerm.screen()[slashRow0]).toContain("cmd-01");
		expect(slashTerm.screen().some(line => line.includes("cmd-00"))).toBe(false);

		// Two wheel-down dispatches before one render must advance from cmd-01 -> cmd-03 (not cmd-02).
		slashTerm.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", button: "wheel-down", row: slashRow0 + 1, col: 6, mods: [] },
		});
		slashTerm.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", button: "wheel-down", row: slashRow0 + 1, col: 6, mods: [] },
		});
		slashTerm.render();
		expect(slashTerm.screen()[slashRow0]).toContain("cmd-03");

		// 2. @ mention picker (20 files, 6 visible).
		const files = Array.from({ length: 20 }, (_, i) => `file-${String(i).padStart(2, "0")}.ts`);
		const mentionComposer = createRoot(
			() => new Composer({ shape: "box", autocomplete: mentionProvider(files), autocompleteMaxVisible: 6 }),
		);
		const mentionTerm = createTestTerminal(() => ({ dock: mentionComposer.node }), {
			columns: 60,
			rows: 16,
			theme,
			screen: () => "fullscreen",
		});
		mounted.push(mentionTerm);
		mentionTerm.focus(mentionComposer.field);
		mentionTerm.type("@");
		mentionTerm.render();

		const mentionListTop = mentionTerm.screen().findIndex(line => line.includes("Files (20)"));
		expect(mentionListTop).toBeGreaterThan(-1);
		const mentionBarCol = mentionTerm.screen()[mentionListTop]!.length - 1;

		// Wheel down once to start=1 (thumb still rounds to row 0); stationary thumb click must stay at file-00.ts.
		mentionTerm.mouse({ action: "press", button: "wheel-down", row: mentionListTop, col: 6, mods: [] });
		mentionTerm.render();
		expect(mentionTerm.screen()[mentionListTop]).toContain("file-00.ts");
		expect(mentionTerm.screen()[mentionListTop]![mentionBarCol]).toBe("█");
		mentionTerm.mouse({ action: "press", button: "left", row: mentionListTop, col: mentionBarCol, mods: [] });
		mentionTerm.mouse({ action: "release", button: "left", row: mentionListTop, col: mentionBarCol, mods: [] });
		mentionTerm.render();
		expect(mentionTerm.screen()[mentionListTop]).toContain("file-00.ts");
		expect(mentionTerm.screen().some(line => line.includes("Files (20)"))).toBe(false);

		// Two wheel-down dispatches before one render must advance from start=1 (file-00.ts) -> start=3 (file-02.ts).
		mentionTerm.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", button: "wheel-down", row: mentionListTop + 1, col: 6, mods: [] },
		});
		mentionTerm.backend.dispatch({
			type: "mouse",
			mouse: { action: "press", button: "wheel-down", row: mentionListTop + 1, col: 6, mods: [] },
		});
		mentionTerm.render();
		expect(mentionTerm.screen()[mentionListTop]).toContain("file-02.ts");
	});

	test("wide @ mention picker spans full 140 columns and aligns scope tab hits with the rule-inset strip", () => {
		const files = Array.from({ length: 18 }, (_, i) => `wide-file-${String(i).padStart(2, "0")}.ts`);
		const composer = createRoot(
			() => new Composer({ shape: "box", autocomplete: mentionProvider(files), autocompleteMaxVisible: 6 }),
		);
		const term = createTestTerminal(() => ({ dock: composer.node }), {
			columns: 140,
			rows: 16,
			theme,
			screen: () => "fullscreen",
		});
		mounted.push(term);
		term.focus(composer.field);
		term.type("@");
		term.render();

		const screen = term.screen();
		const scopeRow = screen.findIndex(line => line.includes("Models"));
		expect(scopeRow).toBeGreaterThan(-1);
		const scopeLine = screen[scopeRow]!;
		const horizontal = theme.symbols.box.horizontal;
		// Leading two rule cells + trailing rule to the right edge (406466678da).
		expect(scopeLine.startsWith(horizontal.repeat(2))).toBe(true);
		expect(scopeLine.endsWith(horizontal)).toBe(true);
		expect(visibleWidth(scopeLine)).toBe(140);

		// Full-width row layout puts the scrollbar at the terminal's last column (139), not capped at 108 (e31058a3fe5).
		const listTop = screen.findIndex(line => line.includes("Files (18)"));
		expect(listTop).toBeGreaterThan(-1);
		expect(visibleWidth(screen[listTop]!)).toBe(140);
		expect(screen[listTop]![139]).toBe("█");

		// Clicking the leading rule cells (col 0..1) or trailing rule must NOT switch scope.
		term.mouse({ action: "press", button: "left", row: scopeRow, col: 0, mods: [] });
		term.mouse({ action: "press", button: "left", row: scopeRow, col: 1, mods: [] });
		term.mouse({ action: "press", button: "left", row: scopeRow, col: 138, mods: [] });
		term.render();
		expect(composer.text()).toBe("@");

		// Clicking the exact "Models" tab text inside the rule-inset strip switches to the Models scope.
		const modelsCol = scopeLine.indexOf("Models");
		expect(modelsCol).toBeGreaterThan(2);
		term.mouse({ action: "press", button: "left", row: scopeRow, col: modelsCol + 1, mods: [] });
		term.render();
		expect(composer.text()).toBe("@m:");
	});
});

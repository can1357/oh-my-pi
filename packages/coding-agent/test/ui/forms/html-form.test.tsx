/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `forms/html-form` corpus: the HTML form dialog driven by keys, UI events
 * and host changes (focus, skip notice, the clock).
 */
import { expect, test, vi } from "bun:test";
import { type NativeNode, nativeShell } from "../../helpers/native-shell";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import type { TspEditorDecoration, TspSpan } from "@oh-my-pi/pi-wire";
import { formatAtomChip } from "../../../src/atoms";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { batch, createRoot, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { styledSpans } from "@oh-my-pi/pi-tui/text/styled-spans";
import { sliceCells } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { parseHtmlForm, spansText } from "../../../src/tools/html-form/parse";
import { formMedia, HtmlFormDialog, HtmlFormModel } from "../../../src/ui/forms/html-form";
import "../../../src/ui/styles/panels/ask-dialog";
import { figureWorkSettled } from "../../../src/ui/transcript/figures";
import { corpusSuite, type Driver, type Mounted, settle } from "../setup/harness";

interface FormInputs {
	readonly html: string;
	readonly title: string | null;
	readonly terminalRows: number;
	readonly focused: boolean;
	readonly timeoutMs: number | null;
	readonly cwd: string;
}

const noop = () => {};
const WORDS = `${"word ".repeat(10)}end`;
const LONG_NOTE = "Use the marked trail past the river and meet at sunrise.";
const ANSWER = "Use the marked trail past the river and meet at sunrise";

const choice = (type: string, name: string, value: string, label: string, checked = false) =>
	`<label><input type="${type}" name="${name}" value="${value}"${checked ? " checked" : ""}> ${label}</label>`;
/** `count` paragraphs, the i-th reading `text(i)`. */
const paragraphs = (count: number, text: (i: number) => string) =>
	Array.from({ length: count }, (_, i) => `<p>${text(i)}</p>`).join("");
const marked = (from: number, count: number, text = "") =>
	`<ul>${Array.from({ length: count }, (_, i) => `<li>R${from + i}${text}</li>`).join("")}</ul>`;
/** A two-option radio question `Question n`, with `after` below its options. */
const question = (n: number, after = "") =>
	`<fieldset><legend>Question ${n}</legend>${choice("radio", `q${n}`, "a", `Q${n} first`, true)}${choice("radio", `q${n}`, "b", `Q${n} second`)}${after}</fieldset>`;
const REGION = `<label>Region <select name="region"><option value="us">US</option><option value="eu">EU</option></select></label>`;

function parentId({ id, parent }: NativeNode): string {
	if (parent === null) throw new Error(`Expected ${id} to be nested in the native form`);
	return parent;
}

interface FormTermOptions {
	columns?: number;
	rows?: number;
	/** Rows the dialog may use; defaults to the terminal's. */
	terminalRows?: number;
	dark?: boolean;
	skipNotice?: string;
	vim?: boolean;
	/** Places the dialog in a covering dock column above this many widget rows. */
	widgets?: number;
	/** `showHardwareCursor`: whether the terminal's cursor marks the caret. */
	terminalCursor?: () => boolean;
}

/** A focused HTML form dialog in a test terminal; dispose with `using`. */
function formTerm(html: string, options: FormTermOptions = {}) {
	const { columns = 42, rows = 16, terminalRows = rows } = options;
	const onSubmit = vi.fn();
	const model = new HtmlFormModel(
		parseHtmlForm(html),
		{ onSubmit, onCancel: noop },
		options.vim ? { vim: { startMode: () => "normal" } } : undefined,
	);
	const skipNotice = options.skipNotice;
	const dialog = () => (
		<HtmlFormDialog
			key="ask"
			model={model}
			terminalRows={() => terminalRows}
			skipNotice={skipNotice === undefined ? undefined : () => skipNotice}
			terminalCursor={options.terminalCursor}
		/>
	);
	const widgets = options.widgets;
	// The ask is a dock node of its own beside other dock rows, as the app mounts it.
	const term = createTestTerminal(
		() => ({
			dock:
				widgets === undefined
					? dialog()
					: [
							dialog(),
							<col key="widgets">
								{Array.from({ length: widgets }, (_, i) => (
									<text key={`w${i}`} spans={[{ t: `widget ${i + 1}` }]} />
								))}
							</col>,
						],
		}),
		{ columns, rows, ...(options.dark ? { theme: loadThemeSync("dark") } : {}) },
	);
	term.focus(term.surface.dock()[0]!);
	return {
		term,
		model,
		onSubmit,
		text: () => term.screen().join("\n"),
		/** Whether the terminal's visible rows (a taller frame scrolls its top away) contain `text`. */
		shows: (text: string) =>
			term
				.screen()
				.slice(-rows)
				.some(row => row.includes(text)),
		marks: () =>
			term
				.screen()
				.slice(-rows)
				.flatMap(row => {
					const mark = /\bR(\d+)\b/.exec(row);
					return mark ? [Number(mark[1])] : [];
				}),
		wheel(button: "wheel-up" | "wheel-down") {
			const top = term.screen().findIndex(row => row.startsWith("╭"));
			term.mouse({ row: top + 2, col: 4, button, action: "press", mods: [] });
			term.render();
		},
		/** The hardware cursor's row as plain text, split at the cursor: the cells before it and `cells` under it. */
		caret(cells = 1): { before: string; at: string } | undefined {
			const cursor = term.cursor();
			if (!cursor) return undefined;
			const row = stripEscapes(term.rows()[cursor.row] ?? "");
			return { before: sliceCells(row, 0, cursor.col).text, at: sliceCells(row, cursor.col, cells).text };
		},
		/** Dispatches the keys in one reactive batch, so the card paints only after the last of them. */
		burst(...ids: string[]) {
			batch(() => {
				for (const id of ids) term.backend.dispatch({ type: "key", key: { id, kind: "press", raw: "" } });
			});
			term.render();
		},
		[Symbol.dispose]: () => term.dispose(),
	};
}

/** Runs `act` until `done()` holds, at most `max` times; returns how many times it ran. */
function repeatUntil(act: () => void, done: () => boolean, max = 60): number {
	let runs = 0;
	for (; runs < max && !done(); runs++) act();
	return runs;
}

/** The dialog's terminal rows at `width` (dark theme). */
function rows(html: string, width: number): string[] {
	const model = new HtmlFormModel(parseHtmlForm(html), { onSubmit: noop, onCancel: noop });
	return createRoot(dispose => {
		try {
			const root = resolveChildren(<HtmlFormDialog model={model} />)()[0]!;
			return paintNode(staticEnvironment(loadThemeSync("dark"), { now: 0 }), root, width).rows as string[];
		} finally {
			dispose();
		}
	});
}

/** Each painted row's highlighted text, rows without any left out: padding or a border a highlight leaks into shows up here. */
function highlighted(painted: readonly string[]): string[] {
	return painted
		.map(row =>
			styledSpans(row)
				.filter(span => span.s?.split(" ").includes("mark"))
				.map(span => span.t)
				.join(""),
		)
		.filter(text => text !== "");
}

test("html form media notices preserve field order and appear only when requested", () => {
	const html =
		'<form><input name="before"><canvas aria-label="drawing"><input name="nested"></canvas><input name="after"><img></form>';
	const original = parseHtmlForm(html);
	const withNotices = parseHtmlForm(html, { mediaNotices: true });
	expect(withNotices.fields).toEqual(original.fields);
	expect(withNotices.fields.map(field => field.name)).toEqual(["before", "nested", "after"]);
	const originalText = original.sections.flatMap(section =>
		section.blocks.flatMap(block => (block.kind === "text" ? [spansText(block.spans)] : [])),
	);
	const noticeText = withNotices.sections.flatMap(section =>
		section.blocks.flatMap(block => (block.kind === "text" ? [spansText(block.spans)] : [])),
	);
	expect(originalText).not.toContain("Media not supported: drawing");
	expect(noticeText).toContain("Media not supported: drawing");
	expect(noticeText).toContain("Media not supported");
});

test("switching native checkbox notes saves the draft without checking either box or stealing outside focus", async () => {
	await using ui = await nativeShell();
	const onSubmit = vi.fn();
	const claimKeys = vi.fn();
	const model = new HtmlFormModel(
		parseHtmlForm(
			`<form>${choice("checkbox", "parts", "arm", "Arm")}${choice("checkbox", "parts", "leg", "Leg")}</form>`,
		),
		{ onSubmit, onCancel: noop, claimKeys },
	);
	ui.shell.dock.slot("ask").set(() => HtmlFormDialog({ model }));
	const list = ui.node("list", "f0");
	const arm = ui.node("item", "o0");
	const leg = ui.node("item", "o1");
	const other = ui.node("item", "other");
	// Open a note from the second row's own context menu while the first row is highlighted.
	const menu = (leg.p.actions as { menu: string[] }).menu;
	ui.send({ ev: "action", sf: ui.sf, id: leg.id, act: menu[0]! });
	const note = ui.node("editor", "input");
	ui.send({ ev: "edit", sf: ui.sf, id: note.id, from: 0, to: 0, len: 0, text: "repair", cursor: 6 });
	expect(ui.get(list.id).c).toEqual([arm.id, leg.id, parentId(note), other.id]);
	expect(ui.get(leg.id).p.actions).toBeUndefined();
	expect(ui.get(arm.id).p.actions).toEqual({ menu: ["note"] });

	// Another note's cue can arrive before the old editor's outside action.
	ui.send({ ev: "action", sf: ui.sf, id: arm.id, act: "note" });
	const armNote = ui.node("editor", "input");
	expect(ui.get(list.id).c).toEqual([arm.id, parentId(armNote), leg.id, other.id]);
	expect(ui.get(leg.id).p.detail).toEqual([{ s: "em", t: "repair" }]);
	ui.send({ ev: "edit", sf: ui.sf, id: armNote.id, from: 0, to: 0, len: 0, text: "spare", cursor: 5 });
	model.action("save-note", note.id);
	expect(model.note()?.line.text).toBe("spare");
	expect(model.answer(0).checked.size).toBe(0);
	expect(armNote.p.actions).toEqual({ outside: "save-note" });
	claimKeys.mockClear();
	ui.send({ ev: "action", sf: ui.sf, id: armNote.id, act: "save-note" });
	expect(claimKeys).not.toHaveBeenCalled();
	expect(ui.get(arm.id).p.detail).toEqual([{ s: "em", t: "spare" }]);
	ui.send({ ev: "select", sf: ui.sf, id: list.id, item: ui.node("item", "o1").id });
	ui.send({ ev: "activate", sf: ui.sf, id: list.id, item: ui.node("item", "o1").id });
	expect(ui.node("item", "o1").p.icon).toBe("check");
	ui.click("button", "submit");
	expect(onSubmit).toHaveBeenCalledWith({
		data: { parts: ["leg"] },
		notes: [
			expect.objectContaining({ name: "parts", unchosen: true, text: "spare" }),
			expect.objectContaining({ name: "parts", value: "leg", text: "repair" }),
		],
	});
});

test.each([
	["radio", question(1)],
	["dropdown", REGION],
])("native %s notes accept multiline program keys in place and never pick the option", async (_kind, control) => {
	await using ui = await nativeShell();
	// The controller keeps program focus on the card. Tern focuses the editor underneath it.
	let card: UiNode;
	const model = new HtmlFormModel(parseHtmlForm(`<form>${control}</form>`), {
		onSubmit: noop,
		onCancel: noop,
		claimKeys: () => ui.shell.focus(card),
	});
	ui.shell.dock.slot("ask").set(() => (card = resolveChildren(HtmlFormDialog({ model }))()[0]!));
	const list = ui.node("list", "f0");
	const before = [...list.c];
	const chosen = [...model.answer(0).checked];
	const open = (option: number) => {
		ui.send({ ev: "action", sf: ui.sf, id: before[option]!, act: "note" });
		const editor = ui.node("editor", "input");
		expect(ui.get(list.id).c).toEqual([
			...before.slice(0, option + 1),
			parentId(editor),
			...before.slice(option + 1),
		]);
		expect(ui.surface().focus).toBe(editor.id);
		return editor;
	};
	const first = open(0);
	ui.type("AB");
	// A click inside the focused editor moves the caret; it does not close the note.
	ui.send({ ev: "edit", sf: ui.sf, id: first.id, from: 1, to: 1, len: 2, text: "", cursor: 1 });
	ui.type("\x1b[13;2u"); // Shift+Enter
	expect(ui.get(first.id).p.text).toBe("A\nB");
	ui.type("\r");
	expect(model.answer(0).notes.get(0)).toBe("A\nB");

	open(0);
	ui.type("discard");
	ui.type("\x1b[27u"); // Escape
	expect(model.note()).toBeUndefined();
	expect(model.answer(0).notes.get(0)).toBe("A\nB");

	const blank = open(0);
	ui.send({ ev: "edit", sf: ui.sf, id: blank.id, from: 0, to: 3, len: 3, text: " ", cursor: 1 });
	ui.send({ ev: "action", sf: ui.sf, id: blank.id, act: "save-note" });
	// Clicking the next note after outside saved the old one must still open the second editor.
	open(1);
	ui.type("second\r");
	expect([...model.answer(0).notes]).toEqual([[1, "second"]]);
	expect([...model.answer(0).checked]).toEqual(chosen);
});

const NATIVE_IMAGE = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
} as const;

function expectNativeImageEditor(props: Record<string, unknown>, prefix: string): void {
	const atom = { type: "image", n: 1, dims: { w: 1, h: 1 } } as const;
	const chip = formatAtomChip(atom);
	const text = prefix + chip.label;
	expect(props.text).toBe(text);
	expect(props.cursor).toBe(text.length);
	expect(props.decor).toEqual([
		{
			from: prefix.length,
			to: text.length,
			atom: true,
			richAtom: atom,
			s: chip.style,
			plain: "",
			blob: expect.any(String),
		},
	]);
	const [{ blob }] = props.decor as [TspEditorDecoration];
	expect(Buffer.from(getBlob(blob!)!.bytes).toString("base64")).toBe(NATIVE_IMAGE.data);
}

/** Native icon normalization can split a Nerd Font icon off from the number and drop its padding space. */
function expectNativeImageSpans(value: unknown): void {
	const chip = formatAtomChip({ type: "image", n: 1 });
	const colored = (value as TspSpan[]).filter(span => span.fg === chip.fg && span.s?.includes("strong"));
	expect(
		colored
			.map(span => span.t)
			.join("")
			.replaceAll(" ", ""),
	).toBe(chip.label.replaceAll(" ", ""));
}

test.each([
	["input", `<input name="answer">`],
	["editor", `<textarea name="answer"></textarea>`],
])("native %s decorates only the owned chip, at UTF-16 offsets, and retains it in the fold", async (kind, control) => {
	await using ui = await nativeShell();
	const model = new HtmlFormModel(parseHtmlForm(`<form>${control}<input name="next"></form>`), {
		onSubmit: noop,
		onCancel: noop,
		onPasteImage: noop,
	});
	ui.shell.dock.slot("ask").set(() => HtmlFormDialog({ model }));
	const prefix = `🌳 ${formatAtomChip({ type: "image", n: 1 }).label} `;
	ui.send({
		ev: "edit",
		sf: ui.sf,
		id: ui.node(kind).id,
		from: 0,
		to: 0,
		len: 0,
		text: prefix,
		cursor: prefix.length,
	});
	model.attachImage(NATIVE_IMAGE, { width: 1, height: 1 });
	expectNativeImageEditor(ui.node(kind).p, prefix);
	ui.click("col", "g1");
	expectNativeImageSpans(ui.node("text", "g0.summary").p.spans);
});

test("native Other, saved option notes and their folded previews retain the composer image chip", async () => {
	await using ui = await nativeShell();
	const model = new HtmlFormModel(
		parseHtmlForm(
			`<form>${choice("checkbox", "parts", "arm", "Arm", true)}${choice("checkbox", "parts", "leg", "Leg")}<input name="next"></form>`,
		),
		{ onSubmit: noop, onCancel: noop, onPasteImage: noop },
	);
	ui.shell.dock.slot("ask").set(() => HtmlFormDialog({ model }));
	ui.send({ ev: "select", sf: ui.sf, id: ui.node("list", "f0").id, item: ui.node("item", "other").id });
	model.attachImage(NATIVE_IMAGE, { width: 1, height: 1 });
	expectNativeImageEditor(ui.node("editor", "other/input").p, "");
	expectNativeImageSpans(ui.node("item", "other").p.label);

	const option = ui.node("item", "o0");
	ui.send({ ev: "action", sf: ui.sf, id: option.id, act: (option.p.actions as { menu: string[] }).menu[0]! });
	model.attachImage(NATIVE_IMAGE, { width: 1, height: 1 });
	expectNativeImageEditor(ui.node("editor", "input").p, "");
	ui.send({ ev: "action", sf: ui.sf, id: ui.node("editor", "input").id, act: "save-note" });
	expectNativeImageSpans(ui.node("item", "o0").p.detail);

	ui.click("col", "g1");
	const folded = ui.children(ui.node("row", "g0.summary"));
	expectNativeImageSpans(folded.find(node => node.p.role === "omp.ask.fold.note")?.p.spans);
	const other = folded.find(node => node.p.title === `Other: ${formatAtomChip({ type: "image", n: 1 }).label}`)!;
	expectNativeImageSpans(other.p.spans);
	ui.click("text", other.id.split("/").at(-1)!);
	expectNativeImageSpans(ui.node("item", "other").p.label);
});

test.each<[string, string, number, string[]]>([
	["form text", `<p>Review <mark>stale</mark> token</p>`, 60, ["stale"]],
	[
		"a table cell",
		`<table><tr><th>Finding</th><th>Owner</th></tr><tr><td>Review <mark>stale</mark> x</td><td>a</td></tr></table>`,
		60,
		["stale"],
	],
	// The open text box's caret is inverse video too.
	[
		"a legend and a field label",
		`<fieldset><legend>Rate the <mark>lease</mark></legend><label for="d">Fix the <mark>lease</mark></label><input id="d" name="d"></fieldset>`,
		60,
		["lease", "lease", " "],
	],
	["an option row", choice("radio", "r", "fix", "Keep the <mark>lease</mark>", true), 30, ["lease"]],
])("terminal: a <mark> in %s is highlighted", (_label, body, width, expected) => {
	expect(highlighted(rows(`<form>${body}</form>`, width))).toEqual(expected);
});

test("terminal: a table cell's <mark> sits on the measured column width", () => {
	const painted = rows(
		`<form><table><tr><th>Finding</th><th>Owner</th></tr><tr><td>Review <mark>stale</mark> x</td><td>a</td></tr></table></form>`,
		60,
	);
	expect(painted.map(row => stripEscapes(row).trimEnd()).join("\n")).toContain("Review stale x  a");
});

test("terminal: a table wider than the dialog wraps every cell in its column instead of cutting rows", () => {
	const first =
		"A. A long option description that runs well past the width of the dialog, the way decision forms often do";
	const second = "Low, because the existing rule already covers it";
	const painted = rows(
		`<form><table><tr><th>Option</th><th>Risk</th><th>Gap left</th></tr><tr><td>${first}</td><td>${second}<br>Second line</td><td>None</td></tr></table>${choice("radio", "x", "a", "A", true)}</form>`,
		80,
	).map(row => stripEscapes(row).trimEnd());
	// Each cell wraps inside its column, a row is as tall as its tallest cell and the <br> starts a line.
	expect(painted.slice(1, 8)).toEqual([
		"│ Option                                         Risk                    Gap   │",
		"│                                                                        left  │",
		"│ ──────────────────────────────────────────────────────────────────────────── │",
		"│ A. A long option description that runs well    Low, because the        None  │",
		"│ past the width of the dialog, the way          existing rule already         │",
		"│ decision forms often do                        covers it                     │",
		"│                                                Second line                   │",
	]);
});

test("terminal: a <pre> line wider than the dialog wraps in full instead of ending in …", () => {
	const draft =
		"Thanks for the report. The migration rewrites every row of the ledger table and locks writes for about forty minutes, so we will run it during the weekend window instead of tonight.";
	const painted = rows(
		`<form><pre>${draft}\n  indented short line</pre>${choice("radio", "a", "x", "OK", true)}</form>`,
		60,
	).map(row => stripEscapes(row).replace(/^│|│$/g, "").trimEnd());
	expect(painted.join("\n")).not.toContain("…");
	const pre = painted.slice(painted.findIndex(row => row.includes("Thanks")));
	const end = pre.findIndex(row => row.includes("indented short line"));
	expect(
		pre
			.slice(0, end)
			.map(row => row.trim())
			.join(" "),
	).toBe(draft);
	// A line that fits keeps its own leading spaces under the block's indent.
	expect(pre[end]).toBe("     indented short line");
});

test.each([
	["a paragraph", `<p><mark>${WORDS}</mark></p>`],
	["an option row", choice("radio", "r", "fix", `<mark>${WORDS}</mark>`, true)],
])("terminal: a wrapped <mark> in %s highlights its words only, not the padding or the border", (_label, body) => {
	const marked = highlighted(rows(`<form>${body}</form>`, 30));
	expect(marked.length).toBeGreaterThan(1);
	expect(marked.join(" ")).toBe(WORDS);
});

test("terminal: wrapping and detached labels with for each appear once", () => {
	const painted = rows(
		`<form>
			<label for="notes">Anything to add? <input id="notes" name="notes"></label>
			<label for="owner">Who owns this?</label><input id="owner" name="owner">
		</form>`,
		60,
	);
	const text = painted.map(row => stripEscapes(row)).join("\n");
	expect(text.match(/Anything to add\?|Who owns this\?/g)).toEqual(["Anything to add?", "Who owns this?"]);
});

test.each([
	["a text input", `<input name="when">`],
	["a dropdown", `<select name="when"><option>Tonight</option><option>Weekend</option></select>`],
])("terminal: the open field's long label wraps in full instead of ending in … (%s)", (_label, control) => {
	const question =
		"The migration rewrites every row of the ledger table, which takes about forty minutes on production and locks writes for the whole run. Should it run tonight or wait for the weekend window?";
	const painted = rows(`<form><label>${question} ${control}</label></form>`, 60).map(row => stripEscapes(row));
	const text = painted.join("\n");
	expect(text).not.toContain("…");
	expect(
		painted
			.map(row => row.replace(/^│\s*(❯\s)?|\s*│$/g, "").trim())
			.filter(row => row !== "")
			.join(" "),
	).toContain(question);
});

test("terminal: a multi-line textarea placeholder paints on one row", () => {
	const painted = rows(
		`<form><label>Copy<textarea name="copy" placeholder="A2 → one&#10;A5 → two&#10;A8 → three"></textarea></label></form>`,
		80,
	);
	expect(painted.some(row => row.includes("\n"))).toBe(false);
	expect(
		painted.map(row => stripEscapes(row)).filter(row => row.includes("A2 → one A5 → two A8 → three")),
	).toHaveLength(1);
});

test("wraps a long textarea line and keeps the caret row visible in a short terminal", () => {
	using f = formTerm(`<form><label>Notes <textarea name="notes" rows="4"></textarea></label></form>`, { rows: 12 });
	const { term } = f;
	const start = "Use the marked trail rather than the road.";
	term.type(start);
	expect(f.shows("Use the marked trail")).toBe(true);
	expect(f.shows("the road.▏")).toBe(true);
	expect(f.caret()?.before).toMatch(/│ .*the road\.$/);
	expect(f.text()).not.toContain("…");

	// Up steps to the wrapped row above, keeping the caret's column, instead of leaving the field.
	term.press("up");
	term.type("X");
	expect(f.shows("Use the mXarked")).toBe(true);
	term.press("end");
	const suffix = " Follow the signs by the river and continue past the bridge.".repeat(4) + " Meet at sunrise.";
	term.paste(suffix);
	expect(f.text()).toContain("at sunrise.▏");
	term.press("home");
	expect(f.text()).toContain("Use the mXarked trail");
	expect(f.text()).not.toContain("at sunrise.");
	term.press("enter");
	expect(f.onSubmit).toHaveBeenCalledWith({ data: { notes: start.replace("Use the m", "Use the mX") + suffix } });
});

test.each(["radio", "checkbox"])("wraps a long %s Other answer and keeps it editable at both ends", type => {
	using f = formTerm(
		`<form>${choice(type, "route", "road", "Road", true)}${choice(type, "route", "river", "River")}</form>`,
		{ dark: true },
	);
	const { term } = f;
	term.press("down");
	term.press("down");
	term.paste(`${ANSWER}界`);
	const screen = term.screen();
	const first = screen.find(row => row.includes("Other: Use the marked"))!;
	const last = screen.find(row => row.includes("sunrise界"))!;
	// The continuation starts under the answer's first character.
	expect(last.match(/^│ +/)![0].length).toBe(first.indexOf("Use"));
	expect(f.text()).not.toMatch(/[‹›]/);
	term.press("left");
	expect(highlighted(term.rows())).toContain("界");
	expect(f.caret(2)?.at).toBe("界");
	term.press("delete");
	term.type("!");
	term.press("home");
	expect(f.caret()).toEqual({ before: expect.stringMatching(/Other: $/), at: "U" });
	term.type("Please ");
	term.press("enter");
	const edited = `Please ${ANSWER}!`;
	expect(f.onSubmit).toHaveBeenCalledWith({ data: { route: type === "checkbox" ? ["road", edited] : edited } });
});

test("wraps a long ordinary input under its bar and keeps it editable at both ends", () => {
	using f = formTerm(`<form><label>Route <input name="route"></label></form>`);
	f.term.paste(ANSWER);
	const screen = f.term.screen();
	const first = screen.find(row => row.includes("│ Use the marked trail"))!;
	const next = screen.find(row => row.includes("│ river and meet at sunrise"))!;
	// The continuation sits under the answer, after its own bar.
	expect(next.indexOf("river")).toBe(first.indexOf("Use"));
	expect(f.text()).not.toMatch(/[‹›]/);
	expect(f.caret()).toEqual({ before: expect.stringMatching(/│ river and meet at sunrise$/), at: " " });
	f.term.type("!");
	f.term.press("home");
	expect(f.caret()).toEqual({ before: expect.stringMatching(/│ $/), at: "U" });
	f.term.type("Please ");
	f.term.press("enter");
	expect(f.onSubmit).toHaveBeenCalledWith({ data: { route: `Please ${ANSWER}!` } });
});

test("puts the hardware cursor on a CJK input's caret so an IME composes in the field", () => {
	using f = formTerm(`<form><label>Name <input name="name"></label></form>`);
	expect(f.caret()).toEqual({ before: expect.stringMatching(/│ $/), at: " " });
	f.term.type("日本語");
	f.term.press("home");
	f.term.press("right");
	expect(f.caret(2)).toEqual({ before: expect.stringMatching(/│ 日$/), at: "本" });
	// Another node (an overlay) takes the terminal's focus: its cursor, not the form's.
	f.term.focus(null);
	f.term.render();
	expect(f.term.cursor()).toBeNull();
	f.term.focus(f.term.surface.dock()[0]!);
	// The composer holds the keys: its cursor, not the form's.
	f.model.focused.set(false);
	f.term.render();
	expect(f.term.cursor()).toBeNull();
});

test.each([
	["an unwrapped", "abc"],
	["a wrapped", "this is not an email address but a rather long sentence"],
])("keeps %s input's label on top and its error in the card under a long intro", (_label, value) => {
	using f = formTerm(
		`<form>${paragraphs(9, i => `Intro ${i + 1}`)}<label>Mail <input type="email" name="mail" required></label><label>Name <input name="name"></label></form>`,
		{ rows: 14, columns: 42 },
	);
	f.term.paste(value);
	f.term.press("tab");
	f.term.press("tab");
	f.term.press("enter");
	f.term.press("shift+tab");
	f.term.press("shift+tab");
	const screen = f.term.screen();
	const label = screen.findIndex(row => row.includes("❯ Mail *"));
	expect(screen[label + 1]).toContain(`│ ${value.slice(0, 3)}`);
	expect(screen.slice(label + 2).some(row => row.includes(f.model.error(0)!))).toBe(true);
});

test("keeps the input row and the cursor in the card when the group's top fits only down to the label", () => {
	using f = formTerm(
		`<form>${paragraphs(5, i => `Intro ${i + 1}`)}<label>Mail <input name="mail"></label><label>Name <input name="name"></label></form>`,
		{ rows: 18 },
	);
	f.term.type("abc");
	expect(f.caret()).toEqual({ before: expect.stringMatching(/│ abc$/), at: " " });
});

test.each([
	["an input", `<input name="a">`],
	["a textarea", `<textarea name="a"></textarea>`],
])("puts the hardware cursor on a combining grapheme the caret sits inside in %s", (_label, control) => {
	using f = formTerm(`<form><label>A ${control}</label></form>`);
	f.term.paste("\u0301X");
	f.term.press("home");
	// The caret lands between `e` and its accent: the painted caret marks the whole `é`.
	f.term.paste("e");
	expect(f.caret()).toEqual({ before: expect.stringMatching(/│ $/), at: "é" });
});

test("puts a narrow Other answer under its label so CJK stays visible", () => {
	using f = formTerm(`<form>${choice("radio", "r", "a", "A", true)}${choice("radio", "r", "b", "B")}</form>`, {
		columns: 16,
	});
	f.term.press("down");
	f.term.press("down");
	f.term.paste("日本");
	expect(f.text()).toMatch(/│ +日本 +│/);
	expect(f.caret()).toEqual({ before: expect.stringMatching(/│ +日本$/), at: " " });
});

test("keeps a CJK answer visible in an input on the narrowest card", () => {
	using f = formTerm(`<form><label>A <input name="a"></label></form>`, { columns: 9 });
	f.term.paste("日本");
	expect(f.text()).toMatch(/│ 日 +│\n│ +│ 本 +│/);
	expect(f.caret()).toEqual({ before: expect.stringMatching(/│ 本$/), at: " " });
});

test("a paste scrolls a wrapped input back to its caret", () => {
	using f = formTerm(`<form><label>Route <input name="route"></label></form>`, { columns: 20, rows: 10 });
	f.term.paste(`${ANSWER} ${ANSWER}`);
	repeatUntil(
		() => f.term.press("up"),
		() => f.term.cursor() === null,
	);
	expect(f.term.cursor()).toBeNull();
	f.term.paste("Z");
	expect(f.caret()?.before).toMatch(/Z$/);
});

test("draws no caret of its own while the terminal's cursor marks it, following the setting live", () => {
	const terminalCursor = signal(true);
	using f = formTerm(
		`<form><label>A <input name="a"></label><label>B <textarea name="b"></textarea></label><label>C <input name="c" placeholder="your name"></label></form>`,
		{ dark: true, terminalCursor },
	);
	f.term.type("日本");
	f.term.press("left");
	expect(f.caret(2)).toEqual({ before: expect.stringMatching(/│ 日$/), at: "本" });
	expect(highlighted(f.term.rows())).toEqual([]);
	terminalCursor.set(false);
	f.term.render();
	expect(highlighted(f.term.rows())).toEqual(["本"]);
	terminalCursor.set(true);
	f.term.press("tab");
	expect(f.text()).not.toContain("▏");
	expect(f.caret()?.before).toMatch(/│ $/);
	// The cursor sits on a blank cell before an empty input's placeholder, not on its first letter.
	f.term.press("tab");
	expect(f.caret()).toEqual({ before: expect.stringMatching(/│ $/), at: " " });
	expect(f.text()).toContain("│  your name");
});

test("keeps the form's rows under a long skip notice when the scroll bar moves an Other answer under its label", () => {
	using f = formTerm(`<form>${choice("radio", "r", "a", "A", true)}${choice("radio", "r", "b", "B")}</form>`, {
		columns: 23,
		rows: 20,
		skipNotice: "Sending your message skips these questions and sends the draft as it stands now. ".repeat(4),
	});
	f.term.press("down");
	f.term.press("down");
	f.term.paste("aaaaaa bbbbbb cccccc dddddd eeeeee ffffff gggggg hhhhhh");
	expect(f.caret()?.before).toMatch(/hhhhhh$/);
});

test("keeps the card's height when moving onto a long Other answer that the scroll bar moves under its label", () => {
	using f = formTerm(`<form>${choice("radio", "r", "a", "A", true)}${choice("radio", "r", "b", "B")}</form>`, {
		columns: 23,
		rows: 20,
	});
	f.term.press("down");
	f.term.press("down");
	f.term.paste("aaaaaa bbbbbb cccccc dddddd eeeeee ffffff gggggg hhhhhh iiiiii");
	const height = f.term.rows().length;
	f.term.press("up");
	expect(f.term.rows().length).toBe(height);
	f.term.press("down");
	expect(f.term.rows().length).toBe(height);
});

test("puts the hardware cursor on an option note's caret", () => {
	using f = formTerm(`<form>${choice("radio", "r", "keep", "Keep", true)}</form>`, { rows: 24 });
	f.term.press("n");
	f.term.type("日本");
	f.term.press("left");
	expect(f.caret(2)).toEqual({ before: expect.stringMatching(/^│ +日$/), at: "本" });
});

test("keeps a full-width option note caret visible with the draft warning", () => {
	using f = formTerm(`<form>${choice("radio", "r", "keep", "Keep", true)}</form>`, {
		rows: 10,
		skipNotice: "Sending your message skips these questions",
	});
	f.term.press("n");
	f.term.type("x".repeat(33));
	expect(f.text()).toContain("questions");
	expect(f.text()).toContain("▏");
});

test("wraps a long option note and keeps its caret on screen", () => {
	using f = formTerm(
		`<form>${choice("radio", "r", "keep", "Keep", true)}${choice("radio", "r", "drop", "Drop")}</form>`,
		{
			rows: 24,
		},
	);
	const { term } = f;
	term.press("n");
	term.type(LONG_NOTE);
	expect(f.text()).toContain("Use the marked trail");
	expect(f.text()).toContain("at sunrise.▏");
	term.press("home");
	for (let i = 0; i < 10; i++) term.press("right");
	expect(f.text()).toContain("Use the marked trail");
	expect(f.text()).toContain("at sunrise.");
	expect(f.model.note()?.line.text).toBe(LONG_NOTE);
	term.press("end");
	term.resize(10, 24);
	expect(f.shows(".▏")).toBe(true);
});

test("shows the caret on a pasted carriage return or tab without changing the saved option note", () => {
	using f = formTerm(`<form>${choice("radio", "r", "keep", "Keep", true)}</form>`, { rows: 24, dark: true });
	const { term } = f;
	term.press("n");
	term.paste("a\rb\tc");
	for (let i = 0; i < 4; i++) term.press("left");
	expect(f.shows("a b c")).toBe(true);
	expect(highlighted(term.rows())).toEqual([" "]);
	term.press("enter");
	expect(f.model.notes()).toEqual([expect.objectContaining({ value: "keep", text: "a\rb\tc" })]);
});

test("places the masked password caret after one bullet for an emoji", () => {
	using f = formTerm(`<form><label>Code <input type="password" name="code"></label></form>`, {
		columns: 32,
		dark: true,
	});
	const { term } = f;
	term.paste("😀ab");
	term.press("home");
	term.press("right");
	const spans = styledSpans(term.rows().find(row => row.includes("•")) ?? "");
	const caret = spans.findIndex(span => span.s?.split(" ").includes("mark"));
	expect(spans[caret]?.t).toBe("•");
	expect(
		spans
			.slice(0, caret)
			.map(span => span.t)
			.join(""),
	).toMatch(/│ •$/);
	term.type("x");
	term.press("enter");
	expect(f.onSubmit).toHaveBeenCalledWith({ data: { code: "😀xab" } });
});

test("Up at the top of a question taller than the card scrolls up through its text before leaving it", () => {
	const context = (name: string) => paragraphs(12, i => `${name} context ${i + 1}`);
	using f = formTerm(
		`<form>
			<fieldset><legend>First question</legend>${context("first")}${choice("radio", "a", "alpha", "Alpha", true)}${choice("radio", "a", "beta", "Beta")}</fieldset>
			<fieldset><legend>Second question</legend>${context("second")}${choice("radio", "b", "gamma", "Gamma", true)}${choice("radio", "b", "delta", "Delta")}</fieldset>
		</form>`,
		{ columns: 60 },
	);
	const { term, model, shows } = f;
	expect(shows("Alpha")).toBe(true);
	expect(shows("First question")).toBe(false);
	// The first question's own text, then back down to its options: once the highlight shows, Down moves it.
	expect(
		repeatUntil(
			() => term.press("up"),
			() => shows("First question"),
		),
	).toBeGreaterThan(1);
	expect(model.active()).toBe(0);
	// Neither a key release nor Up past the top of the form scrolls back down.
	term.press("up", { kind: "release" });
	term.press("up");
	expect(shows("First question")).toBe(true);
	repeatUntil(
		() => term.press("down"),
		() => shows("Alpha"),
	);
	expect(model.row()).toBe(0);
	term.press("down");
	expect(model.row()).toBe(1);

	term.press("pageDown");
	expect(model.active()).toBe(1);
	expect(shows("Second question")).toBe(false);
	expect(
		repeatUntil(
			() => term.press("up"),
			() => shows("Second question"),
		),
	).toBeGreaterThan(1);
	expect(shows("Second question")).toBe(true);
	expect(model.active()).toBe(1);
	// With its text all shown, Up leaves for the question above.
	term.press("up");
	expect(model.active()).toBe(0);
});

test("Down reads text below a question's last option before leaving, and Up scrolls back to its highlight", () => {
	const after = paragraphs(12, i => `after context ${i + 1}${i === 11 ? " AFTER-END" : ""}`);
	using f = formTerm(`<form>${question(1)}${question(2, after)}${question(3)}</form>`, { columns: 60 });
	const { term, model, shows } = f;
	/** Question 2's last row: its "Other" row, under both options. */
	const last = model.rows(1).at(-1)!;
	// Neither the field nor its last row has painted yet: Down must not skip its text.
	f.burst("pageDown", "down", "down", "down");
	expect([model.active(), model.row()]).toEqual([1, last]);
	expect(model.scroll()).toBeLessThan(0);
	repeatUntil(
		() => {
			term.press("down");
			expect([model.active(), model.row()]).toEqual([1, last]);
		},
		() => shows("AFTER-END"),
	);
	expect(shows("AFTER-END")).toBe(true);
	expect(shows("Other:")).toBe(false);
	const scroll = model.scroll();
	term.press("up", { kind: "release" });
	expect(model.scroll()).toBe(scroll);
	term.press("up");
	expect(model.scroll()).toBe(scroll + 1);
	expect(model.row()).toBe(last);
	repeatUntil(
		() => term.press("up"),
		() => shows("Other:"),
	);
	expect(shows("Other:")).toBe(true);
	expect([model.active(), model.row()]).toEqual([1, last]);
	term.press("up");
	expect(model.row()).toBe(1);
	expect(model.scroll()).toBe(0);
	repeatUntil(
		() => term.press("down"),
		() => model.active() !== 1,
	);
	expect(model.active()).toBe(2);
	expect(shows("Q3 first")).toBe(true);
	term.press("up");
	expect([model.active(), model.row()]).toEqual([1, last]);
	expect(shows("Other:")).toBe(true);
});

test("PageDown and PageUp page through a question taller than the card before opening the next or previous one", () => {
	using f = formTerm(
		`<form>
			<fieldset><legend>First question</legend>${marked(1, 12)}${choice("radio", "a", "alpha", "Alpha", true)}${choice("radio", "a", "beta", "Beta")}${marked(13, 30)}<p>FIRST-END</p></fieldset>
			<fieldset><legend>Second question</legend>${choice("radio", "b", "gamma", "Gamma", true)}${choice("radio", "b", "delta", "Delta")}</fieldset>
		</form>`,
		{ columns: 60 },
	);
	const { term, model, shows, marks } = f;
	expect(shows("Alpha")).toBe(true);
	expect(shows("FIRST-END")).toBe(false);
	term.press("pageDown");
	expect([model.active(), model.row()]).toEqual([0, 0]);
	expect(shows("Alpha")).toBe(false);
	const page = marks();
	const last = page.at(-1)!;
	term.press("pageDown");
	expect(marks()).toEqual(Array.from({ length: page.length }, (_, i) => last + i));
	repeatUntil(
		() => term.press("pageDown"),
		() => shows("FIRST-END"),
		10,
	);
	expect(shows("FIRST-END")).toBe(true);
	expect(model.active()).toBe(0);
	term.press("pageDown");
	expect(model.active()).toBe(1);
	expect(shows("Gamma")).toBe(true);

	term.press("pageUp");
	expect([model.active(), model.row()]).toEqual([0, 0]);
	expect(shows("First question")).toBe(false);
	const pages = repeatUntil(
		() => term.press("pageUp"),
		() => shows("First question"),
		12,
	);
	expect(shows("First question")).toBe(true);
	expect(pages).toBeGreaterThan(0);
	expect(pages).toBeLessThan(12);
	expect([model.active(), model.row()]).toEqual([0, 0]);
	term.press("pageUp");
	expect(shows("First question")).toBe(true);
	expect([model.active(), model.row()]).toEqual([0, 0]);
});

test("PageDown and PageUp page through every field of a question with several fields before leaving it", () => {
	using f = formTerm(
		`<form>
			<fieldset><legend>First question</legend>${choice("radio", "a", "alpha", "Alpha", true)}${choice("radio", "a", "beta", "Beta")}</fieldset>
			<fieldset><legend>Second question</legend><p>SECOND-START</p>${marked(1, 12)}${choice("radio", "b", "gamma", "Gamma", true)}${choice("radio", "b", "delta", "Delta")}<label>Reason <input type="text" name="why"></label>${marked(13, 20)}<p>SECOND-END</p></fieldset>
		</form>`,
		{ columns: 60 },
	);
	const { term, model, shows } = f;
	term.press("pageDown");
	expect(model.active()).toBe(1);
	expect(shows("Reason")).toBe(true);
	repeatUntil(
		() => term.press("pageDown"),
		() => shows("SECOND-END") || model.active() !== 1,
		10,
	);
	expect(shows("SECOND-END")).toBe(true);
	expect(model.active()).toBe(1);
	term.press("pageDown");
	expect(model.active()).toBe("submit");

	term.press("pageUp");
	repeatUntil(
		() => term.press("down"),
		() => model.active() === 2,
		6,
	);
	expect(model.active()).toBe(2);
	expect(shows("SECOND-START")).toBe(false);
	repeatUntil(
		() => term.press("pageUp"),
		() => shows("SECOND-START") || model.active() !== 2,
		10,
	);
	expect(shows("SECOND-START")).toBe(true);
	expect(model.active()).toBe(2);
	term.press("pageUp");
	expect(model.active()).toBe(0);
});

test("PageUp after a resize pages from the rows on screen", () => {
	using f = formTerm(
		`<form><fieldset><legend>Only question</legend>${choice("radio", "a", "alpha", "Alpha", true)}${choice("radio", "a", "beta", "Beta")}${marked(1, 40, ` ${"wrapping words ".repeat(5)}`)}</fieldset></form>`,
		{ columns: 40 },
	);
	const { term, marks } = f;
	repeatUntil(
		() => term.press("pageDown"),
		() => marks().includes(40),
		60,
	);
	expect(marks()).toContain(40);
	term.resize(120, 16);
	const top = Math.min(...marks());
	term.press("pageUp");
	expect(Math.min(...marks())).toBeLessThan(top);
});

test("the mouse wheel over the card scrolls a question taller than the card both ways without moving the highlight", () => {
	using f = formTerm(
		`<form><fieldset><legend>First question</legend><p>FIRST-START</p>${marked(1, 20)}${choice("radio", "a", "alpha", "Alpha", true)}${choice("radio", "a", "beta", "Beta")}</fieldset></form>`,
		{ columns: 60 },
	);
	const { model, shows, wheel } = f;
	expect(shows("Alpha")).toBe(true);
	repeatUntil(
		() => wheel("wheel-up"),
		() => shows("FIRST-START"),
		12,
	);
	expect(shows("FIRST-START")).toBe(true);
	expect(shows("Alpha")).toBe(false);
	expect([model.active(), model.row()]).toEqual([0, 0]);
	repeatUntil(
		() => wheel("wheel-down"),
		() => shows("Alpha"),
		12,
	);
	expect(shows("Alpha")).toBe(true);
	expect([model.active(), model.row()]).toEqual([0, 0]);
});

test("arrow keys read a tall gap between fields in the same question before moving focus", () => {
	const gap = paragraphs(12, i => `${i === 0 ? "GAP-START " : ""}gap context ${i + 1}${i === 11 ? " GAP-END" : ""}`);
	using f = formTerm(
		`<form><fieldset><legend>Question</legend>${choice("radio", "answer", "a", "Alpha", true)}${choice("radio", "answer", "b", "Beta")}${gap}<label>Additional note <input name="note"></label></fieldset></form>`,
		{ columns: 60 },
	);
	const { term, model, shows } = f;
	const last = model.rows(0).at(-1)!;
	repeatUntil(
		() => term.press("down"),
		() => model.row() === last,
		3,
	);
	expect(model.row()).toBe(last);
	expect(shows("Other:")).toBe(true);
	repeatUntil(
		() => {
			term.press("down");
			expect([model.active(), model.row()]).toEqual([0, last]);
		},
		() => shows("GAP-END"),
	);
	expect(shows("GAP-END")).toBe(true);
	repeatUntil(
		() => term.press("down"),
		() => model.active() !== 0,
	);
	expect(model.active()).toBe(1);
	expect(shows("Additional note")).toBe(true);
	expect(shows("GAP-START")).toBe(false);
	repeatUntil(
		() => {
			term.press("up");
			expect(model.active()).toBe(1);
		},
		() => shows("GAP-START"),
	);
	expect(shows("GAP-START")).toBe(true);
	repeatUntil(
		() => term.press("up"),
		() => model.active() !== 1,
	);
	expect([model.active(), model.row()]).toEqual([0, last]);
	expect(shows("Other:")).toBe(true);
});

test.each([12, 13])("a wrapped skip warning leaves a form row above %s dock rows", widgets => {
	using f = formTerm(
		`<form><fieldset><legend>Confirm</legend>${choice("radio", "answer", "yes", "Approve", true)}</fieldset></form>`,
		{ columns: 40, widgets, skipNotice: `SKIP-NOTICE ${"sending the draft skips this form ".repeat(12)}` },
	);
	expect(f.shows("Approve")).toBe(true);
	expect(f.shows("SKIP-NOTICE")).toBe(widgets === 12);
});

test.each([
	["k", "j"],
	["-", "+"],
])("Vim %s scrolls back to a text box hidden above the card after %s reads its trailing text", (up, down) => {
	const context = paragraphs(12, i => `context ${i + 1}${i === 11 ? " VIM-AFTER-END" : ""}`);
	using f = formTerm(
		`<form>
			<fieldset><legend>First question</legend><label>First <input name="a"></label>${context}</fieldset>
			<fieldset><legend>Second question</legend><label>Second <input name="b"></label></fieldset>
		</form>`,
		{ columns: 60, vim: true },
	);
	const { term, model, shows } = f;
	repeatUntil(
		() => term.type(down),
		() => shows("VIM-AFTER-END"),
	);
	expect(shows("VIM-AFTER-END")).toBe(true);
	expect(shows("First")).toBe(false);
	expect(model.active()).toBe(0);
	const scroll = model.scroll();
	term.type(up);
	expect(model.scroll()).toBe(scroll + 1);
	expect(model.active()).toBe(0);
	repeatUntil(
		() => term.type(up),
		() => shows("First"),
	);
	expect(shows("First")).toBe(true);
	repeatUntil(
		() => term.type(down),
		() => model.active() !== 0,
	);
	expect(model.active()).toBe(1);
});

test.each([
	["k", "j"],
	["-", "+"],
])("Vim %s scrolls a tall question's text and %s scrolls back before leaving its text box", (up, down) => {
	const context = paragraphs(12, i => `${i === 0 ? "TOP " : ""}context ${i + 1}`);
	using f = formTerm(
		`<form>${context}<label>First <input name="a"></label><label>Second <input name="b"></label></form>`,
		{
			columns: 60,
			vim: true,
		},
	);
	const { term, model, shows } = f;
	repeatUntil(
		() => term.type(up),
		() => shows("TOP"),
	);
	expect(shows("TOP")).toBe(true);
	// Back down: the first box keeps the keys, scrolling, until it is on screen again.
	let shownBeforeLeaving = false;
	const presses = repeatUntil(
		() => {
			shownBeforeLeaving = shows("First");
			term.type(down);
		},
		() => model.active() !== 0,
	);
	expect(model.active()).toBe(1);
	expect(presses).toBeGreaterThan(1);
	expect(shownBeforeLeaving).toBe(true);
});

test("keys that arrive before the next frame scroll and move the ask form as if each were drawn", () => {
	const context = paragraphs(12, i => `second context ${i + 1}`);
	using f = formTerm(
		`<form>
			<fieldset><legend>First question</legend>${choice("radio", "a", "alpha", "Alpha", true)}</fieldset>
			<fieldset><legend>Second question</legend>${context}${choice("radio", "b", "gamma", "Gamma", true)}${choice("radio", "b", "delta", "Delta")}</fieldset>
		</form>`,
		{ columns: 60 },
	);
	const { term, model, shows } = f;
	// The short first question was drawn last; Up right after PageDown scrolls the tall second one instead of leaving it.
	f.burst("pageDown", "up");
	expect(model.active()).toBe(1);
	// Scroll until the highlighted option just leaves the card: one Down brings it back, the next moves it.
	repeatUntil(
		() => term.press("up"),
		() => !shows("Gamma"),
	);
	expect(shows("Gamma")).toBe(false);
	f.burst("down", "down");
	expect([model.active(), model.row()]).toEqual([1, 1]);
});

test("a long question above other dock rows scrolls to its title on the screen, not above it", () => {
	using f = formTerm(
		`<form><fieldset><legend>Confirm the release</legend>${paragraphs(20, i => `context ${i + 1}`)}${choice("radio", "a", "approve", "Approve", true)}${choice("radio", "a", "reject", "Reject")}</fieldset></form>`,
		{ columns: 60, rows: 24, widgets: 10 },
	);
	const { term, shows } = f;
	repeatUntil(
		() => term.press("up"),
		() => shows("Confirm the release"),
	);
	expect(shows("Confirm the release")).toBe(true);
	expect(shows("widget 10")).toBe(true);
	repeatUntil(
		() => term.press("down"),
		() => shows("Approve"),
	);
	expect(f.model.row()).toBe(0);
});

test.each([
	{ count: 3, rows: 40, fits: true },
	{ count: 12, rows: 16, fits: false },
])(
	"context between two questions is readable from its top after Down opens the next ($count paragraphs, $rows rows)",
	({ count, rows, fits }) => {
		const context = paragraphs(count, i => `${i === 0 ? "MID-TOP " : ""}middle ${i + 1}`);
		using f = formTerm(`<form>${question(1)}${question(2)}${context}${question(3)}</form>`, { columns: 60, rows });
		const { term, model, shows } = f;
		// Down from the second question's last row onto the third's first option.
		repeatUntil(
			() => term.press("down"),
			() => model.active() === 2,
			20,
		);
		expect(model.active()).toBe(2);
		expect(shows("Q3 first")).toBe(true);
		// Context that fits shows from its top at once; taller context scrolls there with Up, the question still open.
		const ups = repeatUntil(
			() => term.press("up"),
			() => shows("MID-TOP"),
		);
		expect(shows("MID-TOP")).toBe(true);
		expect(ups === 0).toBe(fits);
		expect(model.active()).toBe(2);
		repeatUntil(
			() => term.press("down"),
			() => shows("Q3 first"),
		);
		expect(model.row()).toBe(0);
	},
);

test("Escape discards dropdown note edits and saving a blank removes the note without picking the option", () => {
	using f = formTerm(`<form>${REGION}</form>`, { rows: 24 });
	const { term, model } = f;
	term.press("space");
	term.press("down");
	term.press("alt+n");
	term.type("x");
	term.press("enter");
	term.press("alt+n");
	term.type("y");
	term.press("escape");
	expect(model.notes()).toEqual([expect.objectContaining({ text: "x" })]);
	term.press("alt+n");
	term.press("backspace");
	term.press("enter");
	expect(model.notes()).toEqual([]);
	expect(model.answer(0).checked.has(1)).toBe(false);
});

test("wraps a long note on a dropdown option too", () => {
	using f = formTerm(`<form>${REGION}</form>`, { rows: 24 });
	const { term } = f;
	term.press("space");
	term.press("down");
	expect(f.text()).toContain("EU");
	term.press("alt+n");
	expect(f.text()).toContain("Note for EU");
	term.type(LONG_NOTE);
	expect(f.text()).toContain("Use the marked trail");
	expect(f.text()).toContain("at sunrise.▏");
	term.paste(" Follow the river past the old bridge.".repeat(24) + " Bring the map.");
	expect(f.text()).toContain("the map.▏");
	term.press("home");
	expect(f.text()).toContain("Use the marked trail");
});

test("shows which parts of an oversized dropdown note are offscreen and saves the full note", () => {
	using f = formTerm(`<form>${REGION.replace(`value="us"`, `value="us" selected`)}</form>`, {
		columns: 120,
		rows: 40,
		dark: true,
	});
	const { term } = f;
	const titleRow = () => term.screen().find(row => row.startsWith("╭"));
	const family = "👨‍👩‍👧‍👦";
	const draft = `BEGIN ${"x".repeat(5000)} MIDDLE ${"y".repeat(5000)} TAIL ${family}!`;
	term.press("space");
	term.press("alt+n");
	term.paste(draft);
	term.press("end");
	expect(f.shows(`TAIL ${family}!▏`)).toBe(true);
	expect(titleRow()).toContain("‹ Ask");
	term.press("home");
	expect(f.shows("BEGIN")).toBe(true);
	expect(titleRow()).toContain("› Ask");
	term.press("ctrl+right");
	term.press("ctrl+right");
	expect(f.shows("MIDDLE")).toBe(true);
	expect(titleRow()).toContain("‹› Ask");
	term.press("end");
	term.press("left");
	term.press("left");
	expect(highlighted(term.rows())).toEqual([family]);
	term.press("enter");
	expect(f.model.notes()).toEqual([expect.objectContaining({ value: "us", text: draft })]);
	expect(titleRow()).toStartWith("╭─ Ask");
});

/** Corpus steps that drive the model as the native UI would: `[step, act, key]` actions and `[step, item]` selects. */
const NATIVE_ACTIONS: [string, string, string?][] = [
	["native open field 0", "open:0"],
	["native open field 1", "open:1"],
	["native open field 2", "open:2"],
	["native pick field 0 option 1", "pick:0:1"],
	["native pick field 1 option 1", "pick:1:1"],
	["native submit", "submit", "actions/submit"],
	["native note", "note", "f0/o0"],
	["native save-note", "save-note", "f0/note0/input"],
	["native cancel", "cancel"],
];
const NATIVE_SELECTS: [string, string][] = [
	["native select body/g0/f0 item o1", "o1"],
	["native select other", "other"],
];

corpusSuite({
	dir: "forms/html-form",
	mount(_caseName, corpusCase, env): Mounted {
		const inputs = corpusCase.inputs as FormInputs;
		const events: string[] = [];
		const form = parseHtmlForm(inputs.html);
		const model = new HtmlFormModel(
			form,
			{
				onSubmit: result =>
					void events.push(`submit ${JSON.stringify({ data: result.data, notes: result.notes ?? [] })}`),
				onCancel: () => void events.push("cancel"),
				onTimeout: result =>
					void events.push(`timeout ${JSON.stringify({ data: result.data, notes: result.notes ?? [] })}`),
				releaseKeys: () => void events.push("releaseKeys"),
				claimKeys: () => void events.push("claimKeys"),
			},
			{ focused: inputs.focused },
		);
		// The capture's terminal cell (pi-tui's default when the terminal does not report one).
		const media = formMedia(form, inputs.cwd, { cell: { w: 9, h: 18 } });
		const skipNotice = signal<string | undefined>(undefined);
		const now = signal(CORPUS_NOW);
		const idle = (ms: number) => async () => {
			env.setNow(CORPUS_NOW + ms);
			now.set(CORPUS_NOW + ms);
			await settle();
		};
		const steps: Record<string, (driver: Driver) => void | Promise<void>> = {
			unfocused: () => model.focused.set(false),
			focused: () => model.focused.set(true),
			"media settled": async () => {
				await figureWorkSettled();
				await settle();
			},
			"skip notice shown": () => skipNotice.set("sending the draft\nskips this form"),
			"skip notice cleared": () => skipNotice.set(undefined),
			"55.5s idle (countdown tick)": idle(55_500),
			"61s idle (timeout fires)": idle(61_000),
		};
		for (const [step, act, key = "x"] of NATIVE_ACTIONS) steps[step] = () => model.action(act, key);
		for (const [step, item] of NATIVE_SELECTS) steps[step] = () => model.select(0, item, false);
		return {
			view: () => (
				<HtmlFormDialog
					model={model}
					title={inputs.title ?? undefined}
					terminalRows={() => inputs.terminalRows}
					media={media}
					skipNotice={skipNotice}
					now={now}
					timeout={inputs.timeoutMs ?? undefined}
				/>
			),
			steps,
			events: () => events.splice(0),
		};
	},
});

import { expect, test } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { chipColor } from "../../../src/atoms/format";
import { parseHtmlForm } from "../../../src/tools/html-form/parse";
import { HtmlFormDialog, HtmlFormModel } from "../../../src/ui/forms/html-form";

const image = { type: "image", mimeType: "image/png", data: "AAAA" } as const;
const theme = loadThemeSync("dark");
const color = fgSgr(chipColor("image", 1), theme.depth);

function form(control: string) {
	const model = new HtmlFormModel(parseHtmlForm(`<form>${control}<label>Next <input name="next"></label></form>`), {
		onSubmit() {},
		onCancel() {},
		onPasteImage() {},
	});
	const term = createTestTerminal(
		() => ({ dock: HtmlFormDialog({ model, terminalRows: () => 28, terminalCursor: () => true }) }),
		{ columns: 60, rows: 28, theme },
	);
	term.focus(term.surface.dock()[0]!);
	return { model, term, [Symbol.dispose]: () => term.dispose() };
}

/** The plain text before, and the text inside, the first image-coloured run. */
function chipRun(rows: readonly string[]) {
	const row = rows.find(row => row.includes(color));
	if (!row) throw new Error("missing image chip");
	const at = row.indexOf(color);
	const end = row.indexOf("\x1b[39m", at + color.length);
	return { before: stripEscapes(row.slice(0, at)), label: stripEscapes(row.slice(at + color.length, end)) };
}

test.each(["<input name='a'>", "<textarea name='a'></textarea>"])(
	"%s colours the attached image, not its typed lookalike, in the editor and fold",
	control => {
		using f = form(`<label>Answer ${control}</label>`);
		f.model.attachImage(image);
		const label = f.model.answer(0).document!.atoms[0]!.label;
		f.term.press("home");
		const literal = `文 ${label} / `;
		f.term.paste(literal);
		f.term.press("right");
		const run = chipRun(f.term.rows());
		expect(run.before.endsWith(literal)).toBe(true);
		expect(run.label).toBe(label);
		expect(f.term.cursor()?.col).toBe(visibleWidth(run.before + label));
		f.term.press("left");
		expect(f.term.cursor()?.col).toBe(visibleWidth(run.before));
		f.model.open(1);
		f.term.render();
		expect(chipRun(f.term.rows())).toEqual({ before: expect.stringContaining(literal), label });
	},
);

test("Other keeps its chip on the highlighted row, unhighlighted row and folded choice pill", () => {
	using f = form(
		'<label><input type="radio" name="q" value="r">Regular</label><label><input type="radio" name="q" value="l">Large</label>',
	);
	f.term.press("down");
	f.term.press("down");
	f.model.attachImage(image);
	const label = f.model.answer(0).document!.atoms[0]!.label;
	f.term.render();
	expect(chipRun(f.term.rows())).toEqual({ before: expect.stringContaining("Other: "), label });
	f.term.press("up");
	expect(chipRun(f.term.rows())).toEqual({ before: expect.stringContaining("Other: "), label });
	f.model.open(1);
	f.term.render();
	expect(chipRun(f.term.rows())).toEqual({ before: expect.stringContaining("✓ Other: "), label });
});

test.each([
	'<label><input type="radio" name="q" value="r" checked>Regular</label>',
	'<select name="q"><option value="r" selected>Regular</option></select>',
])("a paged option note in %s paints the chip at its document offset and in the saved fold", control => {
	using f = form(control);
	f.model.startNote();
	f.model.paste(`${" ".repeat(2500)}see `);
	f.model.attachImage(image);
	const label = f.model.note()!.document!.atoms[0]!.label;
	f.term.render();
	expect(chipRun(f.term.rows())).toEqual({ before: expect.stringContaining("see "), label });
	f.model.saveNote();
	f.model.open(1);
	f.term.render();
	expect(chipRun(f.term.rows())).toEqual({ before: expect.stringContaining("✎ see "), label });
});

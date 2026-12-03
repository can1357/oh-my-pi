/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import type {
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResult,
} from "../../../../src/modes/view-model/overlays/ask-dialog";
import { parseHtmlForm } from "../../../../src/tools/html-form/parse";
import { HtmlFormDialog, HtmlFormModel, SwipeDeckDialog, SwipeDeckModel } from "../../../../src/ui/forms/html-form";
import { AskDialog, AskDialogModel, type AskDialogOptions } from "../../../../src/ui/overlays/panels/ask-dialog";
import "../../../../src/ui/styles/panels/ask-dialog";
import { type Driver, panelSuite } from "./harness";

const LONG_Q = `Which **approach** should we take for the \`migration\`? ${"This question is long and keeps going. ".repeat(12)}`;
const questions = (): ExtensionAskDialogQuestion[] => [
	{
		id: "q1",
		header: "Plan\tstep",
		question: LONG_Q,
		recommended: 1,
		options: [
			{ label: "Rewrite `everything`", description: `Start over. ${"Long description words ".repeat(20)}` },
			{
				label: "Patch",
				description: "Minimal patch",
				preview: "```ts\nconst x = 1;\nfunction f() {\n\treturn x;\n}\n```\nAnd **markdown** after.",
			},
			{ label: "Patch (Recommended)" },
			{ label: "Other (type your own)" },
		],
	},
	{
		id: "q2",
		question: "Pick many 🚀 日本語?",
		multi: true,
		options: [{ label: "A" }, { label: "B" }, { label: "C\rD" }, { label: "E" }, { label: "F" }],
	},
	{ id: "q3", question: "Last one?", options: [{ label: "Yes" }, { label: "No" }] },
];
const CASES: Record<string, () => ExtensionAskDialogQuestion[]> = {
	navigate: questions,
	single: () => [
		{ id: "s", question: "Proceed?", options: [{ label: "Yes", description: "Go `now`" }, { label: "No" }] },
	],
	empty: () => [],
	malformed: () => [{ id: 3, question: null, options: [null, { label: 5, description: 1 }] }] as never,
	timeout: questions,
	"image-draft": questions,
	esc: questions,
};

const settle = () => Bun.sleep(1);

panelSuite({
	dir: "overlays/ask-dialog",
	mount(caseName) {
		const skip = signal<string | undefined>(undefined);
		const options: AskDialogOptions = {
			skipNotice: skip,
			terminalRows: () => 30,
			...(caseName === "timeout" ? { timeout: 60_000 } : {}),
		};
		const model = new AskDialogModel(
			CASES[caseName]!(),
			{
				onSubmit() {},
				onCancel() {},
				onPrompt: async prompt => (prompt.title.startsWith("Note") ? "a note\twith tab" : "custom 🚀 answer"),
				...(caseName === "image-draft" ? { onImagePrompt: async () => ({ draft: { text: "kept draft" } }) } : {}),
			},
			options,
		);
		const emit = (event: Parameters<Driver["emit"]>[0]) => async () => {
			model[event.type === "action" ? "action" : "rowEvent"](
				...((event.type === "action"
					? [event.act, event.key]
					: [event.type, event.key, (event as { item: string }).item]) as [never, never, never]),
			);
			await settle();
		};
		const key = (raw: string) => async (d: Driver) => {
			d.press(raw);
			await settle();
		};
		return {
			view: () => <AskDialog model={model} />,
			steps: {
				expand: () => void model.key("ctrl+o", undefined),
				keyHints: () => {},
				"skip on": () => skip.set("Sending your draft skips this ask"),
				"skip off": () => skip.set(undefined),
				note: key("n"),
				other: async d => {
					const downs = caseName === "image-draft" ? 4 : 2;
					for (let i = 0; i < downs; i++) d.press("\x1b[B");
					await key("\n")(d);
				},
				again: key("\n"),
				"native open q2": emit({ type: "action", key: "q1", act: "open:1", mods: [] }),
				"native pick q3": emit({ type: "action", key: "q2/summary", act: "pick:2:1", mods: [] }),
				"native select row": emit({ type: "select", key: "q1", item: "option:2" }),
				"native activate row": emit({ type: "activate", key: "q1", item: "option:0" }),
				"native note menu": emit({ type: "action", key: "q1/option:3", act: "note", mods: [] }),
				"native note bar": emit({ type: "action", key: "actions/note", act: "note", mods: [] }),
				"native stale list": emit({ type: "select", key: "q0", item: "option:0" }),
				"native submit": emit({ type: "action", key: "actions/submit", act: "submit", mods: [] }),
				cancel: emit({ type: "action", key: "actions/cancel", act: "cancel", mods: [] }),
			},
		};
	},
});

test("Submit sends with an earlier multi-select left empty instead of reopening it", () => {
	const sent: ExtensionAskDialogResult[] = [];
	const model = new AskDialogModel(
		[
			{ id: "m", question: "Which?", multi: true, options: [{ label: "A" }, { label: "B" }] },
			{ id: "y", question: "Go?", options: [{ label: "Yes" }, { label: "No" }] },
		],
		{ onSubmit: result => void sent.push(result), onCancel() {}, onPrompt: async () => undefined },
		{ terminalRows: () => 30 },
	);
	// Enter on the multi-select moves on without checking; Enter on the last question picks Yes.
	model.key("enter", undefined);
	model.key("enter", undefined);
	const results = sent[0]?.kind === "submit" ? sent[0].results : [];
	expect(results.map(result => result.selectedOptions)).toEqual([[], ["Yes"]]);
});

test.each([
	["stays the transcript's when the open question shows in full (#7837)", CASES.single!(), false],
	["expands and collapses a cut question", questions(), true],
])("Ctrl+O %s", (_label, asked, cut) => {
	const model = new AskDialogModel(
		asked,
		{ onSubmit() {}, onCancel() {}, onPrompt: async () => undefined },
		{ terminalRows: () => 30 },
	);
	const term = createTestTerminal(() => ({ main: [<AskDialog model={model} />] }), { columns: 80, rows: 30 });
	for (const expanded of [true, false]) {
		term.render();
		expect(model.key("ctrl+o", undefined)).toBe(cut);
		expect(model.expanded).toBe(cut && expanded);
		if (!cut) break;
	}
	term.dispose();
});

const HTML_FORM = `<form><p>Which approach?</p><fieldset><legend>Approach</legend><label><input type="radio" name="approach" value="a" checked> Rewrite</label><label><input type="radio" name="approach" value="b"> Patch</label></fieldset><button type="submit">Send</button></form>`;
const SWIPE_DECK = `<form>
  <p>Which findings should I fix?</p>
  <booldeck yes="Fix" no="Ignore">
    <card name="n_plus_one"><p>N+1 queries in /orders</p></card>
    <card name="stale_badge"><p>Badge count lags after logout</p></card>
  </booldeck>
</form>`;

test("an HTML-form ask in a two-row dock keeps the composer on the last row", () => {
	const model = new HtmlFormModel(parseHtmlForm(HTML_FORM), { onSubmit() {}, onCancel() {} });
	const term = createTestTerminal(
		() => ({
			dock: [
				<HtmlFormDialog key="ask" model={model} terminalRows={() => 2} />,
				<text key="composer" spans={[{ t: ">" }]} />,
			],
		}),
		{ columns: 60, rows: 2 },
	);
	try {
		expect(term.screen().length).toBeLessThanOrEqual(2);
		expect(term.screen().at(-2)).toContain("Ask");
		expect(term.screen().at(-1)).toBe(">");
	} finally {
		term.dispose();
	}
});

test("a swipe-deck ask in a two-row dock keeps the composer on the last row", () => {
	const model = new SwipeDeckModel(parseHtmlForm(SWIPE_DECK), { onSubmit() {}, onCancel() {} });
	const term = createTestTerminal(
		() => ({
			dock: [
				<SwipeDeckDialog key="ask" model={model} terminalRows={() => 2} />,
				<text key="composer" spans={[{ t: ">" }]} />,
			],
		}),
		{ columns: 60, rows: 2 },
	);
	try {
		expect(term.screen().length).toBeLessThanOrEqual(2);
		expect(term.screen().at(-2)).toContain("Ask");
		expect(term.screen().at(-1)).toBe(">");
	} finally {
		term.dispose();
	}
});

test("a dialog above other dock rows keeps its title on the screen", () => {
	const model = new AskDialogModel(
		questions(),
		{ onSubmit() {}, onCancel() {}, onPrompt: async () => undefined },
		{ terminalRows: () => 24 },
	);
	const widgets = Array.from({ length: 10 }, (_, i) => <text key={`w${i}`} spans={[{ t: `widget ${i + 1}` }]} />);
	// Mounted as the app's ask slot mounts it: the dialog itself is a dock node, beside other dock rows.
	const term = createTestTerminal(
		() => ({ dock: [<AskDialog key="ask" model={model} />, <col key="widgets">{widgets}</col>] }),
		{ columns: 60, rows: 24 },
	);
	try {
		// What a 24-row terminal shows: the frame's last 24 rows (a taller frame scrolls its top away).
		const visible = term.screen().slice(-24);
		expect(visible.some(row => row.includes("Ask · 0 of 3 answered"))).toBe(true);
		expect(visible.some(row => row.includes("widget 10"))).toBe(true);
	} finally {
		term.dispose();
	}
});

test.each([1, 2])("an ask in a dock of %i rows leaves the composer under it on the screen", rows => {
	const model = new AskDialogModel(
		questions(),
		{ onSubmit() {}, onCancel() {}, onPrompt: async () => undefined },
		{ terminalRows: () => rows },
	);
	// The composer is the dock's one row below the ask; the ask gets the rows the rest of the dock leaves it.
	const term = createTestTerminal(
		() => ({ dock: [<AskDialog key="ask" model={model} />, <text key="composer" spans={[{ t: ">" }]} />] }),
		{ columns: 60, rows },
	);
	try {
		expect(term.screen().length).toBeLessThanOrEqual(rows);
		expect(term.screen().at(-1)).toBe(">");
	} finally {
		term.dispose();
	}
});

test("an ask in a dock of 2 rows shows its title above the composer when one row is free", () => {
	const model = new AskDialogModel(
		questions(),
		{ onSubmit() {}, onCancel() {}, onPrompt: async () => undefined },
		{ terminalRows: () => 2 },
	);
	const term = createTestTerminal(
		() => ({ dock: [<AskDialog key="ask" model={model} />, <text key="composer" spans={[{ t: ">" }]} />] }),
		{ columns: 60, rows: 2 },
	);
	try {
		expect(term.screen().length).toBeLessThanOrEqual(2);
		expect(term.screen().at(-2)).toContain("Ask");
		expect(term.screen().at(-1)).toBe(">");
	} finally {
		term.dispose();
	}
});

test("an ask in a dock of 3 rows shows its title above the composer", () => {
	const model = new AskDialogModel(
		questions(),
		{ onSubmit() {}, onCancel() {}, onPrompt: async () => undefined },
		{ terminalRows: () => 3 },
	);
	const term = createTestTerminal(
		() => ({ dock: [<AskDialog key="ask" model={model} />, <text key="composer" spans={[{ t: ">" }]} />] }),
		{ columns: 60, rows: 3 },
	);
	try {
		expect(term.screen().length).toBeLessThanOrEqual(3);
		expect(term.screen().at(-2)).toContain("Ask");
		expect(term.screen().at(-1)).toBe(">");
	} finally {
		term.dispose();
	}
});

test("a two-row dock already full of a widget and a composer shows no ask title", () => {
	const model = new AskDialogModel(
		questions(),
		{ onSubmit() {}, onCancel() {}, onPrompt: async () => undefined },
		{ terminalRows: () => 2 },
	);
	const term = createTestTerminal(
		() => ({
			dock: [
				<AskDialog key="ask" model={model} />,
				<text key="widget" spans={[{ t: "widget" }]} />,
				<text key="composer" spans={[{ t: ">" }]} />,
			],
		}),
		{ columns: 60, rows: 2 },
	);
	try {
		expect(term.screen().length).toBeLessThanOrEqual(2);
		expect(term.screen().some(row => row.includes("Ask"))).toBe(false);
		expect(term.screen().at(-1)).toBe(">");
	} finally {
		term.dispose();
	}
});

/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The swipe deck: a `<booldeck>` form answered card by card from keys, Tern's buttons and pointer throws, and
 * drawn in the terminal.
 */
import { describe, expect, it, vi } from "bun:test";
import { createRoot, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { HtmlFormResult } from "../../../src/tools/html-form/data";
import { parseHtmlForm } from "../../../src/tools/html-form/parse";
import { SwipeDeckDialog, SwipeDeckModel } from "../../../src/ui/forms/html-form";
import "../../../src/ui/styles/panels/ask-dialog";
import { keyEvent } from "../../helpers/input-harness";
import { nativeShell } from "../../helpers/native-shell";

const DECK = `<form>
  <p>Which findings should I fix?</p>
  <input type="hidden" name="run" value="r7">
  <booldeck yes="Fix" no="Ignore">
    <card name="n_plus_one"><p>N+1 queries in /orders</p></card>
    <card name="stale_badge"><p>Badge count lags after logout</p></card>
    <card name="flaky"><p>Flaky upload test</p></card>
  </booldeck>
</form>`;

function deck() {
	const onSubmit = vi.fn<(result: HtmlFormResult) => void>();
	const model = new SwipeDeckModel(parseHtmlForm(DECK), { onSubmit, onCancel: () => {} });
	const press = (...keys: string[]) => {
		for (const key of keys) model.key(keyEvent(key));
	};
	/** Type `text` key by key. */
	const type = (text: string) => press(...[...text].map(ch => (ch === " " ? "space" : ch)));
	return { model, press, type, onSubmit };
}

describe("swipe deck model", () => {
	it("decides cards right, left and skipped, steps back to change one, and sends once every card is decided", () => {
		const { model, press, onSubmit } = deck();
		press("right", "enter");
		expect(onSubmit).not.toHaveBeenCalled();
		press("y", "backspace", "left", "s", "enter");
		expect(onSubmit).toHaveBeenCalledWith({ data: { run: "r7", n_plus_one: true, stale_badge: false } });
		expect(model.tally()).toEqual({ yes: 1, no: 1, skip: 1 });
	});

	it("notes the top card from up, sends each note under its card's verdict, and keeps notes through an undo", () => {
		const { press, type, onSubmit } = deck();
		// The deck's letter keys type into an open note.
		press("up");
		type("only list ones");
		press("enter", "right");
		// Escape keeps the saved note (none); a blank save removes one.
		press("up");
		type("x");
		press("escape", "k");
		type("y");
		press("enter", "up", "backspace", "enter", "left");
		press("up");
		type("needs repro");
		// A step back revisits the card before the noted one, whose note stays.
		press("enter", "backspace", "s", "s", "enter");
		expect(onSubmit).toHaveBeenCalledWith({
			data: { run: "r7", n_plus_one: true },
			notes: [
				{
					name: "n_plus_one",
					question: "N+1 queries in /orders",
					option: "Fix",
					value: true,
					text: "only list ones",
				},
				{ name: "flaky", question: "Flaky upload test", option: "Skip", text: "needs repro" },
			],
		});
	});

	it("decides one card for a held key", () => {
		const { model } = deck();
		model.key(keyEvent("right"));
		model.key(keyEvent("right", { kind: "repeat" }));
		model.key(keyEvent("right", { kind: "repeat" }));
		expect(model.verdicts()).toEqual(["yes", undefined, undefined]);
	});

	it("brings any card on top from its pip, keeping verdicts, and moves on to the next undecided card", () => {
		const { model, press, onSubmit } = deck();
		press("right");
		model.action("go:2", "body/pips/p2");
		press("left");
		// Past the last card the deck wraps around to the one the pip jumped over.
		expect(model.current()).toBe(1);
		press("s");
		expect(model.current()).toBe(3);
		// Back from the tally to a decided card, Enter still sends: every card has a verdict.
		press("down");
		expect(model.current()).toBe(2);
		expect(model.verdicts()).toEqual(["yes", "skip", "no"]);
		press("enter");
		expect(onSubmit).toHaveBeenCalledWith({ data: { run: "r7", n_plus_one: true, flaky: false } });
	});

	it("flies off a card a button decided, not one the pointer threw, and drops a throw keys overtook", () => {
		const { model } = deck();
		model.action("no", "body/buttons/no");
		expect(model.leaving()).toEqual({ card: 0, verdict: "no" });
		model.action("yes", "body/deck/k1");
		expect(model.leaving()).toBeUndefined();
		model.action("yes", "body/deck/k1");
		expect(model.verdicts()).toEqual(["no", "yes", undefined]);
	});
});

describe("swipe deck in Tern", () => {
	it("lets the pointer throw the top card and flies a button's card off with its verdict's tone", async () => {
		await using ui = await nativeShell();
		const { model, onSubmit } = deck();
		ui.shell.dock.slot("ask").set(() => SwipeDeckDialog({ model }));
		const top = ui.node("col", "k0");
		expect(top.p).toMatchObject({
			role: "omp.swipe.card",
			actions: { swipe: { left: "no", right: "yes", up: "skip" } },
		});
		expect(ui.node("col", "k1").p.role).toBe("omp.swipe.next");

		ui.send({ ev: "action", sf: ui.sf, id: top.id, act: "yes" });
		expect(ui.node("col", "k1").p.role).toBe("omp.swipe.card");
		expect(() => ui.node("col", "g0")).toThrow();

		ui.click("button", "no");
		expect(ui.node("col", "g1").p).toMatchObject({ role: "omp.swipe.gone", tone: "error" });

		ui.click("button", "skip");
		expect(ui.node("col", "done").p.role).toBe("omp.swipe.done");
		ui.click("button", "submit");
		expect(onSubmit).toHaveBeenCalledWith({ data: { run: "r7", n_plus_one: true, stale_badge: false } });
	});

	it("writes a note in the editor the note button opens, and a button deciding the card saves it", async () => {
		await using ui = await nativeShell();
		const { model, onSubmit } = deck();
		ui.shell.dock.slot("ask").set(() => SwipeDeckDialog({ model }));
		ui.click("button", "note");
		const editor = ui.node("editor", "input");
		ui.send({ ev: "edit", sf: ui.sf, id: editor.id, from: 0, to: 0, len: 0, text: "ship it", cursor: 7 });
		ui.click("button", "yes");
		expect(() => ui.node("editor", "input")).toThrow();
		ui.click("button", "undo");
		expect(ui.node("text", "k0.note").p.spans).toEqual([{ s: "em", t: "✎ ship it" }]);
		ui.click("button", "no");
		ui.click("button", "submit");
		expect(onSubmit.mock.calls[0]![0].notes).toEqual([
			{ name: "n_plus_one", question: "N+1 queries in /orders", option: "Ignore", value: false, text: "ship it" },
		]);
	});

	it("previews a card on its pip's hover and brings it on top on a click", async () => {
		await using ui = await nativeShell();
		const { model, press } = deck();
		ui.shell.dock.slot("ask").set(() => SwipeDeckDialog({ model }));
		press("up");
		model.paste("list only");
		press("enter", "right");
		const pip = ui.node("text", "p0");
		const line = (...texts: string[]) => ({ k: "text", p: { spans: texts.map(t => ({ t })) } });
		expect(pip.p.hovercard).toMatchObject({
			c: [line("N+1 queries in /orders"), line("Answered ", "Fix"), line("✎ list only")],
		});
		expect(ui.node("text", "p2").p.hovercard).toMatchObject({
			c: [line("Flaky upload test"), line("Not answered yet")],
		});
		// The top card's pip is where the deck is: nothing to click.
		expect(ui.node("text", "p1").p.actions).toBeUndefined();

		ui.send({ ev: "action", sf: ui.sf, id: pip.id, act: "go:0" });
		expect(ui.node("col", "k0").p.role).toBe("omp.swipe.card");
		expect(ui.node("text", "k0.verdict").p.spans).toEqual([
			{ s: "muted", t: "Answered " },
			{ s: "success", t: "Fix" },
		]);
	});
});

/** Paint the deck at `width` on a dark theme, plain, at the clock `env` holds. */
function painter(model: SwipeDeckModel, options: { readonly reduceMotion?: boolean } = {}) {
	const env = staticEnvironment(loadThemeSync("dark"), { now: 0, ...options });
	const rows = (width: number): string[] =>
		createRoot(dispose => {
			try {
				const root = resolveChildren(<SwipeDeckDialog model={model} terminalRows={() => 40} />)()[0]!;
				return paintNode(env, root, width).rows.map(row => stripEscapes(row));
			} finally {
				dispose();
			}
		});
	return { env, rows };
}

describe("swipe deck in the terminal", () => {
	it("draws the top card's question on its face, what the last card got, and the tally once done", () => {
		const { model, press } = deck();
		const { rows } = painter(model, { reduceMotion: true });
		const first = rows(76);
		expect(first[0]).toContain("Ask · 1 of 3");
		expect(first.some(row => row.includes("Which findings should I fix?"))).toBe(true);
		expect(first.some(row => row.includes(" N+1 queries in /orders "))).toBe(true);
		expect(first.some(row => row.includes("◉ ○ ○"))).toBe(true);

		press("left");
		const next = rows(76);
		expect(next.some(row => row.includes("✕ Ignore  N+1 queries in /orders"))).toBe(true);
		expect(next.some(row => row.includes(" Badge count lags after logout "))).toBe(true);

		press("right", "s");
		const done = rows(76);
		expect(done.some(row => row.includes("That's every card"))).toBe(true);
		expect(done.some(row => row.includes("1 Fix · 1 Ignore · 1 skipped"))).toBe(true);
	});

	it("shows the top card's open note under it, the saved note once Enter saves it, and marks a decided card's", () => {
		const { model, press, type } = deck();
		const { rows } = painter(model, { reduceMotion: true });
		press("up");
		type("ship it");
		const open = rows(76);
		expect(open.some(row => row.includes("✎ ship it"))).toBe(true);
		expect(open.some(row => row.includes("save · blank removes · "))).toBe(true);
		press("enter");
		expect(rows(76).some(row => row.includes("✎ ship it"))).toBe(true);
		press("right");
		const decided = rows(76);
		expect(decided.some(row => row.includes("♥ Fix ✎  N+1 queries in /orders"))).toBe(true);
		expect(decided.some(row => row.includes("✎ ship it"))).toBe(false);
	});

	it("deals the top card askew, its words broken across rows, and lines them up as it settles", () => {
		const { model } = deck();
		const { env, rows } = painter(model);
		const dealt = rows(76);
		expect(dealt.some(row => row.includes(" N+1 queries in /orders "))).toBe(false);
		// Every letter still shows, only moved.
		const letters = (painted: string[]) =>
			painted
				.join("")
				.match(/[A-Za-z]/g)!
				.filter(ch => "Nqueries".includes(ch));
		env.setNow(5_000);
		const settled = rows(76);
		expect(settled.some(row => row.includes(" N+1 queries in /orders "))).toBe(true);
		expect(letters(dealt).length).toBe(letters(settled).length);
	});

	it("sways the resting deck as the clock runs, its question staying on one line; reduced motion holds it", () => {
		const { model } = deck();
		const swaying = painter(model);
		// The deal starts at the first paint; once it settled only the sway moves the card.
		swaying.rows(76);
		swaying.env.setNow(5_000);
		const early = swaying.rows(76);
		swaying.env.setNow(7_300);
		const later = swaying.rows(76);
		expect(later).not.toEqual(early);
		for (const painted of [early, later])
			expect(painted.some(row => row.includes(" N+1 queries in /orders "))).toBe(true);

		const still = painter(model, { reduceMotion: true });
		const first = still.rows(76);
		still.env.setNow(7_300);
		expect(still.rows(76)).toEqual(first);
	});

	it("flies a decided card off stamped with its verdict while the next one rises, and back on a step back", () => {
		const { model, press } = deck();
		const { env, rows } = painter(model);
		env.setNow(5_000);
		rows(76);
		press("right");
		const leaving = rows(76);
		expect(leaving.some(row => row.includes("FIX"))).toBe(true);
		env.setNow(10_000);
		const landed = rows(76);
		expect(landed.some(row => row.includes("FIX"))).toBe(false);
		expect(landed.some(row => row.includes(" Badge count lags after logout "))).toBe(true);

		// The card stepped back to starts off the deck and flies back over it, keeping its verdict's stamp.
		press("backspace");
		rows(76);
		env.setNow(10_300);
		expect(rows(76).some(row => row.includes("FIX"))).toBe(true);
		env.setNow(15_000);
		const back = rows(76);
		expect(back.some(row => row.includes("FIX"))).toBe(true);
		expect(back.some(row => row.includes(" N+1 queries in /orders "))).toBe(true);
		expect(back.some(row => row.includes(" Badge count lags after logout "))).toBe(false);
	});

	it("renders custom title and reactive queued count in terminal and Tern", async () => {
		const { model } = deck();
		const queued = signal(1);
		const env = staticEnvironment(loadThemeSync("dark"), { now: 0, reduceMotion: true });
		const painted = createRoot(dispose => {
			try {
				const root = resolveChildren(
					<SwipeDeckDialog model={model} title="Review Deck" queued={queued} terminalRows={() => 40} />,
				)()[0]!;
				return paintNode(env, root, 76).rows.map(row => stripEscapes(row));
			} finally {
				dispose();
			}
		});
		expect(painted[0]).toContain("Review Deck · 1 of 3 · +1 queued");

		await using ui = await nativeShell();
		ui.shell.dock.slot("ask").set(() => SwipeDeckDialog({ model, title: "Review Deck", queued }));
		const head = ui.tree(ui.node("row", "head").id);
		expect(head.c?.[0]?.p).toMatchObject({ spans: [{ s: "accent", t: "Review Deck" }] });
		expect(head.c?.[1]?.p).toMatchObject({ spans: [{ s: "muted", t: "1 of 3 · +1 queued" }] });
	});
});

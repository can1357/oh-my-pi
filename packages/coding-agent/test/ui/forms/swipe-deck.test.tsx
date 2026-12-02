/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The swipe deck: a `<booldeck>` form answered card by card from keys, Tern's buttons and pointer throws, and
 * drawn in the terminal.
 */
import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createRoot, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { HtmlFormData, OptionNote } from "../../../src/tools/html-form/data";
import { parseHtmlForm } from "../../../src/tools/html-form/parse";
import type { DialogVim } from "../../../src/ui/composer/vim-editor";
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

function deck(vim?: DialogVim) {
	const onSubmit = vi.fn<(data: HtmlFormData, notes: OptionNote[]) => void>();
	const onTimeout = vi.fn<(data: HtmlFormData, notes: OptionNote[]) => void>();
	const model = new SwipeDeckModel(parseHtmlForm(DECK), { onSubmit, onTimeout, onCancel: () => {} }, { vim });
	const press = (...keys: string[]) => {
		for (const key of keys) model.key(keyEvent(key));
	};
	return { model, press, onSubmit, onTimeout };
}

describe("swipe deck model", () => {
	it("decides cards right, left and up, undoes the last one, and sends once every card is decided", () => {
		const { model, press, onSubmit } = deck();
		press("right", "enter");
		expect(onSubmit).not.toHaveBeenCalled();
		press("n", "backspace", "left", "up", "enter");
		expect(onSubmit).toHaveBeenCalledWith({ run: "r7", n_plus_one: true, stale_badge: false }, []);
		expect(model.tally()).toEqual({ yes: 1, no: 1, skip: 1 });
	});

	it("decides one card for a held key", () => {
		const { model } = deck();
		model.key(keyEvent("right"));
		model.key(keyEvent("right", { kind: "repeat" }));
		model.key(keyEvent("right", { kind: "repeat" }));
		expect(model.verdicts()).toEqual(["yes"]);
	});

	it("flies off a card a button decided, not one the pointer threw, and drops a throw keys overtook", () => {
		const { model } = deck();
		model.action("no", "body/buttons/no");
		expect(model.leaving()).toEqual({ card: 0, verdict: "no" });
		model.action("yes", "body/deck/k1");
		expect(model.leaving()).toBeUndefined();
		model.action("yes", "body/deck/k1");
		expect(model.verdicts()).toEqual(["no", "yes"]);
	});

	it("keeps a saved note on timeout without turning an undecided card into an answer", () => {
		const { model, press, onTimeout } = deck();
		press("alt+n", "n", "enter", "alt+n");
		model.paste(" unsaved");
		model.timeout();
		expect(onTimeout).toHaveBeenCalledWith({ run: "r7" }, [
			{ name: "n_plus_one", question: "N+1 queries in /orders", option: "Undecided", value: "", text: "n" },
		]);
	});

	it("keeps compacted images on the skipped card and ignores deliveries from its previous draft", () => {
		const { model, press } = deck();
		const first: ImageContent = { type: "image", data: "Zmlyc3Q=", mimeType: "image/png" };
		const second: ImageContent = { type: "image", data: "c2Vjb25k", mimeType: "image/png" };
		const saved = "[Image #1, 4x2] without the first image";
		press("alt+n");
		const original = model.note()!.target;
		model.noteEditor.attachImage(original, first);
		model.noteEditor.attachImage(original, second, { width: 4, height: 2 });
		model.noteEditor.setText(original, "[Image #2, 4x2] without the first image");
		model.action("skip", "body/deck/k0");
		expect(model.notes()).toEqual([
			{
				name: "n_plus_one",
				question: "N+1 queries in /orders",
				option: "Skipped",
				value: "",
				text: saved,
				images: [second],
			},
		]);
		press("backspace", "alt+n");
		model.noteEditor.attachImage(original, first);
		model.noteEditor.setText(original, "late history");
		model.noteEditor.edit(original, { from: 0, to: 0, len: saved.length, text: "late edit", cursor: 9 });
		model.action("no", "body/buttons/no");
		expect(model.notes()).toMatchObject([{ option: "Ignore", value: "false", text: saved, images: [second] }]);
	});

	it("keeps Vim editing and history undo inside the card draft", () => {
		const { model, press } = deck({});
		press("alt+n", "y", "escape");
		expect(model.current()).toBe(0);
		model.noteEditor.setText(model.note()!.target, "history");
		press("u", "enter");
		expect(model.notes()).toMatchObject([{ text: "y" }]);
		press("right", "alt+n", "escape", "u", "enter");
		expect(model.notes()).toMatchObject([{ name: "n_plus_one", text: "y" }]);
	});

	it("does not apply a delayed Vim clipboard insertion after reopening the same card", async () => {
		const clipboard = Promise.withResolvers<string>();
		const { model, press } = deck({ startMode: () => "normal", readClipboard: () => clipboard.promise });
		press("alt+n", '"', "+", "p");
		model.action("keep-note", "actions/keep-note");
		press("alt+n");
		clipboard.resolve("old draft");
		await Bun.sleep(0);
		press("enter");
		expect(model.notes()).toEqual([]);
	});

	it("restarts the countdown after a history edit without submitting the unsaved text", () => {
		const { model, press, onTimeout } = deck();
		const now = signal(0);
		createRoot(dispose => {
			try {
				resolveChildren(<SwipeDeckDialog model={model} now={now} timeout={100} />)();
				press("alt+n", "s", "enter", "alt+n");
				now.set(90);
				model.noteEditor.setText(model.note()!.target, "history");
				now.set(101);
				expect(onTimeout).not.toHaveBeenCalled();
				now.set(191);
				expect(onTimeout).toHaveBeenCalledWith({ run: "r7" }, [expect.objectContaining({ text: "s" })]);
			} finally {
				dispose();
			}
		});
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
		expect(onSubmit).toHaveBeenCalledWith({ run: "r7", n_plus_one: true, stale_badge: false }, []);
	});

	it("saves a note with a swipe, restores it on undo, and submits it with the revised verdict", async () => {
		await using ui = await nativeShell();
		const { model, onSubmit } = deck();
		ui.shell.dock.slot("ask").set(() => SwipeDeckDialog({ model }));
		ui.click("button", "note");
		const editor = ui.node("editor", "note-input-0");
		const text = "Batch only after filtering";
		ui.send({ ev: "edit", sf: ui.sf, id: editor.id, from: 0, to: 0, len: 0, text, cursor: text.length });
		const top = ui.node("col", "k0");
		ui.send({ ev: "action", sf: ui.sf, id: top.id, act: "yes" });
		ui.click("button", "undo");
		ui.click("button", "note");
		const reopened = ui.node("editor", "note-input-0");
		expect(reopened.p.text).toBe(text);
		ui.send({
			ev: "edit",
			sf: ui.sf,
			id: reopened.id,
			from: 0,
			to: text.length,
			len: text.length,
			text: "",
			cursor: 0,
		});
		ui.click("button", "keep-note");
		ui.click("button", "skip");
		ui.click("button", "submit");
		expect(onSubmit).toHaveBeenCalledWith({ run: "r7" }, [
			{ name: "n_plus_one", question: "N+1 queries in /orders", option: "Skipped", value: "", text },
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
	it("shows a saved note beneath its terminal card and removes it when saved blank", () => {
		const { model, press, onSubmit } = deck();
		const { rows } = painter(model, { reduceMotion: true });
		press("alt+n");
		model.paste("  Use a join");
		expect(rows(76).some(row => row.includes("Use a join"))).toBe(true);
		press("enter");
		expect(rows(76).some(row => row.includes("✎ Use a join"))).toBe(true);
		press("alt+n");
		model.noteEditor.setText(model.note()!.target, " ");
		press("enter", "n", "up", "up", "enter");
		expect(onSubmit).toHaveBeenCalledWith({ run: "r7", n_plus_one: false }, []);
	});

	it("marks where a long note continues and keeps its tail visible after a narrow resize", () => {
		const { model, press } = deck();
		const { rows } = painter(model, { reduceMotion: true });
		const text = `START ${"x".repeat(5000)} MIDDLE ${"y".repeat(5000)} TAIL`;
		press("alt+n");
		model.paste(text);
		expect(rows(32)[0]).toContain("‹ Ask");
		expect(rows(32).some(row => row.includes("TAIL"))).toBe(true);
		press("home");
		expect(rows(50)[0]).toContain("› Ask");
		press("ctrl+right", "ctrl+right");
		expect(rows(50)[0]).toContain("‹› Ask");
		press("enter");
		expect(model.notes()).toMatchObject([{ text }]);
	});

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

		press("right", "up");
		const done = rows(76);
		expect(done.some(row => row.includes("That's every card"))).toBe(true);
		expect(done.some(row => row.includes("1 Fix · 1 Ignore · 1 skipped"))).toBe(true);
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

	it("flies a decided card off stamped with its verdict while the next one rises, and back on an undo", () => {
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

		// The undone card starts off the deck and flies back over it.
		press("backspace");
		rows(76);
		env.setNow(10_300);
		expect(rows(76).some(row => row.includes("FIX"))).toBe(true);
		env.setNow(15_000);
		const back = rows(76);
		expect(back.some(row => row.includes("FIX"))).toBe(false);
		expect(back.some(row => row.includes(" N+1 queries in /orders "))).toBe(true);
	});
});

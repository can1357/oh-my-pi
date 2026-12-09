/**
 * Contract: while an ask waits above the composer and sending the draft would skip it, the
 * composer says so natively: a `skips ask` chip leads the input and Send reads Skip & send
 * (`omp.composer.skip`). Tern styles both as a warning; without them the user skips the
 * questions with a plain-looking Send.
 */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createRoot } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { useModeHarness } from "./helpers/tcodingagen19";

/** A node as the native backend describes it. */
interface NativeNode {
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly NativeNode[];
}

const nodes = (root: NativeNode): NativeNode[] => [root, ...(root.c ?? []).flatMap(nodes)];

const FORM = `<form><label><input type="radio" name="db" value="sqlite" checked> SQLite</label></form>`;

describe("composer under a waiting ask", () => {
	const h = useModeHarness({
		startTerminal: true,
		session: () => ({ settings: Settings.isolated({ "startup.quiet": true }) }),
	});

	beforeEach(async () => {
		vi.spyOn(h.mode.shell, "native").mockImplementation(() => true);
		await h.mode.init({ suppressWelcomeIntro: true });
	});

	/** The composer's parts the host receives, by role. */
	function composerRoles(): Map<unknown, NativeNode> {
		const tree = createRoot(dispose => {
			try {
				return describeTree(h.mode.composer.node, staticEnvironment(currentTheme()), 100) as NativeNode;
			} finally {
				dispose();
			}
		});
		return new Map(nodes(tree).map(node => [node.p?.role, node]));
	}
	const shows = (role: string) => composerRoles().has(role);

	it("reads Skip & send behind a `skips ask` chip only while the draft would skip the ask", async () => {
		const abort = new AbortController();
		const form = h.mode.getToolUIContext()?.formDialog?.(FORM, { signal: abort.signal });
		if (!form) throw new Error("the interactive mode offers no form dialog");

		// The ask alone: an empty draft sends nothing, so Send stays Send.
		expect([shows("omp.composer.skip"), shows("omp.composer.send")]).toEqual([false, true]);

		h.mode.composer.setText("never mind, just ship it");
		const skipping = composerRoles();
		expect(skipping.get("omp.composer.skip")?.p).toMatchObject({ text: "Skip & send", actions: { click: "submit" } });
		expect(skipping.has("omp.composer.send")).toBe(false);
		expect(skipping.get("omp.composer.mode")?.c?.[0]?.p).toMatchObject({ spans: [{ t: "skips ask" }] });

		// A command is not a message to the agent: it skips nothing.
		h.mode.composer.setText("/model");
		expect([shows("omp.composer.skip"), shows("omp.composer.mode")]).toEqual([false, false]);

		// The ask gone, a draft is a plain message again.
		h.mode.composer.setText("ship it");
		expect(shows("omp.composer.skip")).toBe(true);
		abort.abort();
		await form;
		expect([shows("omp.composer.skip"), shows("omp.composer.send")]).toEqual([false, true]);
	});

	// The `ask` tool shows the HTML form; extensions' `ui.askDialog` shows the rich ask dialog.
	it.each([
		["ask tool form", (signal: AbortSignal) => h.mode.getToolUIContext()?.formDialog?.(FORM, { signal })],
		[
			"ask dialog",
			(signal: AbortSignal) =>
				h.mode
					.getToolUIContext()
					?.askDialog?.([{ id: "go", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }], {
						signal,
					}),
		],
	] as const)("lets Alt+L reset the display while the %s holds the keys (#20771)", async (surface, open) => {
		const reset = vi.spyOn(h.mode, "resetDisplayAfterAppearanceRefresh").mockImplementation(() => {});
		const abort = new AbortController();
		const ask = open(abort.signal);
		if (!ask) throw new Error(`the interactive mode offers no ${surface}`);
		await h.term.settle();
		expect(h.mode.shell.focused()?.props().role).toBe("omp.ask.card");

		h.term.press("alt+l");
		await h.term.settle();
		expect(reset).toHaveBeenCalledTimes(1);
		abort.abort();
		await ask;
	});

	// An extension command or `agent_end` handler opens it with no turn to interrupt and no signal.
	it("cancels an ask opened with no turn running on the composer's Esc (#21272)", async () => {
		const form = h.mode.getToolUIContext()?.formDialog?.(FORM);
		if (!form) throw new Error("the interactive mode offers no form dialog");
		let settled = false;
		const result = form.then(value => {
			settled = true;
			return value;
		});
		await h.term.settle();
		expect(h.mode.shell.focused()?.props().role).toBe("omp.ask.card");

		// The first Esc hands the keys to the composer; the form waits on.
		h.term.press("escape");
		await h.term.settle();
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
		expect(settled).toBe(false);

		// The composer's Esc, with no turn to interrupt, cancels the ask.
		h.term.press("escape");
		await h.term.settle();
		expect(settled).toBe(true);
		expect(await result).toBeUndefined();
	});

	it("cancels a mounted ask on Esc while awaiting async work before stopping the async wait", async () => {
		const ui = h.mode.getToolUIContext();
		const form = ui?.formDialog?.(FORM);
		if (!form) throw new Error("the interactive mode offers no form dialog");
		vi.spyOn(h.mode.eventController, "isAwaitingAsyncWork").mockReturnValue(true);
		const stopWait = vi.spyOn(h.mode.eventController, "stopAwaitingAsyncWork").mockImplementation(async () => {});
		await h.term.settle();
		// First Esc moves focus to composer; second Esc cancels the ask without stopping the async wait.
		h.term.press("escape");
		await h.term.settle();
		h.term.press("escape");
		await h.term.settle();
		expect(await form).toBeUndefined();
		expect(stopWait).not.toHaveBeenCalled();
	});

	it("tracks queued dialog count across HtmlFormDialog and SwipeDeckDialog and decrements when a queued entry aborts", async () => {
		const ui = h.mode.getToolUIContext();
		if (!ui?.formDialog) throw new Error("the interactive mode offers no form dialog");
		const deckForm = `<form><booldeck yes="Fix" no="Ignore"><card name="c1"><p>Card one</p></card></booldeck></form>`;
		const abort1 = new AbortController();
		const abort2 = new AbortController();
		const abort3 = new AbortController();
		const p1 = ui.formDialog(FORM, { signal: abort1.signal, title: "Agent One" });
		await h.term.settle();
		expect(h.term.screen().some(row => row.includes("Agent One"))).toBe(true);
		expect(h.term.screen().some(row => row.includes("queued"))).toBe(false);

		const p2 = ui.formDialog(deckForm, { signal: abort2.signal, title: "Agent Two" });
		await h.term.settle();
		expect(h.term.screen().some(row => row.includes("+1 queued"))).toBe(true);

		const p3 = ui.formDialog(FORM, { signal: abort3.signal });
		await h.term.settle();
		expect(h.term.screen().some(row => row.includes("+2 queued"))).toBe(true);

		// Aborting a queued dialog before presentation decrements the count immediately.
		abort3.abort();
		expect(await p3).toBeUndefined();
		await h.term.settle();
		expect(h.term.screen().some(row => row.includes("+1 queued"))).toBe(true);

		// Closing p1 presents the queued SwipeDeckDialog with its title and 0 queued.
		abort1.abort();
		expect(await p1).toBeUndefined();
		await h.term.settle();
		expect(h.term.screen().some(row => row.includes("Agent Two"))).toBe(true);
		expect(h.term.screen().some(row => row.includes("queued"))).toBe(false);

		abort2.abort();
		expect(await p2).toBeUndefined();
	});

	it("cleans up and advances the queue when a dialog settles synchronously during mount", async () => {
		const ui = h.mode.getToolUIContext();
		if (!ui?.formDialog) throw new Error("the interactive mode offers no form dialog");

		const immediate = ui.formDialog(FORM, { timeout: 0 });
		expect(await immediate).toEqual({ data: { db: "sqlite" }, timedOut: true });
		await h.term.settle();
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);

		const abort1 = new AbortController();
		const abort3 = new AbortController();
		const first = ui.formDialog(FORM, { signal: abort1.signal });
		const second = ui.formDialog(FORM, { timeout: 0 });
		const third = ui.formDialog(
			`<form><label><input type="radio" name="db" value="postgres" checked> Postgres</label></form>`,
			{ signal: abort3.signal },
		);

		await h.term.settle();
		abort1.abort();
		expect(await first).toBeUndefined();
		expect(await second).toEqual({ data: { db: "sqlite" }, timedOut: true });

		await h.term.settle();
		expect(h.mode.shell.focused()?.props().role).toBe("omp.ask.card");
		expect(h.term.screen().some(row => row.includes("Postgres"))).toBe(true);

		abort3.abort();
		await third;
	});

	it("keeps Main's composer independent when an ask is nonBlocking", async () => {
		const abort = new AbortController();
		const form = h.mode.getToolUIContext()?.formDialog?.(FORM, {
			signal: abort.signal,
			title: "DB Choice",
			nonBlocking: true,
		});
		if (!form) throw new Error("the interactive mode offers no form dialog");
		await h.term.settle();
		expect(h.term.screen().some(row => row.includes("DB Choice · async"))).toBe(true);

		h.mode.composer.setText("continue working on other files");
		expect([shows("omp.composer.skip"), shows("omp.composer.send"), shows("omp.composer.mode")]).toEqual([
			false,
			true,
			false,
		]);
		expect(h.term.screen().some(row => row.includes("Sending your message skips"))).toBe(false);
		abort.abort();
		await form;
	});
});

describe("settings over a waiting prompt in inline mode", () => {
	const h = useModeHarness({
		session: () => ({ settings: Settings.isolated({ "startup.quiet": true, "tui.screen": "inline" }) }),
	});

	beforeEach(async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		h.term.paste("/settings");
		h.term.press("enter");
		await h.term.waitFor(screen => !h.term.engine.isMainScreen && screen.some(row => row.includes("Settings")));
	});

	it("closes settings on the first Esc and returns to the answerable form", async () => {
		const abort = new AbortController();
		const form = h.mode.getToolUIContext()?.formDialog?.(FORM, { signal: abort.signal });
		if (!form) throw new Error("the interactive mode offers no form dialog");
		try {
			await h.mode.shell.nextFrame();
			h.term.press("escape");
			await h.term.settle();
			expect({
				mainScreen: h.term.engine.isMainScreen,
				settingsVisible: h.term.screen().some(row => row.includes("Settings")),
				formVisible: h.term.screen().some(row => row.includes("SQLite")),
				focus: h.mode.shell.focused()?.props().role,
			}).toEqual({ mainScreen: true, settingsVisible: false, formVisible: true, focus: "omp.ask.card" });

			h.term.press("tab");
			h.term.press("enter");
			await h.term.waitFor(screen => !screen.some(row => row.includes("SQLite")));
			expect(await form).toEqual({ data: { db: "sqlite" } });
		} finally {
			abort.abort();
			await form;
		}
	});

	it("returns the keys to a selector that replaced the composer behind settings", async () => {
		const abort = new AbortController();
		const choice = h.mode.getToolUIContext()?.select("Choose a database", ["SQLite", "Postgres"], {
			signal: abort.signal,
		});
		if (!choice) throw new Error("the interactive mode offers no selector");
		try {
			await h.mode.shell.nextFrame();
			h.term.press("escape");
			await h.term.waitFor(screen => h.term.engine.isMainScreen && screen.some(row => row.includes("Postgres")));
			h.term.press("down");
			h.term.press("enter");
			await h.term.waitFor(screen => !screen.some(row => row.includes("Postgres")));
			expect(await choice).toBe("Postgres");
		} finally {
			abort.abort();
			await choice;
		}
	});
});

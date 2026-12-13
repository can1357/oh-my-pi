import { afterEach, describe, expect, test, vi } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { createLiveCallModel, LiveVisualizer, MAX_REFERENCE_LENGTH } from "../../../../src/ui/apps/live-visualizer";
import { keyEvent } from "../../../helpers/input-harness";
import { nativeShell } from "../../../helpers/native-shell";
import { appSuite, paintAppRows } from "../harness";

test("the live visualizer shows ASCII key names for mute and end", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const view = () =>
		LiveVisualizer({
			model: createLiveCallModel(),
			onStop: () => {},
			onToggleMute: () => {},
			onReference: () => true,
		});
	const rows = paintAppRows(view, env, 100);
	expect(rows.find(row => row.includes("mute"))).toContain("Space mute · Esc end");
});

describe("the context field", () => {
	const disposers: (() => void)[] = [];
	afterEach(() => {
		for (const dispose of disposers.splice(0)) dispose();
	});

	/** The call card with recorded callbacks; `onReference` answers whether the call took the text. */
	function mountCard(sent = true) {
		const model = createLiveCallModel();
		const props = {
			model,
			onStop: vi.fn(),
			onToggleMute: vi.fn(),
			onReference: vi.fn((_text: string) => sent),
			stopKeys: ["ctrl+l"],
		};
		const card = createRoot(dispose => {
			disposers.push(dispose);
			return resolveChildren(() => LiveVisualizer(props))()[0]!;
		});
		const press = (id: string) => card.handlers.onKey?.(keyEvent(id));
		return {
			...props,
			press,
			type: (text: string) => {
				for (const char of text) press(char === " " ? "space" : char);
			},
			paste: (text: string) => card.handlers.onPaste?.({ text }),
			rows: () => paintAppRows(() => card, staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" })), 100),
		};
	}

	test("adds a multi-line paste verbatim on Enter, empties the field and says so", () => {
		const card = mountCard();
		const pasted = "https://example.com/issues/1?a=b\nconst x = 1;\n\tthrow err;";
		card.paste(pasted);
		// The one-line field shows the line breaks (and the tab) as spaces.
		const shown = "› https://example.com/issues/1?a=b const x = 1;  throw err;";
		expect(card.rows().some(row => row.includes(shown))).toBe(true);
		expect(card.press("enter")).toBe(true);
		expect(card.onReference).toHaveBeenCalledWith(pasted);
		expect(card.model.draft().text).toBe("");
		expect(card.rows().some(row => row.includes("Added to the call"))).toBe(true);
		// The confirmation goes with the next edit.
		card.type("n");
		expect(card.rows().some(row => row.includes("Added to the call"))).toBe(false);
	});

	test("keeps text the call did not take", () => {
		const card = mountCard(false);
		card.type("see the log");
		card.press("enter");
		expect(card.onReference).toHaveBeenCalledWith("see the log");
		expect(card.model.draft().text).toBe("see the log");
		expect(card.rows().some(row => row.includes("Added to the call"))).toBe(false);
	});

	test("grows the card by one row for the field and one more only while a notice shows", () => {
		const bare = paintAppRows(
			() =>
				LiveVisualizer({
					model: createLiveCallModel(),
					onStop: () => {},
					onToggleMute: () => {},
					onReference: () => true,
				}),
			staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" })),
			100,
		);
		// Box edges, two spectrum rows, the transcript row, and the field.
		expect(bare.length).toBe(6);
		expect(bare.some(row => row.includes("Paste links, code or extra context"))).toBe(true);
		const card = mountCard();
		card.type("x");
		card.press("enter");
		expect(card.rows().length).toBe(7);
	});

	test("the placeholder truncates at narrow widths instead of wrapping", () => {
		const view = () =>
			LiveVisualizer({
				model: createLiveCallModel(),
				onStop: () => {},
				onToggleMute: () => {},
				onReference: () => true,
			});
		const rows = paintAppRows(view, staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" })), 30);
		expect(rows.length).toBe(6);
		expect(rows.some(row => row.includes("› Paste links, code"))).toBe(true);
	});

	test("Space toggles mute with an empty field and types a space into a draft", () => {
		const card = mountCard();
		card.press("space");
		expect(card.onToggleMute).toHaveBeenCalledTimes(1);
		card.type("a b");
		expect(card.model.draft().text).toBe("a b");
		expect(card.onToggleMute).toHaveBeenCalledTimes(1);
	});

	for (const key of ["escape", "ctrl+c"]) {
		test(`${key} clears a draft first, then ends the call`, () => {
			const card = mountCard();
			card.type("note");
			expect(card.press(key)).toBe(true);
			expect(card.model.draft().text).toBe("");
			expect(card.onStop).not.toHaveBeenCalled();
			card.press(key);
			expect(card.onStop).toHaveBeenCalledTimes(1);
		});
	}

	test("the stop chord ends the call even with a draft", () => {
		const card = mountCard();
		card.type("half a thought");
		expect(card.press("ctrl+l")).toBe(true);
		expect(card.onStop).toHaveBeenCalledTimes(1);
	});

	test("refuses a paste past the reference limit and says so", () => {
		const card = mountCard();
		card.paste("x".repeat(MAX_REFERENCE_LENGTH + 1));
		expect(card.model.draft().text).toBe("");
		expect(card.rows().some(row => row.includes("Too long to add"))).toBe(true);
		card.press("enter");
		expect(card.onReference).not.toHaveBeenCalled();
	});

	test("fills a draft to the limit, refuses the next character, and still sends the draft", () => {
		const card = mountCard();
		const full = "y".repeat(MAX_REFERENCE_LENGTH);
		card.paste(full);
		expect(card.model.draft().text).toBe(full);
		expect(card.model.notice()).toBeUndefined();
		card.type("z");
		expect(card.model.draft().text).toBe(full);
		expect(card.rows().some(row => row.includes("Too long to add"))).toBe(true);
		card.press("enter");
		expect(card.onReference).toHaveBeenCalledWith(full);
		expect(card.model.draft().text).toBe("");
	});
});

test("natively, Mute and End call advertise Space and Escape only while no draft is pending", async () => {
	await using ui = await nativeShell();
	const model = createLiveCallModel();
	const panel = ui.shell.overlays.show(() =>
		LiveVisualizer({ model, onStop: () => {}, onToggleMute: () => {}, onReference: () => true }),
	);
	try {
		const buttons = () => ({ mute: ui.node("button", "mute").p, end: ui.node("button", "end").p });
		const type = (from: number, to: number, text: string) => {
			const len = model.draft().text.length;
			ui.send({ ev: "edit", sf: ui.sf, id: ui.node("input").id, from, to, text, cursor: from + text.length, len });
		};

		expect(buttons().mute.keys).toEqual(["space"]);
		expect(buttons().end).toMatchObject({ keys: ["escape"], title: "End call  esc" });
		expect(buttons().mute.title).not.toBe("Mute");

		type(0, 0, "a");
		type(1, 1, " b");
		expect(model.draft().text).toBe("a b");
		expect(buttons().mute).toMatchObject({ title: "Mute" });
		expect(buttons().mute.keys).toBeUndefined();
		expect(buttons().end).toMatchObject({ title: "End call" });
		expect(buttons().end.keys).toBeUndefined();

		type(0, 3, "");
		expect(buttons().mute.keys).toEqual(["space"]);
		expect(buttons().end).toMatchObject({ keys: ["escape"], title: "End call  esc" });
	} finally {
		panel.close();
	}
});

const TRANSCRIPT = "hello   world\nthis is a long transcript 日本語 ".repeat(5);

appSuite({
	dir: "apps/live-visualizer",
	mount() {
		const model = createLiveCallModel();
		const noop = () => {};
		return {
			view: () =>
				LiveVisualizer({ model, onStop: noop, onToggleMute: noop, onReference: () => true, stopKeys: ["ctrl+l"] }),
			steps: {
				"phase listening": () => model.setPhase("listening"),
				"input level 0.4": () => model.setInputLevel(0.4),
				"frame 1": () => model.setFrame(1),
				"frame 2": () => model.setFrame(2),
				"input level NaN": () => model.setInputLevel(Number.NaN),
				"frame 3": () => model.setFrame(3),
				transcript: () => model.setTranscript(TRANSCRIPT),
				"phase working": () => model.setPhase("working"),
				"frame 7": () => model.setFrame(7),
				"phase speaking": () => model.setPhase("speaking"),
				"phase muted": () => model.setPhase("muted"),
				"transcript cleared": () => model.clearTranscript(),
				"phase error": () => model.setPhase("error"),
				"input level 2 (clamped)": () => model.setInputLevel(2),
				"frame 9": () => model.setFrame(9),
				"phase connecting": () => model.setPhase("connecting"),
			},
		};
	},
});

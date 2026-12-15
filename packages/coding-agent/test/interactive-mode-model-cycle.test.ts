import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelCycleTrack } from "../src/ui/dock";
import { renderRows } from "./helpers/mode-terminal";
import { nativeShell } from "./helpers/native-shell";
import { until } from "./helpers/tcodingagen21";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode model-cycle track", () => {
	const h = useModeHarness();
	afterEach(() => vi.useRealTimers());

	/** The model-cycle track above the prompt. */
	const renderCycle = () => renderRows(() => ModelCycleTrack({ model: h.mode.hud.modelCycle })).join("\n");

	it("opens a searchable session picker when Tern clicks the model chip without losing the draft", async () => {
		await using ui = await nativeShell(h.mode.shell);
		h.mode.composer.setText("unfinished draft");
		ui.click("row", "model");

		expect(ui.node("picker").parent).toBe("layer");
		ui.type("sonnet");
		expect(ui.node("picker").p.query).toBe("sonnet");
		expect(h.mode.composer.text()).toBe("unfinished draft");
	});

	it("opens the context report from its meter and returns to the draft on Close", async () => {
		await using ui = await nativeShell(h.mode.shell);
		h.mode.composer.setText("unsent draft");
		ui.click("meter", "context");
		// The report opens once its snapcompact savings estimate settles.
		await until(() => h.mode.shell.overlays.open(), "context report never opened");
		expect(ui.node("list", "categories").c).toContain(ui.node("item", "free").id);
		ui.click("button", "close");
		expect(h.mode.shell.overlays.open()).toBe(false);
		expect(h.mode.composer.text()).toBe("unsent draft");
	});

	it("rebuilds in its anchored container, never the scrollback, and clears after lingering", () => {
		vi.useFakeTimers();
		const before = h.mode.shell.transcript.blocks().length;
		h.mode.showModelCycleTrack([{ label: "track-one" }], 0);
		h.mode.showModelCycleTrack([{ label: "track-two" }], 0);

		const rendered = renderCycle();
		expect(rendered).not.toContain("track-one");
		expect(rendered.split("track-two")).toHaveLength(2);
		// Back-to-back appends to the scrollback used to stack duplicates.
		expect(h.mode.shell.transcript.blocks().length).toBe(before);

		vi.advanceTimersByTime(1000);
		expect(renderCycle()).toContain("track-two");
		vi.advanceTimersByTime(5000);
		expect(renderCycle()).not.toContain("track-two");
	});
});

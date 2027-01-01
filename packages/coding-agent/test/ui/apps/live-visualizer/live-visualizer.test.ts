import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { createLiveCallModel, LiveVisualizer } from "../../../../src/ui/apps/live-visualizer";
import { nativeShell } from "../../../helpers/native-shell";
import { paintAppRows } from "../harness";

test("the live visualizer shows ASCII key names for mute and end", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const view = () =>
		LiveVisualizer({
			model: createLiveCallModel(),
			onStop: () => {},
			onToggleMute: () => {},
			onPickDevice: () => {},
			onPickModel: () => {},
		});
	const rows = paintAppRows(view, env, 100);
	expect(rows.find(row => row.includes("mute"))).toContain("Space mute · Esc end");
});

test("a wide terminal fills the caption line with the whole transcript when it fits", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const model = createLiveCallModel();
	const words = `first ${"word ".repeat(40)}last`;
	model.setTranscript(words);
	const view = () =>
		LiveVisualizer({
			model,
			onStop: () => {},
			onToggleMute: () => {},
			onPickDevice: () => {},
			onPickModel: () => {},
		});
	const rows = paintAppRows(view, env, 220);
	expect(rows.find(row => row.includes("last"))).toContain(words);
});

test("a long turn keeps only its newest words in the native caption", async () => {
	await using ui = await nativeShell();
	const model = createLiveCallModel();
	ui.shell.dock.slot("composer").set(() =>
		LiveVisualizer({
			model,
			onStop: () => {},
			onToggleMute: () => {},
			onPickDevice: () => {},
			onPickModel: () => {},
		}),
	);
	model.setTranscript(`first ${"word ".repeat(80)}and the newest words`);
	const spans = ui.node("text", "transcript").p.spans as TspSpan[];
	const caption = spans.map(span => span.t).join("");
	expect(caption).toStartWith("…");
	expect(caption).toEndWith("and the newest words");
	expect(visibleWidth(caption)).toBeLessThanOrEqual(180);
});

test("native device icons open the corresponding picker and track the selected device in their tooltips", async () => {
	await using ui = await nativeShell();
	const model = createLiveCallModel();
	const picked: string[] = [];
	ui.shell.dock.slot("composer").set(() =>
		LiveVisualizer({
			model,
			onStop: () => {},
			onToggleMute: () => {},
			onPickDevice: kind => void picked.push(kind),
			onPickModel: () => void picked.push("model"),
		}),
	);
	for (const { key, icon, aria } of [
		{ key: "mic", icon: "mic", aria: "Choose microphone" },
		{ key: "speaker", icon: "volume", aria: "Choose speaker" },
	]) {
		const { p } = ui.node("button", key);
		expect(p).toMatchObject({ icon, aria });
		expect(p.text).toBeUndefined();
		expect(p.keys).toBeUndefined();
		ui.click("button", key);
	}
	expect(picked).toEqual(["input", "output"]);
	// Nothing to pick until the call has a voice model (never on a custom endpoint).
	expect(() => ui.node("button", "model")).toThrow();
	model.setVoiceModel("Grok Voice 3.0");
	expect(ui.node("button", "model").p.text).toBe("Grok Voice 3.0");
	ui.click("button", "model");
	expect(picked.at(-1)).toBe("model");
	model.setDevices({ input: "Desk Mic", output: "Headphones" });
	expect(ui.node("button", "mic").p.title).toContain("Desk Mic");
	expect(ui.node("button", "speaker").p.title).toContain("Headphones");
});

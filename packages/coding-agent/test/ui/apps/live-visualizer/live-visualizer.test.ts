import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { createLiveCallModel, LiveVisualizer } from "../../../../src/ui/apps/live-visualizer";
import { nativeShell } from "../../../helpers/native-shell";
import { appSuite, paintAppRows } from "../harness";

test("the live visualizer shows ASCII key names for mute and end", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const view = () =>
		LiveVisualizer({
			model: createLiveCallModel(),
			onStop: () => {},
			onToggleMute: () => {},
			onPickDevice: () => {},
		});
	const rows = paintAppRows(view, env, 100);
	expect(rows.find(row => row.includes("mute"))).toContain("Space mute · Esc end");
});

test("native device icons open the corresponding picker and track the selected device in their tooltips", async () => {
	await using ui = await nativeShell();
	const model = createLiveCallModel();
	const picked: string[] = [];
	ui.shell.dock.slot("ask").set(() =>
		LiveVisualizer({
			model,
			onStop: () => {},
			onToggleMute: () => {},
			onPickDevice: kind => void picked.push(kind),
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
	model.setDevices({ input: "Desk Mic", output: "Headphones" });
	expect(ui.node("button", "mic").p.title).toContain("Desk Mic");
	expect(ui.node("button", "speaker").p.title).toContain("Headphones");
});

const TRANSCRIPT = "hello   world\nthis is a long transcript 日本語 ".repeat(5);

appSuite({
	dir: "apps/live-visualizer",
	mount() {
		const model = createLiveCallModel();
		const noop = () => {};
		return {
			view: () =>
				LiveVisualizer({ model, onStop: noop, onToggleMute: noop, onPickDevice: noop, stopKeys: ["ctrl+l"] }),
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

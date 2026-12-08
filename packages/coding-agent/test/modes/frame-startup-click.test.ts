/**
 * The prepainted frame draws the bar a fresh session will show before any session exists. The
 * session's bar takes over its nodes (Tern replays the entrance of a new one: the effort ring sweeps
 * from empty), and a click on the prediction lands once the interactive mode's input pipeline is ready.
 */
import { expect, it, vi } from "bun:test";
import { AppFrame } from "../../src/modes/interactive/frame";
import { predictedStatusLine } from "../../src/modes/interactive/status-prediction";
import type { ComposerBarRoutes } from "../../src/ui/status/composer-facts";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal } from "../helpers/mode-terminal";
import { nativeShell } from "../helpers/native-shell";

const prediction = predictedStatusLine(
	{
		settings: { preset: "default" },
		facts: {
			model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
			thinkingLevel: "high",
			usingSubscription: false,
			autoCompact: true,
			context: { tokens: 6_000, window: 200_000, percent: 3 },
		},
	},
	"/tmp",
);

/** The live session's routes, each a spy. */
function sessionRoutes() {
	return {
		"status.model": vi.fn(),
		"status.context": vi.fn(),
		"status.git": vi.fn(),
		"status.cost": vi.fn(),
		"status.usage": vi.fn(),
		"status.cache": vi.fn(),
		"status.path": vi.fn(),
		"status.tree": vi.fn(),
		"thinking.cycle": vi.fn(),
		"thinking.set": vi.fn(),
		"session.move": vi.fn(),
		"dictation.toggle": vi.fn(),
	} satisfies ComposerBarRoutes;
}

/** A natively rendered frame showing the startup prediction, as under Tern before the session loads. */
async function predictedFrame() {
	initTheme();
	const frame = new AppFrame({ version: "test", shape: "box", quiet: true });
	const ui = await nativeShell(frame.shell, {
		start: driver => frame.start({ resizeScrollback: "rebuild", driver }),
	});
	frame.setStatusLine(prediction, null);
	return { frame, ui };
}

it("replays the last click on the predicted bar once the session's input is ready", async () => {
	const { frame, ui } = await predictedFrame();
	await using _ui = ui;
	// The prediction's model chip is the live one: its chevron and click are there before the session.
	expect(ui.node("icon", "chev")).toBeDefined();
	ui.click("meter", "context");
	ui.click("row", "model");

	// What the interactive mode's constructor does; its input pipeline is not ready yet.
	const chip = ui.node("row", "model").id;
	const meter = ui.node("meter", "context").id;
	const routes = sessionRoutes();
	frame.setStatusLine(prediction, { actions: routes });
	expect(ui.node("row", "model").id).toBe(chip);
	expect(ui.node("meter", "context").id).toBe(meter);
	expect(routes["status.model"]).not.toHaveBeenCalled();

	frame.releaseStartupInput({ replay: true });
	expect(routes["status.model"]).toHaveBeenCalledTimes(1);
	expect(routes["status.context"]).not.toHaveBeenCalled();
	frame.releaseStartupInput({ replay: true });
	expect(routes["status.model"]).toHaveBeenCalledTimes(1);

	// Once the session routes the bar, a click goes straight through.
	ui.click("row", "model");
	expect(routes["status.model"]).toHaveBeenCalledTimes(2);
});

it("shows Persistent as a glyph alone and updates Tern's choices when the model changes", async () => {
	const { frame, ui } = await predictedFrame();
	await using _ui = ui;
	const actions = sessionRoutes();
	for (const compactThinkingLevel of [true, false]) {
		const levels = ["off", "auto", "high", "max", "persistent"];
		const settings = () => ({ ...prediction.settings(), compactThinkingLevel });
		frame.setStatusLine(
			{ settings, facts: () => ({ ...prediction.facts(), thinkingLevel: "persistent" }) },
			{ actions, effortLevels: () => levels },
		);
		expect(ui.node("effort").p).toMatchObject({ level: "persistent", levels });
		if (!compactThinkingLevel) expect(ui.node("row", "effort").c).toEqual([ui.node("effort").id]);
		frame.setStatusLine(
			{ settings, facts: prediction.facts },
			{ actions, effortLevels: () => ["off", "auto", "high"] },
		);
		expect(ui.node("effort").p).toMatchObject({ level: "high", levels: ["off", "auto", "high"] });
	}
});

it("drops a click on the predicted bar when the mode stops before its input is ready", async () => {
	const { frame, ui } = await predictedFrame();
	await using _ui = ui;
	ui.click("row", "model");
	const routes = sessionRoutes();
	frame.setStatusLine(prediction, { actions: routes });

	frame.releaseStartupInput();
	frame.releaseStartupInput({ replay: true });
	expect(routes["status.model"]).not.toHaveBeenCalled();
});

it("replays a terminal startup click on status.path through terminalActions instead of native actions", async () => {
	initTheme();
	const term = createModeTerminal({ columns: 100, rows: 20 });
	const frame = term.frame;
	frame.screen.set("fullscreen");
	frame.setShape("pi");
	frame.setStatusLine(prediction, null);
	await frame.start({ resizeScrollback: "rebuild" });
	try {
		await term.waitFor(rows => rows.some(row => row.includes("/tmp") && row.includes("Prophet 9")));
		const lines = term.screen();
		const row = lines.findIndex(line => line.includes("/tmp"));
		expect(row).toBeGreaterThan(-1);
		const col = Bun.stringWidth(lines[row]!.slice(0, lines[row]!.indexOf("/tmp")));
		term.mouse({ x: col + 1, y: row, button: "left", action: "press" });
		term.mouse({ x: col + 1, y: row, button: "left", action: "release" });
		await term.settle();

		const routes = sessionRoutes();
		const copyPath = vi.fn();
		frame.setStatusLine(prediction, {
			actions: routes,
			terminalActions: { "status.path": copyPath },
		});
		expect(copyPath).not.toHaveBeenCalled();
		expect(routes["status.path"]).not.toHaveBeenCalled();

		frame.releaseStartupInput({ replay: true });
		expect(copyPath).toHaveBeenCalledTimes(1);
		expect(routes["status.path"]).not.toHaveBeenCalled();
	} finally {
		await frame.shell.stop();
		term.dispose();
	}
});

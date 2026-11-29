import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { tuiSlash } from "../helpers/codingagen-29";

const MODELS = [
	{ provider: "anthropic", id: "claude-opus-4-5", contextWindow: 200_000 },
	{ provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
	{ provider: "openai", id: "gpt-5.2", contextWindow: 400_000 },
];

const harness = () =>
	tuiSlash({
		settings: Settings.isolated(),
		session: { scopedModels: [], modelRegistry: { getAll: () => MODELS, getAvailable: () => MODELS } },
		showModelSelector: vi.fn(),
		switchSessionModel: vi.fn(async () => {}),
	});

describe("/model and /switch slash commands", () => {
	it.each([
		// /model opens the setup picker for role and thinking assignment; /switch mirrors alt+p.
		["/model", []],
		["/switch", [{ temporaryOnly: true }]],
	])("%s opens its model selector", async (input, args) => {
		const h = harness();
		expect(await h.run(input)).toBe(true);
		expect(h.showModelSelector.mock.calls).toEqual([args]);
		expect(h.composer.setText).toHaveBeenCalledWith("");
	});

	it.each([
		["/switch sonnet:high", MODELS[1], "high"],
		["/switch ^anthropic/claude-sonnet-4-5:high", MODELS[1], "high"],
		["/switch @smol", MODELS[2], undefined],
	])("%s resolves the model and switches session-only", async (input, model, thinking) => {
		const h = harness();
		h.settings.setModelRole("smol", "openai/gpt-5.2");
		expect(await h.run(input)).toBe(true);
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.switchSessionModel).toHaveBeenCalledWith(model, thinking);
		expect(h.showModelSelector).not.toHaveBeenCalled();
	});

	it("/switch unknown surfaces an error without opening the picker or switching", async () => {
		const h = harness();
		await h.run("/switch nope-9000");
		expect(h.showError).toHaveBeenCalledWith("Unknown model: nope-9000");
		expect(h.switchSessionModel).not.toHaveBeenCalled();
		expect(h.showModelSelector).not.toHaveBeenCalled();
	});
});

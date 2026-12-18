import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { tuiSlash } from "../helpers/codingagen-29";

const MODELS = [
	{ provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-5", contextWindow: 200_000 },
	{ provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-4-5", contextWindow: 200_000 },
	{ provider: "openai", id: "gpt-5.2", contextWindow: 400_000 },
];

const harness = (settings = Settings.isolated()) =>
	tuiSlash({
		settings,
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
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it.each([
		["/switch sonnet:high", MODELS[1], "high", undefined],
		["/switch ^anthropic/claude-sonnet-4-5:high", MODELS[1], "high", undefined],
		["/switch @smol", MODELS[2], undefined, undefined],
		["/model sonnet:high", MODELS[1], "high", undefined],
		["/switch opus:fast:low", MODELS[0], "low", "fast"],
		["/model ^anthropic/claude-opus-4-5:low:std", MODELS[0], "low", "std"],
		["/model gpt-5.2:ultra", MODELS[2], undefined, "ultrafast"],
	])("%s resolves the model and switches session-only", async (input, model, thinking, speed) => {
		const h = harness();
		h.settings.setModelRole("smol", "openai/gpt-5.2");
		expect(await h.run(input)).toBe(true);
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.switchSessionModel).toHaveBeenCalledWith(model, thinking, speed);
		expect(h.showModelSelector).not.toHaveBeenCalled();
	});

	it("keeps the parent role on a typed quota-alias switch", async () => {
		const h = harness(
			Settings.isolated({
				modelRoles: { first: "openai/gpt-5.2", second: "other/gpt-5.2", pair: { "@first": 70, "@second": 40 } },
			}),
		);
		await h.run("/switch @pair");
		expect(h.switchSessionModel).toHaveBeenCalledWith(MODELS[2], undefined, undefined, "pair");
	});

	it("refuses a speed the model cannot run without switching", async () => {
		const h = harness();
		await h.run("/model opus:ultrafast");
		expect(h.showError).toHaveBeenCalledWith('anthropic/claude-opus-4-5 cannot run at the "ultrafast" speed.');
		expect(h.switchSessionModel).not.toHaveBeenCalled();
	});

	it("/switch unknown surfaces an error without opening the picker or switching", async () => {
		const h = harness();
		await h.run("/switch nope-9000");
		expect(h.showError).toHaveBeenCalledWith("Unknown model: nope-9000");
		expect(h.switchSessionModel).not.toHaveBeenCalled();
		expect(h.showModelSelector).not.toHaveBeenCalled();
	});
});

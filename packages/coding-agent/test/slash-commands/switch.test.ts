import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { tuiSlash } from "../helpers/codingagen-29";

const MODELS = [
	{ provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-5", contextWindow: 200_000 },
	{ provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-4-5", contextWindow: 200_000 },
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
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it.each([
		["/switch sonnet:high", MODELS[1], "high", undefined, true],
		["/switch ^anthropic/claude-sonnet-4-5:high", MODELS[1], "high", undefined, true],
		["/switch @smol", MODELS[2], undefined, undefined, false],
		// A role brings its own level; that is not the user's choice for the model.
		["/switch slow", MODELS[2], "high", undefined, false],
		// A level typed after the role is.
		["/switch @smol:high", MODELS[2], "high", undefined, true],
		["/switch slow:low", MODELS[2], "low", undefined, true],
		["/model sonnet:high", MODELS[1], "high", undefined, true],
		["/switch opus:fast:low", MODELS[0], "low", "fast", true],
		["/model ^anthropic/claude-opus-4-5:low:std", MODELS[0], "low", "std", true],
		// `:inherit` names no level; a role keeps its own.
		["/switch sonnet:inherit", MODELS[1], undefined, undefined, false],
		["/switch @slow:inherit", MODELS[2], "high", undefined, false],
		["/model gpt-5.2:ultra", MODELS[2], undefined, "ultrafast", false],
	])("%s resolves the model and switches session-only", async (input, model, thinking, speed, levelChosen) => {
		const h = harness();
		h.settings.setModelRole("smol", "openai/gpt-5.2");
		h.settings.setModelRole("slow", "openai/gpt-5.2:high");
		expect(await h.run(input)).toBe(true);
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.switchSessionModel).toHaveBeenCalledWith(model, { thinkingLevel: thinking, speed, levelChosen });
		expect(h.showModelSelector).not.toHaveBeenCalled();
	});

	it.each(["/switch", "/model"])(
		"%s with the id of an absent model ending in :max does not count as a typed level",
		async command => {
			const h = harness();
			const literal = { ...MODELS[2], provider: "router", id: "gpt-5.2:max" };
			h.session.modelRegistry.getAll = () => [...MODELS, literal];
			await h.run(`${command} gpt-5.2:max`);
			expect(h.switchSessionModel).toHaveBeenCalledWith(MODELS[2], {
				thinkingLevel: "max",
				speed: undefined,
				levelChosen: false,
			});
		},
	);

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

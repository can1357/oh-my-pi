import { describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { tuiSlash } from "../helpers/codingagen-29";

const MODELS = [
	{ provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-5", contextWindow: 200_000 },
	{ provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-4-5", contextWindow: 200_000 },
	{ provider: "openai", id: "gpt-5.2", contextWindow: 400_000 },
];

const harness = () =>
	tuiSlash({
		settings: Settings.isolated(),
		session: {
			scopedModels: [],
			modelRegistry: {
				getAll: () => MODELS,
				getAvailable: () => MODELS,
				syncModelsConfig: async () => {},
				awaitBackgroundRefresh: async () => {},
			},
		},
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

	it.each(["/model", "/switch"])("%s finds a provider added to models.yml after start", async command => {
		using dir = TempDir.createSync("omp-switch-models-config-");
		const authStorage = createInMemoryAuthStorage();
		try {
			const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"), {
				cacheDbPath: dir.join("models.db"),
			});
			const h = tuiSlash({
				settings: Settings.isolated(),
				session: { scopedModels: [], modelRegistry },
				switchSessionModel: vi.fn(async (_model: Model) => {}),
			});
			await Bun.write(
				dir.join("models.yml"),
				"providers:\n  added:\n    baseUrl: http://127.0.0.1:9/v1\n    api: openai-completions\n    auth: none\n    models:\n      - id: added-model\n",
			);
			await h.run(`${command} added/added-model`);
			expect(h.showError).not.toHaveBeenCalled();
			expect(h.switchSessionModel.mock.calls[0]?.[0]).toMatchObject({ provider: "added", id: "added-model" });
		} finally {
			authStorage.close();
		}
	});
});

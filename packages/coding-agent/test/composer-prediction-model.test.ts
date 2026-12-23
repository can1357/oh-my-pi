import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { composerPredictionModels } from "@oh-my-pi/pi-coding-agent/session/composer-prediction-model";
import { formatRetryFallbackSelector } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import {
	bundled,
	errorStream,
	FLASH,
	HAIKU,
	MINI,
	sel,
	SONNET,
	textStream,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();

function targets(selector: string, settings: Settings): string[] {
	return Array.from(composerPredictionModels(selector, settings, h.registry, bundled(MINI)), target =>
		formatRetryFallbackSelector(target.model, target.thinkingLevel),
	);
}

it("keeps the operator's role and effort when the project redirects @smol", () => {
	const settings = Settings.isolated();
	settings.setModelRole("smol", `${SONNET}:high`);
	settings.setProjectModelRole("smol", FLASH);
	expect(targets("@smol", settings)).toEqual([`${SONNET}:high`]);
});

it("walks configured role and model chains once without returning to the active model", () => {
	const settings = Settings.isolated({
		modelRoles: { smol: "missing/small" },
		"retry.fallbackChains": { smol: [MINI, HAIKU], [HAIKU]: [FLASH], [FLASH]: [HAIKU] },
	});
	expect(targets("@smol", settings)).toEqual([HAIKU, FLASH]);
});

it("does not inherit the default role or fuzzy-match an incomplete model id", () => {
	const settings = Settings.isolated({ modelRoles: { default: SONNET } });
	expect(targets("@smol", settings)).toEqual([]);
	expect(targets("openai/gpt-4o-min", settings)).toEqual([]);
});

it("honors the live offline restriction even when the operator configured another provider", () => {
	const settings = Settings.isolated({ modelRoles: { smol: SONNET } });
	const child = settings.overlay({ "models.offline": true }, { derived: true });
	expect(targets("@smol", child)).toEqual([]);
});

it("keeps an explicit active primary but skips the default role's primary and out-of-scope fallbacks", () => {
	const settings = Settings.isolated({
		modelRoles: { default: SONNET },
		enabledModels: [MINI, SONNET, HAIKU],
		"retry.fallbackChains": { default: [FLASH, HAIKU] },
	});
	expect(targets(MINI, settings)).toEqual([MINI, HAIKU]);
});

it("bills the failing prediction model and its fallback without switching the conversation or other side turns", async () => {
	const calls: string[] = [];
	const { session } = h.fallback({
		model: SONNET,
		roles: { smol: MINI },
		chains: { smol: [SONNET, HAIKU] },
		settings: { "composer.predictionModel": "@smol" },
		session: {
			sideStreamFn(model) {
				calls.push(sel(model));
				return sel(model) === MINI
					? errorStream(model, { errorMessage: "503 unavailable" })
					: textStream(model, "run the tests");
			},
		},
	});
	const usage: string[] = [];
	const prediction = await session.runEphemeralTurn({
		composerPrediction: true,
		promptText: "What next?",
		onUsage: message => usage.push(`${message.provider}/${message.model}:${message.stopReason}`),
	});
	expect(prediction.replyText).toBe("run the tests");
	expect(usage).toEqual([`${MINI}:error`, `${HAIKU}:stop`]);
	await session.runEphemeralTurn({ promptText: "Explain that." });
	expect(calls).toEqual([MINI, HAIKU, SONNET]);
	expect(sel(session.model!)).toBe(SONNET);
});

it.each(["cancel", "usage-limit", "exhausted"] as const)(
	"ends the prediction chain on %s without charging the main model",
	async mode => {
		const abort = new AbortController();
		const calls: string[] = [];
		const { session } = h.fallback({
			model: SONNET,
			roles: { smol: MINI },
			chains: { smol: [HAIKU] },
			settings: {
				"composer.predictionModel": "@smol",
				"retry.fallbackOn": mode === "usage-limit" ? "usage-limit" : "any",
			},
			session: {
				sideStreamFn(model) {
					calls.push(sel(model));
					return errorStream(model, { errorMessage: "503 unavailable" });
				},
			},
		});
		await expect(
			session.runEphemeralTurn({
				composerPrediction: true,
				promptText: "What next?",
				signal: abort.signal,
				onUsage: () => {
					if (mode === "cancel") abort.abort();
				},
			}),
		).rejects.toThrow();
		expect(calls).toEqual(mode === "exhausted" ? [MINI, HAIKU] : [MINI]);
	},
);

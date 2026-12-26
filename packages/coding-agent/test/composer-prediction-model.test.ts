import { expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { composerPredictionModels } from "@oh-my-pi/pi-coding-agent/session/composer-prediction-model";
import { formatRetryFallbackSelector } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import {
	bundled,
	errorStream,
	FLASH,
	GPT4O,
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

it("expands a shared wildcard for the second source when only its id exists at the destination", () => {
	const first = "openrouter/anthropic/claude-sonnet-4.5";
	const second = `openrouter/${GPT4O}`;
	const settings = Settings.isolated({
		modelRoles: { smol: `${first},${second}` },
		"retry.fallbackChains": { "openrouter/*": ["openai/*"] },
	});
	expect(targets("@smol", settings)).toEqual([first, second, GPT4O]);
});

it("tries the local tiny primary before an online fallback and skips speech models", () => {
	const tiny = "local/lfm2.5-230m";
	const settings = Settings.isolated({
		modelRoles: { tiny },
		"retry.fallbackChains": { tiny: ["local/phonon-31m", HAIKU] },
	});
	expect(targets("@tiny", settings)).toEqual([tiny, HAIKU]);
});

it.each(["retry.enabled", "retry.modelFallback"])("requires both policies to permit %s", key => {
	const settings = Settings.isolated({ "retry.fallbackChains": { [SONNET]: [HAIKU] } });
	expect(targets(SONNET, settings.overlay({ [key]: false }, { derived: true }))).toEqual([SONNET]);
	const operator = settings.overlay({ [key]: false });
	expect(targets(SONNET, operator.overlay({ [key]: true }, { derived: true }))).toEqual([SONNET]);
});

it("restricts prediction to models enabled by both the operator and the live settings", () => {
	const settings = Settings.isolated({
		enabledModels: [SONNET, HAIKU],
		"retry.fallbackChains": { [SONNET]: [FLASH, HAIKU] },
	});
	const child = settings.overlay({ enabledModels: [FLASH, HAIKU] }, { derived: true });
	expect(targets(SONNET, child)).toEqual([HAIKU]);
});

it("skips providers disabled by either the operator or the live settings", () => {
	const settings = Settings.isolated({
		disabledProviders: ["anthropic"],
		"retry.fallbackChains": { [SONNET]: [FLASH, GPT4O] },
	});
	const child = settings.overlay({ disabledProviders: ["google"] }, { derived: true });
	expect(targets(SONNET, child)).toEqual([GPT4O]);
});

it("does not inherit the default role or fuzzy-match an incomplete model id", () => {
	const settings = Settings.isolated({ modelRoles: { default: SONNET } });
	expect(targets("@smol", settings)).toEqual([]);
	expect(targets("openai/gpt-4o-min", settings)).toEqual([]);
});

it.each([
	["@smol:low", `${SONNET}:low`],
	["@nested", `${SONNET}:low`],
	["@nested:medium", `${SONNET}:medium`],
	["pi/smol", `${SONNET}:high`],
	["@bare", SONNET],
	["@bare:low", `${SONNET}:low`],
	["claude-sonnet-4-5:high", `${SONNET}:high`],
])("resolves the role selector %s as %s", (selector, expected) => {
	const settings = Settings.isolated({
		// Several providers carry this id; keep the pick deterministic.
		modelProviderOrder: ["anthropic"],
		modelRoles: { smol: `${SONNET}:high`, nested: "@smol:low", bare: "claude-sonnet-4-5" },
	});
	expect(targets(selector, settings)).toEqual([expected]);
});

it("walks a role's fallback chain when the selector carries a thinking level", () => {
	const settings = Settings.isolated({
		modelRoles: { smol: SONNET },
		"retry.fallbackChains": { smol: [HAIKU] },
	});
	expect(targets("@smol:low", settings)).toEqual([`${SONNET}:low`, `${HAIKU}:low`]);
});

it("ends a cyclic role and does not fuzzy-match a bare id", () => {
	const settings = Settings.isolated({ modelRoles: { smol: "@slow:low", slow: "@smol", partial: "claude-sonnet" } });
	expect(targets("@smol", settings)).toEqual([]);
	expect(targets("@partial", settings)).toEqual([]);
});

it("does not let a project move a bare id to another provider by disabling the preferred one", () => {
	const shared = { ...bundled(SONNET), provider: "openai" };
	const getAvailable = h.registry.getAvailable.bind(h.registry);
	const settings = Settings.isolated({
		modelProviderOrder: ["anthropic"],
		modelRoles: { smol: "claude-sonnet-4-5" },
	});
	const child = settings.overlay({ disabledProviders: ["anthropic"] }, { derived: true });
	// The registry already hides providers the live settings disable.
	const spy = vi
		.spyOn(h.registry, "getAvailable")
		.mockImplementation(kind => [...getAvailable(kind).filter(model => model.provider !== "anthropic"), shared]);
	try {
		expect(targets("@smol", child)).toEqual([]);
	} finally {
		spy.mockRestore();
	}
	const operator = settings.overlay({ disabledProviders: ["anthropic"] });
	const operatorSpy = vi
		.spyOn(h.registry, "getAvailable")
		.mockImplementation(kind => [...getAvailable(kind).filter(model => model.provider !== "anthropic"), shared]);
	try {
		expect(targets("@smol", operator)).toEqual(["openai/claude-sonnet-4-5"]);
	} finally {
		operatorSpy.mockRestore();
	}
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

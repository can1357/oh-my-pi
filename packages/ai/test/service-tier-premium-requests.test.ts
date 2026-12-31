import { describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import {
	coerceServiceTierByFamily,
	getPremiumServiceTierRequests,
	parseServiceTier,
	realizesPriorityServiceTier,
	resolveModelServiceTier,
	serviceTierFamily,
	serviceTierOffersByAccount,
	shouldSendServiceTier,
} from "@oh-my-pi/pi-ai/types";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";

const m = (provider: string, api: Api, id: string) => ({
	provider,
	api,
	id,
	identity: classifyModel(provider, id),
});

const openai = m("openai", "openai-responses", "gpt-5");
const codex = m("openai-codex", "openai-codex-responses", "gpt-5.5");
const anthropic = m("anthropic", "anthropic-messages", "claude-opus-4-6");
const vertexClaude = m("google-vertex", "anthropic-messages", "claude-opus-4-6");
const gemini = m("google", "google-generative-ai", "gemini-3-flash");
const vertexGemini = m("google-vertex", "google-vertex", "gemini-3-flash");
const fireworks = m("fireworks", "openai-completions", "qwen3");
const fireworksOpenAI = m("fireworks", "openai-completions", "gpt-oss-120b");
const orOpenAI = m("openrouter", "openai-responses", "openai/gpt-5.5");
const orGoogle = m("openrouter", "openai-completions", "google/gemini-3-flash");
const orAnthropic = m("openrouter", "openai-completions", "anthropic/claude-opus-4-6");
const customOpenAI = m("custom-relay", "openai-completions", "gpt-5.5");
const customCodex = m("custom-relay", "openai-codex-responses", "gpt-5.5");
const customOpenAIAliases = ["gpt-4o", "o3", "o4-mini", "codex-mini-latest"].map(id =>
	m("custom-relay", "openai-responses", id),
);
const unlisted = { ...codex, serviceTiers: ["ultrafast"] };
const unreported = { ...codex, serviceTiers: [] };
const offered = { ...codex, serviceTiers: ["priority", "ultrafast"] };

it.each([
	["openai", [openai, codex, customOpenAI, customCodex, orOpenAI, ...customOpenAIAliases]],
	["anthropic", [anthropic, vertexClaude, orAnthropic]],
	["google", [gemini, vertexGemini, orGoogle]],
	[undefined, [fireworks, fireworksOpenAI, m("openrouter", "openai-completions", "z-ai/glm-4.7")]],
] as const)("classifies service tier family %s", (family, models) => {
	for (const model of models) expect(serviceTierFamily(model)).toBe(family);
});

describe("serviceTierOffersByAccount", () => {
	it("judges each account by its own advertised tiers, not the model's union", () => {
		const model = {
			...codex,
			serviceTiers: ["priority", "ultrafast"],
			accountAccess: {
				"acct-pro": { serviceTiers: ["priority", "ultrafast"] },
				"acct-plus": { serviceTiers: ["priority"] },
				// No list reported: keeps `/fast`, never Ultrafast.
				"acct-silent": {},
			},
		};

		expect(serviceTierOffersByAccount(model, "ultrafast")).toEqual({
			"acct-pro": true,
			"acct-plus": false,
			"acct-silent": false,
		});
		expect(serviceTierOffersByAccount(model, "priority")).toEqual({
			"acct-pro": true,
			"acct-plus": true,
			"acct-silent": true,
		});
	});

	it("has no verdict for an account discovery did not ask", () => {
		const accountAccess = { asked: { serviceTiers: ["priority"] }, idle: { unasked: true } } as const;
		expect(serviceTierOffersByAccount({ ...codex, accountAccess }, "ultrafast")).toEqual({ asked: false });
	});

	it("has no verdict when discovery recorded no per-account tier list", () => {
		expect(serviceTierOffersByAccount({ ...codex, accountAccess: { a: {}, b: {} } }, "ultrafast")).toBeUndefined();
		expect(serviceTierOffersByAccount(codex, "ultrafast")).toBeUndefined();
	});
});

it("chooses the configured tier by family and never invents one", () => {
	const tiers = { openai: "priority", anthropic: "priority", google: "flex" } as const;
	for (const [model, expected] of [
		[customCodex, "priority"],
		[gemini, "flex"],
		[orAnthropic, "priority"],
		[fireworksOpenAI, undefined],
	] as const) {
		expect(resolveModelServiceTier(tiers, model)).toBe(expected);
	}
	expect(resolveModelServiceTier(undefined, openai)).toBeUndefined();
	expect(resolveModelServiceTier({ google: "priority" }, openai)).toBeUndefined();
});

it("resolves only the exact speed offered by the pass, even with inherited family preferences", () => {
	const sol = m("stencil", "openai-responses", "openai/gpt-6.2-sol");
	const opus = m("stencil", "anthropic-messages", "anthropic/claude-opus-5-5");
	for (const serviceTiers of [undefined, [], ["priority"], ["ultrafast"], ["priority", "ultrafast"]]) {
		const model = { ...sol, serviceTiers };
		for (const tier of ["priority", "ultrafast"] as const) {
			expect(resolveModelServiceTier({ openai: tier }, model)).toBe(serviceTiers?.includes(tier) ? tier : undefined);
		}
		expect(resolveModelServiceTier({ openai: "flex" }, model)).toBeUndefined();
		expect(resolveModelServiceTier({}, model)).toBeUndefined();
	}
	expect(realizesPriorityServiceTier("priority", opus)).toBe(false);
	expect(realizesPriorityServiceTier("priority", { ...opus, serviceTiers: ["priority"] })).toBe(true);
	// Gemini rides chat completions on the pass, so only its lineage names the family.
	const neon = m("stencil", "openai-completions", "google/gemini-4-neon");
	expect(resolveModelServiceTier({ google: "priority" }, neon)).toBeUndefined();
	expect(resolveModelServiceTier({ google: "priority" }, { ...neon, serviceTiers: ["priority"] })).toBe("priority");
	expect(parseServiceTier("fast")).toBe("priority");
});

it("degrades an Ultrafast selection to Fast only where the model realizes Fast", () => {
	const ultrafast = { openai: "ultrafast" } as const;
	// First-party OpenAI takes it, and a model whose discovery lists it sends it.
	expect(resolveModelServiceTier(ultrafast, openai)).toBe("ultrafast");
	expect(resolveModelServiceTier(ultrafast, offered)).toBe("ultrafast");
	// No Fast to fall back to: the selection stands and the wire gate drops it.
	expect(resolveModelServiceTier(ultrafast, unlisted)).toBe("ultrafast");
	expect(resolveModelServiceTier(ultrafast, unreported)).toBe("priority");
	expect(resolveModelServiceTier(ultrafast, customCodex)).toBe("priority");
	expect(resolveModelServiceTier(ultrafast, customOpenAIAliases[0])).toBe("priority");
	expect(resolveModelServiceTier(ultrafast, anthropic)).toBeUndefined();
});

it.each([
	["OpenAI", "openai", ["default", "flex", "priority", "scale", "ultrafast"], ["auto", undefined, null]],
	["Codex", "openai-codex", ["default", "flex", "priority", "scale", "ultrafast"], ["auto"]],
	["custom relay", customOpenAI, ["default", "priority", "scale"], ["auto", "ultrafast"]],
	["custom Codex", customCodex, ["priority"], ["ultrafast"]],
	["OpenRouter", "openrouter", ["flex"], ["default", "ultrafast"]],
	["Google", "google", ["flex", "priority"], ["scale", "ultrafast"]],
	["Vertex", "google-vertex", ["priority"], ["flex"]],
	["Fireworks", { ...fireworksOpenAI, serviceTiers: ["ultrafast"] }, ["priority"], ["flex", "ultrafast"]],
	["Nexus: no lane", { ...fireworksOpenAI, provider: "fireworks-nexus" }, [], ["priority"]],
	[
		"Nexus: priority lane",
		{ ...fireworksOpenAI, provider: "fireworks-nexus", serviceTiers: ["priority"] },
		["priority"],
		["flex", "ultrafast"],
	],
	["Anthropic", "anthropic", [], ["priority"]],
	["Codex: discovery absent", codex, ["priority"], ["ultrafast", "auto"]],
	["Codex: empty list", unreported, ["priority"], ["ultrafast"]],
	["Codex: priority only", { ...codex, serviceTiers: ["priority"] }, ["priority"], ["ultrafast"]],
	["Codex: ultrafast only", unlisted, ["ultrafast", "default", "flex"], ["priority", "scale"]],
	["Codex: both advertised", offered, ["priority", "ultrafast"], []],
	["relay: advertised", { ...customCodex, serviceTiers: ["ultrafast"] }, ["ultrafast"], []],
] as const)("filters %s request tiers", (_, provider, accepted, rejected) => {
	for (const tier of accepted) expect(shouldSendServiceTier(tier, provider)).toBe(true);
	for (const tier of rejected) expect(shouldSendServiceTier(tier, provider)).toBe(false);
});

it.each([
	[openai, true, 1],
	[codex, true, 1],
	[unreported, true, 1],
	[unlisted, false, 0],
	[anthropic, true, 1],
	[vertexClaude, false, 0],
	[gemini, true, 1],
	[vertexGemini, true, 1],
	[fireworks, true, 0],
	[fireworksOpenAI, true, 0],
	[orOpenAI, true, 0],
	[orGoogle, true, 0],
	[orAnthropic, false, 0],
	[customCodex, true, 0],
] as const)("separates priority realization from billing for $provider/$id", (model, realized, billed) => {
	expect(realizesPriorityServiceTier("priority", model)).toBe(realized);
	expect(getPremiumServiceTierRequests("priority", model)).toBe(billed);
});

it("classifies a Devin model advertising priority via serviceTiers without a priorityLane", () => {
	const gatewayDevin = { ...m("devin", "devin-agent", "claude-opus-5"), serviceTiers: ["priority"] };
	expect(serviceTierFamily(gatewayDevin)).toBe("devin");
	expect(realizesPriorityServiceTier("priority", gatewayDevin)).toBe(true);
	expect(realizesPriorityServiceTier("priority", m("devin", "devin-agent", "claude-opus-5"))).toBe(false);
});

const proxy = m("claude-proxy", "anthropic-messages", "claude-opus-4-6");

it.each([
	["an explicit first-party opt-out", anthropic, { firstPartyProvider: false }, false],
	["a first-party alias", proxy, { firstPartyProvider: true }, true],
	["a third-party host", proxy, { firstPartyProvider: false }, false],
	["a model that always sends Fast", proxy, { firstPartyProvider: false, fastMode: true }, false],
	["a first-party model that always sends Fast", anthropic, { firstPartyProvider: true, fastMode: true }, false],
] as const)("realizes priority by resolved Anthropic compat on %s", (_case, model, compat, realized) => {
	expect(realizesPriorityServiceTier("priority", { ...model, compat: compat as Model["compat"] })).toBe(realized);
});

it.each([
	[anthropic, true],
	[proxy, false],
])("falls back to the provider for Fast on $provider without compat", (model, realized) => {
	expect(realizesPriorityServiceTier("priority", model)).toBe(realized);
});

it.each([
	[
		"priority",
		{ ...m("stencil", "anthropic-messages", "anthropic/claude-opus-5-5"), serviceTiers: ["priority"] },
		0,
		1,
	],
	["ultrafast", { ...m("stencil", "openai-responses", "openai/gpt-6.2-sol"), serviceTiers: ["ultrafast"] }, 0, 1],
	["default", m("stencil", "openai-responses", "openai/gpt-6.2-sol"), 0, 0],
	["ultrafast", openai, 1, 1],
	["ultrafast", codex, 0, 1],
	["ultrafast", offered, 1, 1],
	["ultrafast", customOpenAI, 0, 0],
	["ultrafast", orOpenAI, 0, 0],
	["ultrafast", gemini, 0, 0],
	["priority", unlisted, 0, 1],
	["priority", orOpenAI, 0, 0],
	["default", openai, 0, 0],
	["flex", openai, 0, 0],
	[undefined, openai, 0, 0],
] as const)("counts requested vs recorded %s premium traffic for $provider", (tier, model, requested, served) => {
	expect(getPremiumServiceTierRequests(tier, model)).toBe(requested);
	expect(getPremiumServiceTierRequests(tier, model, { served: true })).toBe(served);
	if (tier !== "priority") expect(realizesPriorityServiceTier(tier, model)).toBe(false);
});

it.each([
	["priority", { openai: "priority", anthropic: "priority", google: "priority" }],
	["openai-only", { openai: "priority" }],
	["claude-only", { anthropic: "priority" }],
	["flex", { openai: "flex" }],
	["none", undefined],
	[null, undefined],
	[
		{ openai: "priority", anthropic: "bogus", google: "flex" },
		{ openai: "priority", google: "flex" },
	],
	[{ openai: "bogus" }, undefined],
] as const)("coerces service-tier preferences %j", (value, expected) => {
	expect(coerceServiceTierByFamily(value)).toEqual(expected);
});

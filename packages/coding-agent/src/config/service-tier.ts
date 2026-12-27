import type { Model, ServiceTier, ServiceTierByFamily, ServiceTierFamily } from "@oh-my-pi/pi-ai";
// Setting declarations (`session/settings.ts`) pull this module into CLI startup; import the classifier
// from the dependency-free types module so the `pi-ai` index (and the native
// addon behind it) stays lazy.
import {
	realizesPriorityServiceTier,
	resolveModelServiceTier,
	SERVICE_TIER_FAMILIES,
	serviceTierFamily,
	shouldSendServiceTier,
} from "@oh-my-pi/pi-ai/types";
import type { SubmenuOption } from "./settings-defs";

/** Service tiers that the session displays as Fast or Ultrafast. */
export type FastServiceTier = "priority" | "ultrafast";

/**
 * Per-family service-tier setting values. `"none"` is the omit-the-parameter
 * sentinel; the rest mirror the wire {@link ServiceTier} values each provider
 * family actually realizes. OpenAI accepts the full set; Anthropic realizes
 * only `priority` (fast mode); Google (Gemini API + Vertex) realizes
 * `flex`/`priority`; Devin realizes only `priority` (its models' fast lanes).
 */
export const SERVICE_TIER_OPENAI_VALUES = [
	"none",
	"auto",
	"default",
	"flex",
	"scale",
	"priority",
	"ultrafast",
] as const;
export const SERVICE_TIER_ANTHROPIC_VALUES = ["none", "priority"] as const;
export const SERVICE_TIER_GOOGLE_VALUES = ["none", "flex", "priority"] as const;
export const SERVICE_TIER_DEVIN_VALUES = ["none", "priority"] as const;

export type ServiceTierOpenAISettingValue = (typeof SERVICE_TIER_OPENAI_VALUES)[number];
export type ServiceTierAnthropicSettingValue = (typeof SERVICE_TIER_ANTHROPIC_VALUES)[number];
export type ServiceTierGoogleSettingValue = (typeof SERVICE_TIER_GOOGLE_VALUES)[number];
export type ServiceTierDevinSettingValue = (typeof SERVICE_TIER_DEVIN_VALUES)[number];

/** Whether a runtime value is a supported OpenAI service-tier setting. */
export function isServiceTierOpenAISettingValue(value: string): value is ServiceTierOpenAISettingValue {
	return SERVICE_TIER_OPENAI_VALUES.some(tier => tier === value);
}

/** Whether a runtime value names a provider family with an independent service-tier knob. */
export function isServiceTierFamily(value: unknown): value is ServiceTierFamily {
	return SERVICE_TIER_FAMILIES.some(family => family === value);
}

/** Whether a runtime value is a supported service tier for one provider family. */
export function isServiceTierForFamily(family: string, tier: unknown): tier is ServiceTier {
	if (typeof tier !== "string" || tier === "none") return false;
	let values: readonly string[];
	switch (family) {
		case "openai":
			values = SERVICE_TIER_OPENAI_VALUES;
			break;
		case "anthropic":
			values = SERVICE_TIER_ANTHROPIC_VALUES;
			break;
		case "google":
			values = SERVICE_TIER_GOOGLE_VALUES;
			break;
		case "devin":
			values = SERVICE_TIER_DEVIN_VALUES;
			break;
		default:
			return false;
	}
	return values.includes(tier);
}

/**
 * Inherit-capable single value for the subagent/advisor tiers. The chosen tier
 * is broadcast across families and applied to whichever family the spawned
 * model belongs to (clamped to what that family realizes); `"inherit"` defers
 * to the main agent's live per-family selection.
 */
export const SERVICE_TIER_INHERIT_SETTING_VALUES = [
	"inherit",
	"none",
	"auto",
	"default",
	"flex",
	"scale",
	"priority",
	"ultrafast",
] as const;

export type ServiceTierInheritSettingValue = (typeof SERVICE_TIER_INHERIT_SETTING_VALUES)[number];

/** Whether a runtime value is valid for an inherit-capable service-tier setting. */
export function isServiceTierInheritSettingValue(value: unknown): value is ServiceTierInheritSettingValue {
	return typeof value === "string" && SERVICE_TIER_INHERIT_SETTING_VALUES.some(serviceTier => serviceTier === value);
}

/**
 * Validate the sparse exact-agent-name tier map used by task dispatch. An absent
 * or empty (`null`) mapping means no overrides; any other non-mapping container is
 * a config typo that would otherwise silently disable every override.
 */
export function validateAgentServiceTierOverrides(value: unknown): Record<string, ServiceTierInheritSettingValue> {
	const overrides: Record<string, ServiceTierInheritSettingValue> = {};
	if (value === undefined || value === null) return overrides;
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new Error(
			`Invalid task.agentServiceTierOverrides: expected a map of agent name to service tier, got ${Array.isArray(value) ? "an array" : `a ${typeof value}`}.`,
		);
	}
	for (const [agentName, setting] of Object.entries(value)) {
		if (!isServiceTierInheritSettingValue(setting)) {
			throw new Error(
				`Invalid service tier for task.agentServiceTierOverrides.${agentName}: ${String(setting)}. Expected one of: ${SERVICE_TIER_INHERIT_SETTING_VALUES.join(", ")}.`,
			);
		}
		overrides[agentName] = setting;
	}
	return overrides;
}

export const SERVICE_TIER_OPENAI_OPTIONS: ReadonlyArray<SubmenuOption<ServiceTierOpenAISettingValue>> = [
	{ value: "none", label: "None", description: "Omit service_tier (standard processing)" },
	{ value: "auto", label: "Auto", description: "Provider default tier selection" },
	{ value: "default", label: "Default", description: "Standard priority processing" },
	{ value: "flex", label: "Flex", description: "Lower cost, higher latency when available" },
	{ value: "scale", label: "Scale", description: "Scale Tier credits when available" },
	{ value: "priority", label: "Priority", description: "Faster, higher cost (premium request)" },
	{
		value: "ultrafast",
		label: "Ultrafast",
		description: "Lowest-latency serving; OpenAI API preview access, or Codex and relay models that advertise it",
	},
];

export const SERVICE_TIER_ANTHROPIC_OPTIONS: ReadonlyArray<SubmenuOption<ServiceTierAnthropicSettingValue>> = [
	{ value: "none", label: "None", description: "Standard processing" },
	{
		value: "priority",
		label: "Priority",
		description: 'Fast mode (`speed: "fast"`) on supported direct Claude models; ignored on Bedrock/Vertex',
	},
];

export const SERVICE_TIER_GOOGLE_OPTIONS: ReadonlyArray<SubmenuOption<ServiceTierGoogleSettingValue>> = [
	{ value: "none", label: "None", description: "Standard processing" },
	{ value: "flex", label: "Flex", description: "Lower cost, higher latency (Gemini API + Vertex)" },
	{ value: "priority", label: "Priority", description: "Faster, higher reliability (Gemini API + Vertex)" },
];

export const SERVICE_TIER_DEVIN_OPTIONS: ReadonlyArray<SubmenuOption<ServiceTierDevinSettingValue>> = [
	{ value: "none", label: "None", description: "Standard lanes" },
	{
		value: "priority",
		label: "Priority",
		description: "Fast lanes (`-fast`/`-priority`/`-lightning`) where a model has one",
	},
];

export const SERVICE_TIER_INHERIT_OPTIONS: ReadonlyArray<SubmenuOption<ServiceTierInheritSettingValue>> = [
	{ value: "inherit", label: "Inherit", description: "Match the main agent's live per-family tiers" },
	{ value: "none", label: "None", description: "Standard processing" },
	{ value: "auto", label: "Auto", description: "Provider default tier selection (OpenAI family)" },
	{ value: "default", label: "Default", description: "Standard priority processing (OpenAI family)" },
	{ value: "flex", label: "Flex", description: "Flexible capacity tier (OpenAI/Google families)" },
	{ value: "scale", label: "Scale", description: "Scale Tier credits (OpenAI family)" },
	{ value: "priority", label: "Priority", description: "Priority on every supported family of the spawned model" },
	{ value: "ultrafast", label: "Ultrafast", description: "Ultrafast serving (OpenAI family, where available)" },
];

/** Map a per-family setting value to a wire {@link ServiceTier}, or `undefined` to omit. */
export function serviceTierSettingToTier(value: string): ServiceTier | undefined {
	if (value === "none" || value === "" || value === "inherit") return undefined;
	return value as ServiceTier;
}

/** Assemble the per-family tier map from the `tier.<family>` setting values; read it through `cfgTiers`. */
export function buildServiceTierByFamily(values: Readonly<Record<ServiceTierFamily, string>>): ServiceTierByFamily {
	const out: ServiceTierByFamily = {};
	for (const family of SERVICE_TIER_FAMILIES) {
		const tier = serviceTierSettingToTier(values[family]);
		if (tier) out[family] = tier;
	}
	return out;
}

/**
 * Broadcast a single chosen tier across families, clamped to what each family
 * realizes: OpenAI takes any tier, Anthropic and Devin only `priority`, Google only
 * `flex`/`priority`. Used by the subagent/advisor single-value settings and the
 * `omp bench --service-tier` flag, which apply one tier to whatever family the
 * target model belongs to.
 */
export function serviceTierForAllFamilies(tier: ServiceTier | undefined): ServiceTierByFamily {
	if (!tier) return {};
	const out: ServiceTierByFamily = { openai: tier };
	if (tier === "priority") {
		out.anthropic = "priority";
		out.devin = "priority";
	}
	if (tier === "flex" || tier === "priority") out.google = tier;
	return out;
}

/**
 * Resolve a subagent/advisor service-tier setting to a per-family map.
 *
 * - A concrete tier is broadcast across families (see
 *   {@link serviceTierForAllFamilies}).
 * - `"none"` yields an empty map.
 * - `"inherit"` defers to `inherited` — the parent's live per-family tiers when
 *   a live session supplied them, else the empty map.
 */
export function resolveSubagentServiceTier(setting: string, inherited: ServiceTierByFamily): ServiceTierByFamily {
	if (setting === "inherit") return inherited;
	return serviceTierForAllFamilies(serviceTierSettingToTier(setting));
}

const MODEL_SPEEDS = ["fast", "ultrafast", "slow", "std"] as const;

/** A `:<speed>` selector suffix (`^opus:fast`, `--model opus:fast`): the service tier the model runs on. */
export type ModelSpeed = (typeof MODEL_SPEEDS)[number];

/** Service-tier setting each speed selects for the model's family; `std` clears it. */
export const MODEL_SPEED_TIERS: Readonly<Record<ModelSpeed, ServiceTierInheritSettingValue>> = {
	fast: "priority",
	ultrafast: "ultrafast",
	slow: "flex",
	std: "none",
};

/** Parse a `:<speed>` segment, accepting unambiguous abbreviations of two or more characters like efforts do. */
export function parseModelSpeed(value: string): ModelSpeed | undefined {
	const exact = MODEL_SPEEDS.find(speed => speed === value);
	if (exact || value.length < 2) return exact;
	const matches = MODEL_SPEEDS.filter(speed => speed.startsWith(value));
	return matches.length === 1 ? matches[0] : undefined;
}

/** Speeds `model` realizes, in suffix-completion order. */
export function supportedModelSpeeds(model: Model): ModelSpeed[] {
	return MODEL_SPEEDS.filter(speed => realizesServiceTierSetting(MODEL_SPEED_TIERS[speed], model));
}

/** Why `model` cannot run `speed`, or `undefined` when it can. */
export function modelSpeedError(model: Model, speed: ModelSpeed): string | undefined {
	if (supportedModelSpeeds(model).includes(speed)) return undefined;
	return `${model.provider}/${model.id} cannot run at the "${speed}" speed.`;
}

/**
 * Whether setting `model`'s family tier to `setting` changes what it sends: the model needs a tier
 * family, and a concrete tier needs that family's knob and the model's serving path. `ultrafast`
 * also passes where the model realizes only the `priority` fallback: resolution downgrades that
 * selection to Fast. Speed suffixes (`^model:fast`, `--model opus:fast`) accept only the settings
 * that pass.
 */
export function realizesServiceTierSetting(setting: ServiceTierInheritSettingValue, model: Model): boolean {
	const family = serviceTierFamily(model);
	if (!family) return false;
	const tier = serviceTierSettingToTier(setting);
	if (!tier) return true;
	if (!isServiceTierForFamily(family, tier)) return false;
	if (tier === "priority") return realizesPriorityServiceTier(tier, model);
	if (tier === "ultrafast" && model.provider !== "stencil" && realizesPriorityServiceTier("priority", model)) {
		return true;
	}
	return shouldSendServiceTier(tier, model);
}

/**
 * Resolve one exact-agent override against the model the child session settled
 * on. Concrete tiers populate only that model's provider family, so the session's
 * retry chain keeps the tier on same-family fallbacks and never carries it across
 * families. Without a resolved model there is no family to scope to, so a
 * concrete tier yields no entry rather than a cross-family broadcast.
 */
export function resolveAgentServiceTierOverride(
	setting: ServiceTierInheritSettingValue,
	model: Model | undefined,
	inherited: ServiceTierByFamily,
): ServiceTierByFamily {
	if (setting === "inherit") return inherited;
	const tier = serviceTierSettingToTier(setting);
	if (!tier || !model) return {};
	const family = serviceTierFamily(model);
	if (!family || !isServiceTierForFamily(family, tier)) return {};
	return { [family]: tier };
}

/**
 * The fast tier `tiers` realizes for `model` through its service-tier family, as the
 * statusline marks it: `ultrafast` where the model offers it, `priority` where it takes effect,
 * including the Priority an `ultrafast` selection degrades to on a model without Ultrafast.
 */
export function familyFastTier(model: Model, tiers: ServiceTierByFamily | undefined): FastServiceTier | undefined {
	const tier = resolveModelServiceTier(tiers, model);
	if (tier === "ultrafast") return shouldSendServiceTier(tier, model) ? tier : undefined;
	return realizesPriorityServiceTier(tier, model) ? "priority" : undefined;
}

/** One `F` step on a model row: the family whose session tier changes and the tier it gets (`undefined` clears it). */
export interface FastTierStep {
	family: ServiceTierFamily;
	tier: FastServiceTier | undefined;
}

/**
 * One step of the /models hub's fast-tier toggle on `model`'s family: off → `priority` →
 * `ultrafast` → off, skipping a tier `model` does not realize (Ultrafast is OpenAI-family only,
 * where the model offers it). Undefined when `model` has no service-tier family or realizes
 * neither fast tier.
 */
export function nextFastServiceTier(model: Model, tiers: ServiceTierByFamily | undefined): FastTierStep | undefined {
	const family = serviceTierFamily(model);
	if (!family) return undefined;
	const steps: (FastServiceTier | undefined)[] = [undefined];
	if (realizesPriorityServiceTier("priority", model)) steps.push("priority");
	if (family === "openai" && shouldSendServiceTier("ultrafast", model)) steps.push("ultrafast");
	if (steps.length === 1) return undefined;
	const at = steps.indexOf(familyFastTier(model, tiers));
	return { family, tier: steps[(at + 1) % steps.length] };
}

/**
 * `tiers` after a role's `modelRoleFast` preference lands on `model`'s family: `true` selects
 * `priority` (a fast tier already set stays when `model` can use it, so an `ultrafast` it does not
 * offer gives way to `priority`), `false` clears `priority`/`ultrafast`. A model `/fast` refuses
 * leaves a `true` preference unapplied, since the family's tier would only reach a later model: one
 * that cannot run Fast, or a fast-mode SKU, which runs Fast whatever the tier. Returns `tiers` itself
 * when nothing changes.
 */
export function withRoleFastTier(tiers: ServiceTierByFamily, model: Model, fast: boolean): ServiceTierByFamily {
	const family = serviceTierFamily(model);
	if (!family) return tiers;
	const current = tiers[family];
	if (!fast) {
		if (current !== "priority" && current !== "ultrafast") return tiers;
		const next = { ...tiers };
		delete next[family];
		return next;
	}
	if (current === "priority" || (current === "ultrafast" && shouldSendServiceTier(current, model))) return tiers;
	if (!realizesPriorityServiceTier("priority", model)) return tiers;
	return { ...tiers, [family]: "priority" };
}

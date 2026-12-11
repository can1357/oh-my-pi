/**
 * Model presets: named snapshots of the role assignments (`modelRoles`) and
 * `defaultThinkingLevel`, saved and re-applied as a whole.
 *
 * Presets persist to the global config (`modelPresets.<name>`); a project config
 * may also define presets, which are listed and applied but never copied into
 * the global file. Applying a preset writes roles the way the model hub does:
 * into the scope selected by `modelRoleStorage`, replacing `--model`/env runtime
 * role overrides like hub edits do. Roles still decided by another layer (a
 * `--config` overlay, a project config in global mode, or the global config in
 * project mode) are reported back instead of being silently kept.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { AUTO_THINKING, parseConfiguredThinkingLevel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import { errorMessage, isRecord } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { cfgDefaultThinkingLevel } from "../session/settings";
import { pickDefaultAvailableModel, resolveModelRoleValue, scopeAllowList } from "./model-resolver";
import { cfgModelPresets, type ModelPreset } from "./model-settings";
import type { Settings, SettingProvenance } from "./settings";

/** Preset names: a letter, then letters, digits, `-` or `_` (the model hub's role-name rule). */
const PRESET_NAME_PATTERN = /^[a-zA-Z][\w-]*$/;

export function isValidModelPresetName(name: string): boolean {
	return PRESET_NAME_PATTERN.test(name);
}

type PresetLookup = { kind: "found"; preset: ModelPreset } | { kind: "missing" } | { kind: "invalid"; reason: string };

/** Validate one raw `modelPresets` entry; hand-edited config can hold anything. */
function parseModelPreset(raw: unknown): ModelPreset | string {
	if (!isRecord(raw)) return "it is not a mapping";
	const roles = raw.modelRoles;
	if (!isRecord(roles)) return "`modelRoles` is missing or not a mapping";
	const modelRoles: Record<string, string> = {};
	for (const role of Object.keys(roles)) {
		const value = roles[role];
		if (typeof value !== "string" || value.trim() === "") return `role \`${role}\` is not a model selector`;
		modelRoles[role] = value;
	}
	const rawFast = raw.modelRoleFast;
	let modelRoleFast: Record<string, boolean> | undefined;
	if (rawFast !== undefined) {
		if (!isRecord(rawFast)) return "`modelRoleFast` is not a mapping";
		modelRoleFast = {};
		for (const role of Object.keys(rawFast)) {
			const value = rawFast[role];
			if (typeof value !== "boolean") return `role \`${role}\` fast mode is not a boolean`;
			modelRoleFast[role] = value;
		}
	}
	const level = raw.defaultThinkingLevel;
	if (level === undefined) return { modelRoles, ...(modelRoleFast ? { modelRoleFast } : {}) };
	const thinking = typeof level === "string" ? parseConfiguredThinkingLevel(level) : undefined;
	if (thinking === undefined || !isDefaultThinkingLevel(thinking)) {
		return "`defaultThinkingLevel` is not a thinking level";
	}
	return { modelRoles, defaultThinkingLevel: thinking, ...(modelRoleFast ? { modelRoleFast } : {}) };
}

function isDefaultThinkingLevel(
	level: ConfiguredThinkingLevel,
): level is NonNullable<ModelPreset["defaultThinkingLevel"]> {
	return level === AUTO_THINKING || THINKING_EFFORTS.some(effort => effort === level);
}

/** Look a preset up whole from the highest layer owning its name — same-name entries never merge. */
export function getModelPreset(settings: Settings, name: string): PresetLookup {
	const owned = settings.getOwnedModelPreset(name);
	if (!owned) return { kind: "missing" };
	const parsed = parseModelPreset(owned.entry);
	return typeof parsed === "string" ? { kind: "invalid", reason: parsed } : { kind: "found", preset: parsed };
}

/**
 * Preset `name` for this process only. `--preset` seeds the runtime
 * `modelRoles`, `modelRoleFast` and `defaultThinkingLevel` before a session
 * resolves its models, writes nothing to config, and leaves the per-role flags
 * to layer on top. The roles and fast-mode preferences replace their whole
 * records, as a switch does. A preset a project config owns routes the run but
 * is marked untrusted, so its roles never widen the operator's model grants.
 */
export function applyModelPresetOverrides(
	settings: Settings,
	name: string,
):
	| { kind: "applied"; defaultThinkingLevel: ModelPreset["defaultThinkingLevel"] }
	| Exclude<PresetLookup, { kind: "found" }> {
	const owned = settings.getOwnedModelPreset(name);
	if (!owned) return { kind: "missing" };
	const preset = parseModelPreset(owned.entry);
	if (typeof preset === "string") return { kind: "invalid", reason: preset };
	// `null` tombstones hide roles from lower layers. The preset's record wins whole.
	const roles: Record<string, string | null> = {};
	for (const role of Object.keys(settings.getModelRoles())) {
		if (!Object.hasOwn(preset.modelRoles, role)) roles[role] = null;
	}
	Object.assign(roles, preset.modelRoles);
	settings.overrideModelRolesWhole(roles, { untrusted: owned.source === "project" });
	const fast: Record<string, boolean | null> = {};
	for (const role of Object.keys(settings.getModelRolesFast())) {
		if (!preset.modelRoleFast || !Object.hasOwn(preset.modelRoleFast, role)) fast[role] = null;
	}
	Object.assign(fast, preset.modelRoleFast);
	settings.overrideModelRoleFast(fast);
	if (preset.defaultThinkingLevel !== undefined) {
		cfgDefaultThinkingLevel.override(settings, preset.defaultThinkingLevel);
	}
	return { kind: "applied", defaultThinkingLevel: preset.defaultThinkingLevel };
}

/**
 * Launch-side seeding for `--preset`: the preset's `defaultThinkingLevel`
 * outranks the model's own default, matching `/modelpreset switch`, but an
 * explicit `--thinking` or selector level still wins, and a restored session
 * keeps the effort it saved.
 */
export function applyPresetLaunchThinkingLevel(
	session: Pick<AgentSession, "setThinkingLevel">,
	presetLevel: ConfiguredThinkingLevel | undefined,
	explicitLevel: ConfiguredThinkingLevel | undefined,
): void {
	if (presetLevel === undefined || explicitLevel !== undefined || presetLevel === ThinkingLevel.Inherit) return;
	session.setThinkingLevel(presetLevel);
}

/** Saved preset names, sorted; names a `--config`/runtime `null` tombstone hides are left out. */
export function getModelPresetNames(settings: Settings): string[] {
	return Object.keys(cfgModelPresets.get(settings))
		.filter(name => settings.getOwnedModelPreset(name) !== undefined)
		.sort((a, b) => a.localeCompare(b));
}

/**
 * First saved preset (by name) the current setup matches: identical effective
 * role assignments and fast-mode preferences and, when the preset records one,
 * the same default thinking level. Undefined when the roles were edited past every preset.
 */
export function findActiveModelPreset(settings: Settings): string | undefined {
	const roles = settings.getModelRoles();
	// Same filter as `saveModelPreset`: empty selectors are never stored.
	const roleIds = Object.keys(roles).filter(role => roles[role]);
	const fast = settings.getModelRolesFast();
	const fastIds = Object.keys(fast);
	const thinking = cfgDefaultThinkingLevel.get(settings);
	return getModelPresetNames(settings).find(name => {
		const lookup = getModelPreset(settings, name);
		if (lookup.kind !== "found") return false;
		// A preset without `modelRoleFast` switches every preference off, so it matches only none.
		const { modelRoles, defaultThinkingLevel, modelRoleFast = {} } = lookup.preset;
		if (defaultThinkingLevel !== undefined && defaultThinkingLevel !== thinking) return false;
		const presetFastIds = Object.keys(modelRoleFast);
		if (
			presetFastIds.length !== fastIds.length ||
			!presetFastIds.every(role => Object.hasOwn(fast, role) && fast[role] === modelRoleFast[role])
		)
			return false;
		const presetIds = Object.keys(modelRoles);
		return (
			presetIds.length === roleIds.length &&
			presetIds.every(role => Object.hasOwn(roles, role) && roles[role] === modelRoles[role])
		);
	});
}

/**
 * Save the effective role assignments, fast-mode preferences and `defaultThinkingLevel`
 * as `name` in the global config, overwriting a preset of the same name. Only this entry
 * is written, so presets defined by a project config are never copied globally.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveModelPreset(settings: Settings, name: string): ModelPreset {
	if (!isValidModelPresetName(name)) {
		throw new Error(`Invalid preset name "${name}": use a letter, then letters, digits, - or _`);
	}
	const modelRoles: Record<string, string> = {};
	for (const [role, selector] of Object.entries(settings.getModelRoles())) {
		if (selector) modelRoles[role] = selector;
	}
	const fast = settings.getModelRolesFast();
	const preset: ModelPreset = {
		modelRoles,
		defaultThinkingLevel: cfgDefaultThinkingLevel.get(settings),
		...(Object.keys(fast).length > 0 ? { modelRoleFast: { ...fast } } : {}),
	};
	cfgModelPresets.setEntry(settings, name, preset);
	return preset;
}

export type ModelPresetDeleteResult = "deleted" | "missing" | "project";

/**
 * Delete `name` from the global config. A preset only a project (or `--config`)
 * file defines is reported as `project`: it has to be removed from that file.
 * The same applies when another layer defines the same name: the global entry is
 * removed but the preset keeps listing, so `project` is reported instead of a
 * false `deleted`.
 */
export function deleteModelPreset(settings: Settings, name: string): ModelPresetDeleteResult {
	const global = settings.getGlobalSettings().modelPresets;
	if (isRecord(global) && Object.hasOwn(global, name)) {
		cfgModelPresets.setEntry(settings, name, undefined);
		return settings.getOwnedModelPreset(name) ? "project" : "deleted";
	}
	return settings.getOwnedModelPreset(name) ? "project" : "missing";
}

/**
 * Layer above global config that still defines preset `name`, if any — so a
 * global save can warn that the just-saved entry is shadowed and won't apply.
 */
export function modelPresetShadowOwner(
	settings: Settings,
	name: string,
): "runtime" | "overlay" | "project" | undefined {
	const owned = settings.getOwnedModelPreset(name);
	return owned && owned.source !== "global" ? owned.source : undefined;
}

const SOURCE_LABELS: Record<SettingProvenance, string> = {
	env: "environment",
	runtime: "command line",
	overlay: "--config file",
	project: "project config",
	global: "global config",
	default: "default",
};

/** Status line after saving `name`, naming the higher layer whose same-name preset still wins, if any. */
export function modelPresetSavedMessage(settings: Settings, name: string): string {
	const owner = modelPresetShadowOwner(settings, name);
	if (owner === undefined) return `Saved model preset "${name}"`;
	return `Saved model preset "${name}" to the global config, but the ${SOURCE_LABELS[owner]} still defines a preset of the same name, which takes precedence`;
}

/** Serialize default-role mutations with the model hub's assign/unassign paths. */
let modelRoleMutationTail: Promise<void> = Promise.resolve();
export async function acquireModelRoleMutation(): Promise<() => void> {
	const previous = modelRoleMutationTail;
	const { promise, resolve } = Promise.withResolvers<void>();
	modelRoleMutationTail = previous.then(() => promise);
	await previous;
	return resolve;
}

/** A role whose effective assignment differs from the preset after applying it. */
export interface ModelPresetShadowedRole {
	role: string;
	/** The preset's selector, or undefined when the preset leaves the role unset. */
	expected: string | undefined;
	/** The effective selector that won instead. */
	actual: string | undefined;
	source: SettingProvenance;
}

/** A role whose effective fast-mode preference differs from the preset's after applying it. */
export interface ModelPresetShadowedFast {
	role: string;
	/** The preset's preference, or undefined when the preset sets none for the role. */
	expected: boolean | undefined;
	/** The effective preference that won instead; a role-driven switch applies it. */
	actual: boolean | undefined;
	source: SettingProvenance;
}

/** The preset's `defaultThinkingLevel` when a layer above global config still decides the setting. */
export interface ModelPresetShadowedThinking {
	expected: NonNullable<ModelPreset["defaultThinkingLevel"]>;
	/** The effective setting that won instead; the live session still uses `expected`. */
	actual: ModelPreset["defaultThinkingLevel"];
	source: SettingProvenance;
}

export type ModelPresetSwitchResult =
	| {
			kind: "switched";
			model: Model;
			thinkingLevel: ConfiguredThinkingLevel | undefined;
			/** Roles another layer still decides; empty on a clean switch. */
			shadowed: ModelPresetShadowedRole[];
			/** Fast-mode preferences another layer still decides; empty on a clean switch. */
			shadowedFast: ModelPresetShadowedFast[];
			/** Set when another layer still decides `defaultThinkingLevel`, so it returns on reload. */
			shadowedThinking: ModelPresetShadowedThinking | undefined;
	  }
	| { kind: "missing" }
	| { kind: "invalid"; reason: string }
	/** Nothing was written: the preset's default model cannot be used right now. */
	| { kind: "unavailable"; reason: string }
	/** Roles were written but the live model could not be switched. */
	| { kind: "failed"; reason: string; shadowed: ModelPresetShadowedRole[] };

export type ModelPresetSession = Pick<
	AgentSession,
	| "setModel"
	| "setThinkingLevel"
	| "getAvailableModels"
	| "scopedModels"
	| "scopedModelsFromSettings"
	| "refreshScopedModels"
	| "modelRegistry"
>;

/**
 * Models a role assignment may resolve to: an explicit session scope (`--models`), else the `enabledModels`
 * allowlist with role aliases read through `roleLookup`, else every available model. A scope derived from
 * `enabledModels` is skipped because a role change can outdate it.
 */
export function roleModelCandidates(
	session: Pick<ModelPresetSession, "getAvailableModels" | "scopedModels" | "scopedModelsFromSettings">,
	roleLookup?: ModelRoleLookup,
): Model[] {
	if (!session.scopedModelsFromSettings && session.scopedModels.length > 0) {
		return scopeAllowList(session.scopedModels);
	}
	return session.getAvailableModels(roleLookup);
}

/** First authed model for a preset with no `default`, mirroring startup's automatic pick. */
function pickAutomaticDefault(session: ModelPresetSession, candidates: Model[]): Model | undefined {
	return pickDefaultAvailableModel(
		candidates.filter(candidate => session.modelRegistry.hasConfiguredAuth(candidate)),
		provider => session.modelRegistry.hasConcreteAuth(provider),
	);
}

/**
 * Resolve a default model and thinking selector against the prospective role assignments.
 * Without an explicit `:level` on the selector, the preset's own `defaultThinkingLevel`
 * applies even when a higher layer still decides the setting — the switch is for this
 * session; the shadowing layer is reported separately.
 */
function resolvePresetDefault(
	session: ModelPresetSession,
	candidates: Model[],
	preset: ModelPreset,
	roleValue: string | undefined,
	options: { settings: Settings; roleLookup: ModelRoleLookup },
): { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined } | string {
	const fallbackLevel =
		preset.defaultThinkingLevel ?? parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(options.settings));
	if (!roleValue) {
		const model = pickAutomaticDefault(session, candidates);
		return model ? { model, thinkingLevel: fallbackLevel } : "no model with configured credentials is available";
	}
	const resolved = resolveModelRoleValue(roleValue, candidates, options);
	if (!resolved.model) return `default model \`${roleValue}\` is not available`;
	if (!session.modelRegistry.hasConfiguredAuth(resolved.model)) {
		return `no credentials for ${resolved.model.provider}/${resolved.model.id}`;
	}
	return {
		model: resolved.model,
		thinkingLevel: resolved.explicitThinkingLevel ? resolved.thinkingLevel : fallbackLevel,
	};
}

function shadowedRoles(settings: Settings, preset: ModelPreset): ModelPresetShadowedRole[] {
	const effective = settings.getModelRoles();
	const roles = new Set([...Object.keys(effective), ...Object.keys(preset.modelRoles)]);
	const shadowed: ModelPresetShadowedRole[] = [];
	for (const role of [...roles].sort((a, b) => a.localeCompare(b))) {
		const expected = Object.hasOwn(preset.modelRoles, role) ? preset.modelRoles[role] : undefined;
		const actual = Object.hasOwn(effective, role) ? effective[role] : undefined;
		if (expected !== actual) {
			shadowed.push({ role, expected, actual, source: settings.getModelRoleProvenance(role) });
		}
	}
	return shadowed;
}

function shadowedFast(settings: Settings, preset: ModelPreset): ModelPresetShadowedFast[] {
	const effective = settings.getModelRolesFast();
	const fast = preset.modelRoleFast ?? {};
	const roles = new Set([...Object.keys(effective), ...Object.keys(fast)]);
	const shadowed: ModelPresetShadowedFast[] = [];
	for (const role of [...roles].sort((a, b) => a.localeCompare(b))) {
		const expected = Object.hasOwn(fast, role) ? fast[role] : undefined;
		const actual = Object.hasOwn(effective, role) ? effective[role] : undefined;
		if (expected !== actual) {
			shadowed.push({ role, expected, actual, source: settings.getModelRoleFastProvenance(role) });
		}
	}
	return shadowed;
}

function shadowedThinking(settings: Settings, preset: ModelPreset): ModelPresetShadowedThinking | undefined {
	const expected = preset.defaultThinkingLevel;
	if (expected === undefined) return undefined;
	const actual = cfgDefaultThinkingLevel.get(settings);
	if (actual === expected) return undefined;
	return { expected, actual, source: cfgDefaultThinkingLevel.provenance(settings) };
}

/**
 * Apply preset `name`: persist its roles, fast-mode preferences and thinking level,
 * then switch the live session to the resulting default model and thinking level.
 *
 * Both the preset's own default and the effective default are checked against
 * the prospective scope before anything is written. A live switch that still
 * fails afterwards is reported as `failed`, never as a completed switch.
 */
export async function applyModelPreset(
	settings: Settings,
	session: ModelPresetSession,
	name: string,
): Promise<ModelPresetSwitchResult> {
	const release = await acquireModelRoleMutation();
	try {
		return await applyModelPresetLocked(settings, session, name);
	} finally {
		release();
	}
}

async function applyModelPresetLocked(
	settings: Settings,
	session: ModelPresetSession,
	name: string,
): Promise<ModelPresetSwitchResult> {
	const lookup = getModelPreset(settings, name);
	if (lookup.kind !== "found") return lookup;
	const { preset } = lookup;
	const prospective = settings.previewModelRoles(preset.modelRoles);
	const roleLookup: ModelRoleLookup = prospective;
	const candidates = roleModelCandidates(session, roleLookup);
	const options = { settings, roleLookup };
	const presetDefault = Object.hasOwn(preset.modelRoles, "default") ? preset.modelRoles.default : undefined;
	const effectiveDefault = roleLookup.getModelRole("default");
	if (presetDefault && presetDefault !== effectiveDefault) {
		const result = resolvePresetDefault(session, candidates, preset, presetDefault, options);
		if (typeof result === "string") return { kind: "unavailable", reason: result };
	}
	const live = resolvePresetDefault(session, candidates, preset, effectiveDefault, options);
	if (typeof live === "string") {
		// When another layer will still decide `default`, name it: the user never chose that model in the preset.
		const reason =
			effectiveDefault !== undefined && effectiveDefault !== presetDefault
				? `${live} (default set by ${SOURCE_LABELS[prospective.getModelRoleProvenance("default")]})`
				: live;
		return { kind: "unavailable", reason };
	}

	settings.replaceModelRoles(preset.modelRoles);
	settings.replaceModelRolesFast(preset.modelRoleFast ?? {});
	if (preset.defaultThinkingLevel !== undefined) {
		cfgDefaultThinkingLevel.set(settings, preset.defaultThinkingLevel);
	}
	if (session.scopedModelsFromSettings) await session.refreshScopedModels();
	const shadowed = shadowedRoles(settings, preset);
	const fastShadow = shadowedFast(settings, preset);
	const thinkingShadow = shadowedThinking(settings, preset);
	try {
		await session.setModel(live.model, "default", { persist: false, applyRoleFast: true });
	} catch (error) {
		return { kind: "failed", reason: errorMessage(error), shadowed };
	}
	// setModel re-applies the model's default or keeps the current level; the preset decides instead.
	// `:inherit` means "no explicit level": leave what setModel applied rather than clearing the session level.
	if (live.thinkingLevel !== undefined && live.thinkingLevel !== ThinkingLevel.Inherit) {
		session.setThinkingLevel(live.thinkingLevel);
	}
	return {
		kind: "switched",
		model: live.model,
		thinkingLevel: live.thinkingLevel,
		shadowed,
		shadowedFast: fastShadow,
		shadowedThinking: thinkingShadow,
	};
}

function describeRoleValue(value: string | undefined): string {
	return value ?? "(unset)";
}

function describeFastValue(value: boolean | undefined): string {
	return value === undefined ? "(unset)" : value ? "on" : "off";
}

/** One line per role, fast-mode preference and the thinking level the preset could not set, for status output. */
export function describeShadowedRoles(
	shadowed: readonly ModelPresetShadowedRole[],
	thinking?: ModelPresetShadowedThinking,
	fast: readonly ModelPresetShadowedFast[] = [],
): string[] {
	const lines = shadowed.map(
		entry =>
			`${entry.role}: ${describeRoleValue(entry.actual)} from ${SOURCE_LABELS[entry.source]} (preset: ${describeRoleValue(entry.expected)})`,
	);
	for (const entry of fast) {
		lines.push(
			`${entry.role} fast mode: ${describeFastValue(entry.actual)} from ${SOURCE_LABELS[entry.source]} (preset: ${describeFastValue(entry.expected)})`,
		);
	}
	if (thinking) {
		lines.push(
			`defaultThinkingLevel: ${describeRoleValue(thinking.actual)} from ${SOURCE_LABELS[thinking.source]} (preset: ${thinking.expected})`,
		);
	}
	return lines;
}

/**
 * True when the switch applied the whole preset: switched, with no role, fast-mode preference or thinking level
 * still decided elsewhere.
 */
export function isCleanModelPresetSwitch(result: ModelPresetSwitchResult): boolean {
	return (
		result.kind === "switched" &&
		result.shadowed.length === 0 &&
		result.shadowedFast.length === 0 &&
		result.shadowedThinking === undefined
	);
}

/** Short summary of a switch outcome for status lines and command output. */
export function formatModelPresetSwitch(name: string, result: ModelPresetSwitchResult): string {
	switch (result.kind) {
		case "missing":
			return `Preset not found: ${name}`;
		case "invalid":
			return `Preset "${name}" is malformed: ${result.reason}`;
		case "unavailable":
			return `Preset "${name}" not applied: ${result.reason}`;
		case "failed":
			return `Preset "${name}" roles saved, but the model was not switched: ${result.reason}`;
		case "switched": {
			const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
			const model = `${result.model.provider}/${result.model.id}${thinking}`;
			const elsewhere = describeShadowedRoles(result.shadowed, result.shadowedThinking, result.shadowedFast);
			if (elsewhere.length === 0) return `Switched to preset "${name}" (${model})`;
			return `Switched to preset "${name}" (${model}); still set elsewhere: ${elsewhere.join("; ")}`;
		}
	}
}

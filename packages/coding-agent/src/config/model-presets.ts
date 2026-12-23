/**
 * Model presets: named sets of role assignments (`modelRoles`), per-role fast-mode
 * preferences (`modelRoleFast`) and a `defaultThinkingLevel`, saved and switched to by name.
 *
 * Presets persist to the global config (`modelPresets.<name>`); a project config
 * may also define presets, which are listed and applied but never copied into
 * the global file.
 *
 * A session is on a preset by name, recorded in its session file
 * (`SessionModelPreset`): the preset's roles and fast-mode preferences, as it is
 * defined now, override `modelRoles` and `modelRoleFast` from config, so a preset
 * edit reaches the session while a switch in another session does not. A role,
 * fast-mode or `defaultThinkingLevel` edit made while on it (the model hub,
 * `/settings`, `cfg://`) stays the session's own until `/modelpreset save` writes
 * it back. With `modelRoleStorage: session` every model hub role and fast-mode edit
 * is the session's own this way, over config when it is on no preset. `modelPreset`
 * in config names the preset new sessions start on; only global and project storage
 * update it on switch.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { AUTO_THINKING, automaticThinkingLevel, parseConfiguredThinkingLevel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import { errorMessage, isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { cfgDefaultThinkingLevel } from "../session/settings";
import { pickDefaultAvailableModel, resolveModelRoleValue, scopeAllowList } from "./model-resolver";
import {
	cfgModelPreset,
	cfgModelPresets,
	cfgModelRoleFast,
	cfgModelRoles,
	cfgModelRoleStorage,
	hasSessionModelPresetEdits,
	type ModelPreset,
	type SessionModelPreset,
} from "./model-settings";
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
	const modelRoles: Record<string, string | null> = {};
	for (const role of Object.keys(roles)) {
		const value = roles[role];
		// `null` unsets the role for sessions on the preset, even where config assigns it.
		if (value !== null && (typeof value !== "string" || value.trim() === "")) {
			return `role \`${role}\` is not a model selector`;
		}
		modelRoles[role] = value;
	}
	const rawFast = raw.modelRoleFast;
	let modelRoleFast: Record<string, boolean | null> | undefined;
	if (rawFast !== undefined) {
		if (!isRecord(rawFast)) return "`modelRoleFast` is not a mapping";
		modelRoleFast = {};
		for (const role of Object.keys(rawFast)) {
			const value = rawFast[role];
			// `null` unsets the preference for sessions on the preset, even where config sets one.
			if (value !== null && typeof value !== "boolean") return `role \`${role}\` fast mode is not a boolean`;
			modelRoleFast[role] = value;
		}
	}
	const fast = modelRoleFast ? { modelRoleFast } : {};
	const level = raw.defaultThinkingLevel;
	if (level === undefined) return { modelRoles, ...fast };
	const thinking = typeof level === "string" ? parseConfiguredThinkingLevel(level) : undefined;
	if (thinking === undefined || !isDefaultThinkingLevel(thinking)) {
		return "`defaultThinkingLevel` is not a thinking level";
	}
	return { modelRoles, defaultThinkingLevel: thinking, ...fast };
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

/** The preset a new session starts on: `modelPreset` from config, while that preset still exists. */
export function defaultSessionModelPreset(settings: Settings): SessionModelPreset | undefined {
	const name = cfgModelPreset.get(settings);
	return name !== undefined && settings.getOwnedModelPreset(name) ? { preset: name } : undefined;
}

/**
 * The preset a starting session goes on: `requested` (`--preset`), else the one its session file
 * `recorded` (`null`: it left its preset with `/modelpreset clear`), else the configured default.
 */
export function startupSessionModelPreset(
	settings: Settings,
	recorded: SessionModelPreset | null | undefined,
	requested: string | undefined,
): SessionModelPreset | undefined {
	if (requested !== undefined) return { preset: requested };
	if (recorded === null) return undefined;
	return recorded ?? defaultSessionModelPreset(settings);
}

/**
 * The session's preset while it decides roles: one that still exists, or one the session holds
 * edits on. A session on a deleted preset with no edits is on config `modelRoles` alone.
 */
export function sessionModelPresetInEffect(settings: Settings): SessionModelPreset | undefined {
	const current = settings.sessionModelPreset;
	if (!current) return undefined;
	return hasSessionModelPresetEdits(current) ||
		(current.preset !== undefined && settings.getOwnedModelPreset(current.preset))
		? current
		: undefined;
}

/**
 * The effective `defaultThinkingLevel` when the saved preset the session is on sets one: the
 * preset's, unless a `--config` overlay or runtime override above it sets another.
 */
export function sessionModelPresetThinkingLevel(settings: Settings): ConfiguredThinkingLevel | undefined {
	const current = settings.sessionModelPreset;
	if (!current) return undefined;
	if (current.defaultThinkingLevel === undefined) {
		if (current.preset === undefined) return undefined;
		const lookup = getModelPreset(settings, current.preset);
		if (lookup.kind !== "found" || lookup.preset.defaultThinkingLevel === undefined) return undefined;
	}
	return parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(settings));
}

/**
 * Whether two session model presets put a session on the same roles, fast-mode preferences and
 * thinking level; `null` (recorded as left) and undefined (none) both mean no preset.
 */
export function sameSessionModelPreset(
	a: SessionModelPreset | null | undefined,
	b: SessionModelPreset | null | undefined,
): boolean {
	if (!a || !b) return !a && !b;
	if (a.preset !== b.preset || a.defaultThinkingLevel !== b.defaultThinkingLevel) return false;
	return sameRecord(a.roles, b.roles) && sameRecord(a.roleFast, b.roleFast);
}

function sameRecord<T>(a: Record<string, T> | undefined, b: Record<string, T> | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && a[key] === b[key]);
}

/**
 * Apply a model hub role edit to the session alone: `role` becomes `value` (unset when undefined,
 * even where the preset or config assigns it) over the session's preset, or over config roles when
 * it is on none, replacing a launch-flag override of the role. The edit is recorded in the session
 * file, so a resume keeps it, until `/modelpreset save` writes it back.
 */
export function editSessionModelRole(
	settings: Settings,
	session: Pick<AgentSession, "setModelPreset">,
	role: string,
	value: string | undefined,
): void {
	const current = sessionModelPresetInEffect(settings);
	settings.clearModelRoleOverride(role);
	session.setModelPreset({ ...current, roles: { ...current?.roles, [role]: value ?? null } });
}

/**
 * {@link editSessionModelRole} for `role`'s fast-mode preference (`F` on a model hub role row): `fast`
 * applies to this session alone (unset when undefined, even where the preset or config sets one) over
 * the session's preset, or over config when it is on none, until `/modelpreset save` writes it back.
 */
export function editSessionModelRoleFast(
	settings: Settings,
	session: Pick<AgentSession, "setModelPreset">,
	role: string,
	fast: boolean | undefined,
): void {
	const current = sessionModelPresetInEffect(settings);
	settings.clearModelRoleFastOverride(role);
	session.setModelPreset({ ...current, roleFast: { ...current?.roleFast, [role]: fast ?? null } });
}

/** Saved preset names, sorted; names a `--config`/runtime `null` tombstone hides are left out. */
export function getModelPresetNames(settings: Settings): string[] {
	return Object.keys(cfgModelPresets.get(settings))
		.filter(name => settings.getOwnedModelPreset(name) !== undefined)
		.sort((a, b) => a.localeCompare(b));
}

/** The saved preset the session is on without role edits of its own; undefined when on none, edited, or gone. */
export function findActiveModelPreset(settings: Settings): string | undefined {
	const current = settings.sessionModelPreset;
	if (current?.preset === undefined || hasSessionModelPresetEdits(current)) return undefined;
	return getModelPreset(settings, current.preset).kind === "found" ? current.preset : undefined;
}

/**
 * Save `name` in the global config, overwriting a preset of the same name. A session on a preset
 * saves that preset's roles and fast-mode preferences under its own edits (an unset entry as `null`)
 * and the preset's `defaultThinkingLevel`; a session on none saves its effective roles, fast-mode
 * preferences and `defaultThinkingLevel`.
 * Only this entry is written, so presets defined by a project config are never copied globally.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveModelPreset(settings: Settings, name: string): ModelPreset {
	if (!isValidModelPresetName(name)) {
		throw new Error(`Invalid preset name "${name}": use a letter, then letters, digits, - or _`);
	}
	const preset = sessionModelPresetToSave(settings);
	cfgModelPresets.setEntry(settings, name, preset);
	return preset;
}

/**
 * `/modelpreset save`: {@link saveModelPreset}, then put the session on the saved preset. While a
 * layer above global config still defines `name`, the session keeps its roles, edits included,
 * rather than going onto that other preset.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveSessionModelPreset(
	settings: Settings,
	session: Pick<AgentSession, "setModelPreset">,
	name: string,
): { message: string; shadowed: boolean } {
	saveModelPreset(settings, name);
	const outcome = modelPresetSaveOutcome(settings, name);
	if (!outcome.shadowed) session.setModelPreset({ preset: name });
	return outcome;
}

function sessionModelPresetToSave(settings: Settings): ModelPreset {
	const current = sessionModelPresetInEffect(settings);
	if (current?.preset === undefined) {
		// The effective roles; a role the session cleared stays `null`, so the preset unsets it over config too.
		const modelRoles: Record<string, string | null> = {};
		for (const [role, selector] of Object.entries(settings.getModelRoles())) {
			if (selector) modelRoles[role] = selector;
		}
		for (const [role, value] of Object.entries(current?.roles ?? {})) {
			if (value === null) modelRoles[role] = null;
		}
		const modelRoleFast: Record<string, boolean | null> = settings.getModelRolesFast();
		for (const [role, value] of Object.entries(current?.roleFast ?? {})) {
			if (value === null) modelRoleFast[role] = null;
		}
		return {
			modelRoles,
			defaultThinkingLevel: cfgDefaultThinkingLevel.get(settings),
			...(Object.keys(modelRoleFast).length > 0 ? { modelRoleFast } : {}),
		};
	}

	const lookup = getModelPreset(settings, current.preset);
	const base = lookup.kind === "found" ? lookup.preset : undefined;
	const preset: ModelPreset = { modelRoles: { ...base?.modelRoles, ...current.roles } };
	const defaultThinkingLevel = current.defaultThinkingLevel ?? base?.defaultThinkingLevel;
	if (defaultThinkingLevel !== undefined) preset.defaultThinkingLevel = defaultThinkingLevel;
	const modelRoleFast = { ...base?.modelRoleFast, ...current.roleFast };
	if (Object.keys(modelRoleFast).length > 0) preset.modelRoleFast = modelRoleFast;
	return preset;
}

export type ModelPresetDeleteResult = "deleted" | "missing" | "project";

/**
 * Delete `name` from the global config. A preset only a project (or `--config`)
 * file defines is reported as `project`: it has to be removed from that file.
 * The same applies when another layer defines the same name: the global entry is
 * removed but the preset keeps listing, so `project` is reported instead of a
 * false `deleted`. Deleting the preset new sessions start on clears `modelPreset`,
 * so a later preset of the same name is not picked up unasked.
 */
export function deleteModelPreset(settings: Settings, name: string): ModelPresetDeleteResult {
	const global = settings.getGlobalSettings().modelPresets;
	if (isRecord(global) && Object.hasOwn(global, name)) {
		cfgModelPresets.setEntry(settings, name, undefined);
		if (settings.getOwnedModelPreset(name)) return "project";
		if (settings.getGlobalSettings().modelPreset === name) cfgModelPreset.unset(settings);
		return "deleted";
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

/** Distinguish a routine save from one that won't take effect because a higher layer still wins. */
export function modelPresetSaveOutcome(settings: Settings, name: string): { message: string; shadowed: boolean } {
	const owner = modelPresetShadowOwner(settings, name);
	if (owner === undefined) return { message: `Saved model preset "${name}"`, shadowed: false };
	return {
		message: `Saved model preset "${name}" to the global config, but the ${SOURCE_LABELS[owner]} still defines a preset of the same name, which takes precedence`,
		shadowed: true,
	};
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

/** A fast-mode preference of the preset a layer above it (`--config`) still decides. */
export interface ModelPresetShadowedFast {
	role: string;
	/** The preset's preference; undefined when it unsets the role. */
	expected: boolean | undefined;
	/** The effective preference, which role switches apply instead. */
	actual: boolean | undefined;
	source: SettingProvenance;
}

export type ModelPresetSwitchResult =
	| {
			kind: "switched";
			model: Model;
			thinkingLevel: ConfiguredThinkingLevel | undefined;
			/** Empty when every fast-mode preference of the preset applies. */
			shadowedFast: ModelPresetShadowedFast[];
	  }
	| { kind: "missing" }
	| { kind: "invalid"; reason: string }
	/** Nothing changed: the preset's default model cannot be used right now. */
	| { kind: "unavailable"; reason: string }
	/** The session is on the preset (or on none), but the live model could not be switched. */
	| { kind: "failed"; reason: string };

export type ModelPresetSession = Pick<
	AgentSession,
	| "setModelPreset"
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
 * Resolve the default model and thinking selector of `preview`, the settings as the switch leaves
 * them. Without an explicit `:level` on the selector, their `defaultThinkingLevel` applies: the
 * preset's own when it sets one.
 */
function resolvePresetDefault(
	session: ModelPresetSession,
	candidates: Model[],
	settings: Settings,
	preview: Settings,
): { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined } | string {
	const options = { settings, roleLookup: preview };
	const fallbackLevel = parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(preview));
	const roleValue = preview.getModelRole("default");
	if (!roleValue) {
		const model = pickAutomaticDefault(session, candidates);
		return model
			? { model, thinkingLevel: automaticThinkingLevel(model, fallbackLevel) }
			: "no model with configured credentials is available";
	}
	const resolved = resolveModelRoleValue(roleValue, candidates, options);
	if (!resolved.model) return `default model \`${roleValue}\` is not available`;
	if (!session.modelRegistry.hasConfiguredAuth(resolved.model)) {
		return `no credentials for ${resolved.model.provider}/${resolved.model.id}`;
	}
	return {
		model: resolved.model,
		thinkingLevel: resolved.explicitThinkingLevel
			? resolved.thinkingLevel
			: automaticThinkingLevel(resolved.model, fallbackLevel),
	};
}

/**
 * Switch the session to preset `name`: record it as the session's preset (dropping
 * `--model`/`--smol` role overrides, runtime fast-mode overrides and the session's own
 * edits), then switch the live model and thinking level, applying the `default` role's
 * fast-mode preference. `clear` leaves the preset for config roles alone.
 *
 * The default is checked against the scope the switched roles yield before anything
 * changes. A live switch that still fails afterwards is reported as `failed`, never as
 * a completed switch.
 */
export async function applyModelPreset(
	settings: Settings,
	session: ModelPresetSession,
	name: string | undefined,
): Promise<ModelPresetSwitchResult> {
	const release = await acquireModelRoleMutation();
	try {
		return await applyModelPresetLocked(settings, session, name);
	} finally {
		release();
	}
}

/** The fast-mode preferences of `preset` the session does not get although it is on the preset. */
function shadowedFast(settings: Settings, preset: ModelPreset | undefined): ModelPresetShadowedFast[] {
	const shadowed: ModelPresetShadowedFast[] = [];
	for (const [role, fast] of Object.entries(preset?.modelRoleFast ?? {})) {
		const expected = fast ?? undefined;
		const actual = settings.getModelRoleFast(role);
		if (actual !== expected) {
			shadowed.push({ role, expected, actual, source: settings.getModelRoleFastProvenance(role) });
		}
	}
	return shadowed;
}

async function applyModelPresetLocked(
	settings: Settings,
	session: ModelPresetSession,
	name: string | undefined,
): Promise<ModelPresetSwitchResult> {
	let preset: ModelPreset | undefined;
	if (name !== undefined) {
		const lookup = getModelPreset(settings, name);
		if (lookup.kind !== "found") return lookup;
		preset = lookup.preset;
	}
	// Role aliases and the default resolve against the roles the switch leaves, not the current ones.
	const target = name === undefined ? undefined : { preset: name };
	const preview = settings.previewSessionModelPreset(target);
	const candidates = roleModelCandidates(session, preview);
	const live = resolvePresetDefault(session, candidates, settings, preview);
	if (typeof live === "string") return { kind: "unavailable", reason: live };

	cfgModelRoles.clearOverride(settings);
	cfgModelRoleFast.clearOverride(settings);
	session.setModelPreset(target);
	if (cfgModelRoleStorage.get(settings) !== "session") {
		if (name === undefined) cfgModelPreset.unset(settings);
		else cfgModelPreset.set(settings, name);
	}
	if (session.scopedModelsFromSettings) await session.refreshScopedModels();
	try {
		await session.setModel(live.model, "default", { persist: false, applyRoleFast: true });
	} catch (error) {
		return { kind: "failed", reason: errorMessage(error) };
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
		shadowedFast: shadowedFast(settings, preset),
	};
}

/**
 * Warning for a session holding edits to its preset that were never saved back, for hosts to
 * show when they resume, fork or rewind it; undefined when the session holds none.
 */
export function unsavedModelPresetWarning(settings: Settings): string | undefined {
	const current = settings.sessionModelPreset;
	// Edits on no preset are the session's by design (`modelRoleStorage: session`), not a preset left unsaved.
	if (current?.preset === undefined || !hasSessionModelPresetEdits(current)) return undefined;
	// The name comes from a session file, which may hold any config key or be written elsewhere.
	const preset = sanitizeText(current.preset);
	return `Session is on unsaved edits to model preset "${preset}": /modelpreset save ${preset} keeps them, /modelpreset switch ${preset} drops them`;
}

function describeFast(fast: boolean | undefined): string {
	return fast === undefined ? "unset" : fast ? "on" : "off";
}

/** Short summary of a switch outcome (`name` undefined: `/modelpreset clear`) for status lines and command output. */
export function formatModelPresetSwitch(name: string | undefined, result: ModelPresetSwitchResult): string {
	if (name === undefined) {
		switch (result.kind) {
			case "unavailable":
				return `Model preset not cleared: ${result.reason}`;
			case "failed":
				return `Session left its model preset, but the model was not switched: ${result.reason}`;
			case "switched": {
				const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
				return `Left model preset; on config roles (${result.model.provider}/${result.model.id}${thinking})`;
			}
			default:
				return `Model preset not cleared`;
		}
	}
	switch (result.kind) {
		case "missing":
			return `Preset not found: ${name}`;
		case "invalid":
			return `Preset "${name}" is malformed: ${result.reason}`;
		case "unavailable":
			return `Preset "${name}" not applied: ${result.reason}`;
		case "failed":
			return `Session is on preset "${name}", but the model was not switched: ${result.reason}`;
		case "switched": {
			const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
			const message = `Switched to preset "${name}" (${result.model.provider}/${result.model.id}${thinking})`;
			if (result.shadowedFast.length === 0) return message;
			const elsewhere = result.shadowedFast.map(
				({ role, expected, actual, source }) =>
					`${role} fast mode: ${describeFast(actual)} from ${SOURCE_LABELS[source]} (preset: ${describeFast(expected)})`,
			);
			return `${message}; still set elsewhere: ${elsewhere.join("; ")}`;
		}
	}
}

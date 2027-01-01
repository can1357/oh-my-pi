/** What media selectors and the entries of media roles name: job models, catalog models, or models for other work. */
import { type Model, type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { cfgRetryFallbackChains } from "../session/settings";
import { type ExtensionTarget, extensionTarget } from "../tools/media/extension-definition";
import { normalizeHostedModelId } from "../tools/media/types";
import type { ModelRegistry } from "./model-registry";
import { normalizeModelPatternList, resolveExplicitModelRole, resolveModelRoleValue } from "./model-resolver";
import { CHAT_MODEL_ROLE_IDS, isMediaJobRole } from "./model-roles";
import { MAX_THINKING_SUFFIX_OPTIONS, splitSpeedSuffix, splitThinkingSuffix } from "./model-selector";
import type { Settings } from "./settings";

/** The parts of the registry that say what a selector names. */
export type MediaRoleRegistry = Pick<ModelRegistry, "getAll" | "getProviderMediaJobs">;

/** What a selector names. `model` of a job is its id without a thinking level, which no media job has. */
export type MediaSelector =
	| { kind: "hosted"; model: string }
	| { kind: "job"; model: string; target: ExtensionTarget }
	| { kind: "catalog" };

/** What each media role makes. The catalog lists no `audio` and no `3d` models. */
const ROLE_KINDS: Readonly<Record<string, ModelKind | "audio" | "3d">> = {
	image: "image",
	imageEdit: "image",
	video: "video",
	videoEdit: "video",
	music: "audio",
	sfx: "audio",
	mesh: "3d",
	speech: "tts",
	dictation: "stt",
};

/**
 * The rows of `models` that `selector` can name, whatever suffixes it has: a provider it does not know names none.
 * Ignores case, as the model resolver does.
 */
export function rowsOf(models: Model[], selector: string): Model[] {
	if (!selector.includes("/")) return models;
	const wanted = selector.toLowerCase();
	return models.filter(model => {
		if (wanted.startsWith(`${model.provider.toLowerCase()}/`)) return true;
		const id = model.id.toLowerCase();
		return wanted.startsWith(id) && (wanted.length === id.length || /[:@]/.test(wanted[id.length]!));
	});
}

/**
 * The extension provider of `selector`, and the catalog model the selector names instead of a listed job model: a
 * provider can have rows of its own, and OpenRouter's ids start with a vendor's name, which can also be a provider's.
 */
function locate(registry: MediaRoleRegistry, selector: string): { target?: ExtensionTarget; row?: Model } {
	const target = extensionTarget(registry, selector);
	if (!target) return {};
	const { models } = target.jobs;
	// Ids match in any case, as catalog ids do; the exact one wins.
	const listed = (id: string): string | undefined =>
		(models.find(model => model.id === id) ?? models.find(model => model.id.toLowerCase() === id.toLowerCase()))?.id;
	const own = listed(target.id);
	if (own !== undefined) return { target: { ...target, id: own } };
	const id = `${target.provider}/${target.id}`;
	const rows = rowsOf(registry.getAll("all"), id);
	// An id can really end like a thinking level, so a literal one wins.
	const ownBase = listed(splitThinkingSuffix(target.id, -1, MAX_THINKING_SUFFIX_OPTIONS).base);
	const literal = id.toLowerCase();
	if (
		ownBase !== undefined &&
		!rows.some(row => row.id.toLowerCase() === literal || `${row.provider}/${row.id}`.toLowerCase() === literal)
	) {
		return { target: { ...target, id: ownBase } };
	}
	const { model, warning } = resolveModelRoleValue(splitSpeedSuffix(id).base, rows);
	// Only a schema hook can know an id with a suffix that means nothing here.
	return { target, row: warning && target.jobs.schema ? undefined : model };
}

/** The extension target of a model passed to `media.job`, where a provider's own rows are jobs too. */
export function extensionModelTarget(registry: MediaRoleRegistry, selector: string): ExtensionTarget | undefined {
	const { target, row } = locate(registry, selector);
	if (!target || !row) return target;
	return row.provider === target.provider ? { ...target, id: row.id } : undefined;
}

/** Reads one selector, for every media action and role. */
export function readMediaSelector(registry: MediaRoleRegistry, selector: string): MediaSelector {
	const hosted = normalizeHostedModelId(selector);
	if (hosted.startsWith("fal/")) {
		return { kind: "hosted", model: splitThinkingSuffix(hosted, -1, MAX_THINKING_SUFFIX_OPTIONS).base };
	}
	const { target, row } = locate(registry, selector);
	return target && !row ? { kind: "job", model: `${target.provider}/${target.id}`, target } : { kind: "catalog" };
}

/**
 * The selectors of `role` and its fallback chain that are meant for its media work, with aliases followed. Leaves out
 * aliases of chat roles and catalog models of another kind. An unknown model, a job model and a model without a
 * credential stay, so a broken setup is not mistaken for a role the user has for something else.
 */
export function mediaRoleSelectors(role: string, settings: Settings, registry: MediaRoleRegistry): string[] {
	const makes = ROLE_KINDS[role];
	const isOther = (entry: string): boolean => {
		if (entry === "default" || entry === "inherit") return true;
		if (readMediaSelector(registry, entry).kind !== "catalog") return false;
		const rows = rowsOf(registry.getAll("all"), entry);
		const capable = rows.filter(model => modelKind(model) === makes);
		if (resolveModelRoleValue(entry, capable, { settings }).model) return false;
		return resolveModelRoleValue(entry, rows, { settings }).model !== undefined;
	};
	const follow = (value: string | string[] | undefined, seen: readonly string[]): string[] =>
		normalizeModelPatternList(value).flatMap(entry => {
			const alias = resolveExplicitModelRole(entry, settings);
			if (alias === undefined) return isOther(entry) ? [] : [entry];
			if (CHAT_MODEL_ROLE_IDS.some(id => id === alias)) return [];
			if (seen.includes(alias)) return [entry];
			const configured = settings.getModelRole(alias)?.trim();
			if (configured) return follow(configured, [...seen, alias]);
			return Object.hasOwn(ROLE_KINDS, alias) ? [entry] : [];
		});
	return [settings.getModelRole(role), cfgRetryFallbackChains.get(settings)[role]].flatMap(value =>
		follow(value, [role]),
	);
}

/** Whether the user has a media job role's name for something else, such as a chat model for questions about videos. */
export function isCustomMediaRole(role: string, settings: Settings, registry: MediaRoleRegistry): boolean {
	if (!isMediaJobRole(role) || !settings.getModelRole(role)?.trim()) return false;
	return mediaRoleSelectors(role, settings, registry).length === 0;
}

/** The role that picks the model of an image edit: `imageEdit`, or `image` while that is unset or names no image model. */
export function imageEditRole(settings: Settings, registry: MediaRoleRegistry): "image" | "imageEdit" {
	if (!settings.getModelRole("imageEdit")?.trim()) return "image";
	return mediaRoleSelectors("imageEdit", settings, registry).length > 0 ? "imageEdit" : "image";
}

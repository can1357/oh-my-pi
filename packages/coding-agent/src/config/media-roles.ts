/** What media selectors and the entries of media roles name: job models, catalog models, or models for other work. */
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type Model, type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { isRetryFallbackWildcardKey } from "../session/retry-fallback-chains";
import { cfgRetryFallbackChains } from "../session/settings";
import { type ExtensionTarget, extensionTarget, type MediaJobsDefinition } from "../tools/media/extension-definition";
import { normalizeHostedModelId } from "../tools/media/types";
import type { ModelRegistry } from "./model-registry";
import {
	type ModelMatchPreferences,
	normalizeModelPatternList,
	parseModelPattern,
	resolveExplicitModelRole,
} from "./model-resolver";
import { CHAT_MODEL_ROLE_IDS, isMediaJobRole } from "./model-roles";
import { MAX_THINKING_SUFFIX_OPTIONS, splitSpeedSuffix, splitThinkingSuffix } from "./model-selector";
import type { Settings } from "./settings";

/** The parts of the registry that say what a selector names. */
export type MediaRoleRegistry = Pick<ModelRegistry, "getAll" | "hasProvider" | "getProviderMediaJobs">;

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

/** What the resolver must know besides the models it matches: a model of a known provider never names another's. */
export function mediaMatchPreferences(registry: MediaRoleRegistry): ModelMatchPreferences {
	return {
		isKnownProvider: provider =>
			registry.hasProvider(provider) || registry.getProviderMediaJobs(provider) !== undefined,
	};
}

const jobRows = new WeakMap<MediaJobsDefinition, Model[]>();

/** The job models of a provider in the form the model resolver matches. */
function rowsOfJobs({ provider, jobs }: ExtensionTarget): Model[] {
	let rows = jobRows.get(jobs) ?? [];
	// Two providers can share one definition.
	if (rows[0]?.provider !== provider) {
		rows = jobs.models.map(({ id, name }) =>
			buildModel({
				provider,
				id,
				name,
				api: "openai-completions",
				baseUrl: "",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 0,
			}),
		);
		jobRows.set(jobs, rows);
	}
	return rows;
}

/**
 * The extension provider of `selector`, and the catalog model the selector names instead of a listed job model: a
 * provider can have rows of its own, and OpenRouter's ids start with a vendor's name, which can also be a provider's.
 */
function locate(registry: MediaRoleRegistry, selector: string): { target?: ExtensionTarget; row?: Model } {
	const target = extensionTarget(registry, selector);
	if (!target || target.jobs.models.some(({ id }) => id === target.id)) return { target };
	const jobs = rowsOfJobs(target);
	const ids = new Set(jobs.map(({ id }) => id.toLowerCase()));
	const rows = registry
		.getAll("all")
		.filter(({ provider, id }) => provider !== target.provider || !ids.has(id.toLowerCase()));
	const { base } = splitSpeedSuffix(`${target.provider}/${target.id}`);
	const { model, warning } = parseModelPattern(base, [...jobs, ...rows], mediaMatchPreferences(registry));
	const job = model !== undefined && jobs.includes(model);
	// The resolver dropped a suffix it does not know, which can tell two job models apart.
	if (!model || (warning && (job || target.jobs.schema))) return { target };
	return job ? { target: { ...target, id: model.id } } : { target, row: model };
}

/** The extension target of a model passed to `media.job`, where a provider's own rows are jobs too. */
export function extensionModelTarget(registry: MediaRoleRegistry, selector: string): ExtensionTarget | undefined {
	const { target, row } = locate(registry, selector);
	if (!target || !row) return target;
	return row.provider === target.provider ? { ...target, id: row.id } : undefined;
}

/** Reads one selector, for every media action and role. */
export function readMediaSelector(registry: MediaRoleRegistry, selector: string): MediaSelector {
	// Names a provider, and no model of it.
	if (isRetryFallbackWildcardKey(selector)) return { kind: "catalog" };
	const hosted = normalizeHostedModelId(selector);
	if (hosted.startsWith("fal/")) {
		return { kind: "hosted", model: splitThinkingSuffix(hosted, -1, MAX_THINKING_SUFFIX_OPTIONS).base };
	}
	const { target, row } = locate(registry, selector);
	return target && !row ? { kind: "job", model: `${target.provider}/${target.id}`, target } : { kind: "catalog" };
}

/**
 * The entries of `selectors` that are meant for the media work of `role`, with aliases followed. Leaves out aliases of
 * chat roles and catalog models of another kind. An unknown model, a job model and a model without a credential stay,
 * so a broken setup is not mistaken for a role the user has for something else.
 */
function mediaEntries(
	role: string,
	selectors: string | string[] | undefined,
	settings: Settings,
	registry: MediaRoleRegistry,
): string[] {
	const preferences = mediaMatchPreferences(registry);
	const isCapable = (entry: string): boolean => {
		const capable = registry.getAll("all").filter(model => modelKind(model) === ROLE_KINDS[role]);
		return parseModelPattern(entry, capable, preferences).model !== undefined;
	};
	const isOther = (entry: string): boolean => {
		if (entry === "default" || entry === "inherit") return true;
		if (readMediaSelector(registry, entry).kind !== "catalog" || isCapable(entry)) return false;
		return parseModelPattern(entry, registry.getAll("all"), preferences).model !== undefined;
	};
	const follow = (value: string | string[] | undefined, seen: readonly string[]): string[] =>
		normalizeModelPatternList(value).flatMap(entry => {
			const alias = resolveExplicitModelRole(entry, settings);
			if (alias === undefined) return isOther(entry) ? [] : [entry];
			if (seen.includes(alias)) return [entry];
			const configured = settings.getModelRole(alias)?.trim();
			if (configured) {
				const entries = follow(configured, [...seen, alias]);
				// A broken chat role is not meant for media work either.
				return CHAT_MODEL_ROLE_IDS.some(id => id === alias) ? entries.filter(isCapable) : entries;
			}
			return Object.hasOwn(ROLE_KINDS, alias) ? [entry] : [];
		});
	return follow(selectors, [role]);
}

/** The selectors of `role`, then of its fallback chain, that are meant for its media work. */
export function mediaRoleSelectors(role: string, settings: Settings, registry: MediaRoleRegistry): string[] {
	// A `provider/*` entry of a chain moves a failing chat model to another provider. It names no media model.
	const chain = normalizeModelPatternList(cfgRetryFallbackChains.get(settings)[role]).filter(
		entry => !isRetryFallbackWildcardKey(entry),
	);
	return [
		...mediaEntries(role, settings.getModelRole(role), settings, registry),
		...mediaEntries(role, chain, settings, registry),
	];
}

/** Whether the user has a media job role's name for something else, such as a chat model for questions about videos. */
export function isCustomMediaRole(role: string, settings: Settings, registry: MediaRoleRegistry): boolean {
	if (!isMediaJobRole(role) || !settings.getModelRole(role)?.trim()) return false;
	return mediaRoleSelectors(role, settings, registry).length === 0;
}

/**
 * The role that picks the model of an image edit: `imageEdit`, or `image` while that is unset or names no image model.
 * The fallback chain of `imageEdit` has no say, as it only follows a role that counts as set.
 */
export function imageEditRole(settings: Settings, registry: MediaRoleRegistry): "image" | "imageEdit" {
	const entries = mediaEntries("imageEdit", settings.getModelRole("imageEdit"), settings, registry);
	return entries.length > 0 ? "imageEdit" : "image";
}

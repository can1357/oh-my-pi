/** What the entries of a media role name: job models, catalog models, or models meant for something else. */
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { cfgRetryFallbackChains } from "../session/settings";
import { type ExtensionTarget, extensionModelTarget } from "../tools/media/extension-definition";
import { normalizeHostedModelId } from "../tools/media/types";
import type { ModelRegistry } from "./model-registry";
import { resolveConfiguredModelPatterns, resolveModelRoleValue } from "./model-resolver";
import { isMediaJobRole } from "./model-roles";
import type { Settings } from "./settings";

/** The parts of the registry that say what a selector names. */
export type MediaRoleRegistry = Pick<ModelRegistry, "getAll" | "find" | "getProviderMediaJobs">;

/** The selectors `role` names, then those of its fallback chain. */
export function roleSelectors(role: string, settings: Settings): string[] {
	return [settings.getModelRole(role), cfgRetryFallbackChains.get(settings)[role]].flatMap(value =>
		resolveConfiguredModelPatterns(value, settings),
	);
}

/** The extension target of a job model; undefined for an id of the catalog, which can hold the provider's own rows. */
export function jobTarget(registry: MediaRoleRegistry, id: string): ExtensionTarget | undefined {
	const target = extensionModelTarget(registry, id);
	if (!target || target.jobs.models.some(model => model.id === target.id)) return target;
	return registry.find(target.provider, target.id) ? undefined : target;
}

/**
 * Whether the user has a media job role's name for something else, such as a chat model for questions about videos:
 * each entry is a catalog model of another kind. An unknown model, a job model and a video model without a credential
 * are meant for the job, so a broken setup is not mistaken for this.
 */
export function isCustomMediaRole(role: string, settings: Settings, registry: MediaRoleRegistry): boolean {
	if (!isMediaJobRole(role) || !settings.getModelRole(role)?.trim()) return false;
	return namesOtherKinds(role, role === "video" || role === "videoEdit" ? "video" : undefined, settings, registry);
}

/** The role that picks the model of an image edit: `imageEdit`, or `image` while that is unset or names no image model. */
export function imageEditRole(settings: Settings, registry: MediaRoleRegistry): "image" | "imageEdit" {
	const set = settings.getModelRole("imageEdit")?.trim();
	return set && !namesOtherKinds("imageEdit", "image", settings, registry) ? "imageEdit" : "image";
}

/** Whether every entry of `role` is meant for something else than the kind `makes`. */
function namesOtherKinds(
	role: string,
	makes: "image" | "video" | undefined,
	settings: Settings,
	registry: MediaRoleRegistry,
): boolean {
	const selectors = roleSelectors(role, settings);
	return selectors.length > 0 && selectors.every(id => namesOtherKind(id, makes, settings, registry));
}

/** Whether `id` names a known catalog model that is neither a job model nor of the kind `makes`. */
export function namesOtherKind(
	id: string,
	makes: "image" | "video" | undefined,
	settings: Settings,
	registry: MediaRoleRegistry,
): boolean {
	if (normalizeHostedModelId(id).startsWith("fal/") || jobTarget(registry, id)) return false;
	const pool = registry
		.getAll("all")
		.filter(model => !id.includes("/") || id.startsWith(`${model.provider}/`) || id === model.id);
	const capable = makes ? pool.filter(model => modelKind(model) === makes) : [];
	if (capable.length > 0 && resolveModelRoleValue(id, capable, { settings }).model) return false;
	return resolveModelRoleValue(id, pool, { settings }).model !== undefined;
}

/** Resolve an action's model before any schema fetch, file upload or billable request. */
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { resolveConfiguredModelPatterns, resolveModelRoleValue } from "../../config/model-resolver";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import { cfgRetryFallbackChains } from "../../session/settings";
import type { MediaKind } from "../../stencil/media-roster";
import { ToolError } from "../tool-errors";
import { type ExtensionMediaClient, extensionClient } from "./extension-client";
import { extensionModelTarget, type ExtensionTarget } from "./extension-definition";
import { type MediaAvailability, type MediaContext, normalizeHostedModelId } from "./types";

/** A generation role never takes over a different operation such as stem separation or upscaling. */
const ROLES: Readonly<Record<string, string>> = {
	"audio.music": "music",
	"audio.sfx": "audio",
	"mesh.gen": "mesh",
	"video.gen": "video",
	"video.edit": "videoEdit",
	"image.gen": "image",
	"image.edit": "image",
	"speech.speak": "speech",
	"speech.transcribe": "dictation",
};

export type MediaRoute =
	| { kind: "extension"; model: string; client: ExtensionMediaClient; provider: string }
	| { kind: "hosted"; model: string }
	| { kind: "catalog"; model: string };

function mediaKind(op: string): MediaKind {
	if (op.startsWith("image.")) return "image";
	if (op.startsWith("video.")) return "video";
	if (op.startsWith("mesh.")) return "3d";
	if (op === "speech.transcribe") return "stt";
	if (op === "speech.speak" || op === "speech.dialogue") return "tts";
	return "audio";
}

/** The selectors `role` names, then those of its fallback chain. */
function roleSelectors(role: string, settings: Settings): string[] {
	return [settings.getModelRole(role), cfgRetryFallbackChains.get(settings)[role]].flatMap(value =>
		resolveConfiguredModelPatterns(value, settings),
	);
}

/** Providers `role` names: a default model there bills an account the user chose for the role. */
export function roleProviders(role: string, settings: Settings): Set<string> {
	const providers = new Set<string>();
	for (const selector of roleSelectors(role, settings)) {
		const slash = selector.indexOf("/");
		if (normalizeHostedModelId(selector).startsWith("fal/")) providers.add(STENCIL_PROVIDER);
		else if (slash > 0) providers.add(selector.slice(0, slash));
	}
	return providers;
}

/** The extension target of a job model; undefined for an id of the catalog, which can hold the provider's own rows. */
function jobTarget(registry: ModelRegistry, id: string): ExtensionTarget | undefined {
	const target = extensionModelTarget(registry, id);
	if (!target || target.jobs.models.some(model => model.id === target.id)) return target;
	return registry.find(target.provider, target.id) ? undefined : target;
}

/** Where `id` runs now; a ToolError says why its job model cannot, undefined that no model matches. */
function routeSelector(
	op: string,
	id: string,
	available: MediaAvailability,
	ctx: MediaContext,
): MediaRoute | ToolError | undefined {
	const { settings, modelRegistry: registry } = ctx;
	const kind = mediaKind(op);
	const normalized = normalizeHostedModelId(id);
	if (normalized.startsWith("fal/")) {
		const offered = available.kinds.includes(kind) || (kind === "tts" && available.kinds.includes("audio"));
		return offered ? { kind: "hosted", model: normalized } : undefined;
	}
	const target = jobTarget(registry, id);
	if (target) {
		const entry = target.jobs.models.find(model => model.id === target.id);
		if (entry ? entry.kind !== kind : !target.jobs.schema) {
			return new ToolError(`Media model ${id} is not registered for ${kind}.`);
		}
		try {
			return { kind: "extension", model: id, client: extensionClient(target, ctx), provider: target.provider };
		} catch (error) {
			if (error instanceof ToolError) return error;
			throw error;
		}
	}
	// Catalog video models speak OpenRouter's wire, which only generates.
	if (!settings || kind === "audio" || kind === "3d" || (kind === "video" && op !== "video.gen")) return undefined;
	const offline = cfgOffline.get(settings);
	const pool = registry.getAvailable("all").filter(model => {
		if (offline && model.provider !== ctx.model?.provider && model.provider !== "local") return false;
		if (id.includes("/") && !id.startsWith(`${model.provider}/`) && id !== model.id) return false;
		const compatible = kind === "video" ? model.api === "openrouter-video" : modelKind(model) === kind;
		return compatible && (model.provider === "local" || registry.hasConfiguredAuth(model));
	});
	const match = resolveModelRoleValue(id, pool, { settings }).model;
	return match && { kind: "catalog", model: `${match.provider}/${match.id}` };
}

/**
 * Every entry of the role of `op` and its fallback chain that can run now, in order. `refusal` is why the first job
 * model among the others cannot.
 */
export function roleRoutes(
	op: string,
	available: MediaAvailability,
	ctx: MediaContext,
): { routes: MediaRoute[]; refusal?: ToolError } {
	const role = ROLES[op];
	const routes: MediaRoute[] = [];
	let refusal: ToolError | undefined;
	for (const id of role && ctx.settings ? roleSelectors(role, ctx.settings) : []) {
		const route = routeSelector(op, id, available, ctx);
		if (route instanceof ToolError) refusal ??= route;
		else if (route && !routes.some(({ model }) => model === route.model)) routes.push(route);
	}
	return { routes, refusal };
}

/** No model and no matching role means the existing input-sensitive default is still in charge. */
export function resolveMediaRoute(
	op: string,
	params: Record<string, unknown>,
	available: MediaAvailability,
	ctx: MediaContext,
): MediaRoute | undefined {
	const { settings, modelRegistry: registry } = ctx;
	const explicit = typeof params.model === "string" ? params.model.trim() : "";
	const role = ROLES[op];
	if (!explicit && !(role && settings?.getModelRole(role)?.trim())) return undefined;
	const kind = mediaKind(op);
	const selectors =
		!explicit && role && settings
			? roleSelectors(role, settings)
			: resolveConfiguredModelPatterns(explicit, settings);
	// Keep the native catalog's local voice, dictation and image fallback policies intact.
	const catalogRole = kind === "image" || kind === "tts" || kind === "stt";
	if (
		catalogRole &&
		selectors.length &&
		!selectors.some(
			id =>
				jobTarget(registry, id) ||
				(normalizeHostedModelId(id).startsWith("fal/") &&
					!(kind === "image" && registry.find("stencil", id.replace(/^stencil\//, "")))),
		)
	) {
		return undefined;
	}
	let unavailable: ToolError | undefined;
	for (const id of selectors) {
		const hosted = normalizeHostedModelId(id).startsWith("fal/");
		if (explicit && !explicit.startsWith("@") && !hosted && !jobTarget(registry, id)) return undefined;
		const route = routeSelector(op, id, available, ctx);
		if (route instanceof ToolError) unavailable = route;
		else if (route) return route;
		else if (explicit && hosted) return undefined; // Keep the action's own login and offline diagnostics.
	}
	throw unavailable ?? new ToolError(`No available ${kind} model matches ${explicit || `modelRoles.${role}`}.`);
}

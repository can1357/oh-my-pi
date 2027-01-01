/** Resolve an action's model before any schema fetch, file upload or billable request. */
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { resolveConfiguredModelPatterns, resolveModelRoleValue } from "../../config/model-resolver";
import {
	imageEditRole,
	mediaMatchPreferences,
	type MediaRoleRegistry,
	mediaRoleSelectors,
	readMediaSelector,
} from "../../config/media-roles";
import type { Settings } from "../../config/settings";
import type { MediaKind } from "../../stencil/media-roster";
import { ToolError } from "../tool-errors";
import { type ExtensionMediaClient, extensionClient } from "./extension-client";
import type { MediaAvailability, MediaContext } from "./types";

/** A generation role never takes over a different operation such as stem separation or upscaling. */
const ROLES: Readonly<Record<string, string>> = {
	"audio.music": "music",
	"audio.sfx": "sfx",
	"mesh.gen": "mesh",
	"video.gen": "video",
	"video.edit": "videoEdit",
	"image.gen": "image",
	"image.edit": "image",
	"speech.speak": "speech",
	"speech.transcribe": "dictation",
};

/** The role that picks the model of `op`; undefined when none does. */
export function mediaRole(op: string, { settings, modelRegistry }: MediaContext): string | undefined {
	return op === "image.edit" && settings ? imageEditRole(settings, modelRegistry) : ROLES[op];
}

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

/**
 * Providers `role` names for its media work, in lower case: a default model there bills an account the user chose for
 * the role.
 */
export function roleProviders(role: string, settings: Settings, registry: MediaRoleRegistry): Set<string> {
	const providers = new Set<string>();
	for (const selector of mediaRoleSelectors(role, settings, registry)) {
		const slash = selector.indexOf("/");
		if (readMediaSelector(registry, selector).kind === "hosted") providers.add(STENCIL_PROVIDER);
		else if (slash > 0) providers.add(selector.slice(0, slash).toLowerCase());
	}
	return providers;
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
	const named = readMediaSelector(registry, id);
	if (named.kind === "hosted") {
		const offered = available.kinds.includes(kind) || (kind === "tts" && available.kinds.includes("audio"));
		return offered ? { kind: "hosted", model: named.model } : undefined;
	}
	if (named.kind === "job") {
		const { target, model } = named;
		const entry = target.jobs.models.find(({ id }) => id === target.id);
		if (entry ? entry.kind !== kind : !target.jobs.schema) {
			return new ToolError(`Media model ${model} is not registered for ${kind}.`);
		}
		try {
			return { kind: "extension", model, client: extensionClient(target, ctx), provider: target.provider };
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
		const compatible = kind === "video" ? model.api === "openrouter-video" : modelKind(model) === kind;
		return compatible && (model.provider === "local" || registry.hasConfiguredAuth(model));
	});
	const match = resolveModelRoleValue(id, pool, {
		settings,
		matchPreferences: mediaMatchPreferences(registry),
	}).model;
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
	const role = mediaRole(op, ctx);
	const routes: MediaRoute[] = [];
	let refusal: ToolError | undefined;
	for (const id of role && ctx.settings ? mediaRoleSelectors(role, ctx.settings, ctx.modelRegistry) : []) {
		const route = routeSelector(op, id, available, ctx);
		if (route instanceof ToolError) refusal ??= route;
		else if (route && !routes.some(({ model }) => model === route.model)) routes.push(route);
	}
	return { routes, refusal };
}

/** No model, no matching role and no fallback chain of it means the input-sensitive default is still in charge. */
export function resolveMediaRoute(
	op: string,
	params: Record<string, unknown>,
	available: MediaAvailability,
	ctx: MediaContext,
): MediaRoute | undefined {
	const { settings, modelRegistry: registry } = ctx;
	const explicit = typeof params.model === "string" ? params.model.trim() : "";
	const role = mediaRole(op, ctx);
	if (!explicit && !(role && settings)) return undefined;
	const kind = mediaKind(op);
	const selectors =
		!explicit && role && settings
			? mediaRoleSelectors(role, settings, registry)
			: resolveConfiguredModelPatterns(explicit, settings);
	// Nothing is set, or the user has the name for other work, such as `video` for a chat model that answers questions
	// about videos.
	if (!explicit && selectors.length === 0) return undefined;
	// Keep the native catalog's local voice, dictation and image fallback policies intact.
	const catalogRole = kind === "image" || kind === "tts" || kind === "stt";
	if (
		catalogRole &&
		!selectors.some(id => {
			const named = readMediaSelector(registry, id);
			return (
				named.kind === "job" ||
				(named.kind === "hosted" && !(kind === "image" && registry.find(STENCIL_PROVIDER, named.model)))
			);
		})
	) {
		return undefined;
	}
	let unavailable: ToolError | undefined;
	for (const id of selectors) {
		const named = readMediaSelector(registry, id).kind;
		if (explicit && !explicit.startsWith("@") && named === "catalog") return undefined;
		const route = routeSelector(op, id, available, ctx);
		if (route instanceof ToolError) unavailable = route;
		else if (route) return route;
		else if (explicit && named === "hosted") return undefined; // Keep the action's own login and offline diagnostics.
	}
	const source = role && !settings?.getModelRole(role)?.trim() ? `retry.fallbackChains.${role}` : `modelRoles.${role}`;
	throw unavailable ?? new ToolError(`No available ${kind} model matches ${explicit || source}.`);
}

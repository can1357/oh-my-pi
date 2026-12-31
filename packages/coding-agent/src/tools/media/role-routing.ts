/** Resolve an action's model before any schema fetch, file upload or billable request. */
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { resolveConfiguredModelPatterns, resolveModelRoleValue } from "../../config/model-resolver";
import { cfgRetryFallbackChains } from "../../session/settings";
import type { MediaKind } from "../../stencil/media-roster";
import { ToolError } from "../tool-errors";
import { type ExtensionMediaClient, extensionClientFor } from "./extension-client";
import { extensionTarget } from "./extension-definition";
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
	const selector = explicit || (role && settings?.getModelRole(role)?.trim());
	if (!selector) return undefined;
	const kind = mediaKind(op);
	const selectors = resolveConfiguredModelPatterns(selector, settings);
	if (!explicit && settings && role) {
		const fallbacks = cfgRetryFallbackChains.get(settings)[role];
		if (fallbacks?.length) selectors.push(...resolveConfiguredModelPatterns(fallbacks, settings));
	}
	// Keep the native catalog's local voice, dictation and image fallback policies intact.
	const catalogRole = kind === "image" || kind === "tts" || kind === "stt";
	if (
		catalogRole &&
		selectors.length &&
		!selectors.some(id => {
			const target = extensionTarget(registry, id);
			if (target) {
				return (
					target.jobs.models.some(model => model.id === target.id) || !registry.find(target.provider, target.id)
				);
			}
			return (
				normalizeHostedModelId(id).startsWith("fal/") &&
				!(kind === "image" && registry.find("stencil", id.replace(/^stencil\//, "")))
			);
		})
	) {
		return undefined;
	}
	let unavailable: ToolError | undefined;
	for (const id of selectors) {
		const normalized = normalizeHostedModelId(id);
		if (normalized.startsWith("fal/")) {
			if (available.kinds.includes(kind) || (kind === "tts" && available.kinds.includes("audio"))) {
				return { kind: "hosted", model: normalized };
			}
			if (explicit) return undefined; // Keep the action's own login and offline diagnostics.
			continue;
		}
		const target = extensionTarget(registry, id);
		const entry = target?.jobs.models.find(model => model.id === target.id);
		if (target && (entry || !registry.find(target.provider, target.id))) {
			if (entry ? entry.kind !== kind : !target.jobs.schema) {
				unavailable = new ToolError(`Media model ${id} is not registered for ${kind}.`);
				continue;
			}
			try {
				const client = extensionClientFor(id, ctx);
				if (client) return { kind: "extension", model: id, client, provider: target.provider };
			} catch (error) {
				if (!(error instanceof ToolError)) throw error;
				unavailable = error;
			}
			continue;
		}
		if (explicit && !explicit.startsWith("@")) return undefined;
		// Catalog video models speak OpenRouter's wire, which only generates.
		if (!settings || (!catalogRole && op !== "video.gen")) continue;
		const offline = cfgOffline.get(settings);
		const pool = registry.getAvailable("all").filter(model => {
			if (offline && model.provider !== ctx.model?.provider && model.provider !== "local") return false;
			if (id.includes("/") && !id.startsWith(`${model.provider}/`) && id !== model.id) return false;
			const compatible = kind === "video" ? model.api === "openrouter-video" : modelKind(model) === kind;
			return compatible && (model.provider === "local" || registry.hasConfiguredAuth(model));
		});
		const match = resolveModelRoleValue(id, pool, { settings }).model;
		if (match) return { kind: "catalog", model: `${match.provider}/${match.id}` };
	}
	throw unavailable ?? new ToolError(`No available ${kind} model matches ${explicit || `modelRoles.${role}`}.`);
}

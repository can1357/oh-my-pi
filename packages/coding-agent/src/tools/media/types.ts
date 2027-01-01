/** Shared types and small helpers for the media namespaces and hosted job runner. */
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { MediaJob } from "../../stencil/media-client";
import type { MediaKind } from "../../stencil/media-roster";
import type { SavedMedia } from "../media-files";
import type { SpeechBackend } from "../media-speech";

/** Session context that media namespaces read (session manager, model registry, fetch). */
export type { MediaContext } from "../media-context";

/** A generated media file saved to disk. */
export interface MediaFile extends SavedMedia {
	width?: number;
	height?: number;
}

/** A file input: a local path, remote URL, or explicit path/url wrapper. */
export type MediaInput = string | { path: string } | { url: string };

/** Structured outcome of a media namespace action, returned to the eval cell. */
export interface MediaActionDetails {
	files: MediaFile[];
	/** Named tracks returned by audio separation. */
	stems?: Record<string, MediaFile>;
	model: string;
	provider?: string;
	jobId?: string;
	status?: MediaJob["status"];
	text?: string;
	adjustments?: string[];
	raw?: unknown;
	[extra: string]: unknown;
}

/** Tool result of a media action: printed text plus structured details. */
export interface MediaActionOutcome extends AgentToolResult<MediaActionDetails> {
	details: MediaActionDetails;
}

/** What the session can run across all media namespaces right now. */
export interface MediaAvailability {
	readonly image: "default" | "explicit" | undefined;
	/** The same for `edit`, when the `imageEdit` role picks its model. */
	readonly imageEdit?: "default" | "explicit";
	/** Speech-synthesis backends available to the session. */
	readonly speechTts: readonly SpeechBackend[];
	/** Speech-to-text backends available to the session. */
	readonly speechStt: readonly string[];
	/** Whether OpenRouter's `openrouter-video` model is available. */
	readonly openrouterVideo: boolean;
	/** Hosted Stencil fal kinds reachable by the session's login. */
	readonly kinds: readonly MediaKind[];
	/** Kinds `media.job` runs on the providers of extensions; absent when there are none. */
	readonly extensionJobs?: readonly MediaKind[];
}

/** Whether any media namespace can run in this session. */
export function offersMedia(available: MediaAvailability): boolean {
	return (
		available.image !== undefined ||
		available.speechTts.length > 0 ||
		available.speechStt.length > 0 ||
		available.openrouterVideo ||
		available.kinds.length > 0 ||
		!!available.extensionJobs?.length
	);
}

/** Hosted model id without the `stencil/` selector prefix and with `fal-ai/` normalized to `fal/`, prefixes in any case. */
export function normalizeHostedModelId(model: string): string {
	const trimmed = model.trim();
	const prefix = `${STENCIL_PROVIDER}/`;
	const bare = trimmed.slice(0, prefix.length).toLowerCase() === prefix ? trimmed.slice(prefix.length) : trimmed;
	return bare.replace(/^fal(?:-ai)?\//i, "fal/");
}

/** Unwrap a file input (string, `{ path }`, `{ url }`) to its path or URL string. */
export function unwrapFileInput(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() === "" ? undefined : value;
	if (!isRecord(value)) return undefined;
	if (typeof value.path === "string" && value.path.trim() !== "") return value.path;
	if (typeof value.url === "string" && value.url.trim() !== "") return value.url;
	return undefined;
}

/** Unwrap one file input or an array of them into a flat list of path/URL strings. */
export function unwrapFileInputList(value: unknown): string[] {
	const out: string[] = [];
	const visit = (item: unknown): void => {
		if (Array.isArray(item)) {
			for (const child of item) visit(child);
			return;
		}
		const unwrapped = unwrapFileInput(item);
		if (unwrapped !== undefined) out.push(unwrapped);
	};
	visit(value);
	return out;
}

/** One-line adjustment summary for a result, or `undefined` when nothing changed. */
export function formatAdjustmentsLine(adjustments: readonly string[]): string | undefined {
	return adjustments.length === 0 ? undefined : `Adjusted: ${adjustments.join("; ")}`;
}

/** Resolve the output path option from any accepted alias (`outputPath`, `output_path`, `out`, ...). */
export function mediaOutputOption(params: Record<string, unknown>): string | undefined {
	const keys = ["outputPath", "output_path", "out", "output", "saveTo", "save_to"] as const;
	for (const key of keys) {
		const value = params[key];
		if (typeof value === "string" && value !== "") return value;
	}
	return undefined;
}

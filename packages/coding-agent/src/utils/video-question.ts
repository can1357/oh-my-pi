/**
 * `read <video>?q=<question>`: one Gemini call that watches the video and
 * returns a text answer, so video tokens never enter the main context.
 *
 * The chat context stays text-only; the video part is injected into the built
 * generateContent payload (`fileData` for YouTube and Files API uploads,
 * `inlineData` for local bytes). A request that cannot carry the video fails:
 * a Gemini model asked about a video it never received answers confidently
 * from the question alone.
 */
import * as fs from "node:fs/promises";
import { instrumentedCompleteSimple, resolveTelemetry } from "@oh-my-pi/pi-agent-core";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { type Api, type AssistantMessage, completeSimple, type Model, type Usage } from "@oh-my-pi/pi-ai";
import { resolvedApiKeyBearer, seedApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { mapGoogleUsage } from "@oh-my-pi/pi-ai/providers/google-shared";
import { minimumSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { calculateCost, getEffectiveTokenCost, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { type } from "@oh-my-pi/omptype";
import { isRecord, prompt, sleepLong } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { createGeminiProviderFileClient, isOfficialGeminiModel } from "../blob-broker/provider-files-gemini";
import type { FetchImpl } from "../blob-broker/uploader-runtime";
import { extractTextContent } from "../commit/utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import { acceptsVideoChat } from "../config/model-roles";
import videoQuestionClipTemplate from "../prompts/tools/video-question-clip.md" with { type: "text" };
import videoQuestionSystemPromptTemplate from "../prompts/tools/video-question-system.md" with { type: "text" };
import { journalCompletion } from "../session/model-usage-journal";
import { concreteThinkingLevel, resolveThinkingLevelForModel, toReasoningEffort } from "../thinking/levels";
import type { ToolSession } from "../tools";
import { cfgReadVideoQuestionTimeoutMs } from "../tools/settings";
import { ToolError } from "../tools/tool-errors";
import { readUrlHref } from "../tools/details/fetch";
import {
	formatVideoTimestamp,
	probeVideo,
	transcodeVideoForInline,
	transcodeVideoToFile,
	type VideoClipRange,
	VideoError,
} from "./video";
import {
	resolveSocialVideo,
	type SocialVideoDeps,
	type SocialVideoPost,
	splitSocialVideoQuestionTarget,
} from "./video-social";
import { boundedCleanup } from "./bounded-cleanup";

/** Raw bytes sent inline; base64 keeps the request under Gemini's 20 MB inline ceiling. */
export const INLINE_VIDEO_MAX_BYTES = 14 * 1024 * 1024;
/** Files API per-file ceiling on the free tier. */
export const FILES_API_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * Unclipped local videos at least this long take agentic processing when an AI Studio key can
 * serve it; unclipped YouTube links always do. A local length ffprobe cannot read counts as long
 * unless the file fits inline: agentic costs a few thousand tokens on any length, while a long
 * video sent static can exhaust the context window.
 */
export const AGENTIC_MIN_DURATION_SEC = 600;
const INTERACTION_POLL_MS = 5_000;
/** Interactions API revision whose response carries `steps` and `usage` as parsed below. */
const INTERACTIONS_API_REVISION = "2026-05-20";

/** Gemini MIME per container it decodes; anything else is re-encoded to MP4 first. */
const GEMINI_VIDEO_MIME_BY_EXT: Record<string, string> = {
	".mp4": "video/mp4",
	".m4v": "video/mp4",
	".mov": "video/mov",
	".webm": "video/webm",
	".avi": "video/avi",
	".wmv": "video/wmv",
	".mpeg": "video/mpeg",
	".mpg": "video/mpg",
	".3gp": "video/3gpp",
	".flv": "video/x-flv",
};

/** What the question is about: a public YouTube video, a social-media post's video, or a local file. */
export type VideoQuestionSource =
	| { kind: "youtube"; url: string; videoId: string; range?: VideoClipRange }
	/** Downloaded to a temp file first, then asked like a local file. */
	| { kind: "social"; post: SocialVideoPost }
	| {
			kind: "file";
			absolutePath: string;
			sizeBytes: number;
			/** Known duration; when absent, an unclipped question probes it under the question's timeout. */
			durationSec?: number;
			range?: VideoClipRange;
	  };

/** A source whose video Gemini can receive as is. */
type AttachableSource = Exclude<VideoQuestionSource, { kind: "social" }>;

/** Video-capable model selected for an explicit video question. */
export interface ResolvedVideoQuestionModel {
	model: Model<Api>;
	selectedPattern: string | undefined;
	/** Thinking level of the configured entry that matched, so an ordered role never falls back to its first entry's level. */
	thinkingLevel?: ThinkingLevel;
}

/** Text and accounting returned by one video question. */
export interface VideoQuestionResult {
	text: string;
	model: string;
	usage: Usage;
	/** `static` samples frames at a fixed rate; `agentic` lets Gemini navigate the timeline. */
	mode: "static" | "agentic";
}

/** Injectable transports, for tests. */
/** Best-effort cleanup a question registers; it runs under the signal of its own short deadline. */
type Cleanup = (signal: AbortSignal) => Promise<unknown>;

export interface VideoQuestionDeps {
	completeImpl?: typeof completeSimple;
	fetchImpl?: FetchImpl;
	/** Files API processing poll interval; defaults to the client's. */
	filePollIntervalMs?: number;
	/** Interaction status poll interval. */
	interactionPollMs?: number;
	/** Social post resolution transports. */
	social?: SocialVideoDeps;
	/** Deadline of each best-effort cleanup (cancel, deletes) after a question ends; defaults to 5 s. */
	cleanupTimeoutMs?: number;
	/** Duration probe for local videos; defaults to ffprobe. */
	probeVideo?: typeof probeVideo;
	/** Re-encode for Files API uploads; defaults to ffmpeg. */
	transcodeVideo?: typeof transcodeVideoToFile;
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** The YouTube video id of a watch, short, embed or youtu.be URL; null for anything else. */
export function youTubeVideoId(url: URL): string | null {
	const host = url.hostname.replace(/^www\./, "");
	const segments = url.pathname.split("/").filter(Boolean);
	let id: string | null | undefined;
	if (host === "youtube.com" || host === "m.youtube.com") {
		if (url.pathname === "/watch") id = url.searchParams.get("v");
		else if (segments[0] === "v" || segments[0] === "embed" || segments[0] === "shorts") id = segments[1];
	} else if (host === "youtu.be") {
		id = segments[0];
	}
	return id && YOUTUBE_ID_RE.test(id) ? id : null;
}

/** YouTube `t=`/`start=`/`end=` value (`90`, `90s`, `1m30s`, `1h2m3s`) in seconds. */
function youTubeSeconds(value: string | null): number | undefined {
	if (!value) return undefined;
	const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/i.exec(value.trim());
	if (!match || (match[1] ?? match[2] ?? match[3]) === undefined) return undefined;
	return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

/**
 * Peel `q=<question>` from a YouTube URL (`watch?v=ID&q=...`, `youtu.be/ID?q=...`).
 * `t=`/`start=` and `end=` become the clip window. `q` is no YouTube watch
 * parameter, so taking it never changes which video the URL names. Null when
 * the target is not a YouTube video URL or carries no question.
 */
export function splitYouTubeQuestionTarget(
	readPath: string,
): { source: Extract<VideoQuestionSource, { kind: "youtube" }>; question: string } | null {
	// The same URL forms `read` fetches, scheme-less `www.` hosts included.
	const href = readUrlHref(readPath);
	if (href === null) return null;
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return null;
	}
	const question = url.searchParams.get("q");
	const videoId = youTubeVideoId(url);
	if (!question || !videoId) return null;
	const start = youTubeSeconds(url.searchParams.get("t")) ?? youTubeSeconds(url.searchParams.get("start"));
	const end = youTubeSeconds(url.searchParams.get("end"));
	if (start !== undefined && end !== undefined && end <= start) {
		throw new ToolError(`YouTube clip end (${end}s) must come after its start (${start}s).`);
	}
	const range: VideoClipRange | undefined =
		start !== undefined || end !== undefined
			? { kind: "range", start: start ?? 0, end, raw: `${start ?? 0}s-${end === undefined ? "" : `${end}s`}` }
			: undefined;
	return {
		question,
		source: { kind: "youtube", url: `https://www.youtube.com/watch?v=${videoId}`, videoId, ...(range && { range }) },
	};
}

/**
 * Peel `q=<question>` from a YouTube link or an X, TikTok or Reddit post URL.
 * Social posts take no clip window: their time parameters are ignored.
 */
export function splitVideoUrlQuestionTarget(
	readPath: string,
): { source: Extract<VideoQuestionSource, { kind: "youtube" | "social" }>; question: string } | null {
	const youTube = splitYouTubeQuestionTarget(readPath);
	if (youTube) return youTube;
	const social = splitSocialVideoQuestionTarget(readPath);
	return social && { source: { kind: "social", post: social.post }, question: social.question };
}

/**
 * Resolve the model behind `read <video>?q=`: the `video` role, then `vision`,
 * `default` and the active model, keeping only chat models a video part reaches
 * (Gemini SKUs on Google wires). Otherwise the active provider is preferred,
 * then any video-capable model. Offline mode (`models.offline`) keeps every
 * candidate on the active model's provider.
 */
export function resolveVideoQuestionModel(session: ToolSession): ResolvedVideoQuestionModel {
	const modelRegistry = session.modelRegistry;
	if (!modelRegistry) throw new ToolError("Model registry is unavailable for video questions.");
	const activeModelPattern = session.getActiveModelString?.() ?? session.getModelString?.();
	const offline = cfgOffline.get(session.settings);
	const offlineProvider = offline ? session.getActiveModel?.()?.provider : undefined;
	const availableModels = !offline
		? modelRegistry.getAvailable()
		: offlineProvider
			? modelRegistry.getAvailableForProviders(new Set([offlineProvider]))
			: [];

	// The shared role resolver walks every ordered entry of a role, here over the models a video part reaches.
	const candidates = availableModels.filter(acceptsVideoChat);
	const matchPreferences = getModelMatchPreferences(session.settings);
	for (const pattern of ["@video", "@vision", "@default", activeModelPattern]) {
		if (!pattern) continue;
		const resolved = resolveModelRoleValue(pattern, candidates, {
			settings: session.settings,
			matchPreferences,
		});
		if (resolved.model) {
			return {
				model: resolved.model,
				selectedPattern: pattern,
				thinkingLevel: concreteThinkingLevel(resolved.thinkingLevel),
			};
		}
	}
	const activeProvider = session.getActiveModel?.()?.provider;
	const model = candidates.find(candidate => candidate.provider === activeProvider) ?? candidates[0];
	if (model) return { model, selectedPattern: undefined };
	if (offline) {
		throw new ToolError(
			`Offline mode (models.offline) keeps video questions on the active model's provider${offlineProvider ? ` (${offlineProvider})` : ""}, which has no video-capable model.`,
		);
	}
	throw new ToolError(
		"No video-capable model is available. Video questions need a Gemini model on google (AI Studio key) or google-vertex; log in to one and set modelRoles.video.",
	);
}

/**
 * The AI Studio model that runs agentic processing for a long video: the static
 * model itself when it qualifies. Only when no configured pattern picked the
 * static model (`pinned` false) may another model stand in: the same SKU under
 * `google`, else the cheapest agentic-capable `google` model (rows without a
 * rate card last). A role or active model never moves the video to another
 * provider's credential.
 */
function resolveAgenticModel(session: ToolSession, staticModel: Model<Api>, pinned: boolean): Model<Api> | undefined {
	const qualifies = (model: Model<Api>) =>
		acceptsVideoChat(model) && isOfficialGeminiModel(model) && model.agenticVideoInput === true;
	if (qualifies(staticModel)) return staticModel;
	if (pinned) return undefined;
	const offline = cfgOffline.get(session.settings);
	if (offline && session.getActiveModel?.()?.provider !== "google") return undefined;
	const registry = session.modelRegistry;
	if (!registry) return undefined;
	const candidates = registry.getAvailableForProviders(new Set(["google"])).filter(qualifies);
	const sameSku = candidates.find(candidate => candidate.id === staticModel.id);
	if (sameSku) return sameSku;
	let cheapest: Model<Api> | undefined;
	let cheapestPrice = Number.POSITIVE_INFINITY;
	for (const candidate of candidates) {
		if (getModelPricingStatus(candidate) === "unknown") continue;
		const { input, output } = getEffectiveTokenCost(candidate.cost);
		if (input + output < cheapestPrice) {
			cheapest = candidate;
			cheapestPrice = input + output;
		}
	}
	return cheapest ?? candidates[0];
}

async function resolveApiKey(session: ToolSession, model: Model<Api>, signal: AbortSignal | undefined) {
	const apiKey = session.modelRegistry?.resolver(model, session.getSessionId?.() ?? undefined);
	const initialKey =
		typeof apiKey === "function" ? await apiKey({ lastChance: false, error: undefined, signal }) : apiKey;
	const bearer = resolvedApiKeyBearer(initialKey);
	if (!bearer) {
		throw new ToolError(
			`No API key available for ${model.provider}/${model.id}. Configure credentials for this provider or choose another video-capable model for modelRoles.video.`,
		);
	}
	return { apiKey, initialKey, bearer };
}

/** `"12s"` / `"10.5s"`, the offset form both Gemini wires take. */
function offset(seconds: number): string {
	return `${Number(seconds.toFixed(3))}s`;
}

/**
 * Re-encode a local video for a Files API upload into a temp file (removed through `cleanup`) and return it as a
 * file-backed Blob, so a clip up to the 2 GB upload limit streams from disk instead of being read into memory.
 */
async function reencodedUpload(
	absolutePath: string,
	range: VideoClipRange | undefined,
	deps: VideoQuestionDeps,
	cleanup: Cleanup[],
	signal: AbortSignal | undefined,
): Promise<Blob> {
	const dir = await TempDir.create("@omp-video-upload-");
	cleanup.push(() => dir.remove());
	const out = dir.join("clip.mp4");
	await (deps.transcodeVideo ?? transcodeVideoToFile)(absolutePath, range, FILES_API_MAX_BYTES, out, signal);
	return Bun.file(out);
}

/**
 * The generateContent part for the video. Local files ride inline unless a
 * direct AI Studio key can upload them; a clip range, an unsupported container
 * or an oversized file on a wire without uploads is re-encoded (cut, then
 * downscaled) to fit inline, or rejected.
 */
async function staticVideoPart(
	model: Model<Api>,
	source: AttachableSource,
	credential: string,
	deps: VideoQuestionDeps,
	cleanup: Cleanup[],
	signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
	if (source.kind === "youtube") {
		const videoMetadata = source.range && {
			startOffset: offset(source.range.start),
			...(source.range.end !== undefined && { endOffset: offset(source.range.end) }),
		};
		return {
			fileData: {
				fileUri: source.url,
				// Vertex requires a MIME on every fileData part; AI Studio takes none for YouTube.
				...(model.api === "google-vertex" && { mimeType: "video/mp4" }),
			},
			...(videoMetadata && { videoMetadata }),
		};
	}
	const ext = source.absolutePath.slice(source.absolutePath.lastIndexOf(".")).toLowerCase();
	const nativeMime = GEMINI_VIDEO_MIME_BY_EXT[ext];
	if (nativeMime && !source.range && source.sizeBytes <= INLINE_VIDEO_MAX_BYTES) {
		const bytes = await Bun.file(source.absolutePath).bytes();
		return { inlineData: { mimeType: nativeMime, data: bytes.toBase64() } };
	}
	const files = createGeminiProviderFileClient(model, credential, deps.fetchImpl, {
		pollIntervalMs: deps.filePollIntervalMs,
		cleanupTimeoutMs: deps.cleanupTimeoutMs,
	});
	try {
		if (files) {
			const reencode = source.range !== undefined || !nativeMime;
			if (!reencode && source.sizeBytes > FILES_API_MAX_BYTES) {
				throw new ToolError(
					"Video exceeds the 2 GB Files API limit. Ask about a clip range instead (e.g. clip.mp4:10m-15m?q=...).",
				);
			}
			const bytes = reencode
				? await reencodedUpload(source.absolutePath, source.range, deps, cleanup, signal)
				: Bun.file(source.absolutePath);
			const mimeType = reencode ? "video/mp4" : nativeMime;
			const handle = await files.upload({ bytes, mimeType, signal });
			cleanup.push(signal => files.delete(handle, signal));
			return { fileData: { fileUri: handle.uri, mimeType: handle.mimeType } };
		}
		const bytes = await transcodeVideoForInline(source.absolutePath, source.range, INLINE_VIDEO_MAX_BYTES, signal);
		return { inlineData: { mimeType: "video/mp4", data: bytes.toBase64() } };
	} catch (error) {
		if (error instanceof VideoError) throw new ToolError(error.message);
		throw error;
	}
}

/**
 * A local clip is cut before upload, so the model's clock restarts at 0:00; tell it where the
 * clip sits so its timestamps can be mapped back onto the full video.
 */
function withClipOffsetNote(source: AttachableSource, question: string): string {
	if (source.kind !== "file" || !source.range || source.range.start === 0) return question;
	const { start, end } = source.range;
	return prompt.render(videoQuestionClipTemplate, {
		question,
		start: formatVideoTimestamp(start),
		...(end !== undefined && { end: formatVideoTimestamp(end) }),
	});
}

/** The single user turn of a built generateContent payload (AI Studio, Vertex). */
function userTurnParts(payload: unknown): unknown[] | undefined {
	const contents = isRecord(payload) && Array.isArray(payload.contents) ? payload.contents : undefined;
	if (contents?.length !== 1) return undefined;
	const [turn] = contents;
	return isRecord(turn) && Array.isArray(turn.parts) ? turn.parts : undefined;
}

/**
 * The source as Gemini can receive it: a social post's video is downloaded to a
 * temp file (removed through `cleanup`) and then handled like a local video,
 * its duration probed only when it decides agentic processing.
 */
async function attachableSource(
	source: VideoQuestionSource,
	cleanup: Cleanup[],
	signal: AbortSignal | undefined,
	deps: VideoQuestionDeps,
): Promise<AttachableSource> {
	if (source.kind !== "social") return source;
	const dir = await TempDir.create("@omp-video-social-");
	cleanup.push(() => dir.remove());
	const absolutePath = await resolveSocialVideo(source.post, dir.path(), FILES_API_MAX_BYTES, signal, deps.social);
	const { size } = await fs.stat(absolutePath);
	return { kind: "file", absolutePath, sizeBytes: size };
}

/**
 * Run one `read …?q=` video question under its `read.videoQuestionTimeoutMs` deadline. `run` gets the single
 * signal every step must take (frame extraction, probes, transcodes, downloads, uploads and model calls), so
 * the whole question shares one deadline; a run the deadline stops fails with the timeout error, whatever step
 * it was in.
 */
export async function withVideoQuestionDeadline<T>(
	session: ToolSession,
	signal: AbortSignal | undefined,
	run: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
	const timeoutMs = cfgReadVideoQuestionTimeoutMs.get(session.settings);
	if (timeoutMs <= 0) return await run(signal);
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	try {
		return await run(signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal);
	} catch (error) {
		if (timeoutSignal.aborted && !signal?.aborted) {
			throw new ToolError(
				`Video question timed out after ${Math.round(timeoutMs / 1000)}s. Increase read.videoQuestionTimeoutMs (currently ${timeoutMs}ms; 0 disables) or ask about a shorter clip range.`,
			);
		}
		throw error;
	}
}

/**
 * Ask a video question and return the model's text answer. Long unclipped
 * videos go agentic on the Interactions API when an AI Studio key can serve
 * them; everything else is one static generateContent call on the resolved
 * model. Throws a `ToolError` whenever the video cannot be attached. Every step
 * takes `signal`; callers run it under {@link withVideoQuestionDeadline}.
 */
export async function askVideoQuestion(
	session: ToolSession,
	resolved: ResolvedVideoQuestionModel,
	requested: VideoQuestionSource,
	question: string,
	signal: AbortSignal | undefined,
	deps: VideoQuestionDeps = {},
): Promise<VideoQuestionResult> {
	const { model, selectedPattern, thinkingLevel } = resolved;
	// An unset level sends MINIMAL thinking suppression, which some Gemini SKUs reject; always ask for a real level.
	const reasoning = toReasoningEffort(resolveThinkingLevelForModel(model, thinkingLevel ?? ThinkingLevel.Low));

	const cleanup: Cleanup[] = [];
	try {
		const source = await attachableSource(requested, cleanup, signal, deps);
		if (!source.range) {
			const agenticModel = resolveAgenticModel(session, model, selectedPattern !== undefined);
			if (agenticModel) {
				// YouTube has no sanctioned length API: an unclipped link counts as long, since agentic
				// wastes little on a short video while static can cost far more on a long one.
				// Duration only steers long unclipped videos to agentic processing, so it is probed here, under the
				// question's timeout; a missing ffprobe just keeps the video static.
				const durationSec =
					source.kind === "youtube"
						? undefined
						: (source.durationSec ??
							(await (deps.probeVideo ?? probeVideo)(source.absolutePath, signal).then(
								meta => meta.durationSec,
								error => {
									// An abort (timeout or cancel) ends the question; any other failure only skips the length.
									if (error instanceof VideoError && !signal?.aborted) return undefined;
									throw error;
								},
							)));
				const long =
					source.kind === "youtube" ||
					(durationSec === undefined
						? source.sizeBytes > INLINE_VIDEO_MAX_BYTES
						: durationSec >= AGENTIC_MIN_DURATION_SEC);
				if (long) {
					return await askAgentic(session, agenticModel, source, question, reasoning, signal, deps, cleanup);
				}
			}
		}

		const { apiKey, initialKey, bearer } = await resolveApiKey(session, model, signal);
		const videoPart = await staticVideoPart(model, source, bearer, deps, cleanup, signal);
		// A Files API upload lives in the uploading key's project, so the request stays on that credential;
		// a YouTube URI and inline bytes travel with any key and keep the resolver's rotation.
		const uploaded = source.kind !== "youtube" && "fileData" in videoPart;
		let attached = false;
		session.costGate?.admit();
		const journal = journalCompletion(session.sessionManager, { purpose: "video-question" });
		const response: AssistantMessage = await instrumentedCompleteSimple(
			model,
			{
				systemPrompt: [prompt.render(videoQuestionSystemPromptTemplate)],
				messages: [{ role: "user", content: withClipOffsetNote(source, question), timestamp: Date.now() }],
			},
			{
				apiKey: uploaded
					? () => initialKey
					: typeof apiKey === "function"
						? seedApiKeyResolver(initialKey, apiKey)
						: apiKey,
				signal,
				reasoning,
				// The context has no video block; the part goes ahead of the question in the only user turn.
				onPayload: payload => {
					const parts = userTurnParts(payload);
					if (!parts) {
						throw new ToolError(
							`${model.provider}/${model.id}: unexpected ${model.api} request shape; the video could not be attached.`,
						);
					}
					parts.unshift(videoPart);
					attached = true;
					return undefined;
				},
			},
			{
				telemetry: resolveTelemetry(session.getTelemetry?.(), session.getSessionId?.() ?? undefined),
				oneshotKind: "video_question",
				completeImpl: deps.completeImpl,
			},
		);
		session.costGate?.record(response.usage.cost.total);
		journal?.(response, question);
		if (response.stopReason === "aborted") throw new ToolError("Video question request aborted.");
		if (response.stopReason === "error") {
			throw new ToolError(response.errorMessage ?? "Video question request failed.");
		}
		if (!attached) throw new ToolError("The video was not attached to the request; refusing to answer without it.");
		const text = extractTextContent(response);
		if (!text) throw new ToolError("Video model returned no text output.");
		return { text, model: `${model.provider}/${model.id}`, usage: response.usage, mode: "static" };
	} finally {
		// Every cleanup runs under its own short deadline: a stalled delete must not hold the answer.
		for (const release of cleanup) await boundedCleanup(release, deps.cleanupTimeoutMs);
	}
}

const InteractionResourceSchema = type({
	"id?": "string",
	"status?": "string",
	"error?": { "message?": "string" },
	"usage?": {
		"total_tokens?": "number",
		"total_input_tokens?": "number",
		"total_cached_tokens?": "number",
		"total_output_tokens?": "number",
		"total_thought_tokens?": "number",
		"total_tool_use_tokens?": "number",
	},
	"steps?": type({
		"type?": "string",
		"content?": type({ "type?": "string", "text?": "string" }).array().or("null"),
	}).array(),
});
type InteractionResource = typeof InteractionResourceSchema.infer;

/**
 * Agentic video understanding on the AI Studio Interactions API: Gemini reads
 * the transcript, then loads only the segments it needs (about 256x fewer
 * tokens than static on an hour-long talk). Runs as a background interaction
 * polled to completion, then deleted from server storage.
 */
async function askAgentic(
	session: ToolSession,
	model: Model<Api>,
	source: AttachableSource,
	question: string,
	reasoning: string | undefined,
	signal: AbortSignal | undefined,
	deps: VideoQuestionDeps,
	cleanup: Cleanup[],
): Promise<VideoQuestionResult> {
	const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
	const { bearer } = await resolveApiKey(session, model, signal);
	let uri: string;
	let mimeType: string | undefined;
	if (source.kind === "youtube") {
		uri = source.url;
	} else {
		const files = createGeminiProviderFileClient(model, bearer, fetchImpl, {
			pollIntervalMs: deps.filePollIntervalMs,
			cleanupTimeoutMs: deps.cleanupTimeoutMs,
		});
		if (!files)
			throw new ToolError(`${model.provider}/${model.id} cannot upload files for agentic video processing.`);
		const ext = source.absolutePath.slice(source.absolutePath.lastIndexOf(".")).toLowerCase();
		const nativeMime = GEMINI_VIDEO_MIME_BY_EXT[ext];
		if (nativeMime && source.sizeBytes > FILES_API_MAX_BYTES) {
			throw new ToolError(
				"Video exceeds the 2 GB Files API limit. Ask about a clip range instead (e.g. clip.mp4:10m-15m?q=...).",
			);
		}
		let bytes: Blob;
		try {
			bytes = nativeMime
				? Bun.file(source.absolutePath)
				: await reencodedUpload(source.absolutePath, undefined, deps, cleanup, signal);
		} catch (error) {
			if (error instanceof VideoError) throw new ToolError(error.message);
			throw error;
		}
		const handle = await files.upload({ bytes, mimeType: nativeMime ?? "video/mp4", signal });
		cleanup.push(signal => files.delete(handle, signal));
		uri = handle.uri ?? "";
		mimeType = handle.mimeType;
	}

	const base = model.baseUrl.replace(/\/+$/, "");
	const headers = {
		"Content-Type": "application/json",
		"x-goog-api-key": bearer,
		"Api-Revision": INTERACTIONS_API_REVISION,
	};
	const body = {
		model: model.requestModelId ?? model.id,
		system_instruction: prompt.render(videoQuestionSystemPromptTemplate),
		input: [
			{ type: "video", uri, ...(mimeType && { mime_type: mimeType }), processing: "agentic" },
			{ type: "text", text: question },
		],
		// Gemini cannot turn thinking off; like the Interactions stream, off asks for the lowest level the model takes.
		...(model.reasoning && {
			generation_config: { thinking_level: reasoning ?? minimumSupportedEffort(model) },
		}),
		background: true,
	};
	const request = async (url: string, init: RequestInit): Promise<InteractionResource> => {
		const response = await fetchImpl(url, { ...init, headers, signal });
		const text = await response.text();
		if (!response.ok) {
			throw new ToolError(`Gemini Interactions API error (${response.status}): ${text.slice(0, 500)}`);
		}
		const parsed = InteractionResourceSchema(JSON.parse(text));
		if (parsed instanceof type.errors) {
			throw new ToolError(`Gemini Interactions API returned an unexpected interaction: ${parsed.summary}`);
		}
		return parsed;
	};

	const usageOf = (raw: InteractionResource["usage"]): Usage => {
		const usage = mapGoogleUsage({
			// Segments the model loads are billed as tool-use input.
			promptTokenCount: (raw?.total_input_tokens ?? 0) + (raw?.total_tool_use_tokens ?? 0),
			cachedContentTokenCount: raw?.total_cached_tokens,
			candidatesTokenCount: raw?.total_output_tokens,
			thoughtsTokenCount: raw?.total_thought_tokens,
			totalTokenCount: raw?.total_tokens,
		});
		usage.cost = calculateCost(model, usage);
		return usage;
	};

	session.costGate?.admit();
	const journal = journalCompletion(session.sessionManager, { purpose: "video-question" });
	const startedAt = Date.now();
	/** Records billed usage in the cost gate and the session journal, which `omp stats` and session totals read. */
	const bill = (
		usage: Usage,
		stopReason: AssistantMessage["stopReason"],
		text: string,
		errorMessage?: string,
	): void => {
		session.costGate?.record(usage.cost.total);
		journal?.(
			{
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage,
				stopReason,
				...(errorMessage !== undefined && { errorMessage }),
				duration: Date.now() - startedAt,
				timestamp: startedAt,
				content: text ? [{ type: "text", text }] : [],
			},
			question,
		);
	};
	let interaction = await request(`${base}/interactions`, { method: "POST", body: JSON.stringify(body) });
	const id = interaction.id;
	if (!id) throw new ToolError("Gemini Interactions API returned no interaction id.");
	cleanup.push(signal => fetchImpl(`${base}/interactions/${id}`, { method: "DELETE", headers, signal }));
	try {
		while (interaction.status === "in_progress" || interaction.status === "requires_action") {
			if (interaction.status === "requires_action") {
				throw new ToolError(
					"Gemini paused the video interaction for client input, which video questions never give.",
				);
			}
			await sleepLong(deps.interactionPollMs ?? INTERACTION_POLL_MS, signal);
			interaction = await request(`${base}/interactions/${id}`, { method: "GET" });
		}
	} catch (error) {
		// The background interaction already billed whatever the last poll reported.
		if (interaction.usage) {
			const aborted = signal?.aborted === true;
			bill(
				usageOf(interaction.usage),
				aborted ? "aborted" : "error",
				"",
				aborted ? undefined : error instanceof Error ? error.message : String(error),
			);
		}
		if (signal?.aborted) {
			// The question's own signal has already fired, so the cancel runs under the cleanup deadline instead.
			await boundedCleanup(
				cleanupSignal =>
					fetchImpl(`${base}/interactions/${id}/cancel`, { method: "POST", headers, signal: cleanupSignal }),
				deps.cleanupTimeoutMs,
			);
			throw signal.reason;
		}
		throw error;
	}

	const usage = usageOf(interaction.usage);
	const text = (interaction.steps ?? [])
		.filter(step => step.type === "model_output")
		.flatMap(step => step.content ?? [])
		.map(part => (part.type === "text" ? (part.text ?? "") : ""))
		.join("")
		.trim();
	const failed = interaction.status !== "completed";
	bill(
		usage,
		failed ? "error" : "stop",
		text,
		failed ? (interaction.error?.message ?? `status ${interaction.status}`) : undefined,
	);
	if (failed) {
		throw new ToolError(
			`Agentic video question ended with status ${interaction.status}${interaction.error?.message ? `: ${interaction.error.message}` : ""}.`,
		);
	}
	if (!text) throw new ToolError("Video model returned no text output.");
	return { text, model: `${model.provider}/${model.id}`, usage, mode: "agentic" };
}

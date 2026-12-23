import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model, NativeToolMarker } from "@oh-my-pi/pi-ai";
import { modelSupportsVideoRead } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { formatDurationLong } from "../utils/video";
import { executeVideoRead, MAX_VIDEO_INLINE_BYTES, probeVideoReadMetadata } from "../utils/video-read";
import type { ToolSession } from "./registry";

const videoReadSchema = type({
	action: "'metadata' | 'read'",
	"video_id?": "string",
	"start_seconds?": "number",
	"end_seconds?": "number",
	"modalities?": "('frames' | 'audio')[]",
	"frames?": {
		fps: "number",
		"crop?": { x: "number", y: "number", width: "number", height: "number" },
		"size?": { width: "number", height: "number" },
	},
	"compression?": "number | null",
});

/**
 * Whether `model` can call `video_read`: its catalog compat declares native video reads
 * (GPT-6.3 Astra on the OpenAI API). Elsewhere the tool would be listed in the prompt but
 * never sent, so the session keeps it inactive.
 */
export function supportsVideoRead(model: Model | null | undefined): boolean {
	return model != null && modelSupportsVideoRead(model);
}

export interface VideoReadToolDetails {
	readonly action: "metadata" | "read";
	readonly videoId?: string;
	readonly startSeconds?: number;
	readonly endSeconds?: number;
	readonly frameCount?: number;
	readonly hasAudio?: boolean;
	readonly diagnostic?: string;
}

/**
 * Client-side executor for OpenAI Responses native `video_read` tool calls.
 *
 * Declared as a native Responses tool (`{ type: "video_read", execution: "client" }`) on
 * models whose catalog compat sets `supportsVideoRead: true` whenever the request input
 * carries a video reference. Never opens model-supplied filesystem paths: every `video_id`
 * resolves strictly against videos attached or read in this session.
 */
export class VideoReadTool implements AgentTool<typeof videoReadSchema, VideoReadToolDetails> {
	readonly name = "video_read";
	readonly approval = "read" as const;
	readonly isLocalRead = true;
	readonly label = "Video Read";
	readonly description = "Inspect metadata, frames, and audio segments from attached videos.";
	readonly parameters = videoReadSchema;
	readonly strict = false;
	readonly intent = "omit" as const;
	readonly native: NativeToolMarker = { type: "video_read", execution: "client" };

	constructor(private readonly session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: typeof videoReadSchema.infer,
		signal?: AbortSignal,
		_onUpdate?: unknown,
		_ctx?: AgentToolContext,
	): Promise<AgentToolResult<VideoReadToolDetails>> {
		const videoId = params.video_id;
		const resolvedPath = videoId ? this.session.resolveVideoAttachment?.(videoId) : undefined;
		if (!videoId || !resolvedPath) {
			const diagnostic = "Unknown video_id. Only videos attached to this conversation can be read.";
			return {
				content: [{ type: "text", text: diagnostic }],
				details: { action: params.action, videoId, diagnostic },
				providerMetadata:
					params.action === "metadata"
						? { type: "video_metadata", execution: "client", output: diagnostic }
						: { type: "video_read", execution: "client", output: diagnostic },
			};
		}

		if (params.action === "metadata") {
			const output = await probeVideoReadMetadata(resolvedPath, signal);
			const summary =
				typeof output === "string"
					? output
					: `${formatDurationLong(output.duration_seconds)} · ${output.width}×${output.height}${output.source_fps ? ` · ${Number(output.source_fps.toFixed(2))} fps` : ""} · ${output.has_audio ? "audio" : "silent"}`;
			return {
				content: [{ type: "text", text: summary }],
				details: {
					action: "metadata",
					videoId,
					...(typeof output === "string" ? { diagnostic: output } : { hasAudio: output.has_audio }),
				},
				providerMetadata: {
					type: "video_metadata",
					execution: "client",
					output,
				},
			};
		}

		const usedInlineBytes = this.session.getVideoInlineMediaBytes?.() ?? 0;
		const remainingInlineBytes = Math.max(0, MAX_VIDEO_INLINE_BYTES - usedInlineBytes);
		const output = await executeVideoRead(
			resolvedPath,
			{
				startSeconds: params.start_seconds ?? Number.NaN,
				endSeconds: params.end_seconds ?? Number.NaN,
				modalities: params.modalities ?? [],
				frames: params.frames,
			},
			{ signal, remainingInlineBytes },
		);
		const summary =
			typeof output === "string"
				? output
				: [
						output.frames?.length
							? `${output.frames.length} frame${output.frames.length === 1 ? "" : "s"}`
							: undefined,
						output.audio ? "audio slice" : undefined,
					]
						.filter((part): part is string => Boolean(part))
						.join(" + ") || "read complete";
		return {
			content: [{ type: "text", text: summary }],
			details: {
				action: "read",
				videoId,
				startSeconds: params.start_seconds,
				endSeconds: params.end_seconds,
				...(typeof output === "string"
					? { diagnostic: output }
					: { frameCount: output.frames?.length ?? 0, hasAudio: Boolean(output.audio) }),
			},
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output,
			},
		};
	}
}

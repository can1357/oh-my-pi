/**
 * `generate_media`: images through the image model role, speech through the speech model role, and any fal
 * model Stencil Cloud hosts, run as a job on the omp pass. The tool is built for what the session can run
 * now ({@link mediaGenTool}), so the model never reads about an operation, field or kind that cannot work.
 */
import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { Model, TSchema } from "@oh-my-pi/pi-ai";
import { DEFAULT_XAI_VOICE_ID } from "@oh-my-pi/pi-ai/speech";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { formatBytes, isRecord, logger, prompt, truncate, untilAborted } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { CustomTool, CustomToolContext } from "../extensibility/custom-tools/types";
import mediaGenDescription from "../prompts/tools/media-gen.md" with { type: "text" };
import { jobFollowUp, MediaClient, type MediaJob } from "../stencil/media-client";
import type { MediaKind } from "../stencil/media-roster";
import { truncateForPrompt } from "./approval";
import { downloadMedia, inlineImages, mediaDestination, resolveMediaInput, type SavedMedia } from "./media-files";
import {
	generateImageMedia,
	IMAGE_ASPECT_RATIOS,
	IMAGE_SIZES,
	imageAvailability,
	type ImageDetails,
	type ImageParams,
} from "./media-image";
import { MEDIA_TOOL_NAME } from "./media-job";
import {
	generateSpeechMedia,
	MAX_SPEECH_CHARS,
	speechAvailability,
	type SpeechBackend,
	type SpeechParams,
	XAI_BUILTIN_VOICES,
} from "./media-speech";
import { formatPathRelativeToCwd } from "./path-utils";
import { throwIfAborted, ToolError } from "./tool-errors";

const MODELS_PER_PAGE = 20;
const MAX_MODEL_DESCRIPTION_CHARS = 200;
/** Characters of a result without files (a transcript) returned to the model. */
const MAX_RESULT_CHARS = 20_000;
/** How long an aborted call waits for its cancellation to reach Cloud. */
const CANCEL_GRACE_MS = 5_000;

/** What the session can generate now. */
export interface MediaAvailability {
	/** Image requests: served by default, only with an explicit `model`, or not at all. */
	readonly image: "default" | "explicit" | undefined;
	/** What speech requests can run on, in name order. */
	readonly speech: readonly SpeechBackend[];
	/** Kinds of hosted model the session's Stencil login reaches, in {@link MediaKind} order. */
	readonly kinds: readonly MediaKind[];
}

/** Operations on hosted models. */
const HOSTED_OPS = ["models", "schema", "run", "job"] as const;

type MediaOp = "image" | "speech" | (typeof HOSTED_OPS)[number];

/** Arguments of a call. Which of them the model is offered depends on the {@link MediaAvailability}. */
export interface MediaGenParams extends Partial<ImageParams>, Partial<SpeechParams> {
	/** Absent when the tool offers a single operation. */
	op?: MediaOp;
	query?: string;
	kind?: MediaKind;
	cursor?: string;
	input?: Record<string, unknown>;
	id?: string;
}

/** Structured outcome of a call, read by the transcript presenter. */
export interface MediaGenDetails extends Partial<ImageDetails> {
	op: MediaOp;
	jobId?: string;
	/** The job's state as of this (partial) result. */
	status?: MediaJob["status"];
	files?: SavedMedia[];
}

type MediaGenResult = AgentToolResult<MediaGenDetails>;

const KIND_NAMES: Record<MediaKind, string> = {
	image: "images",
	video: "video",
	audio: "music and sound",
	tts: "speech",
	"3d": "3D models",
	stt: "transcripts",
};

/** The operations that work under `available`. */
function mediaOps({ image, speech, kinds }: MediaAvailability): MediaOp[] {
	return [
		...(image ? (["image"] as const) : []),
		...(speech.length > 0 ? (["speech"] as const) : []),
		...(kinds.length > 0 ? HOSTED_OPS : []),
	];
}

/** The parameters that work under `available`; with several operations, each field names the ones that read it. */
function mediaSchema(available: MediaAvailability) {
	const { image, speech, kinds } = available;
	const ops = mediaOps(available);
	const several = ops.length > 1;
	const hosted = kinds.length > 0;
	const speaks = speech.length > 0;
	const prefix = several ? "image: " : "";
	const speechPrefix = several ? "speech: " : "";
	const xaiOnly = speech.length > 1 ? " (xAI only)" : "";
	const text = (description: string) => type("string").describe(description);
	const selector = image === "explicit" ? "image model selector (required)" : "image model selector for this request";
	const hostedModel = "schema, run: model id, as op=models lists it";
	return type({
		...(several && {
			op: type
				.enumerated(...ops)
				.describe(
					[
						image && "make or edit an image",
						speaks && "speak text into an audio file",
						hosted && "find models, read a model's input schema, run it, or fetch a job already started",
					]
						.filter(Boolean)
						.join("; "),
				),
		}),
		...(image && {
			[several ? "subject?" : "subject"]: text(`${prefix}main subject${several ? " (required)" : ""}`),
			"action?": text(`${prefix}what subject is doing`),
			"scene?": text(`${prefix}location or environment`),
			"composition?": text(`${prefix}camera angle and framing`),
			"lighting?": text(`${prefix}lighting setup`),
			"style?": text(`${prefix}artistic style`),
			"changes?": type("string[]").describe(`${prefix}edits to make`),
			"aspect_ratio?": type.enumerated(...IMAGE_ASPECT_RATIOS).describe(`${prefix}aspect ratio`),
			"image_size?": type.enumerated(...IMAGE_SIZES).describe(`${prefix}image size`),
			"images?": type({
				"path?": text("input image path"),
				"data?": text("base64 image data"),
				"mime_type?": text("mime type"),
			})
				.array()
				.describe(`${prefix}input images`),
		}),
		...((image || speaks) && {
			[several || image ? "text?" : "text"]: text(
				[image && `${prefix}text to render`, speaks && `${speechPrefix}what to say${several ? " (required)" : ""}`]
					.filter(Boolean)
					.join("; "),
			),
		}),
		...(speech.some(backend => backend !== "local-inference") && {
			"voice?": text(`${speechPrefix}voice id; omit for the model's default`),
		}),
		...(speech.includes("xai-tts") && {
			"language?": text(`${speechPrefix}language code${xaiOnly}`),
			"sample_rate?": type("number.integer").describe(`${speechPrefix}sample rate in Hz${xaiOnly}`),
			"bit_rate?": type("number.integer").describe(`${speechPrefix}MP3 bit rate in bits per second${xaiOnly}`),
		}),
		...((image || hosted) && {
			[image === "explicit" && !several ? "model" : "model?"]: text(
				[image && `${prefix}${selector}`, hosted && hostedModel].filter(Boolean).join("; "),
			),
		}),
		...(hosted && {
			"query?": text("models: search text"),
			"kind?": type.enumerated(...kinds).describe("models: output kind"),
			"cursor?": text("models: cursor of the next page"),
			"input?": type({ "[string]": "unknown" }).describe("run: the model's input, per its schema"),
			"id?": text("job: id of the job"),
		}),
		...((speaks || hosted) && {
			"output_path?": text(
				`${several ? `${[speaks && "speech", hosted && "run, job"].filter(Boolean).join(", ")}: ` : ""}file, or directory ending in /`,
			),
		}),
	});
}

/** Progress line for a job that has not ended. */
function jobProgress(job: MediaJob): string {
	if (job.status !== "queued") return job.status === "running" ? "Running" : `Job ${job.status}`;
	return typeof job.queue_position === "number" ? `Queued (position ${job.queue_position})` : "Queued";
}

/** `params.model` without the `stencil/` provider prefix model selectors carry. */
function requireModel(params: MediaGenParams): string {
	const model = params.model?.trim().replace(new RegExp(`^${STENCIL_PROVIDER}/`), "");
	if (!model) throw new ToolError(`op=${params.op} needs a model; find one with op=models.`);
	return model;
}

async function listModels(client: MediaClient, params: MediaGenParams, signal?: AbortSignal): Promise<string> {
	const { query, kind, cursor } = params;
	const { models, nextCursor } = await client.listModels({ query, kind, cursor, limit: MODELS_PER_PAGE }, signal);
	if (models.length === 0) return "No media model matches.";
	const lines = models.map(model => {
		const description = model.description.replace(/\s+/g, " ").trim();
		const head = `${model.id}: ${model.name} (${model.kind}, ${model.category})`;
		return description ? `${head}\n  ${truncate(description, MAX_MODEL_DESCRIPTION_CHARS)}` : head;
	});
	if (nextCursor) lines.push(`More models: cursor=${nextCursor}`);
	return lines.join("\n");
}

/** Submit a job and wait for it to end, cancelling it when `signal` aborts first. */
async function runJob(
	client: MediaClient,
	model: string,
	input: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onState: (job: MediaJob) => void,
): Promise<MediaJob> {
	throwIfAborted(signal);
	const submitted = client.submit(model, input);
	try {
		return await client.wait(await untilAborted(signal, submitted), signal, onState);
	} catch (error) {
		if (!signal?.aborted) throw error;
		const cancelled = submitted
			.then(job => client.cancel(job.id))
			.catch(cause => logger.warn("aborted media job was not cancelled", { model, error: String(cause) }));
		const grace = Promise.withResolvers<void>();
		const timer = setTimeout(grace.resolve, CANCEL_GRACE_MS);
		await Promise.race([cancelled, grace.promise]);
		clearTimeout(timer);
		throw error;
	}
}

/** Save the outputs of an ended job and describe them; throws when the job did not succeed. */
async function deliverJob(
	client: MediaClient,
	job: MediaJob,
	op: "run" | "job",
	outputPath: string | undefined,
	cwd: string,
	signal: AbortSignal | undefined,
): Promise<MediaGenResult> {
	if (job.status !== "succeeded") {
		const reason = job.error?.message ?? (job.status === "cancelled" ? "it was cancelled" : "no reason given");
		throw new ToolError(`${job.model} ${job.status} (job ${job.id}): ${reason}`);
	}
	const lines = [`Model: ${job.model}`, `Job: ${job.id}`];
	const outputs = job.outputs ?? [];
	const files: SavedMedia[] = [];
	const failures: string[] = [];
	if (outputs.length === 0) {
		lines.push(truncate(JSON.stringify(job.result ?? null, null, 1), MAX_RESULT_CHARS));
	} else {
		const destination = await mediaDestination(outputPath, cwd, `job-${job.id}`);
		for (const [index, output] of outputs.entries()) {
			try {
				files.push(await downloadMedia(output, index, destination, client.fetch, signal));
			} catch (error) {
				throwIfAborted(signal);
				failures.push(`  ${output.url} (${error instanceof Error ? error.message : String(error)})`);
			}
		}
	}
	if (files.length > 0) {
		lines.push(`Saved ${files.length} file(s):`);
		for (const file of files) {
			const facts = [file.contentType, formatBytes(file.size), file.field].filter(Boolean).join(", ");
			lines.push(`  ${formatPathRelativeToCwd(file.path, cwd)} (${facts})`);
		}
	}
	// The job is paid for: hand over the links instead of losing the result.
	if (failures.length > 0) {
		lines.push("The job succeeded, but these outputs could not be saved:", ...failures, jobFollowUp(job.id));
	}
	return {
		content: [{ type: "text", text: lines.join("\n") }, ...(await inlineImages(files))],
		details: { op, model: job.model, jobId: job.id, status: job.status, files },
		...(failures.length > 0 && { isError: true }),
	};
}

/**
 * What `generate_media` can do for a session on `sessionModel`: image and speech requests as their own
 * candidates and credentials allow, hosted models as the login's roster (`kinds`) does.
 */
export function mediaAvailability(
	settingsInstance: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
	kinds: readonly MediaKind[],
): MediaAvailability {
	const offline = cfgOffline.get(settingsInstance) && sessionModel?.provider !== STENCIL_PROVIDER;
	return {
		image: imageAvailability(settingsInstance, registry, sessionModel),
		speech: speechAvailability(settingsInstance, registry, sessionModel),
		kinds: offline ? [] : kinds,
	};
}

/** Approval prompt lines for a call. */
function approvalDetails(args: unknown): string[] | undefined {
	if (!isRecord(args)) return undefined;
	const lines: string[] = [];
	for (const [label, value] of [
		["Subject", args.subject],
		["Text", args.text],
		["Job", args.id],
		["Model", args.model],
		["Input", args.input === undefined ? undefined : JSON.stringify(args.input)],
		["Output", args.output_path],
	] as const) {
		if (typeof value === "string") lines.push(`${label}: ${truncateForPrompt(value)}`);
	}
	return lines;
}

const tools = new Map<string, CustomTool>();

/**
 * The `generate_media` tool for `available`, or `undefined` when nothing can be generated. Equal
 * availability gives the same tool object, so a schema and description the provider has cached stay
 * byte-identical.
 */
export function mediaGenTool(available: MediaAvailability): CustomTool | undefined {
	const { image, speech, kinds } = available;
	const ops = mediaOps(available);
	const [firstOp] = ops;
	if (!firstOp) return undefined;
	const key = `${image ?? ""}|${speech.join(",")}|${kinds.join(",")}`;
	const known = tools.get(key);
	if (known) return known;
	const tool: CustomTool = {
		name: MEDIA_TOOL_NAME,
		label: "GenerateMedia",
		strict: false,
		approval: args => (isRecord(args) && (args.op === "models" || args.op === "schema") ? "read" : "write"),
		formatApprovalDetails: approvalDetails,
		description: prompt.render(mediaGenDescription, {
			image: image !== undefined,
			image_model_required: image === "explicit",
			speech: speech.length > 0,
			speech_cloud: speech.some(backend => backend !== "local-inference"),
			speech_local: speech.includes("local-inference"),
			speech_max_chars: MAX_SPEECH_CHARS.toLocaleString("en-US"),
			xai_voices: speech.includes("xai-tts")
				? XAI_BUILTIN_VOICES.map(v => (v === DEFAULT_XAI_VOICE_ID ? `${v} (default)` : v)).join(", ")
				: "",
			hosted: kinds.length > 0,
			kinds: kinds.map(kind => KIND_NAMES[kind]).join(", "),
			several: ops.length > 1,
		}),
		parameters: mediaSchema(available),
		// Validated against this schema, which has no `op` when there is only one.
		execute: (callId, params, onUpdate, ctx, signal) =>
			execute(callId, { op: firstOp, ...(params as MediaGenParams) }, onUpdate, ctx, signal),
	};
	tools.set(key, tool);
	return tool;
}

async function execute(
	callId: string,
	params: MediaGenParams & { op: MediaOp },
	onUpdate: AgentToolUpdateCallback<MediaGenDetails, TSchema> | undefined,
	ctx: CustomToolContext,
	signal: AbortSignal | undefined,
): Promise<MediaGenResult> {
	const { op } = params;
	if (op === "speech") {
		if (!params.text?.trim()) throw new ToolError("op=speech needs text to say.");
		const { text, model, file } = await generateSpeechMedia({ ...params, text: params.text }, callId, ctx, signal);
		return { content: [{ type: "text", text }], details: { op, model, files: [file] } };
	}
	if (op === "image") {
		if (!params.subject) throw new ToolError("op=image needs a subject.");
		const { content, details } = await generateImageMedia({ ...params, subject: params.subject }, ctx, signal);
		return { content, details: { op, ...details } };
	}
	const client = new MediaClient({
		authStorage: ctx.modelRegistry.authStorage,
		sessionId: ctx.sessionManager.getSessionId(),
		fetch: ctx.fetch,
	});
	if (op === "models") {
		const text = await listModels(client, params, signal);
		return { content: [{ type: "text", text }], details: { op } };
	}
	const cwd = ctx.sessionManager.getCwd();
	let progress: string | undefined;
	const onState = (job: MediaJob): void => {
		const text = jobProgress(job);
		if (text === progress) return;
		progress = text;
		onUpdate?.({
			content: [{ type: "text", text }],
			details: { op, model: job.model, jobId: job.id, status: job.status },
		});
	};
	if (op === "job") {
		const id = params.id?.trim();
		if (!id) throw new ToolError("op=job needs the id of a job.");
		// Not this call's job: an abort stops the waiting, never the job.
		const job = await client.wait(await client.findJob(id, signal), signal, onState);
		return deliverJob(client, job, op, params.output_path, cwd, signal);
	}
	const model = requireModel(params);
	if (op === "schema") {
		const schema = await client.inputSchema(model, signal);
		return {
			content: [{ type: "text", text: JSON.stringify(schema, null, 1) }],
			details: { op, model },
		};
	}

	if (!params.input) throw new ToolError("op=run needs input; read the model's fields with op=schema.");
	const input = await resolveMediaInput(params.input, client, cwd, signal);
	const job = await runJob(client, model, input, signal, onState);
	return deliverJob(client, job, op, params.output_path, cwd, signal);
}

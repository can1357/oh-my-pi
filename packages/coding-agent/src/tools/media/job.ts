/** `media.job`: discover and run any hosted Cloud model, or a model of an extension's provider, directly by schema. */
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { isRecord, truncate } from "@oh-my-pi/pi-utils";
import { extensionModelTarget } from "../../config/media-roles";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { settings as globalSettings } from "../../config/settings";
import { peekStencilAuth } from "../../stencil/credential";
import { MediaClient, type MediaJob, type MediaJobClient, type MediaModel } from "../../stencil/media-client";
import { MEDIA_KINDS, type MediaKind } from "../../stencil/media-roster";
import type { MediaContext } from "../media-context";
import { renderError, ToolError } from "../tool-errors";
import { extensionClient, listExtensionModels } from "./extension-client";
import { type ExtensionTarget, extensionTarget } from "./extension-definition";
import { deliverHostedJob, prepareHostedInput, runHostedJob } from "./job-runner";
import { getModelSchema } from "./schema-cache";
import { formatAdjustmentsLine, type MediaActionOutcome, mediaOutputOption } from "./types";

/** Every `media.job` action name. */
export const MEDIA_JOB_ACTIONS = ["models", "schema", "run", "submit", "get", "cancel"] as const;

/** One `media.job` action name. */
export type MediaJobAction = (typeof MEDIA_JOB_ACTIONS)[number];

/** The handle returned by submit and cancel. A handle can be passed directly to get or cancel. */
export type JobHandle = {
	jobId: string;
	model: string;
	status: MediaJob["status"];
	queuePosition?: number;
	adjustments?: string[];
};

/** Model metadata and input requirements returned by `media.job.schema`. */
export type ModelDescription = Omit<MediaModel, "id"> & {
	model: string;
	required: readonly string[];
	requiredAlternatives?: readonly (readonly string[])[];
	summary: string;
	schema: Record<string, unknown>;
};

/** `note` says what is missing from `models`. */
type ModelPage = { models: MediaModel[]; nextCursor?: string; note?: string };

function jobOption(value: unknown, name: string): boolean {
	if (value == null || value === true || value === 1) return true;
	if (value === false || value === 0) return false;
	if (typeof value === "string") {
		if (/^(true|yes|on|1)$/i.test(value.trim())) return true;
		if (/^(false|no|off|0)$/i.test(value.trim())) return false;
	}
	throw new ToolError(`media.job: ${name} must be true or false.`);
}

const MODELS_PER_PAGE = 20;
const MODELS_LIMIT_MAX = 200;
const MAX_MODEL_DESCRIPTION_CHARS = 200;

const KIND_ALIASES: Readonly<Record<string, MediaKind>> = {
	"3d": "3d",
	"3-d": "3d",
	mesh: "3d",
	meshes: "3d",
	model: "3d",
	"3d-model": "3d",
	tts: "tts",
	speech: "tts",
	voice: "tts",
	voices: "tts",
	speak: "tts",
	stt: "stt",
	transcribe: "stt",
	transcription: "stt",
	whisper: "stt",
	transcript: "stt",
	audio: "audio",
	music: "audio",
	sfx: "audio",
	sound: "audio",
	sounds: "audio",
	image: "image",
	images: "image",
	img: "image",
	picture: "image",
	pictures: "image",
	photo: "image",
	video: "video",
	videos: "video",
	vid: "video",
};

/** Whether offline mode keeps this session from Stencil Cloud. Extension models can offer `media.job` without it. */
function hostedOffline(ctx: MediaContext): boolean {
	return cfgOffline.get(ctx.settings ?? globalSettings) && ctx.model?.provider !== STENCIL_PROVIDER;
}

function hostedClient(ctx: MediaContext): MediaClient {
	if (hostedOffline(ctx)) {
		throw new ToolError("Hosted media models cannot run in offline mode for this session provider.");
	}
	return new MediaClient({
		authStorage: ctx.modelRegistry.authStorage,
		sessionId: ctx.sessionManager.getSessionId(),
		fetch: ctx.fetch,
	});
}

/** The service of a model or job id: the extension `target` it belongs to, else Stencil Cloud. */
function clientFor(target: ExtensionTarget | undefined, ctx: MediaContext, jobId?: string): MediaJobClient {
	return target ? extensionClient(target, ctx, jobId) : hostedClient(ctx);
}

function requireString(params: Record<string, unknown>, key: string, what: string): string {
	const value = params[key];
	if (typeof value !== "string" || value.trim() === "") throw new ToolError(`${what} is required.`);
	return value;
}

/** The call's `model` as its provider knows it, and the client that runs it. */
function requireModel(params: Record<string, unknown>, ctx: MediaContext): { client: MediaJobClient; model: string } {
	const model = requireString(params, "model", "model");
	const target = extensionModelTarget(ctx.modelRegistry, model);
	return { client: clientFor(target, ctx), model: target ? `${target.provider}/${target.id}` : model };
}

function requireInput(params: Record<string, unknown>): Record<string, unknown> {
	const input = params.input;
	if (!isRecord(input) || Array.isArray(input)) {
		throw new ToolError("Media model input must be a JSON object of fields.");
	}
	return input;
}

function healKind(kind: unknown): MediaKind | undefined {
	if (kind === undefined || kind === null || kind === "") return undefined;
	if (typeof kind !== "string") throw new ToolError(`Invalid media kind ${JSON.stringify(kind)}.`);
	const key = kind
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/g, "-");
	const aliased = KIND_ALIASES[key];
	if (aliased && Object.hasOwn(KIND_ALIASES, key)) return aliased;
	throw new ToolError(`Unknown media kind '${kind}'; choose one of: ${MEDIA_KINDS.join(", ")}.`);
}

function healCategory(category: unknown): string | undefined {
	if (category === undefined || category === null || category === "") return undefined;
	if (typeof category !== "string") throw new ToolError(`Invalid media category ${JSON.stringify(category)}.`);
	const normalized = category
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "");
	return normalized === "" ? undefined : normalized;
}

function healLimit(limit: unknown): number {
	if (limit === undefined || limit === null || limit === "") return MODELS_PER_PAGE;
	const value =
		typeof limit === "number" ? limit : typeof limit === "string" && limit.trim() !== "" ? Number(limit) : Number.NaN;
	if (!Number.isFinite(value)) {
		throw new ToolError(
			`Invalid models limit ${JSON.stringify(limit)}: expected a number from 1 to ${MODELS_LIMIT_MAX}.`,
		);
	}
	return Math.min(MODELS_LIMIT_MAX, Math.max(1, Math.trunc(value)));
}

function modelListing(models: readonly MediaModel[], nextCursor: string | undefined): string {
	if (models.length === 0) return "No media model matches.";
	const lines = models.map(model => {
		const description = model.description.replace(/\s+/g, " ").trim();
		const head = `${model.id}: ${model.name} (${model.kind}, ${model.category})`;
		return description ? `${head}\n  ${truncate(description, MAX_MODEL_DESCRIPTION_CHARS)}` : head;
	});
	if (nextCursor) lines.push(`More models: cursor=${nextCursor}`);
	return lines.join("\n");
}

function jobOutcome<T extends Record<string, unknown>>(details: T, text: string, silent: boolean): AgentToolResult<T> {
	return { content: silent ? [] : [{ type: "text", text }], details };
}

function applySilent(outcome: MediaActionOutcome, silent: boolean): MediaActionOutcome {
	if (!silent || outcome.isError) return outcome;
	return { ...outcome, content: outcome.content.filter(block => block.type !== "text") };
}

/** Cursor into the extension models, which are listed before the hosted ones. */
const EXTENSION_CURSOR = /^extension:(\d+)$/;

/** Search extension and hosted models with healed kind/category filters and a clamped limit. */
export async function mediaJobModels(
	params: Record<string, unknown>,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<AgentToolResult<ModelPage>> {
	const query = typeof params.query === "string" && params.query.trim() !== "" ? params.query : undefined;
	const cursor = typeof params.cursor === "string" && params.cursor !== "" ? params.cursor : undefined;
	const filter = { query, kind: healKind(params.kind), category: healCategory(params.category) };
	const limit = healLimit(params.limit);
	const models: MediaModel[] = [];
	let nextCursor: string | undefined;
	let hostedCursor = cursor;
	let hosted = true;
	const start = cursor === undefined ? "0" : EXTENSION_CURSOR.exec(cursor)?.[1];
	if (start !== undefined) {
		hostedCursor = undefined;
		const registry = ctx.modelRegistry;
		// Without an extension provider, a missing login is reported by the request itself.
		hosted =
			registry.getMediaJobProviders().length === 0 ||
			(!hostedOffline(ctx) && peekStencilAuth(registry.authStorage).status !== "missing");
		const own = listExtensionModels(filter, ctx);
		const end = Number(start) + limit;
		models.push(...own.slice(Number(start), end));
		if (own.length > end || (hosted && models.length === limit)) {
			nextCursor = `extension:${Math.min(end, own.length)}`;
			hosted = false;
		}
	}
	let note: string | undefined;
	if (hosted) {
		try {
			const page = await hostedClient(ctx).listModels(
				{ ...filter, cursor: hostedCursor, limit: limit - models.length },
				signal,
			);
			models.push(...page.models);
			nextCursor = page.nextCursor;
		} catch (error) {
			if (models.length === 0 || signal?.aborted) throw error;
			note = `Stencil Cloud models could not be listed: ${renderError(error)}`;
		}
	}
	const listing = modelListing(models, nextCursor);
	return jobOutcome(
		{ models, nextCursor, ...(note !== undefined && { note }) },
		note === undefined ? listing : `${listing}\n${note}`,
		params.silent === true,
	);
}

/** Inspect and summarize a hosted model's input schema (cached in memory). */
export async function mediaJobSchema(
	params: Record<string, unknown>,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<AgentToolResult<ModelDescription>> {
	const { client, model } = requireModel(params, ctx);
	const entry = await getModelSchema(client, model, signal);
	const details: ModelDescription = {
		model: entry.id,
		name: entry.name,
		kind: entry.kind,
		category: entry.category,
		description: entry.description,
		required: entry.parsed.required,
		...(entry.parsed.requiredAlternatives.length > 0 && { requiredAlternatives: entry.parsed.requiredAlternatives }),
		summary: entry.summary,
		schema: entry.rawSchema,
	};
	return jobOutcome(details, entry.summary, params.silent === true);
}

async function startJob(
	params: Record<string, unknown>,
	ctx: MediaContext,
	mode: "run" | "submit",
	signal?: AbortSignal,
) {
	const { client, model } = requireModel(params, ctx);
	const cwd = ctx.sessionManager.getCwd();
	const heal = jobOption(params.heal, "heal");
	const prepared = await prepareHostedInput(client, model, requireInput(params), { heal }, cwd, signal);
	const job = await runHostedJob(client, prepared.model, prepared.input, signal, mode);
	return { client, cwd, job, adjustments: prepared.adjustments };
}

/** Run one hosted model, waiting for the result and saving its outputs. */
export async function mediaJobRun(
	params: Record<string, unknown>,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	const { client, cwd, job, adjustments } = await startJob(params, ctx, "run", signal);
	const outcome = await deliverHostedJob(client, job, {
		outputPath: mediaOutputOption(params),
		adjustments,
		cwd,
		signal,
	});
	return applySilent(outcome, params.silent === true);
}

/** Enqueue a hosted job and return its handle without polling it. */
export async function mediaJobSubmit(
	params: Record<string, unknown>,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<AgentToolResult<JobHandle>> {
	const { job, adjustments } = await startJob(params, ctx, "submit", signal);
	const queue = job.queue_position;
	const details: JobHandle = {
		jobId: job.id,
		model: job.model,
		status: job.status,
		...(queue !== undefined && queue !== null && { queuePosition: queue }),
		...(adjustments.length > 0 && { adjustments }),
	};
	const lines = [
		`Model: ${job.model}`,
		`Job: ${job.id}`,
		`Status: ${job.status}${queue !== undefined && queue !== null ? ` (queue position ${queue})` : ""}`,
	];
	const adjustmentsLine = formatAdjustmentsLine(adjustments);
	if (adjustmentsLine) lines.push(adjustmentsLine);
	return jobOutcome(details, lines.join("\n"), params.silent === true);
}

/** Fetch an existing job, optionally wait for it to end, and save its outputs. */
export async function mediaJobGet(
	params: Record<string, unknown>,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<AgentToolResult<Record<string, unknown>>> {
	const id = requireString(params, "id", "job id");
	const wait = jobOption(params.wait, "wait");
	const outputPath = mediaOutputOption(params);
	const cwd = ctx.sessionManager.getCwd();
	const client = clientFor(extensionTarget(ctx.modelRegistry, id), ctx, id);
	const found = await client.findJob(id, signal);
	if (wait || found.status === "succeeded") {
		const job = await client.wait(found, signal);
		const outcome = await deliverHostedJob(client, job, { outputPath, cwd, signal });
		return applySilent(outcome, params.silent === true);
	}
	const queue = found.queue_position;
	const errorText =
		found.status === "failed" || found.status === "cancelled"
			? (found.error?.message ?? (found.status === "cancelled" ? "cancelled" : "no reason given"))
			: undefined;
	const details: Record<string, unknown> = {
		jobId: found.id,
		model: found.model,
		status: found.status,
		files: [],
		...(queue !== undefined && queue !== null && { queuePosition: queue }),
		...(errorText !== undefined && { error: errorText }),
	};
	const lines = [
		`Model: ${found.model}`,
		`Job: ${found.id}`,
		`Status: ${found.status}${queue !== undefined && queue !== null ? ` (queue position ${queue})` : ""}`,
	];
	if (errorText !== undefined) lines.push(`Error: ${errorText}`);
	return jobOutcome(details, lines.join("\n"), params.silent === true);
}

/** Request cancellation of a queued or running job; finished jobs are left as they are. */
export async function mediaJobCancel(
	params: Record<string, unknown>,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<AgentToolResult<JobHandle>> {
	const id = requireString(params, "id", "job id");
	const client = clientFor(extensionTarget(ctx.modelRegistry, id), ctx, id);
	const job = await client.cancel(id, signal);
	const details: JobHandle = {
		jobId: job.id,
		model: job.model,
		status: job.status,
	};
	return jobOutcome(details, `Model: ${job.model}\nJob: ${job.id}\nStatus: ${job.status}`, params.silent === true);
}

/** Dispatch one `media.job` action request. */
export async function runMediaJobAction(
	action: string,
	params: Record<string, unknown>,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<AgentToolResult<Record<string, unknown>>> {
	switch (action) {
		case "models":
			return mediaJobModels(params, ctx, signal);
		case "schema":
			return mediaJobSchema(params, ctx, signal);
		case "run":
			return mediaJobRun(params, ctx, signal);
		case "submit":
			return mediaJobSubmit(params, ctx, signal);
		case "get":
			return mediaJobGet(params, ctx, signal);
		case "cancel":
			return mediaJobCancel(params, ctx, signal);
		default:
			throw new ToolError(`Unknown media.job action ${JSON.stringify(action)}.`);
	}
}

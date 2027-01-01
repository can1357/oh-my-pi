/** Media job execution shared by every media namespace and `media.job`. */
import { formatBytes, isRecord, logger, truncate, untilAborted } from "@oh-my-pi/pi-utils";
import { jobFollowUp, MediaRefusal, type MediaJob, type MediaJobClient } from "../../stencil/media-client";
import { downloadMedia, inlineImages, mediaDestination, resolveMediaInput } from "../media-files";
import { formatPathRelativeToCwd } from "../path-utils";
import { throwIfAborted, ToolError } from "../tool-errors";
import { healAgainstSchema, isBooleanOnly, type HealResult, type SchemaNode } from "./heal";
import { getModelSchema, mediaSchemaCache, type ModelSchemaEntry } from "./schema-cache";
import {
	formatAdjustmentsLine,
	normalizeHostedModelId,
	type MediaActionDetails,
	type MediaActionOutcome,
} from "./types";

const MAX_RESULT_CHARS = 20_000;
const CANCEL_GRACE_MS = 5_000;

/** Options for preparing a hosted model input. */
export interface PrepareHostedOptions {
	/** Heal keys/types/enums against the model schema (default: true). */
	heal?: boolean;
}

/** Prepared hosted input ready to submit. */
export interface PreparedHostedInput {
	model: string;
	input: Record<string, unknown>;
	adjustments: string[];
}

/** Options for delivering a finished job's outputs. */
export interface DeliverHostedOptions {
	outputPath?: string;
	adjustments?: readonly string[];
	cwd: string;
	signal?: AbortSignal;
}

/** Options for running a declaratively bound hosted job. */
export interface BoundHostedJobOptions {
	outputPath?: string;
	cwd: string;
	signal?: AbortSignal;
}

function guardSyncMode(
	fields: Readonly<Record<string, SchemaNode>>,
	input: Record<string, unknown>,
): { input: Record<string, unknown>; adjustments: string[] } {
	const sync = fields.sync_mode;
	if (!sync || !isBooleanOnly(sync)) return { input, adjustments: [] };
	const out: Record<string, unknown> = {};
	for (const key in input) {
		if (!Object.hasOwn(input, key) || key === "sync_mode") continue;
		out[key] = input[key];
	}
	const adjustments: string[] = [];
	if (Object.hasOwn(input, "sync_mode") && input.sync_mode) adjustments.push("stripped boolean 'sync_mode'");
	if (sync.default === true) {
		out.sync_mode = false;
		adjustments.push("forced boolean 'sync_mode' to false");
	}
	return { input: out, adjustments };
}

/** Fetch the model schema, heal (unless `heal: false`), and upload local files. */
export async function prepareHostedInput(
	client: MediaJobClient,
	model: string,
	rawInput: unknown,
	options: PrepareHostedOptions,
	cwd: string,
	signal?: AbortSignal,
): Promise<PreparedHostedInput> {
	const normalized = normalizeHostedModelId(model);
	if (!isRecord(rawInput) || Array.isArray(rawInput)) {
		throw new ToolError("Media model input must be a JSON object of fields.");
	}
	try {
		const entry = await getModelSchema(client, normalized, signal);
		if (options.heal === false) {
			const guarded = guardSyncMode(entry.parsed.fields, rawInput);
			const input = await resolveMediaInput(guarded.input, client, cwd, signal);
			return { model: entry.id, input, adjustments: guarded.adjustments };
		}
		const healed = healAgainstSchema(entry.parsed, rawInput);
		const input = await resolveMediaInput(healed.input, client, cwd, signal, healed.fileFields);
		return { model: entry.id, input, adjustments: healed.adjustments };
	} catch (error) {
		if (error instanceof MediaRefusal && error.status === 422) {
			(client.schemas ?? mediaSchemaCache).invalidate(normalized);
		}
		throw error;
	}
}

/** Own cancellation until the caller receives its job handle (`submit`) or completed result (`run`). */
export async function runHostedJob(
	client: MediaJobClient,
	model: string,
	input: Record<string, unknown>,
	signal: AbortSignal | undefined,
	mode: "run" | "submit" = "run",
): Promise<MediaJob> {
	throwIfAborted(signal);
	const submitted = client.submit(model, input);
	try {
		const job = await untilAborted(signal, submitted);
		return mode === "submit" ? job : await client.wait(job, signal);
	} catch (error) {
		if (!signal?.aborted) {
			if (error instanceof MediaRefusal && error.status === 422) {
				(client.schemas ?? mediaSchemaCache).invalidate(model);
			}
			throw error;
		}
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

function extractResultText(result: unknown): string | undefined {
	if (typeof result === "string") return result.trim() === "" ? undefined : result;
	if (!isRecord(result)) return undefined;
	for (const key of ["text", "transcript"]) {
		const value = result[key];
		if (typeof value === "string" && value.trim() !== "") return value;
	}
	return undefined;
}

/** Save the outputs of an ended job and describe them; throws when the job did not succeed. */
export async function deliverHostedJob(
	client: MediaJobClient,
	job: MediaJob,
	options: DeliverHostedOptions,
): Promise<MediaActionOutcome> {
	const { outputPath, adjustments, cwd, signal } = options;
	if (job.status !== "succeeded") {
		const reason = job.error?.message ?? (job.status === "cancelled" ? "it was cancelled" : "no reason given");
		throw new ToolError(`${job.model} ${job.status} (job ${job.id}): ${reason}`);
	}
	const outputs = job.outputs ?? [];
	const files: MediaActionDetails["files"] = [];
	const failures: string[] = [];
	if (outputs.length > 0) {
		const destination = await mediaDestination(outputPath, cwd, `job-${job.id}`);
		for (const [index, output] of outputs.entries()) {
			try {
				files.push(await downloadMedia(output, index, destination, client.fetch, signal));
			} catch (error) {
				throwIfAborted(signal);
				const source = output.url || output.file_name || output.field || `output ${index + 1}`;
				failures.push(`  ${source} (${error instanceof Error ? error.message : String(error)})`);
			}
		}
	}
	const text = extractResultText(job.result);
	const adjustmentsLine = adjustments ? formatAdjustmentsLine(adjustments) : undefined;
	const lines = [`Model: ${job.model}`, `Job: ${job.id}`];
	if (text !== undefined) {
		lines.push(truncate(text, MAX_RESULT_CHARS));
	} else if (outputs.length === 0) {
		lines.push(truncate(JSON.stringify(job.result ?? null, null, 1), MAX_RESULT_CHARS));
	}
	if (files.length > 0) {
		lines.push(`Saved ${files.length} file(s):`);
		for (const file of files) {
			const facts = [file.contentType, formatBytes(file.size), file.field].filter(Boolean).join(", ");
			lines.push(`  ${formatPathRelativeToCwd(file.path, cwd)} (${facts})`);
		}
	}
	if (adjustmentsLine) lines.push(adjustmentsLine);
	if (failures.length > 0) {
		lines.push("The job succeeded, but these outputs could not be saved:", ...failures, jobFollowUp(job.id));
	}
	const details: MediaActionDetails = {
		files,
		model: job.model,
		provider: client.provider,
		jobId: job.id,
		status: job.status,
		...(text !== undefined && { text }),
		...(adjustments && adjustments.length > 0 && { adjustments: [...adjustments] }),
		...(outputs.length === 0 && { raw: job.result ?? null }),
	};
	return {
		content: [{ type: "text", text: lines.join("\n") }, ...(await inlineImages(files))],
		details,
		...(failures.length > 0 && { isError: true }),
	};
}

/** Fetch the model schema, bind input through `buildInput`, upload files, run and deliver the job. */
export async function runBoundHostedJob(
	client: MediaJobClient,
	model: string,
	buildInput: (entry: ModelSchemaEntry) => HealResult,
	options: BoundHostedJobOptions,
): Promise<MediaActionOutcome> {
	throwIfAborted(options.signal);
	const entry = await getModelSchema(client, model, options.signal);
	const healed = buildInput(entry);
	const input = await resolveMediaInput(healed.input, client, options.cwd, options.signal, healed.fileFields);
	const job = await runHostedJob(client, entry.id, input, options.signal);
	return deliverHostedJob(client, job, {
		outputPath: options.outputPath,
		adjustments: healed.adjustments,
		cwd: options.cwd,
		signal: options.signal,
	});
}

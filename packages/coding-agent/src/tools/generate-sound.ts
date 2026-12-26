import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	createSoundClient,
	type SoundClip,
	SoundDownloadError,
	SoundLostReplyError,
	type SoundVoice,
} from "@oh-my-pi/pi-ai/sound";
import { isEnoent, isRecord, prompt, toError, untilAborted } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { isAuthenticated } from "../config/model-registry";
import { resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { settings } from "../config/settings";
import type { CustomTool, CustomToolContext } from "../extensibility/custom-tools/types";
import generateSoundDescription from "../prompts/tools/generate-sound.md" with { type: "text" };
import { joinWav, type Pcm16Wav, readPcm16Wav } from "../tts/wav";
import { writeBytesAtomically } from "../utils/atomic-file";
import { earlierCalls, OBSERVED_BY } from "./earlier-calls";
import { formatPathRelativeToCwd, resolveReadPath, resolveToCwd } from "./path-utils";
import { ToolError } from "./tool-errors";

const DEFAULT_VOICE_RESULTS = 10;
/** Comment a saved clip carries: its task, which `extend_path` continues, and a digest of its samples. */
const CLIP_COMMENT = /^omp generate_sound (\S+) (\S+)$/;
/** The service's note that an extension must be appended by hand, which is wrong once the clips are joined. */
const EXTENSION_ONLY_NOTE = /^.*\bcontains only the extension\b.*$/im;

const lineSchema = type({ text: "string", "start?": "number >= 0", "end?": "number > 0" });
const sectionSchema = type({
	description: "string",
	"label?": type("string").describe("section name without brackets, e.g. Intro"),
	"start?": "number >= 0",
	"end?": "number > 0",
});
const phaseEnd = type("1 <= number.integer <= 128").describe("last step of the phase");
const guidanceScale = type("0 <= number <= 5");
const samplingSchema = type({
	"steps?": type("1 <= number.integer <= 128").describe("denoising steps per block"),
	"guidance?": guidanceScale
		.or(type({ until: phaseEnd, scale: guidanceScale }).array())
		.describe("adherence to the request, whole or per phase (increasing until, last equal to steps)"),
	"noise?": type("0 <= number <= 100").describe("noise added while denoising"),
	"transcript?": type({ until: phaseEnd, keep: "boolean" })
		.array()
		.describe("phases whose comparison branch keeps the transcript (increasing until, last equal to steps)"),
});

const generateSoundSchema = type({
	op: type("'generate' | 'voices' | 'result'").describe("operation"),
	"description?": type("string").describe("what to hear"),
	"seconds?": type("0.1 <= number <= 180").describe("length of the new audio, in 0.1 s steps"),
	"output_path?": type("string").describe(".wav file to write"),
	"genres?": type("string[]").describe("up to 5"),
	"instruments?": type("string[]").describe("up to 5"),
	"keywords?": type("string[]").describe("up to 5 style cues"),
	"language?": type("string").describe("transcript language"),
	"transcript?": lineSchema.array().describe("spoken lines, timed in seconds"),
	"transcript_mode?": type("'transcript' | 'description'").describe("lines are exact words (default) or prose"),
	"sections?": sectionSchema.array().describe("parts of the clip, timed in seconds"),
	"voice_id?": type("string").describe("voice to speak with, show or preview"),
	"extend_path?": type("string").describe("clip made by this tool to continue, or join onto a fetched extension"),
	"seed?": type("number.integer >= 0").describe("reuse for similar takes"),
	"sampling?": samplingSchema,
	"retry_task_id?": type("string").describe("unconfirmed task to resume with its original request"),
	"query?": type("string").describe("voice search words"),
	"source?": type("'saved' | 'catalog'").describe("limit voice search to saved or catalog voices"),
	"limit?": type("1 <= number.integer <= 50").describe("voices to list"),
	"task_id?": type("string").describe("clip to fetch again"),
	"after?": type("string").describe("cursor for older clips"),
});
export type GenerateSoundParams = typeof generateSoundSchema.infer;

export interface GenerateSoundDetails {
	op: GenerateSoundParams["op"];
	model: string;
	path?: string;
	bytes?: number;
	seconds?: number;
	taskId?: string;
	voiceId?: string;
}

function required<K extends keyof GenerateSoundParams>(
	params: GenerateSoundParams,
	key: K,
): NonNullable<GenerateSoundParams[K]> {
	const value = params[key];
	if (value === undefined || value === null || value === "") {
		throw new ToolError(`op "${params.op}" needs ${key}.`);
	}
	return value;
}

async function resolveSoundModel(ctx: CustomToolContext, signal: AbortSignal | undefined): Promise<Model> {
	const settingsInstance = ctx.settings ?? settings;
	const registry = ctx.modelRegistry;
	const offline = cfgOffline.get(settingsInstance);
	const skipped: string[] = [];
	const pool = roleCandidatePool("sound", settingsInstance, registry);
	for (const { model } of resolveRoleChain("sound", settingsInstance, pool)) {
		const label = `${model.provider}/${model.id}`;
		if (offline && model.provider !== ctx.model?.provider) {
			skipped.push(`${label} (not the active session provider in offline mode)`);
			continue;
		}
		if (isAuthenticated(await registry.getApiKey(model, ctx.sessionManager.getSessionId(), { signal }))) return model;
		skipped.push(`${label} (credentials unavailable)`);
	}
	const reason = skipped.length > 0 ? ` Skipped: ${skipped.join(", ")}.` : "";
	throw new ToolError(
		`No sound model is available.${reason} OpenAI Sound needs a ChatGPT login (/login openai-codex) on a paid plan.`,
	);
}

/** Absolute paths the call reads or writes, so restricted folders cover them wherever the session runs. */
function touchedPaths(args: unknown, cwd: string): string[] {
	if (!isRecord(args)) return [];
	return [args.output_path, args.extend_path].flatMap(value => {
		if (typeof value !== "string" || !value) return [];
		try {
			return [resolveToCwd(value, cwd)];
		} catch {
			// An internal URL names no local folder.
			return [];
		}
	});
}

async function statIfExists(filePath: string) {
	try {
		return await fs.stat(filePath);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** Resolve and check the destination before anything is generated, so a bad path never costs a generation. */
async function prepareWavPath(outputPath: string, cwd: string): Promise<string> {
	if (!outputPath.toLowerCase().endsWith(".wav")) {
		throw new ToolError(`output_path must end in .wav: ${outputPath}`);
	}
	const resolved = resolveToCwd(outputPath, cwd);
	const parent = path.dirname(resolved);
	try {
		await fs.mkdir(parent, { recursive: true });
		await fs.access(parent, fs.constants.W_OK);
	} catch (error) {
		// A file where a folder is needed has a different error code on each platform.
		throw new ToolError(`Cannot use the folder of output_path (${toError(error).message}): ${outputPath}`);
	}
	assertNotHeldOpen(resolved);
	if ((await statIfExists(resolved))?.isDirectory()) throw new ToolError(`output_path is a directory: ${outputPath}`);
	return resolved;
}

/** Replace the file in one step, keeping an earlier file's permissions, or the file itself if the call is aborted. */
async function writeWav(filePath: string, bytes: Uint8Array, signal: AbortSignal | undefined): Promise<void> {
	const existing = await statIfExists(filePath);
	const mode = existing ? existing.mode & 0o777 : 0o666 & ~process.umask();
	await writeBytesAtomically(filePath, bytes, mode, signal);
}

function samplesDigest(parts: readonly Pcm16Wav[]): string {
	const hasher = new Bun.CryptoHasher("sha256");
	for (const { samples } of parts) hasher.update(samples);
	return hasher.digest("hex").slice(0, 16);
}

async function loadExtendedClip(source: string, cwd: string): Promise<{ clip: Pcm16Wav; taskId: string }> {
	const resolved = await resolveReadPath(source, cwd);
	const stat = await statIfExists(resolved);
	if (!stat) throw new ToolError(`Clip to extend not found: ${source}`);
	if (!stat.isFile()) throw new ToolError(`extend_path is not a file: ${source}`);
	let clip: Pcm16Wav;
	try {
		clip = readPcm16Wav(await Bun.file(resolved).bytes());
	} catch (error) {
		throw new ToolError(`Cannot extend ${source}: ${toError(error).message}`);
	}
	const [, taskId, digest] = CLIP_COMMENT.exec(clip.comment ?? "") ?? [];
	// The service continues its own copy, so an edited file would not match the audio that follows it.
	if (!taskId || digest !== samplesDigest([clip])) {
		throw new ToolError(`Only an unmodified WAV written by generate_sound can be extended: ${source}`);
	}
	return { clip, taskId };
}

function validateTimedRows(name: string, rows: readonly { start?: number; end?: number }[] | undefined): void {
	if (!rows) return;
	if (rows.length === 0) throw new ToolError(`${name} cannot be empty; omit it instead.`);
	for (const { start, end } of rows) {
		if ((start === undefined) !== (end === undefined)) {
			throw new ToolError(`Each ${name} row needs both start and end, or neither.`);
		}
		if (start !== undefined && end !== undefined && end <= start) {
			throw new ToolError(`Each ${name} row needs end > start (got ${start}..${end}).`);
		}
	}
}

function validatePhases(name: string, phases: readonly { until: number }[], steps: number | undefined): void {
	if (steps === undefined) throw new ToolError(`${name} phases need sampling.steps.`);
	let last = 0;
	for (const { until } of phases) {
		if (until <= last) throw new ToolError(`${name} phases must have increasing until values.`);
		last = until;
	}
	if (last !== steps) throw new ToolError(`The last ${name} phase must end at sampling.steps (${steps}).`);
}

function validateGenerateParams(params: GenerateSoundParams): void {
	if (params.extend_path !== undefined && params.voice_id !== undefined) {
		throw new ToolError("Set extend_path or voice_id, not both: an extension keeps the clip's voice.");
	}
	if (params.voice_id !== undefined && !params.voice_id.trim()) {
		throw new ToolError("voice_id cannot be empty.");
	}
	if (params.seconds !== undefined && Math.abs(params.seconds * 10 - Math.round(params.seconds * 10)) > 1e-6) {
		throw new ToolError(`seconds must be in 0.1-second increments (got ${params.seconds}).`);
	}
	for (const [name, list] of [
		["genres", params.genres],
		["instruments", params.instruments],
		["keywords", params.keywords],
	] as const) {
		if (list && list.length > 5) throw new ToolError(`${name} takes at most 5 items (got ${list.length}).`);
	}
	validateTimedRows("transcript", params.transcript);
	validateTimedRows("sections", params.sections);
	if (params.transcript_mode && !params.transcript) {
		throw new ToolError("Omit transcript_mode when transcript is not set.");
	}
	if (params.sampling) {
		const { steps, guidance, transcript } = params.sampling;
		if (Array.isArray(guidance)) validatePhases("sampling.guidance", guidance, steps);
		if (transcript) validatePhases("sampling.transcript", transcript, steps);
	}
}

/** The call that fetches a clip this one made. Without `extend_path`, an extension would replace the clip it continues. */
function fetchCall(params: GenerateSoundParams, taskId: string): string {
	const join = params.extend_path === undefined ? "" : `, extend_path=${JSON.stringify(params.extend_path)}`;
	return `op="result", task_id="${taskId}"${join}`;
}

/** Say how to get a clip that was or may have been made, before the model pays for the same one again. */
function rethrowWithRecovery(error: unknown, params: GenerateSoundParams): never {
	if (error instanceof SoundDownloadError && error.taskId) {
		throw new ToolError(`${error.message}. Fetch it with ${fetchCall(params, error.taskId)}; do not generate again.`);
	}
	if (params.op === "generate" && (error instanceof SoundLostReplyError || error instanceof SoundDownloadError)) {
		const join = params.extend_path === undefined ? "" : ` If it is listed, use ${fetchCall(params, "<its ID>")}.`;
		throw new ToolError(
			`${error.message}. The service may still make the clip: check op="result" without task_id before generating again.${join}`,
		);
	}
	throw error;
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function wordsOf(text: string): string[] {
	return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Voices ranked by how many query words appear as whole words in their description; all of them without a query. */
function searchVoices(voices: SoundVoice[], query: string | undefined): SoundVoice[] {
	const words = [...new Set(wordsOf(query ?? ""))];
	if (words.length === 0) return voices;
	return voices
		.map(voice => {
			const descriptionWords = new Set(wordsOf(voice.description));
			return { voice, hits: words.filter(word => descriptionWords.has(word)).length };
		})
		.filter(match => match.hits > 0)
		.sort((a, b) => b.hits - a.hits)
		.map(match => match.voice);
}

/** The `generate_sound` tool for a session whose working directory is `getCwd()`. */
export function createGenerateSoundTool(
	getCwd: () => string,
): CustomTool<typeof generateSoundSchema, GenerateSoundDetails> {
	return {
		name: "generate_sound",
		label: "Generate Sound",
		strict: false,
		approval: args => {
			const { op, output_path }: Record<string, unknown> = isRecord(args) ? args : {};
			return (op === "voices" || op === "result") && !output_path ? "read" : "write";
		},
		approvalRestrictionPaths: args => touchedPaths(args, getCwd()),
		description: prompt.render(generateSoundDescription),
		parameters: generateSoundSchema,
		async execute(_toolCallId, params, _onUpdate, ctx, signal) {
			return untilAborted(signal, () => runSound(params, ctx, signal));
		},
	};
}

async function runSound(
	params: GenerateSoundParams,
	ctx: CustomToolContext,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GenerateSoundDetails, GenerateSoundParams>> {
	const cwd = ctx.sessionManager.getCwd();
	// Let the batch's earlier calls finish, so extend_path sees a clip one of them writes.
	if (params.extend_path !== undefined || params.output_path !== undefined) {
		await earlierCalls(ctx, signal, OBSERVED_BY.write);
	}
	const connect = async () => {
		const model = await resolveSoundModel(ctx, signal);
		const client = createSoundClient(model, {
			apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()),
			fetch: ctx.fetch,
			signal,
		});
		return { client, label: `${model.provider}/${model.id}` };
	};
	const reply = (
		model: string,
		text: string,
		details?: Omit<GenerateSoundDetails, "op" | "model">,
	): AgentToolResult<GenerateSoundDetails, GenerateSoundParams> => ({
		content: [{ type: "text", text }],
		details: { op: params.op, model, ...details },
	});
	const save = async (model: string, filePath: string, clip: SoundClip, previous?: Pcm16Wav) => {
		const { audio, taskId } = clip;
		if (!audio) {
			const lines = [clip.note ?? "The clip is not ready yet."];
			if (taskId) lines.push(`Task ID: ${taskId}`);
			if (previous) {
				lines.push(
					`Pass extend_path="${params.extend_path}" with op="result" to join it onto the earlier clip instead of overwriting it.`,
				);
			}
			return reply(model, lines.join("\n"), { ...(taskId && { taskId }) });
		}
		let wav: Uint8Array;
		let seconds: number;
		try {
			const added = readPcm16Wav(audio);
			const parts: [Pcm16Wav, ...Pcm16Wav[]] = previous ? [previous, added] : [added];
			({ wav, seconds } = joinWav(parts, taskId && `omp generate_sound ${taskId} ${samplesDigest(parts)}`));
			await writeWav(filePath, wav, signal);
		} catch (error) {
			const recovery = taskId
				? ` The clip was still made: fetch it with ${fetchCall(params, taskId)}; do not generate again.`
				: "";
			throw new ToolError(`Could not save the clip (${toError(error).message}).${recovery}`);
		}
		const shown = formatPathRelativeToCwd(filePath, cwd);
		const meta = taskId ? `model=${model}, task_id=${taskId}` : `model=${model}`;
		const contents = previous ? ", the earlier clip followed by its extension" : "";
		const lines = [`Saved ${seconds.toFixed(1)} s of audio to ${shown}${contents} (${meta}).`];
		const note = previous ? clip.note?.replace(EXTENSION_ONLY_NOTE, "").trim() : clip.note;
		if (note) lines.push(note);
		return reply(model, lines.join("\n"), {
			path: filePath,
			bytes: wav.length,
			seconds,
			...(taskId && { taskId }),
		});
	};

	if (params.op === "voices") {
		if (params.voice_id !== undefined) {
			const voiceId = required(params, "voice_id");
			const filePath = params.output_path ? await prepareWavPath(params.output_path, cwd) : undefined;
			const { client, label } = await connect();
			if (!filePath) {
				const { id, description } = await client.voice(voiceId);
				return reply(label, `${id}: ${oneLine(description)}`, { voiceId: id });
			}
			const audio = await client.previewVoice(voiceId);
			await writeWav(filePath, audio, signal);
			return reply(label, `Saved the preview of ${voiceId} to ${formatPathRelativeToCwd(filePath, cwd)}.`, {
				path: filePath,
				bytes: audio.length,
				voiceId,
			});
		}
		const { client, label } = await connect();
		const matches = searchVoices(await client.voices(params.source), params.query);
		const shown = matches.slice(0, params.limit ?? DEFAULT_VOICE_RESULTS);
		const rows = shown.map(voice => `${voice.id}${voice.saved ? " (saved)" : ""}: ${oneLine(voice.description)}`);
		return reply(label, [`${shown.length} of ${matches.length} matching voices:`, ...rows].join("\n"));
	}

	if (params.op === "result") {
		if (params.task_id === undefined) {
			if (params.after !== undefined && !params.after.trim()) {
				throw new ToolError("after cannot be empty.");
			}
			const { client, label } = await connect();
			const { entries, next } = await client.history(params.after);
			const rows = entries.map(entry => `${entry.taskId} ${entry.createdAt}: ${oneLine(entry.prompt)}`);
			if (next) rows.push(`Older clips: after="${next}"`);
			return reply(label, rows.length > 0 ? rows.join("\n") : "No clips.");
		}
		const taskId = required(params, "task_id");
		const filePath = await prepareWavPath(required(params, "output_path"), cwd);
		const previous = params.extend_path !== undefined ? await loadExtendedClip(params.extend_path, cwd) : undefined;
		if (previous?.taskId === taskId) throw new ToolError(`${params.extend_path} already ends with this clip.`);
		const { client, label } = await connect();
		const fetched = await client.clip(taskId).catch(error => rethrowWithRecovery(error, params));
		return save(label, filePath, fetched, previous?.clip);
	}

	const description = required(params, "description");
	const seconds = required(params, "seconds");
	validateGenerateParams(params);
	const filePath = await prepareWavPath(required(params, "output_path"), cwd);
	const previous = params.extend_path !== undefined ? await loadExtendedClip(params.extend_path, cwd) : undefined;
	const { client, label } = await connect();
	const clip = await client
		.generate({
			description,
			seconds,
			genres: params.genres,
			instruments: params.instruments,
			keywords: params.keywords,
			language: params.language,
			sections: params.sections,
			transcript: params.transcript,
			transcriptMode: params.transcript_mode,
			seed: params.seed,
			sampling: params.sampling,
			voiceId: params.voice_id,
			continueTaskId: previous?.taskId,
			retryTaskId: params.retry_task_id,
		})
		.catch(error => rethrowWithRecovery(error, params));
	return save(label, filePath, clip, previous?.clip);
}

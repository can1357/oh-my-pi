/** `media.sound`: sound effects, ambience, music and speech from OpenAI Sound, through a ChatGPT login. */
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	createSoundClient,
	type SoundClient,
	type SoundClip,
	SoundDownloadError,
	SoundLostReplyError,
	type SoundVoice,
} from "@oh-my-pi/pi-ai/sound";
import { isEnoent, toError, untilAborted } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { isAuthenticated, type ModelRegistry } from "../../config/model-registry";
import { settings as globalSettings, type Settings } from "../../config/settings";
import { joinWav, type Pcm16Wav, readPcm16Wav } from "../../tts/wav";
import { writeBytesAtomically } from "../../utils/atomic-file";
import { withFileMutationQueue } from "../file-mutation-queue";
import { freePath, mediaDestination } from "../media-files";
import { formatPathRelativeToCwd, resolveReadPath, resolveToCwd } from "../path-utils";
import { cfgMediaSoundEnabled } from "../settings";
import { ToolError } from "../tool-errors";
import { parseDurationSeconds } from "./heal";
import { type MediaActionDetails, type MediaActionOutcome, type MediaContext, unwrapFileInput } from "./types";

/** Every `media.sound` action name. */
export const MEDIA_SOUND_ACTIONS = ["gen", "extend", "voices", "preview", "clips", "fetch"] as const;

/** One `media.sound` action name. */
export type MediaSoundAction = (typeof MEDIA_SOUND_ACTIONS)[number];

type Params = Record<string, unknown>;

const DEFAULT_VOICE_RESULTS = 10;
/** Length of an extension when the call names none, as in `media.audio.extend`. */
const DEFAULT_EXTENSION_SECONDS = 15;
const MIN_SECONDS = 0.1;
const MAX_SECONDS = 180;
/** Comment a saved clip carries: its task, which an extension continues, and a digest of its samples. */
const CLIP_COMMENT = /^omp media\.sound (\S+) (\S+)$/;
/** The service's note that an extension must be appended by hand, which is wrong once the clips are joined. */
const EXTENSION_ONLY_NOTE = /^.*\bcontains only the extension\b.*$/im;

const text = "string > 0";
const file = type(text).or({ path: text });
const length = "number | string";
const lineSchema = type({ text: "string", "start?": "number >= 0", "end?": "number > 0", "+": "reject" });
const sectionSchema = type({
	description: "string",
	"label?": "string",
	"start?": "number >= 0",
	"end?": "number > 0",
	"+": "reject",
});
const styleList = type("string[]").atMostLength(5);
const step = "1 <= number.integer <= 128";
const guidanceScale = type("0 <= number <= 5");
const samplingSchema = type({
	"steps?": step,
	"guidance?": guidanceScale.or(type({ until: step, scale: guidanceScale }).array()),
	"noise?": "0 <= number <= 100",
	"transcript?": type({ until: step, keep: "boolean" }).array(),
	"+": "reject",
});

// Unknown options are refused: a misspelled one would cost a generation that ignores it.
const requestOptions = {
	prompt: text,
	"outputPath?": text,
	"genres?": styleList,
	"instruments?": styleList,
	"keywords?": styleList,
	"language?": "string",
	"transcript?": lineSchema.array().atLeastLength(1),
	"transcriptMode?": "'transcript' | 'description'",
	"sections?": sectionSchema.array().atLeastLength(1),
	"seed?": "number.integer >= 0",
	"sampling?": samplingSchema,
	"retryId?": text,
	"+": "reject",
} as const;
const genSchema = type({ ...requestOptions, duration: length, "voice?": text });
const extendSchema = type({ ...requestOptions, audio: file, "after?": length });
const voicesSchema = type({
	"query?": "string",
	"source?": "'saved' | 'catalog'",
	"limit?": "1 <= number.integer <= 50",
	"+": "reject",
});
const previewSchema = type({ voice: text, "outputPath?": text, "+": "reject" });
const clipsSchema = type({ "cursor?": text, "+": "reject" });
const fetchSchema = type({ id: text, "audio?": file, "outputPath?": text, "+": "reject" });

type SoundParams = Omit<typeof genSchema.infer, "duration">;

/** The Sound model the session can use now; `undefined` when it is off, logged out or barred by offline mode. */
export function soundModel(
	settings: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): Model | undefined {
	if (!cfgMediaSoundEnabled.get(settings)) return undefined;
	const offline = cfgOffline.get(settings);
	return registry
		.getAvailable("sound")
		.find(model => model.api === "openai-codex-sound" && (!offline || model.provider === sessionModel?.provider));
}

/** Absolute paths a call names, so restricted folders cover them wherever the session runs. */
export function mediaSoundPaths(params: Params, cwd: string): string[] {
	const resolved = [params.audio, params.outputPath].map(value => {
		const named = unwrapFileInput(value);
		if (named === undefined) return undefined;
		try {
			return resolveToCwd(named, cwd);
		} catch {
			// An internal URL names no local folder.
			return undefined;
		}
	});
	const output = resolved[1];
	// Saving over a symlink replaces the link itself, so its own folder counts as well as the one it points to.
	if (output !== undefined) resolved.push(path.dirname(output));
	return resolved.filter(named => named !== undefined);
}

function checked<T>(action: MediaSoundAction, parsed: T | type.errors): T {
	if (parsed instanceof type.errors) throw new ToolError(`media.sound.${action}: ${parsed.summary}`);
	return parsed;
}

function parseSeconds(name: string, value: number | string): number {
	const seconds = parseDurationSeconds(value);
	if (seconds === undefined || seconds < MIN_SECONDS || seconds > MAX_SECONDS) {
		throw new ToolError(`${name} must be ${MIN_SECONDS} to ${MAX_SECONDS} seconds (got ${JSON.stringify(value)}).`);
	}
	if (Math.abs(seconds * 10 - Math.round(seconds * 10)) > 1e-6) {
		throw new ToolError(`${name} must be in 0.1-second increments (got ${JSON.stringify(value)}).`);
	}
	return seconds;
}

async function statIfExists(filePath: string): Promise<Stats | undefined> {
	try {
		return await fs.stat(filePath);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** Where a call saves its clip. */
interface SoundOutput {
	/** Path for a clip that goes by `name` where the caller chose no file name. */
	place(name: string): Promise<string>;
	/** The path checked before the request. */
	target: string;
	/** The file at `target` then; saving may replace that version and no other. */
	replaces: Stats | undefined;
}

/** Resolve and check the destination before anything is generated, so a bad path never costs a generation. */
async function prepareOutput(outputPath: string | undefined, cwd: string, callId: string): Promise<SoundOutput> {
	const destination = await mediaDestination(outputPath, cwd, callId);
	const place = (name: string) => destination(name.replace(/[^\w-]+/g, "_"), 0, ".wav");
	const target = await place("sound");
	const parent = path.dirname(target);
	try {
		await fs.mkdir(parent, { recursive: true });
		await fs.access(parent, fs.constants.W_OK);
	} catch (error) {
		// A file where a folder is needed has a different error code on each platform.
		throw new ToolError(`Cannot use the folder of outputPath (${toError(error).message}): ${outputPath ?? parent}`);
	}
	assertNotHeldOpen(target);
	return { place, target, replaces: await statIfExists(target) };
}

/** Where a clip was saved, and whether that is because the file at the checked path had changed. */
interface SavedClip {
	path: string;
	keptChange: boolean;
}

/**
 * Save a clip that goes by `name` in one step. A file that appeared or changed since the check
 * stays, and the clip gets a free name next to it. A replaced file keeps its permissions, or stays if the call is
 * aborted.
 */
async function saveWav(
	{ place, target, replaces }: SoundOutput,
	name: string,
	bytes: Uint8Array,
	signal: AbortSignal | undefined,
): Promise<SavedClip> {
	// By folder, since parallel calls may also pick the same free name.
	return withFileMutationQueue(path.dirname(target), async () => {
		const existing = (await statIfExists(target)) ?? replaces;
		const mode = existing ? existing.mode & 0o777 : 0o666 & ~process.umask();
		const saved: SavedClip = { path: target, keptChange: false };
		await writeBytesAtomically(target, bytes, mode, async () => {
			saved.path = await place(name);
			const now = await statIfExists(target);
			const changed =
				now !== undefined &&
				(now.ino !== replaces?.ino || now.size !== replaces.size || now.mtimeMs !== replaces.mtimeMs);
			if (changed && saved.path === target) {
				const { dir, name: stem, ext } = path.parse(target);
				saved.path = await freePath(dir, stem, ext);
			}
			saved.keptChange = changed;
			signal?.throwIfAborted();
			return saved.path;
		});
		return saved;
	});
}

function keptChangeNote({ target }: SoundOutput, cwd: string): string {
	const shown = formatPathRelativeToCwd(target, cwd);
	return `${shown} changed while this call ran, so that file was kept and this one was saved next to it.`;
}

function samplesDigest(parts: readonly Pcm16Wav[]): string {
	const hasher = new Bun.CryptoHasher("sha256");
	for (const { samples } of parts) hasher.update(samples);
	return hasher.digest("hex").slice(0, 16);
}

/** An earlier clip that new audio is joined onto. */
interface EarlierClip {
	wav: Pcm16Wav;
	seconds: number;
	taskId: string;
}

async function loadEarlierClip(source: string, cwd: string): Promise<EarlierClip> {
	const resolved = await resolveReadPath(source, cwd);
	const stat = await statIfExists(resolved);
	if (!stat) throw new ToolError(`Clip to extend not found: ${source}`);
	if (!stat.isFile()) throw new ToolError(`audio is not a file: ${source}`);
	let wav: Pcm16Wav;
	try {
		wav = readPcm16Wav(await Bun.file(resolved).bytes());
	} catch (error) {
		throw new ToolError(`Cannot extend ${source}: ${toError(error).message}`);
	}
	const [, taskId, digest] = CLIP_COMMENT.exec(wav.comment ?? "") ?? [];
	// The service continues its own copy, so an edited file would not match the audio that follows it.
	if (!taskId || digest !== samplesDigest([wav])) {
		throw new ToolError(`Only an unmodified WAV saved by media.sound can be extended: ${source}`);
	}
	return { wav, seconds: wav.samples.length / (wav.sampleRate * wav.channels * 2), taskId };
}

function validateTimedRows(name: string, rows: readonly { start?: number; end?: number }[] | undefined): void {
	for (const { start, end } of rows ?? []) {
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

function validateRequest({ voice, transcript, transcriptMode, sections, sampling }: SoundParams): void {
	if (voice !== undefined && !voice.trim()) throw new ToolError("voice cannot be empty.");
	validateTimedRows("transcript", transcript);
	validateTimedRows("sections", sections);
	if (transcriptMode && !transcript) throw new ToolError("Omit transcriptMode when transcript is not set.");
	if (sampling) {
		const { steps, guidance, transcript: phases } = sampling;
		if (Array.isArray(guidance)) validatePhases("sampling.guidance", guidance, steps);
		if (phases) validatePhases("sampling.transcript", phases, steps);
	}
}

/** Files a `fetch` call names, as the caller gave them. */
interface FetchFiles {
	audio?: string;
	outputPath?: string;
}

/** What a call saves, checked before the service is asked. */
interface Delivery {
	output: SoundOutput;
	earlier?: EarlierClip;
	/** What `fetch` needs to finish the same job if this call does not. */
	recovery: FetchFiles;
}

async function prepareDelivery(files: FetchFiles, cwd: string, callId: string): Promise<Delivery> {
	const { audio, outputPath } = files;
	const output = await prepareOutput(outputPath, cwd, callId);
	const earlier = audio === undefined ? undefined : await loadEarlierClip(audio, cwd);
	// Without an earlier clip `fetch` replaces no file, so it needs a new place for the clip.
	return { output, earlier, recovery: output.replaces && !earlier ? {} : files };
}

/** The `fetch` call for a clip, in a form both JavaScript and Python accept. */
function fetchCall(taskId: string, { audio, outputPath }: FetchFiles): string {
	const options = JSON.stringify({ audio, outputPath });
	return `media.sound.fetch(${JSON.stringify(taskId)}${options === "{}" ? "" : `, ${options}`})`;
}

/** Say how to get a clip that was or may have been made, before the model pays for the same one again. */
function rethrowWithRecovery(error: unknown, { earlier, recovery }: Delivery): never {
	if (error instanceof SoundDownloadError && error.taskId) {
		throw new ToolError(
			`${error.message}. Fetch it with ${fetchCall(error.taskId, recovery)}; do not generate again.`,
		);
	}
	if (error instanceof SoundLostReplyError || error instanceof SoundDownloadError) {
		const join = earlier ? ` If it is listed, use ${fetchCall("<its ID>", recovery)}.` : "";
		throw new ToolError(
			`${error.message}. The service may still make the clip: check media.sound.clips() before generating again.${join}`,
		);
	}
	throw error;
}

function oneLine(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

function wordsOf(value: string): string[] {
	return value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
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

/**
 * Run one `media.sound` action. Options, files and the length of the whole recording are checked before the service
 * is asked; whether transcript and section times fit the new audio is left to the service.
 */
export async function runMediaSoundAction(
	action: MediaSoundAction,
	params: Params,
	callId: string,
	ctx: MediaContext,
	signal?: AbortSignal,
): Promise<MediaActionOutcome> {
	return untilAborted(signal, () => runSound(action, params, callId, ctx, signal));
}

async function runSound(
	action: MediaSoundAction,
	params: Params,
	callId: string,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
): Promise<MediaActionOutcome> {
	const cwd = ctx.sessionManager.getCwd();
	// Python passes an omitted option as None.
	const given = Object.fromEntries(Object.entries(params).filter(([, value]) => value !== null));

	const connect = async (): Promise<{ client: SoundClient; model: Model }> => {
		const registry = ctx.modelRegistry;
		const sessionId = ctx.sessionManager.getSessionId();
		const model = soundModel(ctx.settings ?? globalSettings, registry, ctx.model);
		if (!model || !isAuthenticated(await registry.getApiKey(model, sessionId, { signal }))) {
			throw new ToolError(
				"OpenAI Sound is not available. It needs media.sound.enabled and a ChatGPT login (/login openai-codex) on a paid plan; offline mode allows it only while the session uses that login.",
			);
		}
		const apiKey = registry.resolver(model, sessionId);
		return { client: createSoundClient(model, { apiKey, fetch: ctx.fetch, signal }), model };
	};
	const reply = (
		model: Model,
		lines: readonly string[],
		details?: Omit<Partial<MediaActionDetails>, "model" | "provider">,
	): MediaActionOutcome => ({
		content: [{ type: "text", text: lines.join("\n") }],
		details: { files: [], model: `${model.provider}/${model.id}`, provider: model.provider, ...details },
	});
	const deliver = async (
		model: Model,
		clip: SoundClip,
		{ output, earlier, recovery }: Delivery,
	): Promise<MediaActionOutcome> => {
		const { audio, taskId } = clip;
		if (!audio) {
			const next = taskId
				? `Task ID: ${taskId}. Fetch it later with ${fetchCall(taskId, recovery)}; do not generate again.`
				: "Look for it with media.sound.clips() before generating again.";
			return reply(model, [clip.note ?? "The clip is not ready yet.", next], {
				status: "running",
				...(taskId && { jobId: taskId }),
			});
		}
		let saved: SavedClip;
		let wav: Uint8Array;
		let seconds: number;
		try {
			const added = readPcm16Wav(audio);
			const parts: [Pcm16Wav, ...Pcm16Wav[]] = earlier ? [earlier.wav, added] : [added];
			({ wav, seconds } = joinWav(parts, taskId && `omp media.sound ${taskId} ${samplesDigest(parts)}`));
			saved = await saveWav(output, taskId ?? "sound", wav, signal);
		} catch (error) {
			const advice = taskId
				? ` The clip was still made: fetch it with ${fetchCall(taskId, recovery)}; do not generate again.`
				: "";
			throw new ToolError(`Could not save the clip (${toError(error).message}).${advice}`);
		}
		const shown = formatPathRelativeToCwd(saved.path, cwd);
		const contents = earlier ? ", the earlier clip followed by its extension" : "";
		const lines = [`Saved ${seconds.toFixed(1)} s of audio to ${shown}${contents}${taskId ? ` (${taskId})` : ""}.`];
		if (saved.keptChange) lines.push(keptChangeNote(output, cwd));
		const note = earlier ? clip.note?.replace(EXTENSION_ONLY_NOTE, "").trim() : clip.note;
		if (note) lines.push(note);
		return reply(model, lines, {
			files: [{ path: saved.path, size: wav.length, contentType: "audio/wav" }],
			...(taskId && { jobId: taskId }),
			status: "succeeded",
			seconds,
			...(note && { text: note }),
		});
	};
	const generate = async (request: SoundParams, seconds: number, audio?: string): Promise<MediaActionOutcome> => {
		validateRequest(request);
		const delivery = await prepareDelivery({ audio, outputPath: request.outputPath }, cwd, callId);
		const { earlier } = delivery;
		// A saved clip's length counts in the 0.1 s steps of a request, so stray samples do not refuse a full one.
		if (earlier) {
			const left = MAX_SECONDS - Math.round(earlier.seconds * 10) / 10;
			if (seconds > left + 1e-6) {
				throw new ToolError(
					`${audio} lasts ${earlier.seconds.toFixed(1)} s and a recording can last ${MAX_SECONDS} s, so after can be at most ${left.toFixed(1)} s.`,
				);
			}
		}
		const { client, model } = await connect();
		const clip = await client
			.generate({
				description: request.prompt,
				seconds,
				genres: request.genres,
				instruments: request.instruments,
				keywords: request.keywords,
				language: request.language,
				sections: request.sections,
				transcript: request.transcript,
				transcriptMode: request.transcriptMode,
				seed: request.seed,
				sampling: request.sampling,
				voiceId: request.voice,
				continueTaskId: earlier?.taskId,
				retryTaskId: request.retryId,
			})
			.catch(error => rethrowWithRecovery(error, delivery));
		return deliver(model, clip, delivery);
	};

	switch (action) {
		case "gen": {
			const { duration, ...request } = checked(action, genSchema(given));
			return generate(request, parseSeconds("duration", duration));
		}
		case "extend": {
			if (given.voice !== undefined) throw new ToolError("Omit voice: an extension keeps the voice of its clip.");
			const { audio, after = DEFAULT_EXTENSION_SECONDS, ...request } = checked(action, extendSchema(given));
			return generate(request, parseSeconds("after", after), unwrapFileInput(audio));
		}
		case "voices": {
			const { query, source, limit = DEFAULT_VOICE_RESULTS } = checked(action, voicesSchema(given));
			const { client, model } = await connect();
			const matches = searchVoices(await client.voices(source), query);
			const voices = matches.slice(0, limit);
			const rows = voices.map(voice => `${voice.id}${voice.saved ? " (saved)" : ""}: ${oneLine(voice.description)}`);
			return reply(model, [`${voices.length} of ${matches.length} matching voices:`, ...rows], { voices });
		}
		case "preview": {
			const { voice, outputPath } = checked(action, previewSchema(given));
			const output = await prepareOutput(outputPath, cwd, callId);
			const { client, model } = await connect();
			const audio = await client.previewVoice(voice);
			const saved = await saveWav(output, voice, audio, signal);
			const lines = [`Saved the preview of ${voice} to ${formatPathRelativeToCwd(saved.path, cwd)}.`];
			if (saved.keptChange) lines.push(keptChangeNote(output, cwd));
			return reply(model, lines, {
				files: [{ path: saved.path, size: audio.length, contentType: "audio/wav" }],
			});
		}
		case "clips": {
			const { cursor } = checked(action, clipsSchema(given));
			const { client, model } = await connect();
			const { entries, next } = await client.history(cursor);
			const clips = entries.map(({ taskId, createdAt, prompt }) => ({ jobId: taskId, createdAt, prompt }));
			const rows = clips.map(clip => `${clip.jobId} ${clip.createdAt}: ${oneLine(clip.prompt)}`);
			if (rows.length === 0) rows.push("No clips.");
			if (next) rows.push(`Older clips: cursor ${JSON.stringify(next)}`);
			return reply(model, rows, { clips, ...(next && { nextCursor: next }) });
		}
		case "fetch": {
			const { id, outputPath, ...params } = checked(action, fetchSchema(given));
			const audio = unwrapFileInput(params.audio);
			const delivery = await prepareDelivery({ audio, outputPath }, cwd, callId);
			if (delivery.earlier?.taskId === id) throw new ToolError(`${audio} already ends with this clip.`);
			if (outputPath !== undefined && !delivery.earlier && delivery.output.replaces) {
				// It may be the clip this one extends, which the service leaves out of an extension.
				throw new ToolError(
					`${outputPath} already exists. If this clip extends it, use ${fetchCall(id, { audio: outputPath, outputPath })}; otherwise choose another outputPath.`,
				);
			}
			const { client, model } = await connect();
			const clip = await client.clip(id).catch(error => {
				if (!(error instanceof SoundLostReplyError)) rethrowWithRecovery(error, delivery);
				throw new ToolError(`${error.message}. Repeat ${fetchCall(id, delivery.recovery)}; it generates nothing.`);
			});
			return deliver(model, clip, delivery);
		}
	}
}

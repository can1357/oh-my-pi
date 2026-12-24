import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createSoundClient, type SoundClip, type SoundVoice } from "@oh-my-pi/pi-ai/sound";
import { isEnoent, prompt, ptree, untilAborted } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { isAuthenticated } from "../config/model-registry";
import { resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { settings } from "../config/settings";
import type { CustomTool, CustomToolContext } from "../extensibility/custom-tools/types";
import generateSoundDescription from "../prompts/tools/generate-sound.md" with { type: "text" };
import { joinWav, readPcm16WavInfo, readWavComment } from "../tts/wav";
import { replaceFileAtomically } from "../utils/atomic-file";
import { earlierCalls, OBSERVED_BY } from "./earlier-calls";
import { formatPathRelativeToCwd, resolveReadPath, resolveToCwd } from "./path-utils";
import { ToolError } from "./tool-errors";
const SOUND_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_VOICE_RESULTS = 10;
const SOUND_SAMPLE_RATE = 48_000;
const SOUND_CHANNELS = 2;
/** Comment a saved clip carries, so `extend` can continue it from the file alone. */
const TASK_COMMENT_PREFIX = "omp generate_sound ";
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
	op: type("'generate' | 'voices' | 'create_voice' | 'result'").describe("operation"),
	"description?": type("string").describe("what to hear, or how the new voice sounds"),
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
	"extend?": type("string").describe("clip made by this tool to continue, or join onto a fetched extension"),
	"seed?": type("number.integer >= 0").describe("reuse for similar takes"),
	"sampling?": samplingSchema,
	"retry_task_id?": type("string").describe("unconfirmed task to resume with its original request"),
	"script?": type("string").describe("sentence the new voice is made from"),
	"query?": type("string").describe("voice search words"),
	"source?": type("'saved' | 'catalog'").describe("limit voice search to saved or catalog voices"),
	"limit?": type("1 <= number.integer <= 50").describe("voices to list"),
	"task_id?": type("string").describe("clip to fetch again"),
	"after?": type("string").describe("cursor for older clips"),
});
type GenerateSoundParams = typeof generateSoundSchema.infer;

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

/** Resolve and check the destination before anything is generated, so a bad path never costs a generation. */
async function prepareWavPath(outputPath: string, cwd: string): Promise<string> {
	if (!outputPath.toLowerCase().endsWith(".wav")) {
		throw new ToolError(`output_path must end in .wav: ${outputPath}`);
	}
	const resolved = resolveToCwd(outputPath, cwd);
	assertNotHeldOpen(resolved);
	const targetStat = await fs.stat(resolved).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (targetStat?.isDirectory()) throw new ToolError(`output_path is a directory: ${outputPath}`);
	const parent = path.dirname(resolved);
	await fs.mkdir(parent, { recursive: true });
	await fs.access(parent, fs.constants.W_OK);
	return resolved;
}

/** Publish a WAV through a temp sibling so a failed in-place extend leaves the earlier clip intact. */
async function writeBytesAtomically(filePath: string, bytes: Uint8Array): Promise<void> {
	const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		await Bun.write(tempPath, bytes);
		await replaceFileAtomically(tempPath, filePath);
	} catch (error) {
		await fs.rm(tempPath, { force: true }).catch(() => {});
		throw error;
	}
}

async function loadExtendedClip(source: string, cwd: string): Promise<{ audio: Uint8Array; taskId: string }> {
	if (!source.trim()) throw new ToolError("extend must be a path to a WAV written by generate_sound.");
	let audio: Uint8Array;
	try {
		audio = await Bun.file(await resolveReadPath(source, cwd)).bytes();
	} catch (error) {
		if (isEnoent(error)) throw new ToolError(`Clip to extend not found: ${source}`);
		throw error;
	}
	const comment = readWavComment(audio);
	if (!comment?.startsWith(TASK_COMMENT_PREFIX)) {
		throw new ToolError(`Only a WAV written by generate_sound can be extended: ${source}`);
	}
	const info = readPcm16WavInfo(audio);
	if (!info || info.sampleRate !== SOUND_SAMPLE_RATE || info.channels !== SOUND_CHANNELS) {
		throw new ToolError(`Only an unmodified 48 kHz stereo 16-bit WAV from generate_sound can be extended: ${source}`);
	}
	return { audio, taskId: comment.slice(TASK_COMMENT_PREFIX.length) };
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

function validateGenerateParams(params: GenerateSoundParams): void {
	if (params.extend !== undefined && params.voice_id !== undefined) {
		throw new ToolError("Set extend or voice_id, not both: an extension keeps the clip's voice.");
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
		const { guidance, transcript } = params.sampling;
		if (Array.isArray(guidance) && guidance.length === 0) {
			throw new ToolError("sampling.guidance cannot be an empty array.");
		}
		if (transcript && transcript.length === 0) {
			throw new ToolError("sampling.transcript cannot be an empty array.");
		}
	}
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

export const generateSoundTool: CustomTool<typeof generateSoundSchema, GenerateSoundDetails> = {
	name: "generate_sound",
	label: "Generate Sound",
	strict: false,
	approval: args => {
		if (!args || typeof args !== "object") return "write";
		const { op, output_path } = args as Partial<GenerateSoundParams>;
		if (op === "create_voice") return { tier: "write", override: true, reason: "A saved voice cannot be deleted." };
		return op !== "generate" && !output_path ? "read" : "write";
	},
	description: prompt.render(generateSoundDescription),
	parameters: generateSoundSchema,
	async execute(_toolCallId, params, _onUpdate, ctx, signal) {
		return untilAborted(signal, async (): Promise<AgentToolResult<GenerateSoundDetails, GenerateSoundParams>> => {
			const cwd = ctx.sessionManager.getCwd();
			// Serialize behind earlier file writes in the same batch so an extend sees a clip just written.
			if (params.extend !== undefined || params.output_path !== undefined) {
				const earlier = earlierCalls(ctx, signal, OBSERVED_BY.write);
				if (earlier) await earlier;
			}
			const requestSignal = ptree.combineSignals(signal, SOUND_TIMEOUT_MS);
			const connect = async (timeoutSignal: AbortSignal | undefined = requestSignal) => {
				const model = await resolveSoundModel(ctx, timeoutSignal);
				const client = createSoundClient(model, {
					apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()),
					fetch: ctx.fetch,
					signal: timeoutSignal,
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
			const save = async (model: string, filePath: string, clip: SoundClip, previous?: Uint8Array) => {
				const { audio, taskId } = clip;
				if (!audio) {
					const lines = [clip.note ?? "The clip is not ready yet."];
					if (taskId) lines.push(`Task ID: ${taskId}`);
					if (previous) {
						lines.push(
							`Pass extend="${params.extend}" with op="result" to join it onto the earlier clip instead of overwriting it.`,
						);
					}
					return reply(model, lines.join("\n"), { ...(taskId && { taskId }) });
				}
				let wav: Uint8Array;
				let seconds: number;
				try {
					({ wav, seconds } = joinWav(
						previous ? [previous, audio] : [audio],
						taskId && `${TASK_COMMENT_PREFIX}${taskId}`,
					));
					await writeBytesAtomically(filePath, wav);
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					const recovery = taskId
						? ` The clip was still made (Task ID: ${taskId}): recover it with op="result"${previous ? ` and extend="${params.extend}"` : ""}; do not generate again.`
						: "";
					throw new ToolError(`Could not save the clip (${detail}).${recovery}`);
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
					await writeBytesAtomically(filePath, audio);
					return reply(label, `Saved the preview of ${voiceId} to ${formatPathRelativeToCwd(filePath, cwd)}.`, {
						path: filePath,
						bytes: audio.length,
						voiceId,
					});
				}
				const { client, label } = await connect();
				const all = await client.voices();
				const scoped =
					params.source === "saved"
						? all.filter(voice => voice.saved)
						: params.source === "catalog"
							? all.filter(voice => !voice.saved)
							: all;
				const matches = searchVoices(scoped, params.query);
				const shown = matches.slice(0, params.limit ?? DEFAULT_VOICE_RESULTS);
				const rows = shown.map(
					voice => `${voice.id}${voice.saved ? " (saved)" : ""}: ${oneLine(voice.description)}`,
				);
				return reply(label, [`${shown.length} of ${matches.length} matching voices:`, ...rows].join("\n"));
			}

			if (params.op === "create_voice") {
				const description = required(params, "description");
				const script = required(params, "script");
				const { client, label } = await connect();
				const voiceId = await client.createVoice(description, script);
				return reply(label, `Saved the voice as ${voiceId}. Speak with it through voice_id.`, { voiceId });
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
				const previous = params.extend !== undefined ? await loadExtendedClip(params.extend, cwd) : undefined;
				const { client, label } = await connect();
				return save(label, filePath, await client.clip(taskId), previous?.audio);
			}

			const description = required(params, "description");
			const seconds = required(params, "seconds");
			validateGenerateParams(params);
			const filePath = await prepareWavPath(required(params, "output_path"), cwd);
			const previous = params.extend !== undefined ? await loadExtendedClip(params.extend, cwd) : undefined;
			const { client, label } = await connect();
			let clip: SoundClip;
			try {
				clip = await client.generate({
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
				});
			} catch (error) {
				if (requestSignal?.aborted && !signal?.aborted) {
					throw new ToolError(
						'Timed out after 5 minutes waiting for OpenAI Sound. The service may still finish the clip: check op="result" without task_id before generating again.',
					);
				}
				throw error;
			}
			return save(label, filePath, clip, previous?.audio);
		});
	},
};

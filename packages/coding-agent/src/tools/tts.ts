// Ported from NousResearch/hermes-agent (MIT) — tools/tts_tool.py L167-171, L896-959.
// Speech backends are catalog models selected through the speech role chain.

import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { MissingApiKeyError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import {
	DEFAULT_XAI_VOICE_ID,
	isSpeechApi,
	type SpeechApi,
	speechModelSupportsFormat,
	synthesizeSpeech,
} from "@oh-my-pi/pi-ai/speech";
import { prompt } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleChain, type RoleChainCandidate } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { settings, type Settings } from "../config/settings";
import type { CustomTool } from "../extensibility/custom-tools/types";
import ttsDescription from "../prompts/tools/tts.md" with { type: "text" };
import { DEFAULT_TTS_VOICE, TTS_LOCAL_VOICES } from "../tts/models";
import { cfgTtsLocalSpeed, cfgTtsLocalVoice } from "../tts/settings";
import { ttsClient } from "../tts/tts-client";
import { encodeWav } from "../tts/wav";
import type { NamedFiles } from "./opened-paths";
import { formatPathRelativeToCwd, isInternalUrlPath, resolveToCwd } from "./path-utils";

// Built-in voices per xAI Tier-1 docs (2026-05-16). xAI also accepts custom voice IDs,
// so the schema does NOT enum-restrict voice_id; this constant drives the description and
// the voices the shell's `say` matches by name.
export const XAI_BUILTIN_VOICES = ["ara", "eve", "leo", "rex", "sal"] as const;

const TTS_CODECS = ["mp3", "wav"] as const;
type TtsCodec = (typeof TTS_CODECS)[number];

/** One tool call may fall through every backend in the chain, so the cap is the
 *  shared floor, not xAI's own 60,000-character limit. */
const TTS_TOOL_MAX_TEXT_LENGTH = 15_000;

const ttsSchema = type({
	text: `1 <= string <= ${TTS_TOOL_MAX_TEXT_LENGTH}`,
	// Optional (no schema default) so an explicit "eve" stays distinguishable
	// from an omitted voice: xAI applies its own default, DeepInfra forwards
	// the voice only when the caller actually set one.
	"voice_id?": "string",
	"language?": "string",
	output_path: "string",
	sample_rate: "number.integer?",
	bit_rate: "number.integer?",
});

/**
 * The files a call can write: the one it names, and its siblings in each codec, since the speech model that answers
 * decides which codec is written.
 */
export function ttsFiles(args: unknown, cwd: string): NamedFiles {
	const { output_path: file } = args as Partial<typeof ttsSchema.infer>;
	if (!file) return { entries: [] };
	// `execute` refuses to write an internal URL.
	if (isInternalUrlPath(file)) return { entries: [file] };
	const outputPath = resolveToCwd(file, cwd);
	return { entries: [file], resolved: TTS_CODECS.map(codec => resolveCodecPath(outputPath, codec)) };
}

type TtsResult = AgentToolResult<TtsToolDetails, typeof ttsSchema.infer>;

interface TtsToolDetails {
	bytes: number;
	voiceId: string;
	codec: TtsCodec;
	backend: "local-inference" | SpeechApi;
}

/** Resolve speech candidates while preserving every explicitly configured slot. */
export function resolveSpeechCandidates(
	settingsInstance: Settings,
	modelRegistry: ModelRegistry,
	wantsMp3: boolean,
): RoleChainCandidate[] {
	const pool = roleCandidatePool("speech", settingsInstance, modelRegistry);
	const candidates = resolveRoleChain("speech", settingsInstance, pool);
	if (!wantsMp3) return candidates;

	const nonExplicit = candidates.filter(candidate => !candidate.explicit);
	const cloudFirst = [
		...nonExplicit.filter(candidate => candidate.model.api !== "local-inference"),
		...nonExplicit.filter(candidate => candidate.model.api === "local-inference"),
	];
	let next = 0;
	return candidates.map(candidate => (candidate.explicit ? candidate : cloudFirst[next++]!));
}

/**
 * `outputPath`, or its sibling ending in `.${codec}` when it names another
 * container. Local output is always WAV (no MP3 encoder is bundled).
 */
function resolveCodecPath(outputPath: string, codec: TtsCodec): string {
	if (outputPath.toLowerCase().endsWith(`.${codec}`)) return outputPath;
	const slash = Math.max(outputPath.lastIndexOf("/"), outputPath.lastIndexOf("\\"));
	const dot = outputPath.lastIndexOf(".");
	return `${dot > slash ? outputPath.slice(0, dot) : outputPath}.${codec}`;
}

/**
 * Container to request from a cloud speech model: the requested codec when the
 * model returns it, else the other codec the tool writes (a wav-only Gemini TTS
 * asked for MP3 returns WAV), else `undefined` when it returns neither.
 */
function resolveCloudCodec(model: Model, requested: TtsCodec): TtsCodec | undefined {
	if (speechModelSupportsFormat(model, requested)) return requested;
	const other: TtsCodec = requested === "mp3" ? "wav" : "mp3";
	return speechModelSupportsFormat(model, other) ? other : undefined;
}

function readLocalVoice(settingsInstance: Settings): string {
	try {
		const voice = cfgTtsLocalVoice.get(settingsInstance);
		return typeof voice === "string" && voice ? voice : DEFAULT_TTS_VOICE;
	} catch {
		return DEFAULT_TTS_VOICE;
	}
}

function textResult(text: string, details?: TtsToolDetails): TtsResult {
	return details
		? { content: [{ type: "text", text }], details }
		: { isError: true, content: [{ type: "text", text }] };
}

/** Writes `audio` to `filePath`; overwriting a live SQLite database or `-shm` destroys it (issue #15586). */
async function writeAudio(filePath: string, audio: Uint8Array): Promise<void> {
	assertNotHeldOpen(filePath);
	await Bun.write(filePath, audio);
}

export const ttsTool: CustomTool<typeof ttsSchema, TtsToolDetails> = {
	name: "tts",
	label: "Speech Generation",
	strict: false,
	approval: "write",
	description: prompt.render(ttsDescription, {
		localVoices: TTS_LOCAL_VOICES.map(v => (v.id === DEFAULT_TTS_VOICE ? `${v.id} (default)` : v.id)).join(", "),
		xaiVoices: XAI_BUILTIN_VOICES.map(v => (v === DEFAULT_XAI_VOICE_ID ? `${v} (default)` : v)).join(", "),
		maxLength: TTS_TOOL_MAX_TEXT_LENGTH.toLocaleString("en-US"),
	}),
	parameters: ttsSchema,
	async execute(_toolCallId, params, _onUpdate, ctx, signal): Promise<TtsResult> {
		const cwd = ctx.sessionManager.getCwd();
		const outputPath = resolveToCwd(params.output_path, cwd);
		const codec: TtsCodec = outputPath.toLowerCase().endsWith(".wav") ? "wav" : "mp3";
		const settingsInstance = ctx.settings ?? settings;

		const synthesizeLocal = async (model: Model): Promise<TtsResult> => {
			const voice = readLocalVoice(settingsInstance);
			const speed = cfgTtsLocalSpeed.get(settingsInstance);
			const audio = await ttsClient.synthesize(model.id, params.text, { voice, speed, signal });
			if (!audio) {
				return textResult(
					`Local TTS synthesis failed (model=${model.id}). The on-device worker may be unavailable or the model download was interrupted.`,
				);
			}
			const wavPath = resolveCodecPath(outputPath, "wav");
			const wav = encodeWav(audio.pcm, audio.sampleRate);
			await writeAudio(wavPath, wav);
			const note =
				wavPath !== outputPath
					? ` No local MP3 encoder is bundled, so WAV (PCM16) was written instead of the requested container.`
					: "";
			return textResult(
				`Saved ${wav.length} bytes to ${formatPathRelativeToCwd(wavPath, cwd)} (voice=${model.id}/${voice}, codec=wav, backend=local, ${audio.sampleRate} Hz).${note}`,
				{ bytes: wav.length, voiceId: `${model.id}/${voice}`, codec: "wav", backend: "local-inference" },
			);
		};

		const synthesizeCloud = async (model: Model, modelCodec: TtsCodec, api: SpeechApi): Promise<TtsResult> => {
			const cloudPath = modelCodec === codec ? outputPath : resolveCodecPath(outputPath, modelCodec);
			const xai = model.api === "xai-tts";
			const result = await synthesizeSpeech(
				model,
				{
					text: params.text,
					format: modelCodec,
					...(params.voice_id !== undefined ? { voice: params.voice_id } : {}),
					...(params.language !== undefined ? { language: params.language } : {}),
					...(xai && params.sample_rate !== undefined ? { sampleRate: params.sample_rate } : {}),
					...(xai && params.bit_rate !== undefined ? { bitRate: params.bit_rate } : {}),
				},
				{ apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()), fetch: ctx.fetch, signal },
			);
			await writeAudio(cloudPath, result.audio);
			const voiceId = params.voice_id ?? model.voice ?? (xai ? DEFAULT_XAI_VOICE_ID : "default");
			const upper = modelCodec.toUpperCase();
			const note =
				modelCodec !== codec
					? ` This model only returns ${upper}, so ${upper} was written instead of the requested container.`
					: "";
			return textResult(
				`Saved ${result.audio.length} bytes to ${formatPathRelativeToCwd(cloudPath, cwd)} (model=${model.provider}/${model.id}, voice=${voiceId}, codec=${modelCodec}).${note}`,
				{
					bytes: result.audio.length,
					voiceId,
					codec: modelCodec,
					backend: api,
				},
			);
		};

		const candidates = resolveSpeechCandidates(settingsInstance, ctx.modelRegistry, codec === "mp3");
		if (candidates.length === 0) return textResult("No available speech model matches the speech role.");

		const failures: string[] = [];
		for (const { model } of candidates) {
			const label = `${model.provider}/${model.id}`;
			if (cfgOffline.get(settingsInstance) && model.provider !== ctx.model?.provider) {
				failures.push(`${label}: not the active session provider in offline mode`);
				continue;
			}
			try {
				if (model.api === "local-inference") return await synthesizeLocal(model);
				if (!isSpeechApi(model.api)) {
					throw new Error(`Unsupported speech model API: ${model.api}`);
				}
				const modelCodec = resolveCloudCodec(model, codec);
				if (!modelCodec) {
					failures.push(`${label}: returns neither MP3 nor WAV`);
					continue;
				}
				return await synthesizeCloud(model, modelCodec, model.api);
			} catch (error) {
				if (signal?.aborted || !(error instanceof MissingApiKeyError || error instanceof ProviderHttpError)) {
					throw error;
				}
				failures.push(`${label}: ${error.message}`);
			}
		}
		return textResult(`Speech synthesis failed for every candidate: ${failures.join("; ")}`);
	},
};

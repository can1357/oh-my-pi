/** The speech side of `generate_media`: which speech models can serve a request, and running it through them. */
// Ported from NousResearch/hermes-agent (MIT) — tools/tts_tool.py L167-171, L896-959.
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { MediaJobUnsettledError, MissingApiKeyError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import {
	DEFAULT_XAI_VOICE_ID,
	isSpeechApi,
	type SpeechApi,
	type SpeechFormat,
	speechModelSupportsFormat,
	synthesizeSpeech,
} from "@oh-my-pi/pi-ai/speech";
import { formatBytes } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleChain, type RoleChainCandidate } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { settings, type Settings } from "../config/settings";
import type { CustomToolContext } from "../extensibility/custom-tools/types";
import { cfgTtsLocalSpeed, cfgTtsLocalVoice } from "../tts/settings";
import { ttsClient } from "../tts/tts-client";
import { encodeWav } from "../tts/wav";
import { mediaDestination, type SavedMedia } from "./media-files";
import { withJobFollowUp } from "./media-job";
import { formatPathRelativeToCwd } from "./path-utils";
import { ToolError } from "./tool-errors";

/**
 * Built-in voices per xAI Tier-1 docs (2026-05-16). xAI also accepts custom voice ids, so no schema
 * restricts to these; they are named in the tool's description and matched by the shell's `say`.
 */
export const XAI_BUILTIN_VOICES = ["ara", "eve", "leo", "rex", "sal"] as const;

/** One request may fall through every model in the chain, so the cap is their shared floor, not xAI's own 60,000. */
export const MAX_SPEECH_CHARS = 15_000;

/** What synthesizes speech: the on-device model, or a cloud wire. */
export type SpeechBackend = "local-inference" | SpeechApi;

/** Arguments of a speech request. */
export interface SpeechParams {
	text: string;
	voice?: string;
	language?: string;
	sample_rate?: number;
	bit_rate?: number;
	output_path?: string;
}

/** Outcome of a speech request: the model that spoke and the one file it made. */
export interface SpeechResult {
	text: string;
	model: string;
	file: SavedMedia;
}

/** Containers a request is written in. */
type SpeechCodec = "mp3" | "wav";

/** A model may answer in a container it was not asked for. */
const CODEC_TYPES: Record<SpeechFormat, string> = {
	mp3: "audio/mpeg",
	wav: "audio/wav",
	pcm: "audio/pcm",
	opus: "audio/ogg",
	aac: "audio/aac",
	flac: "audio/flac",
};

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
 * Container to request from a cloud speech model: the wanted one when the model returns it, else the
 * other (a WAV-only Gemini TTS asked for MP3 returns WAV), else `undefined` when it returns neither.
 */
function cloudCodec(model: Model, wanted: SpeechCodec): SpeechCodec | undefined {
	if (speechModelSupportsFormat(model, wanted)) return wanted;
	const other: SpeechCodec = wanted === "mp3" ? "wav" : "mp3";
	return speechModelSupportsFormat(model, other) ? other : undefined;
}

/** Why a session on `sessionModel` cannot ask `model` for speech; `undefined` when it can. */
function speechRefusal(model: Model, settingsInstance: Settings, sessionModel: Model | undefined): string | undefined {
	if (cfgOffline.get(settingsInstance) && model.provider !== sessionModel?.provider) {
		return "not the active session provider in offline mode";
	}
	if (model.api !== "local-inference" && !cloudCodec(model, "mp3")) return "returns neither MP3 nor WAV";
	return undefined;
}

/** What a speech request can run on now, in name order; empty when no model of the speech role can serve one. */
export function speechAvailability(
	settingsInstance: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): readonly SpeechBackend[] {
	const backends = new Set<SpeechBackend>();
	for (const { model } of resolveSpeechCandidates(settingsInstance, registry, false)) {
		if (speechRefusal(model, settingsInstance, sessionModel)) continue;
		if (model.api === "local-inference") backends.add("local-inference");
		else if (isSpeechApi(model.api)) backends.add(model.api);
	}
	return [...backends].sort();
}

/**
 * Speak `params.text` into a file through the speech role chain, moving on to the next model when one
 * has no key or answers an HTTP error. `call` names the temporary directory used without an
 * `output_path`.
 *
 * Throws a {@link ToolError} when no model could speak, and rethrows a failure that must not start
 * another model: an abort, a broken local synthesis, or a job that may still finish and be billed.
 */
export async function generateSpeechMedia(
	params: SpeechParams,
	call: string,
	ctx: CustomToolContext,
	signal: AbortSignal | undefined,
): Promise<SpeechResult> {
	if (params.text.length > MAX_SPEECH_CHARS) {
		throw new ToolError(
			`text is ${params.text.length} characters; the limit is ${MAX_SPEECH_CHARS}. Split it into several calls.`,
		);
	}
	const cwd = ctx.sessionManager.getCwd();
	const settingsInstance = ctx.settings ?? settings;
	const extension = path.extname(params.output_path ?? "").toLowerCase();
	// Without a file name no container was asked for: the chain keeps its order, on-device first.
	const wanted: SpeechCodec | undefined = extension === "" ? undefined : extension === ".wav" ? "wav" : "mp3";

	const save = async (model: Model, voice: string, codec: SpeechFormat, audio: Uint8Array): Promise<SpeechResult> => {
		const destination = await mediaDestination(params.output_path, cwd, call);
		const file = await destination("speech", 0, `.${codec}`);
		assertNotHeldOpen(file);
		await Bun.write(file, audio);
		const name = `${model.provider}/${model.id}`;
		const contentType = CODEC_TYPES[codec];
		const lines = [
			`Model: ${name} (voice ${voice})`,
			`Saved ${formatPathRelativeToCwd(file, cwd)} (${contentType}, ${formatBytes(audio.length)})`,
		];
		if (wanted && codec !== wanted) lines.push(`This model only returns ${codec.toUpperCase()}.`);
		return { text: lines.join("\n"), model: name, file: { path: file, size: audio.length, contentType } };
	};

	const speakLocal = async (model: Model): Promise<SpeechResult> => {
		const voice = cfgTtsLocalVoice.get(settingsInstance);
		const speed = cfgTtsLocalSpeed.get(settingsInstance);
		const audio = await ttsClient.synthesize(model.id, params.text, { voice, speed, signal });
		if (!audio) {
			throw new ToolError(
				`On-device speech failed (${model.id}). Its worker may be unavailable or the model download was interrupted.`,
			);
		}
		return save(model, voice, "wav", encodeWav(audio.pcm, audio.sampleRate));
	};

	const speakCloud = async (model: Model): Promise<SpeechResult> => {
		const sessionId = ctx.sessionManager.getSessionId();
		const xai = model.api === "xai-tts";
		const result = await synthesizeSpeech(
			model,
			{
				text: params.text,
				format: cloudCodec(model, wanted ?? "mp3") ?? "mp3",
				...(params.voice !== undefined && { voice: params.voice }),
				...(params.language !== undefined && { language: params.language }),
				...(xai && params.sample_rate !== undefined && { sampleRate: params.sample_rate }),
				...(xai && params.bit_rate !== undefined && { bitRate: params.bit_rate }),
			},
			{ apiKey: ctx.modelRegistry.resolver(model, sessionId), fetch: ctx.fetch, signal, sessionId },
		);
		const voice = params.voice ?? model.voice ?? (xai ? DEFAULT_XAI_VOICE_ID : "default");
		return save(model, voice, result.format, result.audio);
	};

	const failures: string[] = [];
	for (const { model } of resolveSpeechCandidates(settingsInstance, ctx.modelRegistry, wanted === "mp3")) {
		const label = `${model.provider}/${model.id}`;
		const refusal = speechRefusal(model, settingsInstance, ctx.model);
		if (refusal) {
			failures.push(`${label}: ${refusal}`);
			continue;
		}
		try {
			return await (model.api === "local-inference" ? speakLocal(model) : speakCloud(model));
		} catch (error) {
			// An unsettled job is billed: another model would pay for the speech twice.
			if (error instanceof MediaJobUnsettledError) throw withJobFollowUp(error);
			if (signal?.aborted || !(error instanceof MissingApiKeyError || error instanceof ProviderHttpError)) {
				throw error;
			}
			failures.push(`${label}: ${error.message}`);
		}
	}
	throw new ToolError(
		failures.length > 0
			? `No speech model could speak: ${failures.join("; ")}`
			: "No available model matches the speech role.",
	);
}

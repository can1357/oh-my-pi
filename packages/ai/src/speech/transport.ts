import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { mediaRequestError, mediaRequestHeaders } from "../utils/media-request";
import { SPEECH_FORMAT_MIME_TYPES, type SpeechFormat, type SpeechOptions, type SpeechResult } from "./types";

const SPEECH_TIMEOUT_MS = 60_000;

/**
 * Stencil Cloud holds a request up to 120 s for its queued job, then names the job still running. Giving
 * up earlier would lose a job that is billed anyway.
 */
const STENCIL_SPEECH_TIMEOUT_MS = 150_000;

/** Status of a 2xx JSON body that reports no 4xx/5xx status of its own: a bad gateway. */
const UNREPORTED_ERROR_BODY_STATUS = 502;

export class SpeechApiError extends AIError.ProviderHttpError {
	override readonly name = "SpeechApiError";
}

/**
 * Error for a 2xx response that carries JSON instead of audio: some gateways
 * report failures that way. The status is the 4xx/5xx `status`/`code` the body
 * reports (in `error` or at the top level), else {@link UNREPORTED_ERROR_BODY_STATUS}.
 */
export function jsonBodyError(label: string, text: string, headers: Headers): SpeechApiError {
	let body: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null) body = parsed as Record<string, unknown>;
	} catch {}
	const error = typeof body.error === "object" && body.error !== null ? (body.error as Record<string, unknown>) : {};
	const status = [error.status, error.code, body.status, body.code]
		.map(Number)
		.find(value => Number.isInteger(value) && value >= 400 && value < 600);
	const detail =
		typeof body.error === "string" ? body.error : typeof error.message === "string" ? error.message : text;
	return new SpeechApiError(
		`${label} speech API returned an error body: ${detail.slice(0, 300)}`,
		status ?? UNREPORTED_ERROR_BODY_STATUS,
		{ headers },
	);
}

/** Container named by the leading bytes of encoded audio, or `undefined` when they name none. */
function sniffSpeechFormat(audio: Uint8Array): SpeechFormat | undefined {
	if (audio.length < 12) return undefined;
	const magic = String.fromCharCode(audio[0]!, audio[1]!, audio[2]!, audio[3]!);
	if (magic === "RIFF") return "wav";
	if (magic === "fLaC") return "flac";
	if (magic === "OggS") return "opus";
	if (magic.startsWith("ID3")) return "mp3";
	// MPEG audio frame sync; the two layer bits are zero only for ADTS AAC.
	if (audio[0] === 0xff && (audio[1]! & 0xe0) === 0xe0) return (audio[1]! & 0x06) === 0 ? "aac" : "mp3";
	return undefined;
}

export async function postSpeechRequest(
	model: Model<Api>,
	path: string,
	payload: Record<string, unknown>,
	format: SpeechFormat,
	options: SpeechOptions,
	/** Audio and reported usage from a 2xx body, for a wire that answers JSON instead of raw audio. */
	decodeJsonBody?: (text: string, headers: Headers) => { audio: Uint8Array; usage: Usage },
): Promise<SpeechResult> {
	const timeoutSignal = AbortSignal.timeout(
		model.provider === STENCIL_PROVIDER ? STENCIL_SPEECH_TIMEOUT_MS : SPEECH_TIMEOUT_MS,
	);
	const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
	const fetchImpl = options.fetch ?? fetch;
	const label = `${model.provider}/${model.id}`;
	const decoded = await withAuth(
		options.apiKey,
		async key => {
			const response = await fetchImpl(`${model.baseUrl.replace(/\/+$/, "")}${path}`, {
				method: "POST",
				headers: {
					...(await mediaRequestHeaders(model, options.sessionId, signal)),
					Authorization: `Bearer ${key}`,
					"Content-Type": "application/json",
					"User-Agent": USER_AGENT,
				},
				body: JSON.stringify(payload),
				signal,
			});
			if (!response.ok) {
				const detail = await response.text();
				throw mediaRequestError(
					model,
					new SpeechApiError(
						`${label} speech API failed (${response.status}): ${detail.slice(0, 300)}`,
						response.status,
						{ headers: response.headers },
					),
					detail,
				);
			}
			if (decodeJsonBody) return decodeJsonBody(await response.text(), response.headers);
			if (response.headers.get("content-type")?.includes("json")) {
				throw jsonBodyError(label, await response.text(), response.headers);
			}
			return { audio: new Uint8Array(await response.arrayBuffer()), usage: undefined };
		},
		{ signal },
	);
	// Raw-audio endpoints report no usage: OpenRouter exposes a generation id, but
	// neither it nor the OpenAI/xAI wires report token or billable-unit usage.
	const usage: Usage = decoded.usage ?? {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	// Raw PCM has no header, so its samples could pass for a frame sync.
	const served = format === "pcm" ? format : (sniffSpeechFormat(decoded.audio) ?? format);
	return { audio: decoded.audio, format: served, mimeType: SPEECH_FORMAT_MIME_TYPES[served], usage };
}

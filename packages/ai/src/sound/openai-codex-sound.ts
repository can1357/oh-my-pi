import { type } from "@oh-my-pi/omptype";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { applyCodexRequestHeaders, getCodexAccountId } from "@oh-my-pi/pi-catalog/wire/codex";
import { ptree, readSseJsonOrText, USER_AGENT } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { normalizeCodexBaseUrl } from "../usage/openai-codex-base-url";
import { readOpenAIErrorEnvelope } from "../utils/openai-http";
import type {
	SoundClient,
	SoundClip,
	SoundLine,
	SoundOptions,
	SoundRequest,
	SoundSampling,
	SoundSection,
	SoundVoice,
} from "./types";

const HISTORY_LIMIT = 20;
const SAVED_VOICES_PAGE_LIMIT = 10;
const DOWNLOAD_TIMEOUT_MS = 60 * 1000;
const TASK_ID_LINE = /^Task ID:[ \t]+(\S+)[ \t]*$/m;
const TASK_ID_TOKEN = /\b(?:ag|audiogen)_[a-f0-9]{32}\b/;

/** Non-2xx response from the ChatGPT backend. */
export class SoundApiError extends AIError.ProviderHttpError {
	override readonly name = "SoundApiError";
}

/** The service understood a request and refused or failed it. The message is its own explanation. */
export class SoundRequestError extends Error {
	override readonly name = "SoundRequestError";
}

const contentSchema = type({
	type: "string",
	"text?": "string | null",
	"name?": "string | null",
	"uri?": "string | null",
	"mimeType?": "string | null",
	"data?": "string | null",
	"_meta?": type({ "openai/downloadUrl?": "string | null" }).or("null"),
});
type SoundContent = typeof contentSchema.infer;

const replySchema = type({
	"result?": type({
		content: contentSchema.array(),
		"isError?": "boolean | null",
		"structuredContent?": "unknown",
	}).or("null"),
	"error?": type({ message: "string" }).or("null"),
});

const voiceSchema = type({ voice_id: "string", description: "string" });

const voicesSchema = type({ voices: voiceSchema.array(), "next_after?": "string | null" });

const createdVoiceSchema = type({ voice_id: "string" });

const historySchema = type({
	generations: type({ task_id: "string", created_at: "string", prompt_preview: "string" }).array(),
	"next_cursor?": "string | null",
});

interface SoundResult {
	content: SoundContent[];
	structured: unknown;
}

function malformed(model: Model<Api>, detail: string): AIError.ProviderResponseError {
	return new AIError.ProviderResponseError(`${model.provider}/${model.id} sound response is malformed: ${detail}`, {
		provider: model.provider,
		kind: "envelope",
	});
}

function textOf(content: SoundContent[]): string {
	return content
		.flatMap(item => (item.type === "text" && item.text ? [item.text.trim()] : []))
		.join("\n")
		.replace(/^McpServerError: /, "");
}

/** The service answers with one JSON message or with an event stream holding the JSON-RPC reply. */
async function readReply(response: Response, signal: AbortSignal | undefined): Promise<unknown> {
	const contentType = response.headers.get("content-type")?.toLowerCase();
	if (!response.body || !contentType?.includes("text/event-stream")) return response.json();
	let reply: unknown;
	let last: unknown;
	for await (const message of readSseJsonOrText<unknown>(response.body, signal)) {
		if (typeof message !== "object" || message === null) continue;
		last = message;
		const record = message as Record<string, unknown>;
		if (record.id === 1 || "result" in record || "error" in record) reply = message;
	}
	return reply ?? last;
}

async function callTool(
	model: Model<Api>,
	name: string,
	args: Record<string, unknown>,
	options: SoundOptions,
): Promise<SoundResult> {
	const { signal } = options;
	const fetchImpl = options.fetch ?? fetch;
	const label = `${model.provider}/${model.id}`;
	const reply = await withAuth(
		options.apiKey,
		async key => {
			const accountId = getCodexAccountId(key);
			if (!accountId) {
				throw new AIError.ConfigurationError(`${label} needs a ChatGPT login; an API key cannot use it.`);
			}
			const headers: Record<string, string> = {
				Authorization: `Bearer ${key}`,
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				"User-Agent": USER_AGENT,
			};
			applyCodexRequestHeaders(headers, { accessToken: key, accountId });
			const response = await fetchImpl(`${normalizeCodexBaseUrl(model.baseUrl)}/ps/mcp`, {
				method: "POST",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
				signal,
			});
			if (!response.ok) {
				const { detail, code } = await readOpenAIErrorEnvelope(response);
				const summary =
					(detail
						? AIError.summarizeHtmlErrorBody(detail, response.status, response.headers.get("content-type"))
						: undefined) ?? detail;
				throw new SoundApiError(
					`${label} sound API failed (${response.status}): ${summary || response.statusText}`,
					response.status,
					{ headers: response.headers, code },
				);
			}
			return readReply(response, signal);
		},
		// Only a rejected login rotates accounts. Rotation on a 403 or a usage limit would
		// block the account for chat too, and Sound's limits are separate from chat's.
		{ signal, isAuthError: error => error instanceof SoundApiError && error.status === 401 },
	);
	const parsed = replySchema(reply);
	if (parsed instanceof type.errors) throw malformed(model, parsed.summary);
	if (parsed.error) throw new SoundRequestError(parsed.error.message);
	if (!parsed.result) throw malformed(model, "no result");
	const { content, isError, structuredContent } = parsed.result;
	if (isError) throw new SoundRequestError(textOf(content) || "The sound service failed without a reason.");
	return { content, structured: structuredContent };
}

function findFile(content: SoundContent[], extension: string): SoundContent | undefined {
	return content.find(item => item.type === "resource_link" && item.name?.endsWith(extension));
}

function extractTaskId(text: string, structured: unknown): string | undefined {
	const line = TASK_ID_LINE.exec(text)?.[1];
	if (line) return line;
	if (typeof structured === "object" && structured !== null) {
		const value = (structured as Record<string, unknown>).task_id;
		if (typeof value === "string" && value.length > 0) return value;
	}
	return TASK_ID_TOKEN.exec(text)?.[0];
}

async function readClip({ content, structured }: SoundResult, options: SoundOptions): Promise<SoundClip> {
	const text = textOf(content);
	const taskId = extractTaskId(text, structured);
	const note = text.replace(TASK_ID_LINE, "").trim();
	const clip: SoundClip = { ...(taskId && { taskId }), ...(note && { note }) };
	const url = findFile(content, ".wav")?._meta?.["openai/downloadUrl"];
	if (!url) return clip;
	// Signed and valid for minutes only: it takes no credential, and gets its own
	// timeout so a slow generation never leaves zero time to fetch the finished clip.
	const downloadSignal = ptree.combineSignals(options.signal, DOWNLOAD_TIMEOUT_MS);
	const recovery = taskId ? ` Task ID: ${taskId} (fetch it with result; do not generate again).` : "";
	let response: Response;
	try {
		response = await (options.fetch ?? fetch)(url, { signal: downloadSignal });
	} catch (error) {
		if (options.signal?.aborted) throw error;
		const detail = error instanceof Error ? error.message : String(error);
		throw new SoundRequestError(`The clip was made but its download failed (${detail}).${recovery}`, {
			cause: error,
		});
	}
	if (!response.ok) {
		throw new SoundRequestError(`The clip was made but its download failed (${response.status}).${recovery}`);
	}
	try {
		return { ...clip, audio: new Uint8Array(await response.arrayBuffer()) };
	} catch (error) {
		if (options.signal?.aborted) throw error;
		const detail = error instanceof Error ? error.message : String(error);
		throw new SoundRequestError(`The clip was made but reading its download failed (${detail}).${recovery}`, {
			cause: error,
		});
	}
}

/** A row without times applies to the whole clip, which the service wants spelled out. */
function encodeTiming({ start, end }: SoundLine | SoundSection): Record<string, unknown> {
	return start === undefined && end === undefined ? { throughout: true } : { start, end };
}

function encodeSampling({ steps, guidance, noise, transcript }: SoundSampling): Record<string, unknown> {
	return {
		n_steps: steps,
		audio_guidance: Array.isArray(guidance)
			? guidance.map(phase => ({ end_step: phase.until, scale: phase.scale }))
			: guidance,
		s_churn: noise,
		cfg_keep_transcript_schedule: transcript?.map(phase => ({ end_step: phase.until, keep: phase.keep })),
	};
}

function encodeRequest(request: SoundRequest): Record<string, unknown> {
	const { description, genres, instruments, keywords, language } = request;
	return {
		caption: { description, genres, instruments, keywords, language },
		seconds: request.seconds,
		sections: request.sections?.map(section => ({
			description: section.description,
			label: section.label,
			...encodeTiming(section),
		})),
		transcript: request.transcript?.map(line => ({ text: line.text, ...encodeTiming(line) })),
		transcript_mode: request.transcriptMode,
		seed: request.seed,
		sampling: request.sampling && encodeSampling(request.sampling),
		voice_id: request.voiceId,
		retry_task_id: request.retryTaskId,
	};
}

/** {@link SoundClient} for OpenAI Sound, the service behind sound generation in ChatGPT and Codex. */
export function createCodexSoundClient(model: Model<Api>, options: SoundOptions): SoundClient {
	const call = (name: string, args: Record<string, unknown>) => callTool(model, name, args, options);

	/** The state file the service keeps for a task, which a continuation starts from. */
	async function sourceState(taskId: string): Promise<Record<string, unknown>> {
		let content: SoundContent[];
		try {
			({ content } = await call("sound.get_audio_result", { task_id: taskId }));
		} catch (error) {
			if (error instanceof SoundRequestError) {
				throw new SoundRequestError(
					`Task ${taskId} could not be loaded (${error.message}). Clips belong to the ChatGPT login that made them.`,
					{ cause: error },
				);
			}
			throw error;
		}
		const state = findFile(content, ".dat");
		const url = state?._meta?.["openai/downloadUrl"];
		if (!state?.uri || !url) {
			throw new SoundRequestError(`Task ${taskId} cannot be continued. ${textOf(content)}`.trim());
		}
		return {
			file_id: state.uri.replace(/^sediment:\/\//, ""),
			download_url: url,
			file_name: state.name,
			mime_type: state.mimeType,
		};
	}

	async function voicePage(args: Record<string, unknown>): Promise<{ voices: SoundVoice[]; next?: string }> {
		const page = voicesSchema((await call("sound.list_voices", args)).structured);
		if (page instanceof type.errors) throw malformed(model, page.summary);
		return {
			voices: page.voices.map(voice => ({ id: voice.voice_id, description: voice.description })),
			...(page.next_after && { next: page.next_after }),
		};
	}

	async function savedVoices(): Promise<SoundVoice[]> {
		const voices: SoundVoice[] = [];
		const seen = new Set<string>();
		let after: string | undefined;
		do {
			options.signal?.throwIfAborted();
			const page = await voicePage({ limit: SAVED_VOICES_PAGE_LIMIT, after });
			for (const voice of page.voices) voices.push({ ...voice, saved: true });
			if (page.voices.length === 0 || !page.next || seen.has(page.next)) break;
			seen.add(page.next);
			after = page.next;
		} while (after);
		return voices;
	}

	return {
		async generate(request) {
			const args = encodeRequest(request);
			if (request.continueTaskId) args.source_state = await sourceState(request.continueTaskId);
			const continues = args.source_state !== undefined || request.voiceId !== undefined;
			return readClip(await call(continues ? "sound.extend_audio" : "sound.generate_audio", args), options);
		},
		async clip(taskId) {
			return readClip(await call("sound.get_audio_result", { task_id: taskId }), options);
		},
		async voices() {
			const [saved, catalog] = await Promise.all([savedVoices(), voicePage({ source: "voicecaster" })]);
			return [...saved, ...catalog.voices];
		},
		async voice(voiceId) {
			const voice = voiceSchema((await call("sound.get_voice", { voice_id: voiceId })).structured);
			if (voice instanceof type.errors) throw malformed(model, voice.summary);
			return { id: voice.voice_id, description: voice.description };
		},
		async previewVoice(voiceId) {
			let reason = "";
			try {
				const { content } = await call("sound.get_voice", { voice_id: voiceId, include_preview: true });
				const audio = content.find(item => item.type === "audio")?.data;
				if (audio) return Uint8Array.fromBase64(audio);
			} catch (error) {
				if (!(error instanceof SoundRequestError) || !/invalid arguments/i.test(error.message)) throw error;
				// For a saved voice the service only says that the arguments are invalid.
				reason = ` (${error.message})`;
			}
			throw new SoundRequestError(`Voice ${voiceId} has no preview; only catalog voices do${reason}.`);
		},
		async createVoice(description, script) {
			const { structured } = await call("sound.create_voice", { description, script_hint: script });
			const voice = createdVoiceSchema(structured);
			if (voice instanceof type.errors) throw malformed(model, voice.summary);
			return voice.voice_id;
		},
		async history(after) {
			const { structured } = await call("sound.list_generations", { limit: HISTORY_LIMIT, after });
			const page = historySchema(structured);
			if (page instanceof type.errors) throw malformed(model, page.summary);
			return {
				entries: page.generations.map(entry => ({
					taskId: entry.task_id,
					createdAt: entry.created_at,
					prompt: entry.prompt_preview,
				})),
				...(page.next_cursor && { next: page.next_cursor }),
			};
		},
	};
}

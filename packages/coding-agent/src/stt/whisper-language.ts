/**
 * Source-language selection for multilingual Whisper checkpoints.
 *
 * transformers.js does not implement Whisper language detection: a multilingual
 * checkpoint called without `language` silently decodes as English. Detection here
 * runs inside the transcription itself, the way Whisper was trained to do it: decoding
 * starts from `<|startoftranscript|>` alone, the first generated token is restricted to
 * the language tokens (so greedy search takes the most likely language), and the
 * prompt is then completed with `<|transcribe|><|notimestamps|>`. One feature
 * extraction and one encoder pass serve both detection and transcription, and the
 * decoder's KV cache carries from the language step into the text.
 */

/** Fields of a Whisper `generation_config.json` that define the decoder prompt. */
export interface WhisperGenerationConfig {
	decoder_start_token_id?: number | null;
	/** Language special token (`<|de|>`) → token id; present on multilingual checkpoints. */
	lang_to_id?: Record<string, number> | null;
	task_to_id?: Record<string, number> | null;
	no_timestamps_token_id?: number | null;
	/** `<|endoftext|>`; Whisper's special tokens all sit at or above it, text tokens below. */
	eos_token_id?: number | null;
	/** Tokens the first transcribed token may not be (blank, end of text). */
	begin_suppress_tokens?: number[] | null;
}

/** Generation config as the runtime's decoder-prompt builder reads it for one transcription. */
export type WhisperPromptConfig = WhisperGenerationConfig & {
	is_multilingual: true;
	language: string;
	task: "transcribe";
	return_timestamps: false;
};

/** The parts of a transformers.js `WhisperForConditionalGeneration` language selection reads. */
export interface WhisperLanguageIdModel {
	generation_config: WhisperGenerationConfig | null;
	/**
	 * The runtime's decoder-prompt builder, the function a transcription with a
	 * `language` runs: it throws for a language the runtime cannot map to a code
	 * (transformers.js has no `yue` although large-v3 checkpoints declare `<|yue|>`).
	 * A runtime internal, so a different transformers.js version may lack it.
	 */
	_retrieve_init_tokens?: (config: WhisperPromptConfig) => number[];
}

/** Next-token scores as transformers.js hands them to logits processors: `[batch, vocab]` float32. */
export interface WhisperLogits {
	dims: number[];
	data: Float32Array;
}

/**
 * A transformers.js logits processor: called once per generation step with every
 * sequence so far (prompt included) and the step's scores, which it edits in place.
 */
export type WhisperLogitsProcessor = (inputIds: bigint[][], logits: WhisperLogits) => WhisperLogits;

/** Pipeline options that fix or detect the source language of one transcription. */
export type WhisperPromptOptions =
	| { task: "transcribe"; language: string }
	| { decoder_input_ids: number[]; logits_processor: WhisperLogitsProcessor[] };

/** Source-language options for one transcription; `language()` is read once it finishes. */
export interface WhisperPrompt {
	options: WhisperPromptOptions;
	/** The configured language, or the detected one (`undefined` before decoding). */
	language(): string | undefined;
}

/**
 * Languages of `config.lang_to_id` the runtime can transcribe with, as code → token id.
 * Each is probed through the runtime's own prompt builder, so a detected language can
 * later be passed back as a configured one without the runtime rejecting it.
 */
function transcribableLanguages(
	config: WhisperGenerationConfig | null,
	buildPrompt: (config: WhisperPromptConfig) => number[],
): Map<string, number> {
	const languages = new Map<string, number>();
	for (const [token, id] of Object.entries(config?.lang_to_id ?? {})) {
		const code = token.slice(2, -2);
		try {
			buildPrompt({
				...config,
				is_multilingual: true,
				language: code,
				task: "transcribe",
				return_timestamps: false,
			});
			languages.set(code, id);
		} catch (error) {
			// The runtime rejects a language it has no code for with `Language "yue" is not
			// supported. …` (a plain Error; the message is the only distinguishing mark).
			// Anything else is a real failure and must not masquerade as "no languages".
			if (!(error instanceof Error && error.message.startsWith(`Language "${code}" is not supported`))) throw error;
		}
	}
	return languages;
}

/** Token ids of the decoder prompt `<|startoftranscript|><|xx|><|transcribe|><|notimestamps|>`. */
interface PromptTokens {
	start: number;
	/** Detectable languages, code → token id. */
	languages: Map<string, number>;
	/** Inverse of `languages`. */
	codes: Map<number, string>;
	transcribe: number;
	noTimestamps: number;
	/** Token ids from here up are special (end of text, language, task, timestamps). */
	firstSpecial: number;
	beginSuppress: readonly number[];
}

/** Restrict every row of `logits` to `allowed` token ids (the rest become `-Infinity`). */
function restrict(logits: WhisperLogits, allowed: Iterable<number>): void {
	const vocab = logits.dims.at(-1)!;
	for (let offset = 0; offset < logits.data.length; offset += vocab) {
		const row = logits.data.subarray(offset, offset + vocab);
		const kept = Array.from(allowed, id => [id, row[id]!] as const);
		row.fill(Number.NEGATIVE_INFINITY);
		for (const [id, score] of kept) row[id] = score;
	}
}

/** Make `id` the only choice in every row (its score is set finite: the config may suppress it). */
function force(logits: WhisperLogits, id: number): void {
	const vocab = logits.dims.at(-1)!;
	for (let offset = 0; offset < logits.data.length; offset += vocab) {
		logits.data.fill(Number.NEGATIVE_INFINITY, offset, offset + vocab);
		logits.data[offset + id] = 0;
	}
}

/**
 * Drives one detecting transcription. The sequence length (prompt included) is the
 * step this processor governs:
 * - 1 → the language: only detectable language tokens stay, so greedy search picks
 *   the most likely one — unless an earlier window locked the language (below).
 * - 2 → `<|transcribe|>` and 3 → `<|notimestamps|>`, forced. With an explicit language
 *   these are prompt tokens transformers.js feeds rather than generates; here they are
 *   generated, so forcing overrides the checkpoint's `suppress_tokens`, which list the
 *   task tokens.
 * - 4 → the first text token: the checkpoint's `begin_suppress_tokens` (blank, end of
 *   text), which transformers.js applies at the prompt length — 4 with an explicit
 *   language, but 1 here, where they hit only non-language tokens already excluded.
 * transformers.js runs this after its own processors (it appends `logits_processor`),
 * so `suppress_tokens` keeps applying to text tokens unchanged; it installs no
 * processor for `forced_decoder_ids`, and none for timestamps with
 * `return_timestamps: false`. Steps past 4 are only observed, so text decoding matches
 * the explicit-language path. Only numerics can differ: the prompt is fed one token per
 * step instead of as one block, which changes nothing for float or weight-only (q4)
 * checkpoints but shifts dynamically quantized (q8) activations slightly, the same
 * variance any decode step has.
 *
 * A long recording is decoded window by window, each a fresh generation from
 * `<|startoftranscript|>` with these options. Like a live session, which pins its
 * language on the first utterance with words, a window's detection is locked for the
 * rest of the recording only once that window generates a text token; until then
 * (silence, noise) every window detects afresh.
 *
 * transformers.js reuses the `logits_processor` array for every window and Whisper's
 * `generate` pushes one `SuppressTokensAtBeginLogitsProcessor(begin_suppress_tokens, 1)`
 * into it per call: the array grows by one processor per window (a 30 s window every
 * 20 s of audio), each acting only at step 1, where the language restriction has
 * already excluded its tokens. The array lives for one transcription.
 */
class LanguageDetectingPrompt implements WhisperPrompt {
	readonly options: WhisperPromptOptions;
	readonly #tokens: PromptTokens;
	/** Language of the latest window. */
	#detected: string | undefined;
	/** Language of the first window that produced text; fixed for the rest of the recording. */
	#locked: string | undefined;

	constructor(tokens: PromptTokens) {
		this.#tokens = tokens;
		this.options = { decoder_input_ids: [tokens.start], logits_processor: [this.#process] };
	}

	/**
	 * The locked language; without any text, the latest window's detection (the
	 * transcript is empty then, and a live session pins nothing from it anyway).
	 */
	language(): string | undefined {
		return this.#locked ?? this.#detected;
	}

	#process = (inputIds: bigint[][], logits: WhisperLogits): WhisperLogits => {
		const tokens = this.#tokens;
		const sequence = inputIds[0]!;
		switch (sequence.length) {
			case 1:
				if (this.#locked === undefined) restrict(logits, tokens.languages.values());
				else force(logits, tokens.languages.get(this.#locked)!);
				break;
			case 2:
				this.#detected = tokens.codes.get(Number(sequence[1]));
				force(logits, tokens.transcribe);
				break;
			case 3:
				force(logits, tokens.noTimestamps);
				break;
			case 4: {
				const vocab = logits.dims.at(-1)!;
				for (let offset = 0; offset < logits.data.length; offset += vocab) {
					for (const id of tokens.beginSuppress) logits.data[offset + id] = Number.NEGATIVE_INFINITY;
				}
				break;
			}
			default:
				// Called again only because generation continued past the last token.
				if (this.#locked === undefined && Number(sequence.at(-1)) < tokens.firstSpecial) {
					this.#locked = this.#detected;
				}
		}
		return logits;
	};
}

/**
 * Selects the source language for transcriptions with a multilingual Whisper
 * checkpoint. Inspects the checkpoint on first detection, so a model used with a
 * configured language never depends on its language tokens.
 */
export class WhisperLanguageDetector {
	readonly #model: WhisperLanguageIdModel;
	#tokens: PromptTokens | undefined;

	constructor(model: WhisperLanguageIdModel) {
		this.#model = model;
	}

	/** A prompt that transcribes in the language the audio is detected to be in. */
	detect(): WhisperPrompt {
		this.#tokens ??= this.#prepare();
		return new LanguageDetectingPrompt(this.#tokens);
	}

	#prepare(): PromptTokens {
		const buildPrompt = this.#model._retrieve_init_tokens?.bind(this.#model);
		if (!buildPrompt) {
			throw new Error(
				"stt: the installed transformers.js lacks the Whisper prompt builder language detection relies on; set stt.language",
			);
		}
		const config = this.#model.generation_config;
		const start = config?.decoder_start_token_id;
		const transcribe = config?.task_to_id?.transcribe;
		const noTimestamps = config?.no_timestamps_token_id;
		const firstSpecial = config?.eos_token_id;
		const languages = transcribableLanguages(config, buildPrompt);
		if (start == null || transcribe == null || noTimestamps == null || firstSpecial == null || languages.size === 0) {
			throw new Error("stt: this Whisper checkpoint cannot detect languages; set stt.language");
		}
		return {
			start,
			languages,
			codes: new Map(Array.from(languages, ([code, id]) => [id, code])),
			transcribe,
			noTimestamps,
			firstSpecial,
			beginSuppress: config?.begin_suppress_tokens ?? [],
		};
	}
}

/**
 * Source-language options for one transcription. English-only checkpoints (no
 * detector) get none — they reject `task`/`language`. Multilingual checkpoints use
 * the configured `language`, or detect it while transcribing when it is empty.
 */
export function resolveWhisperPrompt(
	detector: WhisperLanguageDetector | undefined,
	language: string | undefined,
): WhisperPrompt | undefined {
	if (!detector) return undefined;
	if (!language) return detector.detect();
	return { options: { task: "transcribe", language }, language: () => language };
}

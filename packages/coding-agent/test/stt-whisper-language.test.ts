import { describe, expect, it } from "bun:test";
import {
	resolveWhisperPrompt,
	type WhisperGenerationConfig,
	WhisperLanguageDetector,
	type WhisperLanguageIdModel,
	type WhisperLogitsProcessor,
	type WhisperPromptConfig,
} from "../src/stt/whisper-language";

// As in Whisper's vocabulary: text tokens, then `<|endoftext|>`, then the special tokens.
const TEXT = 1;
const BLANK = 2;
const EOS = 3;
const EN = 4;
const DE = 5;
const FR = 6;
const YUE = 7;
const TRANSCRIBE = 8;
const NO_TIMESTAMPS = 9;
const VOCAB = 10;
const SOT = 50258;
// large-v3(-turbo) checkpoints also declare Cantonese, which transformers.js cannot transcribe.
const LANG_TO_ID = { "<|en|>": EN, "<|de|>": DE, "<|fr|>": FR, "<|yue|>": YUE };
const RUNTIME_LANGUAGES: Record<string, true> = { en: true, de: true, fr: true };
const CONFIG: WhisperGenerationConfig = {
	decoder_start_token_id: SOT,
	lang_to_id: LANG_TO_ID,
	task_to_id: { transcribe: TRANSCRIBE },
	no_timestamps_token_id: NO_TIMESTAMPS,
	eos_token_id: EOS,
	begin_suppress_tokens: [BLANK],
};

/** Mirrors transformers.js: languages missing from its code table throw. */
function runtimePromptBuilder(prompt: WhisperPromptConfig): number[] {
	if (!RUNTIME_LANGUAGES[prompt.language]) {
		throw new Error(`Language "${prompt.language}" is not supported. Must be one of: ["en","de","fr"]`);
	}
	return [SOT, prompt.lang_to_id![`<|${prompt.language}|>`]!];
}

function whisperModel(
	config: WhisperGenerationConfig = CONFIG,
	/** `null` models a runtime without the builder. */
	buildPrompt: WhisperLanguageIdModel["_retrieve_init_tokens"] | null = runtimePromptBuilder,
): WhisperLanguageIdModel {
	return { generation_config: config, _retrieve_init_tokens: buildPrompt ?? undefined };
}

/**
 * Greedy decoding of one window as transformers.js runs it: each step's raw `scores` go
 * through the checkpoint's `suppress_tokens` (which list the task token), then the
 * caller's processors; generation ends at `<|endoftext|>` or after `steps` tokens.
 */
function generate(
	start: number[],
	processors: WhisperLogitsProcessor[],
	scores: (step: number) => number[],
	steps: number,
) {
	const ids = [start.map(BigInt)];
	for (let step = 0; step < steps; step++) {
		const data = Float32Array.from(scores(ids[0]!.length));
		data[TRANSCRIBE] = Number.NEGATIVE_INFINITY;
		for (const processor of processors) processor(ids, { dims: [1, VOCAB], data });
		const next = data.indexOf(Math.max(...data));
		ids[0]!.push(BigInt(next));
		if (next === EOS) break;
	}
	return ids[0]!.map(Number);
}

function row(scores: Record<number, number>): number[] {
	const values = Array.from({ length: VOCAB }, () => -10);
	for (const [id, score] of Object.entries(scores)) values[Number(id)] = score;
	return values;
}

/** Raw scores where Cantonese, then a text token, then German lead every step, and blank leads the first text step. */
const speech = (length: number) =>
	length === 4 ? row({ [BLANK]: 9, [TEXT]: 4 }) : row({ [YUE]: 9, [TEXT]: 8, [DE]: 5, [EN]: 1 });

describe("detecting prompt", () => {
	it("generates <|lang|><|transcribe|><|notimestamps|> with the best transcribable language, then text", () => {
		const prompt = resolveWhisperPrompt(new WhisperLanguageDetector(whisperModel()), "")!;
		if (!("decoder_input_ids" in prompt.options)) throw new Error("expected a detecting prompt");
		const { decoder_input_ids, logits_processor } = prompt.options;
		// Cantonese (untranscribable) and a text token outscore German; blank leads the first text step.
		expect(generate(decoder_input_ids, logits_processor, speech, 5)).toEqual([
			SOT,
			DE,
			TRANSCRIBE,
			NO_TIMESTAMPS,
			TEXT,
			YUE,
		]);
		expect(prompt.language()).toBe("de");
	});

	it("locks a long recording's language on the first window with text, not on a silent one", () => {
		const prompt = resolveWhisperPrompt(new WhisperLanguageDetector(whisperModel()), undefined)!;
		if (!("decoder_input_ids" in prompt.options)) throw new Error("expected a detecting prompt");
		const { decoder_input_ids, logits_processor } = prompt.options;
		const window = (language: number, text: number) => (length: number) =>
			length === 1 ? row({ [language]: 5 }) : length === 4 ? row({ [text]: 5 }) : row({ [EOS]: 5 });
		// Silence: English is detected, but the window ends without a word.
		expect(generate(decoder_input_ids, logits_processor, window(EN, EOS), 8)).toEqual([
			SOT,
			EN,
			TRANSCRIBE,
			NO_TIMESTAMPS,
			EOS,
		]);
		expect(prompt.language()).toBe("en");
		// Speech: the next window detects afresh, and its words lock French.
		expect(generate(decoder_input_ids, logits_processor, window(FR, TEXT), 8)).toEqual([
			SOT,
			FR,
			TRANSCRIBE,
			NO_TIMESTAMPS,
			TEXT,
			EOS,
		]);
		// A later window scoring English first is still transcribed as French.
		expect(generate(decoder_input_ids, logits_processor, window(EN, TEXT), 8).slice(0, 2)).toEqual([SOT, FR]);
		expect(prompt.language()).toBe("fr");
	});

	it("installs no processor when a language is configured", () => {
		const prompt = resolveWhisperPrompt(new WhisperLanguageDetector(whisperModel()), "fr")!;
		expect(prompt.options).toEqual({ task: "transcribe", language: "fr" });
		expect(prompt.language()).toBe("fr");
	});

	it("sends no task or language to English-only checkpoints", () => {
		expect(resolveWhisperPrompt(undefined, "")).toBeUndefined();
		expect(resolveWhisperPrompt(undefined, "en")).toBeUndefined();
	});
});

describe("WhisperLanguageDetector", () => {
	it("fails only detection on a checkpoint without language tokens", () => {
		const detector = new WhisperLanguageDetector(whisperModel({ ...CONFIG, lang_to_id: null }));
		expect(resolveWhisperPrompt(detector, "de")?.options).toEqual({ task: "transcribe", language: "de" });
		expect(() => detector.detect()).toThrow(/set stt.language/);
	});

	it("names a runtime without the prompt builder instead of blaming the checkpoint", () => {
		expect(() => new WhisperLanguageDetector(whisperModel(CONFIG, null)).detect()).toThrow(/transformers\.js lacks/);
	});

	it("surfaces a prompt-builder failure other than an unsupported language", () => {
		const detector = new WhisperLanguageDetector(
			whisperModel(CONFIG, () => {
				throw new TypeError("Cannot read properties of undefined (reading 'transcribe')");
			}),
		);
		expect(() => detector.detect()).toThrow(TypeError);
	});
});

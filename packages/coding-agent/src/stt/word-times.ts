import type { SttWord } from "./asr-protocol";

/** The tokens a recognizer decoded a text from. */
interface TokenTimes {
	tokens?: readonly string[];
	/** When each token was spoken, in seconds after `start_time`. */
	timestamps?: readonly number[];
	/** Where a streaming recognizer last reset, in seconds after the audio's first sample; others never reset. */
	start_time?: number;
}

/**
 * The words of `text` with the time each began, for audio that starts `from` ms
 * into its capture. A word the recognizer only finds in padding after the
 * capture is timed at `end`, in ms. Undefined when the recognizer timed no
 * tokens (Whisper) or its tokens do not make up the words of `text`.
 */
export function wordTimes(
	text: string,
	from: number,
	{ tokens, timestamps, start_time = 0 }: TokenTimes,
	end = Infinity,
): SttWord[] | undefined {
	if (!tokens || tokens.length !== timestamps?.length) return undefined;
	const words = text.match(/\S+/g) ?? [];
	const starts = tokenWordStarts(tokens, timestamps);
	if (starts.length !== words.length) return undefined;
	return words.map((word, i) => ({
		text: word,
		from: Math.round(Math.min(from + (start_time + starts[i]!) * 1000, end)),
	}));
}

/** The time of each word's first token. SentencePiece marks it with a leading `▁`, which sherpa-onnx turns into a space. */
function tokenWordStarts(tokens: readonly string[], timestamps: readonly number[]): number[] {
	const starts: number[] = [];
	let opens = true;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		const piece = token.replace(/^[▁\s]+/, "");
		if (piece.length < token.length) opens = true;
		// A marker on its own opens the word that the next token spells.
		if (piece.length === 0) continue;
		if (opens) starts.push(timestamps[i]!);
		opens = false;
	}
	return starts;
}

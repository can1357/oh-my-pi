/**
 * Window arithmetic a provider reported when it rejected a request because the
 * input plus the requested output cap cannot share the context window.
 *
 * The counts are the provider's own, so `inputTokens` is exact where any local
 * estimate is not, and `requestedOutputTokens` is the cap this request asked
 * for. Lowering that cap to `contextWindow - inputTokens` makes the same
 * request fit without dropping any history.
 */
import {
	MIN_FITTED_OUTPUT_TOKENS,
	OUTPUT_FIT_HEADWAY_TOKENS,
	outputFitHeadway,
} from "@oh-my-pi/pi-catalog/compat/output-limits";
import type { Model } from "../types";

export interface OutputReservationOverflow {
	inputTokens: number;
	requestedOutputTokens: number;
	contextWindow: number;
}

const COUNT = String.raw`(\d[\d,]*)`;

/** Meta Model API / Muse Code: "The input (N tokens) plus the requested output (M tokens) exceeds the model's context window of W tokens". */
const INPUT_PLUS_REQUESTED_OUTPUT = new RegExp(
	String.raw`\binput\s*\(\s*${COUNT}\s+tokens?\s*\)\s+plus\s+the\s+requested\s+output\s*\(\s*${COUNT}\s+tokens?\s*\)\s+exceeds\s+the\s+model['’]?s\s+context\s+window\s+of\s+${COUNT}\s+tokens?`,
	"i",
);

/** Strata server: "prompt (N tokens) + max tokens (M) exceeds the context (W)". */
const PROMPT_PLUS_MAX_TOKENS = new RegExp(
	String.raw`\bprompt\s*\(\s*${COUNT}\s+tokens\s*\)\s*\+\s*max\s+tokens\s*\(\s*${COUNT}\s*\)\s+exceeds\s+the\s+context\s*\(\s*${COUNT}\s*\)`,
	"i",
);

const RESERVATION_PATTERNS = [INPUT_PLUS_REQUESTED_OUTPUT, PROMPT_PLUS_MAX_TOKENS] as const;

function parseCount(digits: string): number {
	return Number(digits.replaceAll(",", ""));
}

/**
 * Read the provider-reported input, requested output cap and window from an
 * error that rejects input plus output together. `undefined` for any other
 * text, including a bare output-cap limit ("max tokens (N) exceeds the output
 * limit (M)") that names no input count.
 */
export function parseOutputReservationOverflow(text: string | undefined): OutputReservationOverflow | undefined {
	if (!text) return undefined;
	for (const pattern of RESERVATION_PATTERNS) {
		const match = pattern.exec(text);
		if (!match) continue;
		const inputTokens = parseCount(match[1]!);
		const requestedOutputTokens = parseCount(match[2]!);
		const contextWindow = parseCount(match[3]!);
		if (inputTokens > 0 && requestedOutputTokens > 0 && contextWindow > 0) {
			return { inputTokens, requestedOutputTokens, contextWindow };
		}
	}
	return undefined;
}

/**
 * The output cap that fits the provider's own counts: the window minus its
 * exact input, minus the fitting headway. Valid only when it leaves at least
 * {@link MIN_FITTED_OUTPUT_TOKENS} and actually lowers the requested cap;
 * `undefined` otherwise, so the rejection surfaces for compaction instead.
 */
export function fitOutputForReservationOverflow(model: Model, overflow: OutputReservationOverflow): number | undefined {
	const fitted =
		overflow.contextWindow - overflow.inputTokens - (outputFitHeadway(model) ?? OUTPUT_FIT_HEADWAY_TOKENS);
	return fitted >= MIN_FITTED_OUTPUT_TOKENS && fitted < overflow.requestedOutputTokens ? fitted : undefined;
}

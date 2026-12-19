import { describe, expect, it } from "bun:test";
import * as AIError from "../src/error";

// Captured from a muse-code/muse-ember-1.1 request (api.meta.ai/v1/responses) whose input was 57% of the window.
const META =
	"400 The input (598135 tokens) plus the requested output (524288 tokens) exceeds the model's context window of 1048576 tokens. Reduce the input or the maximum output tokens. (type=invalid_request_error param=max_output_tokens code=context_length_exceeded)";

describe("parseOutputReservationOverflow", () => {
	it("reads the provider's own counts from a Meta Model API rejection", () => {
		expect(AIError.parseOutputReservationOverflow(META)).toEqual({
			inputTokens: 598_135,
			requestedOutputTokens: 524_288,
			contextWindow: 1_048_576,
		});
	});

	it.each([
		["compact", "prompt (105522 tokens) + max tokens (25571) exceeds the context (131072)"],
		["spaced and upper-cased", "PROMPT ( 105522  TOKENS )+MAX  TOKENS( 25571 ) EXCEEDS  THE CONTEXT( 131072 )"],
	])("reads a %s Strata rejection", (_label, detail) => {
		expect(AIError.parseOutputReservationOverflow(`400 ${detail}\n${detail} (type=invalid_request_error)`)).toEqual({
			inputTokens: 105_522,
			requestedOutputTokens: 25_571,
			contextWindow: 131_072,
		});
	});

	it("strips thousands separators from every count", () => {
		const text =
			"The input (1,234 tokens) plus the requested output (5,678 tokens) exceeds the model's context window of 6,000 tokens.";
		expect(AIError.parseOutputReservationOverflow(text)).toEqual({
			inputTokens: 1_234,
			requestedOutputTokens: 5_678,
			contextWindow: 6_000,
		});
	});

	it.each([
		["a bare output-cap limit that names no input", "400 max tokens (25571) exceeds the output limit (16384)"],
		["a prompt-only overflow", "prompt is too long: 250000 tokens > 200000 maximum"],
		[
			"a Strata prompt that leaves no room",
			"prompt (131072 tokens) leaves no room to answer in the context (131072)",
		],
		[
			"a zero-count rejection",
			"The input (0 tokens) plus the requested output (0 tokens) exceeds the model's context window of 0 tokens.",
		],
		["empty text", ""],
		["no text", undefined],
	])("does not read %s", (_label, text) => {
		expect(AIError.parseOutputReservationOverflow(text)).toBeUndefined();
	});
});

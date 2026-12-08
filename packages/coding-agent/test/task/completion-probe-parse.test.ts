/**
 * The completion probe's reply is model output: a JSON line by contract, but
 * fenced, wrapped in prose, or a bare percentage in practice. Whatever survives
 * parsing becomes the running row's percentage and stage line and the job
 * widget author's watch hint, so a mis-parse shows a wrong bar or a stray
 * label, and a reply that parses to nothing leaves the row unchanged.
 */
import { describe, expect, it } from "bun:test";
import { parseCompletionEstimate } from "@oh-my-pi/pi-coding-agent/task/completion-probe";

describe("parseCompletionEstimate", () => {
	it.each([
		// The contract JSON line.
		[
			'{"pct": 40, "stage": "benchmarking the decoder", "watch": "BENCH lines in bg_2 pipe:1, tok_s higher is better"}',
			{
				percent: 40,
				stage: "benchmarking the decoder",
				watch: "BENCH lines in bg_2 pipe:1, tok_s higher is better",
			},
		],
		// An object inside a code fence surrounded by prose, keeping braces inside strings.
		[
			'Here is my estimate:\n```json\n{"pct": "65%", "stage": "wiring {tap} into the job"}\n```\nThanks.',
			{ percent: 65, stage: "wiring {tap} into the job" },
		],
		['{"pct": -5}', { percent: 0 }],
		// A plain percentage, keeping a stage from JSON that lacked a usable pct.
		["Roughly 70%.", { percent: 70 }],
		['{"pct": "most", "stage": "running tests"} so about 85%', { percent: 85, stage: "running tests" }],
		// Malformed JSON without any percentage.
		['{"pct": 40, "stage": "unterminated', undefined],
		['{"stage": "no number"}', undefined],
		["I cannot tell yet.", undefined],
	])("parses %p", (reply, expected) => {
		expect(parseCompletionEstimate(reply)).toEqual(expected);
	});

	it("clamps and rounds pct, flattens and caps stage and watch, and drops non-string fields", () => {
		const estimate = parseCompletionEstimate(
			JSON.stringify({ pct: 140.6, stage: `  line one\n\tline two ${"x".repeat(120)}`, watch: 42 }),
		);
		expect(estimate?.percent).toBe(100);
		expect(estimate?.watch).toBeUndefined();
		expect(estimate?.stage).toStartWith("line one line two x");
		expect(estimate?.stage).toHaveLength(80);
		expect(estimate?.stage).toEndWith("…");
	});
});

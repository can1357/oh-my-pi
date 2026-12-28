import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { BenchModelRegistry, StreamSimpleFn } from "@oh-my-pi/pi-coding-agent/cli/bench-runtime";
import { runWmBenchCommand, type WmBenchCommandArgs } from "@oh-my-pi/pi-coding-agent/wm-bench";
import { MAX_NAMES, makeWmBenchCase, scoreWmBenchReply } from "@oh-my-pi/pi-coding-agent/wm-bench/case";
import { formatReferenceComparison } from "@oh-my-pi/pi-coding-agent/wm-bench/runner";

const model = buildModel({
	provider: "acme",
	id: "name-test",
	name: "Name test",
	api: "openai-completions",
	baseUrl: "https://example.test/v1",
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 4096,
	contextWindow: 128_000,
});
const registry: BenchModelRegistry = {
	getAll: () => [model],
	getAvailable: () => [model],
	getApiKey: async () => "test-key",
	resolver: () => () => "test-key",
};

function reply(
	text: string,
	options: { reason?: "stop" | "length" | "error"; thinking?: string; reasoningTokens?: number } = {},
) {
	const reason = options.reason ?? "stop";
	const content: AssistantMessage["content"] = options.thinking
		? [
				{ type: "thinking", thinking: options.thinking },
				{ type: "text", text },
			]
		: [{ type: "text", text }];
	const message: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content,
		usage: {
			input: 10,
			output: 20,
			reasoningTokens: options.reasoningTokens ?? 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: reason,
		timestamp: 0,
	};
	const stream = new AssistantMessageEventStream();
	if (reason === "error") {
		message.errorMessage = "upstream unavailable";
		stream.push({ type: "error", reason, error: message });
	} else {
		stream.push({ type: "done", reason, message });
	}
	return stream;
}

const models = ["acme/name-test:low", "acme/name-test:high"];

async function run(command: WmBenchCommandArgs, streamSimple: StreamSimpleFn) {
	let stdout = "";
	let exitCode = 0;
	const summary = await runWmBenchCommand(command, {
		createRuntime: async () => ({ modelRegistry: registry }),
		streamSimple,
		writeStdout: text => {
			stdout += text;
		},
		writeStderr: () => {},
		setExitCode: code => {
			exitCode = code;
		},
		stdoutIsTTY: false,
	});
	return { summary, stdout, exitCode };
}

function solve(input: string): string[] {
	return input
		.split("\n")
		.filter(line => /\p{Script=Hangul}{3}$/u.test(line))
		.sort((a, b) => Number.parseInt(a.slice(1), 10) - Number.parseInt(b.slice(1), 10));
}

describe("wm-bench", () => {
	it("mixes both scripts across shuffled bracketed ordinals without reusing names", () => {
		const size = MAX_NAMES;
		const fixture = makeWmBenchCase(42, size);
		const input = fixture.input.split("\n");
		const expected = fixture.expected.split("\n");
		const ordinals = input.map(line => Number.parseInt(line.slice(1), 10));
		const selected = expected.map(line => Number.parseInt(line.slice(1), 10));
		expect(ordinals.toSorted((a, b) => a - b)).toEqual(Array.from({ length: size }, (_, i) => i + 1));
		expect(ordinals).not.toEqual(ordinals.toSorted((a, b) => a - b));
		expect(new Set(input.map(line => line.slice(line.indexOf(" ") + 1))).size).toBe(size);
		expect(expected).toHaveLength(size / 2);
		const koreanLines = new Set(input.filter(line => /\p{Script=Hangul}{3}$/u.test(line)));
		expect(new Set(expected)).toEqual(koreanLines);
		expect(input.filter(line => /\p{Script=Han}{3}$/u.test(line))).toHaveLength(size / 2);
		expect(selected).toEqual(selected.toSorted((a, b) => a - b));
		expect(selected.at(-1)).toBeGreaterThan(size / 2);
		expect(makeWmBenchCase(43, size).expected).not.toBe(fixture.expected);
	});

	it("trims trailing line spaces and scores order, selection fidelity, and format failures distinctly", () => {
		const first = "[2] 한예진";
		const second = "[10] 민준호";
		const expected = `${first}\n${second}`;
		expect(scoreWmBenchReply(`\n${first}  \r\n\n${second} \n`, expected)).toEqual({
			status: "pass",
			matched: 2,
			expectedCount: 2,
			fidelity: 1,
		});
		expect(scoreWmBenchReply(`${second}\n${first}`, expected)).toEqual({
			status: "order",
			matched: 2,
			expectedCount: 2,
			misordered: 1,
			fidelity: 1,
		});
		expect(scoreWmBenchReply(`${first}\n[12] 李若曦`, expected)).toEqual({
			status: "selection",
			matched: 1,
			expectedCount: 2,
			missing: 1,
			extra: 1,
			fidelity: 1 / 3,
		});
		expect(scoreWmBenchReply(`Here are the results:\n${expected}`, expected)).toMatchObject({
			status: "format",
			matched: 2,
			missing: 0,
			extra: 1,
		});
	});

	it("bisects between largest pass and first failure, estimating span and mode against open anchors", async () => {
		const probed: Record<string, number[]> = { low: [], high: [] };
		const { summary, stdout, exitCode } = await run(
			{ models, flags: { start: 8, max: 64, refine: 2, seed: 42 } },
			(_model, context, options) => {
				expect(context.messages).toHaveLength(1);
				const message = context.messages[0];
				if (message?.role !== "user" || typeof message.content !== "string")
					throw new Error("Expected a name list");
				const size = message.content.split("\n").length;
				const effort = options?.reasoning === Effort.High ? "high" : "low";
				probed[effort]!.push(size);
				const answer = solve(message.content);
				// low fails above 20 (direct); high fails above 48 (CoT).
				const limit = effort === "low" ? 20 : 48;
				if (size > limit) answer.pop();
				return reply(answer.join("\n"), effort === "high" ? { thinking: "sort step", reasoningTokens: 400 } : {});
			},
		);

		// low: 8(P), 16(P), 32(F) -> bisect 24(F), 20(P) => [20, 24] -> span ~22 (direct)
		expect(probed.low).toEqual([8, 16, 32, 24, 20]);
		expect(summary.models[0]?.estimate).toEqual({
			span: 22,
			lowerBound: 20,
			upperBound: 24,
			mode: "direct",
			reference: formatReferenceComparison(22, "direct"),
		});
		// high: 8(P), 16(P), 32(P), 64(F) -> bisect 48(P), 56(F) => [48, 56] -> span ~52 (CoT)
		expect(probed.high).toEqual([8, 16, 32, 64, 48, 56]);
		expect(summary.models[1]?.estimate).toEqual({
			span: 52,
			lowerBound: 48,
			upperBound: 56,
			mode: "cot",
			reference: "≈ qwen3-14b (52)",
		});
		expect(stdout).toContain("est. span ~22 (20–24, direct)");
		expect(stdout).toContain("est. span ~52 (48–56, CoT) · ≈ qwen3-14b (52)");
		expect(stdout).toContain("open ref");
		expect(exitCode).toBe(0);
	});

	it("renders live ladder progress bars in interactive TTY mode", async () => {
		let ttyOut = "";
		await runWmBenchCommand(
			{ models: ["acme/name-test:low"], flags: { start: 8, max: 32, refine: 1, seed: 42 } },
			{
				createRuntime: async () => ({ modelRegistry: registry }),
				streamSimple: (_model, context) => {
					const content =
						context.messages[0]?.role === "user" && typeof context.messages[0].content === "string"
							? context.messages[0].content
							: "";
					const answer = solve(content);
					if (content.split("\n").length > 16) answer.pop();
					return reply(answer.join("\n"));
				},
				writeStdout: text => {
					ttyOut += text;
				},
				writeStderr: () => {},
				setExitCode: () => {},
				stdoutIsTTY: true,
			},
		);
		const plain = Bun.stripANSI(ttyOut);
		expect(plain).toContain("wm-bench");
		expect(plain).toContain("█");
		expect(plain).toContain("bisect 24");
		expect(plain).toContain("est. span");
	});

	it("reports censored lower bounds on output limits, provider errors, and cap reaches without bisecting", async () => {
		const seen: number[] = [];
		const { summary, stdout, exitCode } = await run(
			{ models, flags: { start: 256, refine: 2 } },
			(_model, context, options) => {
				const message = context.messages[0];
				if (message?.role !== "user" || typeof message.content !== "string")
					throw new Error("Expected a name list");
				const size = message.content.split("\n").length;
				if (options?.reasoning === Effort.Low) {
					seen.push(size);
					if (size > 256) return reply("[1] 한예진", { reason: "length", reasoningTokens: 500 });
				}
				return reply(solve(message.content).join("\n"));
			},
		);
		expect(seen).toEqual([256, 512]);
		expect(summary.models[0]?.estimate).toEqual({
			span: null,
			lowerBound: 256,
			upperBound: null,
			mode: "cot",
			reference: null,
		});
		expect(summary.models[1]?.estimate).toEqual({
			span: null,
			lowerBound: MAX_NAMES,
			upperBound: null,
			mode: "direct",
			reference: null,
		});
		expect(stdout).toContain("est. span ≥256 (256+, CoT)");
		expect(stdout).toContain("stopped at 512: output token limit");
		expect(stdout).toContain(`est. span ≥${MAX_NAMES} (${MAX_NAMES}+, direct)`);
		expect(stdout).toContain("no failure found (cap reached)");
		expect(exitCode).toBe(0);
	});

	it("sets exit code 1 when every model fails at the starting size", async () => {
		const { summary, stdout, exitCode } = await run({ models, flags: { start: 4, max: 4 } }, (_m, _c, options) =>
			reply("[1] 한예진", { reason: options?.reasoning === Effort.Low ? "error" : "stop" }),
		);
		expect(summary.models[0]?.estimate).toMatchObject({ span: null, lowerBound: null, upperBound: null });
		expect(summary.models[1]?.estimate).toMatchObject({ span: null, lowerBound: 0, upperBound: 4 });
		expect(stdout).toContain("est. span - (-, direct)");
		expect(stdout).toContain("upstream unavailable");
		expect(stdout).toContain("est. span <4 (0–4, direct)");
		expect(stdout).toContain("stopped at 4: wrong selection");
		expect(exitCode).toBe(1);
	});

	it.each([
		[{ start: 1 }, /2 <= --start/],
		[{ start: 25, max: 12 }, /--start <= --max/],
		[{ max: MAX_NAMES + 1 }, /--max <=/],
		[{ refine: -1 }, /--refine/],
		[{ refine: 11 }, /--refine/],
		[{ seed: 0x1_0000_0000 }, /unsigned 32-bit/],
	] satisfies [WmBenchCommandArgs["flags"], RegExp][])(
		"rejects invalid flags %o without opening auth",
		async (flags, error) => {
			await expect(
				runWmBenchCommand(
					{ models, flags },
					{
						createRuntime: async () => {
							throw new Error("Unexpected auth initialization");
						},
					},
				),
			).rejects.toThrow(error);
		},
	);
});

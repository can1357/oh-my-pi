import { describe, expect, test, vi } from "bun:test";
import {
	consumeLoopLimitIteration,
	createLoopLimitRuntime,
	isLoopDurationExpired,
	parseLoopArgs,
} from "@oh-my-pi/pi-coding-agent/modes/loop-limit";
import type { BuiltinSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

test.each([
	["10min", undefined, true],
	["10m fix the tests", "fix the tests", { prompt: "fix the tests", typedRequest: true }],
] as const)("forwards the full /loop residual %s", async (residual, prompt, result) => {
	const handleLoopCommand = vi.fn(async (_args?: string) => prompt);
	const clearDraft = vi.fn();
	const runtime = {
		ctx: { handleLoopCommand, composer: { clearDraft }, session: {} },
	} as unknown as BuiltinSlashCommandRuntime;
	expect(await executeBuiltinSlashCommand(`/loop ${residual}`, runtime)).toEqual(result);
	expect(handleLoopCommand).toHaveBeenCalledWith(residual, undefined);
	if (prompt) expect(clearDraft).toHaveBeenCalledWith({ recall: false });
});

const duration = (durationMs: number) => ({ kind: "duration" as const, durationMs });
const iterations = (iterations: number) => ({ kind: "iterations" as const, iterations });
const condition = (command: string, until = true) => ({ command, until });

describe("loop parsing", () => {
	test.each([
		["   ", {}],
		["10", { limit: iterations(10) }],
		["10min", { limit: duration(600_000) }],
		["1h30m", { limit: duration(5_400_000) }],
		["5 fix the bug", { limit: iterations(5), prompt: "fix the bug" }],
		["keep going --until it works", { prompt: "keep going --until it works" }],
		[
			"20 --until 'bun test' fix the tests",
			{ limit: iterations(20), condition: condition("bun test"), prompt: "fix the tests" },
		],
		["--while 'test -f GO'", { condition: condition("test -f GO", false) }],
		["--until='bun test'", { condition: condition("bun test") }],
		["--until true keep going", { condition: condition("true"), prompt: "keep going" }],
		["--until '--foo'", { condition: condition("--foo") }],
		['10 minutes --until "a  b" go', { limit: duration(600_000), condition: condition("a  b"), prompt: "go" }],
		['10m --until "a  b" go', { limit: duration(600_000), condition: condition("a  b"), prompt: "go" }],
		[
			`--until "node -e \\"process.exit(0)\\"" fix it`,
			{ condition: condition('node -e "process.exit(0)"'), prompt: "fix it" },
		],
		["--until 'bun test'\nfix the tests", { condition: condition("bun test"), prompt: "fix the tests" }],
	] as const)("parses %s", (args, expected) => {
		expect(parseLoopArgs(args)).toEqual(expected);
	});

	test.each([
		["0", "Loop count must be a positive integer."],
		["-1", "Usage: /loop"],
		["10fortnights", "Loop duration unit must be seconds, minutes, or hours."],
		["--until --while 'bun test'", "needs a shell command"],
		["--until -f GO", "needs a shell command"],
		["--until", "needs a shell command"],
		["--until ''", "needs a shell command"],
		["--until 'bun test", "--until has an unterminated quote."],
		["--until 'a' --while 'b'", "Use only one of --while or --until."],
		["--untl 'bun test'", "Unknown /loop flag --untl"],
		["--until-ish 'bun test'", "Unknown /loop flag --until-ish"],
		["--until123 fix", "Unknown /loop flag --until123"],
		["--until, keep going", "Unknown /loop flag --until,"],
	] as const)("rejects %s", (args, error) => {
		expect(parseLoopArgs(args)).toContain(error);
	});
});

describe("loop limit runtime", () => {
	test("allows exactly the configured number of auto-submitted iterations", () => {
		const parsed = parseLoopArgs("3");
		if (typeof parsed === "string" || !parsed.limit) throw new Error("expected parsed limit");
		expect(parsed.limit).toEqual({ kind: "iterations" as const, iterations: 3 });

		const limit = createLoopLimitRuntime(parsed.limit);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(consumeLoopLimitIteration(limit)).toBe(true);
		expect(consumeLoopLimitIteration(limit)).toBe(false);
		expect(limit).toEqual({ kind: "iterations", initial: 3, remaining: 0 });
	});

	test("stops duration-limited loops at the configured deadline", () => {
		const parsed = parseLoopArgs("10m");
		if (typeof parsed === "string" || !parsed.limit) throw new Error("expected parsed limit");
		expect(parsed.limit).toEqual({ kind: "duration" as const, durationMs: 600_000 });

		const limit = createLoopLimitRuntime(parsed.limit, 1_000);
		expect(consumeLoopLimitIteration(limit, 600_999)).toBe(true);
		expect(isLoopDurationExpired(limit, 600_999)).toBe(false);
		expect(consumeLoopLimitIteration(limit, 601_000)).toBe(false);
		expect(isLoopDurationExpired(limit, 601_000)).toBe(true);
	});
});

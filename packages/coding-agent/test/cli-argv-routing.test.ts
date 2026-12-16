import { describe, expect, test } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { resolveCliArgv } from "@oh-my-pi/pi-coding-agent/cli-commands";
import Review, {
	parseReviewLaunch,
	reviewFocus,
	validateReviewLaunch,
	validateReviewSettings,
} from "@oh-my-pi/pi-coding-agent/commands/review";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTaskBatch, cfgTaskDisabledAgents, cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";

describe("review command", () => {
	test("routes the review subcommand without launch-flag rewriting", () => {
		expect(resolveCliArgv(["review", "--base", "main", "commit", "handling"])).toEqual({
			argv: ["review", "--base", "main", "commit", "handling"],
		});
	});

	test("forwards launch flags before the review subcommand", () => {
		expect(resolveCliArgv(["--model", "anthropic/opus", "--max-time", "600", "review", "--base", "main"])).toEqual({
			argv: ["review", "--model", "anthropic/opus", "--max-time", "600", "--base", "main"],
		});
	});

	test("keeps forwarded launch flags and forces the headless review contract", () => {
		const review = parseReviewLaunch([
			"--model",
			"anthropic/opus",
			"--max-time",
			"600",
			"--base",
			"main",
			"--head",
			"HEAD",
			"focus",
		]);
		expect(review).toEqual({
			base: "main",
			head: "HEAD",
			launchArgv: [
				"--print",
				"--allow-home",
				"--wait-async",
				"--model",
				"anthropic/opus",
				"--max-time",
				"600",
				"focus",
			],
		});
		expect(parseArgs(review.launchArgv).waitAsync).toBe(true);
	});

	test("rejects an explicitly empty or missing review head", () => {
		expect(() => parseReviewLaunch(["--base", "main", "--head"])).toThrow("--head requires a non-empty ref.");
		expect(() => parseReviewLaunch(["--base", "main", "--head="])).toThrow("--head requires a non-empty ref.");
		expect(() => parseReviewLaunch(["--base", "main", "--head", "HEAD", "--head"])).toThrow(
			"--head requires a non-empty ref.",
		);
		expect(() => parseReviewLaunch(["--base", "main", "--head", "--head", "HEAD"])).toThrow(
			"--head requires a non-empty ref.",
		);
		expect(() => parseReviewLaunch(["--base", "--base", "main"])).toThrow("--base requires a non-empty ref.");
		expect(() => parseReviewLaunch(["--base=", "--base", "main"])).toThrow("--base requires a non-empty ref.");
	});

	test("rejects unsupported launch flags even when their value is missing", () => {
		for (const argv of [
			["--base", "main", "--fork"],
			["--base", "main", "--export"],
			["--base", "main", "--goal"],
			["--base", "main", "--no-ui"],
		]) {
			expect(() => parseReviewLaunch(argv)).toThrow("omp review");
		}
	});

	test("keeps flag-like values of supported string launch flags", () => {
		const review = parseReviewLaunch(["--base", "main", "--system-prompt", "--fork", "focus"]);
		const parsed = parseArgs(review.launchArgv);

		expect(parsed.systemPrompt).toBe("--fork");
		expect(parsed.messages).toEqual(["focus"]);
	});

	test("keeps option-looking focus text after the separator", () => {
		const review = parseReviewLaunch(["--base", "main", "--", "check the --head flag"]);
		expect(review).toEqual({
			base: "main",
			launchArgv: ["--print", "--allow-home", "--wait-async", "--", "check the --head flag"],
		});
		expect(parseArgs(review.launchArgv).messages).toEqual(["check the --head flag"]);
	});

	test("preserves focus after an extension-owned boolean flag", () => {
		const review = parseReviewLaunch(["-e", "plan-mode.ts", "--base", "main", "--plan", "inspect", "auth"]);

		const parsed = parseArgs(review.launchArgv, new Map([["plan", { type: "boolean" as const }]]));
		expect(parsed.messages).toEqual(["inspect", "auth"]);
	});

	test("retains an @-prefixed focus token as text", () => {
		const review = parseReviewLaunch(["--base", "main", "@src/auth.ts"]);
		const parsed = parseArgs(review.launchArgv);

		expect(parsed.messages).toEqual([]);
		expect(parsed.fileArgs).toEqual(["src/auth.ts"]);
		expect(reviewFocus(parsed)).toBe("@src/auth.ts");
	});

	test("preserves interleaved message and @-file focus order", () => {
		const review = parseReviewLaunch(["--base", "main", "compare", "@old.ts", "against", "@new.ts"]);
		const parsed = parseArgs(review.launchArgv);

		expect(parsed.positionalTokens).toEqual(["compare", "@old.ts", "against", "@new.ts"]);
		expect(reviewFocus(parsed)).toBe("compare @old.ts against @new.ts");
	});

	test("rejects required launch flags without a non-empty value", () => {
		for (const flag of ["--cwd", "--config", "--model", "--max-time", "--tools", "-e"]) {
			expect(() => parseReviewLaunch(["--base", "main", flag])).toThrow(`${flag} requires a non-empty value.`);
		}
		expect(() => parseReviewLaunch(["--base", "main", "--cwd="])).toThrow("--cwd requires a non-empty value.");
		expect(() => parseReviewLaunch(["--base", "main", "--config="])).toThrow("--config requires a non-empty value.");
		expect(() => parseReviewLaunch(["--base", "main", "--plan"])).not.toThrow();
	});

	test("recognizes help only when it is not a string flag's value", () => {
		expect(Review.isHelpRequest(["--base", "main", "--help"])).toBe(true);
		expect(Review.isHelpRequest(["--base", "main", "--system-prompt", "--help"])).toBe(false);
		expect(Review.isHelpRequest(["--base", "main", "--system-prompt", "-h"])).toBe(false);
		expect(Review.isHelpRequest(["--base", "main", "--", "--help"])).toBe(false);
	});

	test("rejects launch selectors that restore or import a session", () => {
		for (const argv of [
			["--continue"],
			["--resume", "session-id"],
			["--restore", "session-id"],
			["--fork", "session-id"],
			["--from-claude"],
			["--from-codex"],
			["--from-agy"],
		]) {
			expect(() => validateReviewLaunch(parseArgs(argv))).toThrow("omp review starts a fresh session");
		}
	});

	test("rejects launch modes that bypass the review runner", () => {
		for (const argv of [
			["--mode", "acp"],
			["--mode", "rpc"],
			["--mode", "rpc-ui"],
			["--export", "out.html"],
			["--goal", "ship it"],
			["--no-ui"],
		]) {
			expect(() => validateReviewLaunch(parseArgs(argv))).toThrow("omp review does not support");
		}
	});

	test("rejects tool restrictions that omit the reviewer task tool", () => {
		expect(() => validateReviewLaunch(parseArgs(["--no-tools"]))).toThrow("omp review requires the task tool");
		expect(() => validateReviewLaunch(parseArgs(["--tools", "read"]))).toThrow("omp review requires the task tool");
		expect(() => validateReviewLaunch(parseArgs(["--no-tools", "--tools", "task"]))).toThrow(
			"omp review requires the task tool",
		);
	});

	test("rejects review runs whose effective settings disable task spawning", () => {
		const settings = Settings.isolated();
		cfgTaskMaxRecursionDepth.set(settings, 0);
		expect(() => validateReviewSettings(settings)).toThrow(
			"omp review requires task spawning; set task.maxRecursionDepth to a non-zero value.",
		);

		cfgTaskMaxRecursionDepth.set(settings, 1);
		expect(() => validateReviewSettings(settings)).not.toThrow();
	});

	test("rejects review runs whose effective settings disable reviewer tasks", () => {
		const settings = Settings.isolated();
		cfgTaskBatch.set(settings, false);
		expect(() => validateReviewSettings(settings)).toThrow(
			"omp review requires batch task spawning; enable task.batch.",
		);

		cfgTaskBatch.set(settings, true);
		cfgTaskDisabledAgents.set(settings, ["reviewer"]);
		expect(() => validateReviewSettings(settings)).toThrow(
			'omp review requires the reviewer agent; remove "reviewer" from task.disabledAgents.',
		);
	});
});

describe("resolveCliArgv", () => {
	test.each([
		["inline global flag before acp (#2970)", ["--approval-mode=yolo", "acp"], ["acp", "--approval-mode=yolo"]],
		["space-form global flag before acp", ["--approval-mode", "yolo", "acp"], ["acp", "--approval-mode", "yolo"]],
		[
			"multiple global flags",
			["--approval-mode=yolo", "--model", "gpt", "acp"],
			["acp", "--approval-mode=yolo", "--model", "gpt"],
		],
		["subcommand-shaped option value", ["--model", "acp"], ["launch", "--model", "acp"]],
		["POSIX separator", ["--", "acp"], ["launch", "--", "acp"]],
		[
			"launch prompt",
			["--approval-mode=yolo", "fix", "the bug"],
			["launch", "--approval-mode=yolo", "fix", "the bug"],
		],
		["top-level maintenance command", ["gc", "--apply"], ["gc", "--apply"]],
		[
			"drops space-form launch flags but keeps trailing command flags (#8891)",
			["--cwd", "/tmp", "update", "--force"],
			["update", "--force"],
		],
		["drops inline launch flags", ["--cwd=/tmp", "update"], ["update"]],
		["drops multiple launch flags", ["--model", "gpt", "--cwd", "/x", "update"], ["update"]],
		["keeps leading command flags", ["-c", "update"], ["update", "-c"]],
		[
			"passes overlays to config (#17092)",
			["--config", "o.yml", "--cwd", "/x", "config", "get", "k"],
			["config", "--config", "o.yml", "get", "k"],
		],
		[
			"passes overlays to models (#17092)",
			["--config=o.yml", "models", "--json"],
			["models", "--config=o.yml", "--json"],
		],
		["passes launch flags to acp", ["--cwd", "/x", "acp"], ["acp", "--cwd", "/x"]],
	] as const)("%s", (_name, input, argv) => {
		expect(resolveCliArgv([...input])).toEqual({ argv: [...argv] });
	});

	test("extension-shadowable `--plan` before another flag does not hide a trailing subcommand", () => {
		expect(resolveCliArgv(["--plan", "--cwd", "/tmp", "update"])).toEqual({ argv: ["update"] });
		const acpResolved = resolveCliArgv(["--plan", "--model", "opus", "acp"]);
		expect(acpResolved).toEqual({ argv: ["acp", "--plan", "--model", "opus"] });
		if ("argv" in acpResolved) {
			expect(parseArgs(acpResolved.argv.slice(1)).model).toBe("opus");
		}
		expect(resolveCliArgv(["--plan", "acp"])).toEqual({ argv: ["launch", "--plan", "acp"] });
	});
});

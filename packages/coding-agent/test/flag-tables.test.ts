import { describe, expect, it } from "bun:test";
import {
	type Args,
	parseArgs,
	reportInvalidFlagValues,
	validateGoalLaunch,
	validateRestoreLaunch,
	validateRestorePrompt,
	validateSearchLaunch,
	validateToolNames,
} from "../src/cli/args";
import {
	EXTENSION_SHADOWABLE_STRING_FLAGS,
	OPTIONAL_VALUE_FLAGS,
	restartArgv,
	STRING_VALUE_FLAGS,
} from "../src/cli/flag-tables";
import { CliUsageError } from "../src/cli/usage-error";

describe("flag consumption agrees with the restart tables", () => {
	for (const flag of STRING_VALUE_FLAGS) {
		if (EXTENSION_SHADOWABLE_STRING_FLAGS.has(flag)) continue;
		it(`${flag} consumes the next token unconditionally`, () => {
			let parsed: Args;
			try {
				parsed = parseArgs([flag, "--profile", "work"]);
			} catch (error) {
				// Value-validating flags can consume and reject the token.
				expect(error).toBeInstanceOf(CliUsageError);
				return;
			}
			expect(
				parsed.profile,
				`parseArgs should treat --profile as the value of ${flag}, not as a profile activation`,
			).toBeUndefined();
		});
	}

	for (const flag of new Set([...EXTENSION_SHADOWABLE_STRING_FLAGS, ...OPTIONAL_VALUE_FLAGS])) {
		it(`${flag} releases a following flag`, () => {
			expect(parseArgs([flag, "--profile", "work"]).profile).toBe("work");
			if (!EXTENSION_SHADOWABLE_STRING_FLAGS.has(flag)) return;
			expect(parseArgs([flag, "work"]).messages).toEqual([]);
			const inline = parseArgs([`${flag}=--profile`, "work"]);
			expect(inline.profile).toBeUndefined();
			expect(inline.messages).toEqual(["work"]);
		});
	}
});

it.each([
	["--external-thinking", "externalThinking"],
	["--from-claude", "fromClaude"],
	["--from-codex", "fromCodex"],
	["--from-agy", "fromAgy"],
] as const)("recognizes %s without consuming positional text", (flag, key) => {
	expect(parseArgs([flag, "continue"])).toMatchObject({ [key]: true, messages: ["continue"], unrecognizedFlags: [] });
});

it("prefers --session-dir over PI_CODING_AGENT_SESSION_DIR", () => {
	const previous = Bun.env.PI_CODING_AGENT_SESSION_DIR;
	Bun.env.PI_CODING_AGENT_SESSION_DIR = "/env/sessions";
	try {
		expect(parseArgs([]).sessionDir).toBe("/env/sessions");
		expect(parseArgs(["--session-dir", "/cli/sessions"]).sessionDir).toBe("/cli/sessions");
	} finally {
		if (previous === undefined) delete Bun.env.PI_CODING_AGENT_SESSION_DIR;
		else Bun.env.PI_CODING_AGENT_SESSION_DIR = previous;
	}
});

describe("--tools", () => {
	it("canonicalizes and deduplicates aliases, deferring validation until the registry is known", () => {
		const requested = parseArgs(["--tools", "search,find,grep,custom_tool"], new Map()).tools;
		expect(requested).toEqual(["grep", "find", "custom_tool"]);
		validateToolNames(requested!, ["grep", "find", "custom_tool"]);
	});

	it("distinguishes unavailable built-ins from unknown names and lists the complete catalog", () => {
		expect(() => validateToolNames(["missing"], ["read"])).toThrow(/Unknown tool in --tools: missing/);
		expect(() => validateToolNames(["eval"], ["read"])).toThrow("Built-in tool unavailable in this session: eval.");
		expect(() => validateToolNames(["python"], ["goal", "custom_tool"])).toThrow(
			/Built-in tools: read, bash, edit,.*\. Other registered tools: goal, custom_tool\./,
		);
	});
});

describe("enum validation", () => {
	it.each([
		["--approval-mode", "approvalMode", "yolo", "sometimes"],
		["--mode", "mode", "json", "bogus"],
		["--output-schema-mode", "outputSchemaMode", "strict", "lenient"],
	] as const)("reports invalid %s instead of silently choosing a default", (flag, key, good, bad) => {
		expect(parseArgs([`${flag}=${good}`])[key]).toBe(good);
		const parsed = parseArgs([flag, bad]);
		expect(parsed[key]).toBeUndefined();
		const errors: string[] = [];
		expect(reportInvalidFlagValues(parsed, text => errors.push(text))).toBe(true);
		expect(errors.join("\n")).toContain(`Invalid ${flag} value: "${bad}"`);
	});

	it("delivers a value to an extension shadowing --mode", () => {
		const parsed = parseArgs(["--mode", "compact", "hello"], new Map([["mode", { type: "string" }]]));
		expect(parsed.unknownFlags.get("mode")).toBe("compact");
		expect(parsed.mode).toBeUndefined();
		expect(parsed).toMatchObject({ invalidFlagValues: [], messages: ["hello"] });
	});
});

it.each(["--resume", "-r", "--session"])("treats an empty value as bare %s", flag => {
	expect(parseArgs([flag, ""])).toMatchObject({ resume: true, messages: [""] });
});

it("forwards flags and @file after -- literally, while parsing flags before it", () => {
	const messages = ["hello", "--profile", "work", "@file.md", "--model", "opus", "--no-tools"];
	const parsed = parseArgs(["--print", messages[0], "--", ...messages.slice(1)]);
	expect(parsed).toMatchObject({ print: true, fileArgs: [], messages });
	for (const key of ["profile", "model", "noTools"] as const) expect(parsed[key]).toBeUndefined();
});

it.each([
	["@foo.png", "foo.png"],
	['@"foo bar.png"', "foo bar.png"],
	["@'foo bar.png'", "foo bar.png"],
])("parses file argument %s", (arg, file) => expect(parseArgs([arg]).fileArgs).toEqual([file]));

describe("restartArgv", () => {
	// Callers reopen the session with `--restore` ahead of the kept flags.
	const restored = ["--restore", "sid"];
	it.each([
		["drops prompt text and attachments", ["--model", "gpt-5", "fix this", "@notes.md"], ["--model", "gpt-5"]],
		[
			"drops session sources",
			["--resume=old", "-r", "old2", "--continue", "-c", "--fork", "xyz", "--from-claude", "--session-id", "sid"],
			[],
		],
		["keeps unknown extension values", ["--myext-flag", "val", "--no-tools"], ["--myext-flag", "val", "--no-tools"]],
		["drops everything after --", ["--print-thoughts", "--", "--model", "opus"], ["--print-thoughts"]],
		["replaces a stale --restore", ["--restore", "/s/a.jsonl", "--model", "x"], ["--model", "x"]],
	])("%s", (_name, input, expected) => {
		expect(restartArgv(input)).toEqual(expected);
	});

	it("drops fresh-session goals so restart passes goal and restore validation", () => {
		const relaunch = restartArgv(["--goal", "ship the release", "--model", "gpt-5"]);
		expect(relaunch).toEqual(["--model", "gpt-5"]);
		const parsed = parseArgs([...restored, ...relaunch]);
		validateGoalLaunch(parsed, true);
		validateRestoreLaunch(parsed, true);
	});

	it("drops caller overrides", () => {
		const overrides = { "--model": true, "--thinking": true, "--cwd": true } as const;
		expect(restartArgv(["--model=a/b", "--thinking", "low", "--no-tools", "--cwd", "/old"], overrides)).toEqual([
			"--no-tools",
		]);
	});

	it("keeps bare --plan as a boolean and preserves a value-like --plan model", () => {
		const booleanPlan = restartArgv(["--plan", "--continue", "fix the bug"]);
		expect(booleanPlan).toEqual(["--plan"]);
		const args = parseArgs([...restored, ...booleanPlan]);
		expect(args).toMatchObject({ restore: true, resume: "sid", messages: [] });
		expect(args.plan).toBeUndefined();
		validateRestoreLaunch(args, true);
		expect(restartArgv(["--plan", "opus", "--continue", "fix the bug"])).toEqual(["--plan", "opus"]);
	});

	it("records values for caller-dropped flags without matching consumed or post-separator tokens", () => {
		const dropped = new Map<string, string>();
		expect(
			restartArgv(["--cwd=first=dir", "--model", "opus", "--cwd", "second", "--cwd"], { "--cwd": true }, dropped),
		).toEqual(["--model", "opus"]);
		expect(dropped.get("--cwd")).toBe("second");

		const cleared = new Map<string, string>();
		restartArgv(["--cwd", "first", "--cwd="], { "--cwd": true }, cleared);
		expect(cleared.get("--cwd")).toBe("");

		const ignored = new Map<string, string>();
		expect(restartArgv(["--system-prompt", "--cwd", "--", "--cwd", "after"], { "--cwd": true }, ignored)).toEqual([
			"--system-prompt",
			"--cwd",
		]);
		expect(ignored.has("--cwd")).toBe(false);
	});
});

describe("--restore", () => {
	it.each([
		[["--restore", "/s/a.jsonl"], "/s/a.jsonl"],
		[["--restore"], true],
		[["--session", "sid", "--restore"], "sid"],
		[["--restore", "--session", "sid"], "sid"],
		[["--session", "a", "--restore", "b"], "b"],
	])("selects the session specified by %j", (argv, resume) => {
		expect(parseArgs(argv)).toMatchObject({ resume, restore: true, messages: [] });
	});

	it("requires the interactive TUI, one existing session and no prompt", () => {
		const args = ["--restore", "a"];
		expect(() => validateRestoreLaunch(parseArgs(args), false)).toThrow(CliUsageError);
		for (const extra of [["--fork", "b"], ["--no-session"]]) {
			expect(() => validateRestoreLaunch(parseArgs([...args, ...extra]), true)).toThrow(CliUsageError);
		}
		expect(() => validateRestorePrompt(parseArgs([...args, "keep going"]))).toThrow(CliUsageError);
		validateRestoreLaunch(parseArgs(args), true);
		validateRestorePrompt(parseArgs(["--resume", "a", "keep going"]));
	});
});

describe("--search", () => {
	it("parses --search with and without --resume and drops it on restart", () => {
		expect(parseArgs(["--resume", "--search", "oauth bug"])).toMatchObject({
			resume: true,
			search: "oauth bug",
		});
		expect(parseArgs(["--search", "oauth bug"])).toMatchObject({
			search: "oauth bug",
		});
		expect(() => parseArgs(["--search", "   "])).toThrow(CliUsageError);
		expect(parseArgs(["--search"]).invalidFlagValues).toContain("--search requires a non-empty query.");
		expect(parseArgs(["--search", "--resume"]).invalidFlagValues).toContain("--search requires a non-empty query.");
		expect(restartArgv(["--resume", "--search", "oauth bug", "--model", "gpt-5"])).toEqual(["--model", "gpt-5"]);
	});

	it("validates interactive terminal and conflicting session flags", () => {
		expect(() => validateSearchLaunch(parseArgs(["--search", "oauth bug"]), false)).toThrow(CliUsageError);
		for (const conflict of [
			["--resume", "sid"],
			["--continue"],
			["--fork", "sid"],
			["--restore"],
			["--from-claude"],
			["--from-codex"],
			["--session-id", "abc"],
			["--no-session"],
			["--goal", "ship"],
		]) {
			expect(() => validateSearchLaunch(parseArgs(["--search", "oauth bug", ...conflict]), true)).toThrow(
				CliUsageError,
			);
		}
		validateSearchLaunch(parseArgs(["--resume", "--search", "oauth bug"]), true);
	});
});

it.each([
	[["--system-prompt-template", "/tmp/template.md"], "/tmp/template.md"],
	[["--system-prompt-template=--profile"], "--profile"],
])("separates template input %j from the prompt and other flags", (argv, template) => {
	const parsed = parseArgs([...argv, "hello"]);
	expect(parsed).toMatchObject({ systemPromptTemplate: template, messages: ["hello"] });
	expect(parsed.systemPrompt).toBeUndefined();
	expect(parsed.profile).toBeUndefined();
});

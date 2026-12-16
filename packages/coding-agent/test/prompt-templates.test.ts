/**
 * Tests for prompt template argument parsing and substitution.
 *
 * Tests verify:
 * - Argument parsing with quotes and special characters
 * - Placeholder substitution ($1, $2, $@, $ARGUMENTS)
 * - No recursive substitution of patterns in argument values
 * - Edge cases and integration between parsing and substitution
 */

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expandPromptTemplate, type PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { expandSlashCommand, type FileSlashCommand } from "@oh-my-pi/pi-coding-agent/extensibility/slash-commands";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { collectIrcPeerRoster } from "@oh-my-pi/pi-coding-agent/task/executor";
import { parseCommandArgs, substituteArgs } from "@oh-my-pi/pi-coding-agent/utils/command-args";
import { prompt } from "@oh-my-pi/pi-utils";

// ============================================================================
// substituteArgs
// ============================================================================

describe("substituteArgs", () => {
	test("should support $@ slicing with start offset", () => {
		expect(substituteArgs("Test: $@[2]", ["a", "b", "c"])).toBe("Test: b c");
	});

	test("should support $@ slicing with start and length", () => {
		expect(substituteArgs("Test: $@[2:2]", ["a", "b", "c", "d"])).toBe("Test: b c");
	});

	test("should support $@ slicing with start and trailing colon", () => {
		expect(substituteArgs("Test: $@[3:]", ["a", "b", "c", "d"])).toBe("Test: c d");
	});

	test("should handle out-of-range $@ slicing", () => {
		expect(substituteArgs("Test: $@[5:]", ["a", "b"])).toBe("Test: ");
	});

	test("should treat non-positive $@ slicing as empty", () => {
		expect(substituteArgs("Test: $@[0:]", ["a", "b"])).toBe("Test: ");
	});

	test("should replace $@ and $ARGUMENTS identically", () => {
		const args = ["foo", "bar", "baz"];
		expect(substituteArgs("Test: $@", args)).toBe(substituteArgs("Test: $ARGUMENTS", args));
	});

	// CRITICAL: argument values containing patterns should remain literal
	test("should NOT recursively substitute patterns in argument values", () => {
		expect(substituteArgs("$ARGUMENTS", ["$1", "$ARGUMENTS"])).toBe("$1 $ARGUMENTS");
		expect(substituteArgs("$@", ["$100", "$1"])).toBe("$100 $1");
		expect(substituteArgs("$ARGUMENTS", ["$100", "$1"])).toBe("$100 $1");
	});

	test("should handle multiple occurrences of $ARGUMENTS", () => {
		expect(substituteArgs("$ARGUMENTS and $ARGUMENTS", ["a", "b"])).toBe("a b and a b");
	});

	test("should handle out-of-range numbered placeholders", () => {
		// Note: Out-of-range placeholders become empty strings (preserving spaces from template)
		expect(substituteArgs("$1 $2 $3 $4 $5", ["a", "b"])).toBe("a b   ");
	});

	test("should preserve newlines and tabs in argument values", () => {
		expect(substituteArgs("$1 $2", ["line1\nline2", "tab\tthere"])).toBe("line1\nline2 tab\tthere");
	});

	test("should handle consecutive dollar patterns", () => {
		expect(substituteArgs("$1$2", ["a", "b"])).toBe("ab");
	});

	test("should handle $0 (zero index)", () => {
		expect(substituteArgs("$0", ["a", "b"])).toBe("");
	});

	test("should handle decimal number in pattern (only integer part matches)", () => {
		expect(substituteArgs("$1.5", ["a"])).toBe("a.5");
	});

	test("should handle $ARGUMENTS as part of word", () => {
		expect(substituteArgs("pre$ARGUMENTS", ["a", "b"])).toBe("prea b");
	});

	test("should handle trailing and leading spaces in arguments", () => {
		expect(substituteArgs("$ARGUMENTS", ["  leading  ", "trailing  "])).toBe("  leading   trailing  ");
	});

	test("should handle escaped dollar signs (literal backslash preserved)", () => {
		// Note: No escape mechanism exists - backslash is treated literally
		expect(substituteArgs("Price: \\$100", [])).toBe("Price: \\");
	});

	test("should handle mixed numbered and wildcard placeholders", () => {
		expect(substituteArgs("$1: $@ ($ARGUMENTS)", ["first", "second", "third"])).toBe(
			"first: first second third (first second third)",
		);
	});
});

// ============================================================================
// parseCommandArgs
// ============================================================================

describe("parseCommandArgs", () => {
	test("splits on extra separators and decodes JSON escapes when asked", () => {
		const options = { strict: true, separators: ",", jsonEscapes: true } as const;
		expect(parseCommandArgs('a,b "c, d" line\\nbreak bell\\u0007 back\\\\slash', options)).toEqual([
			"a",
			"b",
			"c, d",
			"line\nbreak",
			"bell\u0007",
			"back\\slash",
		]);
		expect(() => parseCommandArgs("bad\\u12", options)).toThrow();
		expect(parseCommandArgs("a,b")).toEqual(["a,b"]);
	});

	test("should parse simple space-separated arguments", () => {
		expect(parseCommandArgs("a b c")).toEqual(["a", "b", "c"]);
	});

	test("should parse quoted arguments with spaces", () => {
		expect(parseCommandArgs('"first arg" second')).toEqual(["first arg", "second"]);
	});

	test("should parse single-quoted arguments", () => {
		expect(parseCommandArgs("'first arg' second")).toEqual(["first arg", "second"]);
	});

	test("should parse mixed quote styles", () => {
		expect(parseCommandArgs('"double" \'single\' "double again"')).toEqual(["double", "single", "double again"]);
	});

	test("should handle empty string", () => {
		expect(parseCommandArgs("")).toEqual([]);
	});

	test("should handle extra spaces", () => {
		expect(parseCommandArgs("a  b   c")).toEqual(["a", "b", "c"]);
	});

	test("should handle tabs as separators", () => {
		expect(parseCommandArgs("a\tb\tc")).toEqual(["a", "b", "c"]);
	});

	test("should handle quoted empty string", () => {
		// Note: Empty quotes are skipped by current implementation
		expect(parseCommandArgs('"" " "')).toEqual([" "]);
	});

	test("should handle arguments with special characters", () => {
		expect(parseCommandArgs("$100 @user #tag")).toEqual(["$100", "@user", "#tag"]);
	});

	test("should handle unicode characters", () => {
		expect(parseCommandArgs("日本語 🎉 café")).toEqual(["日本語", "🎉", "café"]);
	});

	test("should handle newlines in arguments", () => {
		expect(parseCommandArgs('"line1\nline2" second')).toEqual(["line1\nline2", "second"]);
	});

	test("should keep backslashes and inner quotes literal inside a quoted argument", () => {
		expect(parseCommandArgs('"quoted \\"text\\""')).toEqual(['quoted \\"text\\"']);
	});

	test("should keep mid-word apostrophes literal (#18008)", () => {
		expect(parseCommandArgs("fix the user's login bug")).toEqual(["fix", "the", "user's", "login", "bug"]);
		expect(parseCommandArgs("don't break it")).toEqual(["don't", "break", "it"]);
	});

	test("should preserve quoted option values without merging prose apostrophes", () => {
		expect(parseCommandArgs('demo -- tool --config="path with spaces"')).toEqual([
			"demo",
			"--",
			"tool",
			"--config=path with spaces",
		]);
		expect(parseCommandArgs('--model="model selector"')).toEqual(["--model=model selector"]);
		expect(parseCommandArgs("--config='path with spaces'")).toEqual(["--config=path with spaces"]);
		expect(parseCommandArgs("the user's login bug")).toEqual(["the", "user's", "login", "bug"]);
	});

	test("should keep a leading quote literal when no matching quote ends an argument", () => {
		expect(parseCommandArgs("'tis the season")).toEqual(["'tis", "the", "season"]);
		expect(parseCommandArgs('say "hi there')).toEqual(["say", '"hi', "there"]);
	});

	test("should close a quoted argument only at a quote that ends an argument", () => {
		expect(parseCommandArgs("'don't stop' now")).toEqual(["don't stop", "now"]);
	});
});

// ============================================================================
// Integration
// ============================================================================

describe("parseCommandArgs + substituteArgs integration", () => {
	test("should parse and substitute together correctly", () => {
		const input = 'Button "onClick handler" "disabled support"';
		const args = parseCommandArgs(input);
		const template = "Create component $1 with features: $ARGUMENTS";
		const result = substituteArgs(template, args);
		expect(result).toBe("Create component Button with features: Button onClick handler disabled support");
	});

	test("should not recursively expand $@ or $ARGUMENTS present inside user positional arguments", () => {
		const args = ["check $@ and $ARGUMENTS", "extra"];
		const template = "Instruction: $1";
		const result = substituteArgs(template, args);
		expect(result).toBe("Instruction: check $@ and $ARGUMENTS");
	});

	test("should not recursively expand positional placeholders $1, $2 inside positional argument values", () => {
		const args = ["value with $2", "nested"];
		const template = "Result: $1";
		const result = substituteArgs(template, args);
		expect(result).toBe("Result: value with $2");
	});
});

// ============================================================================
// expandSlashCommand + expandPromptTemplate fallback behavior
// ============================================================================

describe("template expansion fallback", () => {
	function createSlashCommand(content: string): FileSlashCommand {
		return {
			name: "test-command",
			description: "Test command",
			content,
			source: "test",
		};
	}

	function createPromptTemplate(content: string): PromptTemplate {
		return {
			name: "test-template",
			description: "Test template",
			content,
			source: "test",
		};
	}

	function expandSlash(invocation: string, content: string): string {
		return expandSlashCommand(invocation, [createSlashCommand(content)]);
	}

	function expandPrompt(invocation: string, content: string): string {
		return expandPromptTemplate(invocation, [createPromptTemplate(content)]);
	}

	const helperConsumptionCases = [
		{ name: "slash command", invocation: "/test-command none", expand: expandSlash },
		{ name: "prompt template", invocation: "/test-template none", expand: expandPrompt },
	] as const;

	test("should append trailing inline args for slash command without placeholders", () => {
		const result = expandSlash("/test-command sample input text", "Do something.");
		expect(result).toBe("Do something.\n\nsample input text");
	});

	test("should append trailing inline args for prompt template without placeholders", () => {
		const result = expandPrompt("/test-template sample input text", "Do something.");
		expect(result).toBe("Do something.\n\nsample input text");
	});

	test("should not append fallback text when $ARGUMENTS consumes args", () => {
		const result = expandSlash("/test-command sample input text", "Do: $ARGUMENTS");
		expect(result).toBe("Do: sample input text");
	});

	test("should not append fallback text when {{ arguments }} consumes args", () => {
		const result = expandPrompt("/test-template sample input text", "Do: {{arguments}}");
		expect(result).toBe("Do: sample input text");
	});

	for (const { name, invocation, expand } of helperConsumptionCases) {
		test(`should not append fallback text when the default filter consumes args for ${name} even when the rendered text is unchanged`, () => {
			const result = expand(invocation, '{{ arguments | default("none") }}');
			expect(result).toBe("none");
		});

		test(`should not append fallback text when args indexing consumes args for ${name}`, () => {
			const result = expand(invocation, "{{ args[0] }}");
			expect(result).toBe("none");
		});

		test(`keeps template syntax and shell placeholders in arguments literal for ${name}`, () => {
			const input = invocation.replace(" none", ` '{{ missing }} {% if x %} $1'`);
			expect(expand(input, "Shell: $1\nExpression: {{ args[0] }}")).toBe(
				"Shell: {{ missing }} {% if x %} $1\nExpression: {{ missing }} {% if x %} $1",
			);
		});

		test(`should return inline args without a leading newline when the template body is empty for ${name}`, () => {
			const result = expand(invocation, "");
			expect(result).toBe("none");
		});
	}

	test("should keep output unchanged when slash command has no trailing args", () => {
		const result = expandSlash("/test-command", "Do something.");
		expect(result).toBe("Do something.");
	});

	test("should keep output unchanged when prompt template has no trailing args", () => {
		const result = expandPrompt("/test-template", "Do something.");
		expect(result).toBe("Do something.");
	});

	test("should append two fallback newlines for slash command output even when template source ends with newline", () => {
		const result = expandSlash("/test-command sample", "Do something.\n");
		expect(result).toBe("Do something.\n\nsample");
	});

	test("should append two fallback newlines for prompt template output even when template source ends with newline", () => {
		const result = expandPrompt("/test-template sample", "Do something.\n");
		expect(result).toBe("Do something.\n\nsample");
	});
});

// ============================================================================
// yield_schema filter + subagent-system-prompt.md
// ============================================================================

describe("yield_schema", () => {
	const templatePath = path.resolve(import.meta.dir, "../src/prompts/system/subagent-system-prompt.md");

	async function renderSubagentPrompt(outputSchema: unknown): Promise<string> {
		const templateSource = await fs.readFile(templatePath, "utf-8");
		return prompt.render(templateSource, { agent: "test-agent", structured: true, outputSchema });
	}

	test("wraps a JTD properties schema inside data so the model matches the yield call shape", async () => {
		const rendered = await renderSubagentPrompt({
			properties: {
				status: { enum: ["goal_complete", "plan_created"] },
				plan_path: { type: "string" },
				summary: { type: "string" },
			},
		});
		expect(rendered).toContain('```ts\n{\n  data: {\n    status: "goal_complete" | "plan_created";');
		expect(rendered).toContain("    summary: string;\n  };\n}\n```");
		// The old rendering advertised a bare interface with no `data` context.
		// Guard against regressing to it — that phrasing is what caused the reported bug.
		expect(rendered).not.toContain("Your result MUST match this TypeScript interface");
	});

	test("wraps a scalar schema on the same line as data so the model matches the yield call shape", async () => {
		const rendered = await renderSubagentPrompt({ type: "string" });
		expect(rendered).toContain("```ts\n{\n  data: string;\n}\n```");
	});

	test("wraps an array-of-object schema without breaking the data call shape", async () => {
		const rendered = await renderSubagentPrompt({
			elements: { properties: { title: { type: "string" }, count: { type: "int32" } } },
		});
		expect(rendered).toContain("```ts\n{\n  data: { title: string; count: number; }[];\n}\n```");
	});

	test("omits the schema section entirely when outputSchema is absent", async () => {
		const rendered = await renderSubagentPrompt(undefined);
		expect(rendered).not.toContain("```ts");
		expect(rendered).not.toContain("Your terminal `yield` MUST use exactly this shape");
	});
});

describe("subagent working directory prompt", () => {
	const templatePath = path.resolve(import.meta.dir, "../src/prompts/system/subagent-system-prompt.md");

	test("tells a non-isolated subagent where relative paths resolve; an isolated one gets its tree", async () => {
		const templateSource = await fs.readFile(templatePath, "utf-8");
		const shared = prompt.render(templateSource, { agent: "a", worktree: "", cwd: "/repo/main" });
		expect(shared).toContain("relative paths against `/repo/main`");
		expect(shared).toContain("Use absolute paths");
		const isolated = prompt.render(templateSource, { agent: "a", worktree: "/repo/wt", cwd: "/repo/wt" });
		expect(isolated).toContain("isolated working tree at `/repo/wt`");
		expect(isolated).not.toContain("# Working Directory");
	});
});

describe("subagent peer roster prompt", () => {
	const templatePath = path.resolve(import.meta.dir, "../src/prompts/system/subagent-system-prompt.md");

	test("production prompt includes live peers and omits parked identity and activity", async () => {
		const registry = new AgentRegistry();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: MAIN_AGENT_ID,
			kind: "main",
			session: null,
			status: "running",
		});
		registry.register({
			id: "LiveWorker",
			displayName: "implementer",
			kind: "sub",
			session: null,
			status: "running",
			activity: "editing auth.ts",
		});
		registry.register({
			id: "IdleReviewer",
			displayName: "reviewer",
			kind: "sub",
			session: null,
			status: "idle",
		});
		registry.register({
			id: "ParkedSecretId",
			displayName: "secret parked label",
			kind: "sub",
			session: null,
			status: "parked",
			activity: "reviewing classified.diff",
		});

		const templateSource = await fs.readFile(templatePath, "utf-8");
		const roster = collectIrcPeerRoster(registry, "Child");
		expect(roster.parkedCount).toBe(1);
		const rendered = prompt.render(templateSource, {
			agent: "test-agent",
			ircSelfId: "Child",
			ircPeers: roster.peers,
			ircParkedCount: roster.parkedCount,
			ircOmittedCount: roster.omittedCount,
		});
		expect(rendered).toContain("LiveWorker");
		expect(rendered).toContain("editing auth.ts");
		expect(rendered).toContain("IdleReviewer");
		expect(rendered).toContain("1 parked peer(s) omitted");
		expect(rendered).toContain("Read bare `history://`");
		expect(rendered).toContain('path: "agent://<id>"');
		expect(rendered).not.toContain("ParkedSecretId");
		expect(rendered).not.toContain("secret parked label");
		expect(rendered).not.toContain("reviewing classified.diff");
	});
});

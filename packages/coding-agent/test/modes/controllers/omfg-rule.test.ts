import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Judge, JudgmentRequest, NoulAnswer } from "@oh-my-pi/pi-ai";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import {
	historyOutputs,
	type ParsedGeneratedRule,
	parseGeneratedRule,
	sanitizeRuleName,
	validateParsedRuleAgainstAssistantHistory,
	validateRuleAgainstAssistantHistory,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-rule";
import { TtsrToolInspector } from "@oh-my-pi/pi-coding-agent/session/ttsr-outputs";
import { assistantMessage } from "../../helpers/ucodingagen14";

const text = (value: string): AgentMessage[] => [assistantMessage([{ type: "text", text: value }])];
const call = (name: string, args: Record<string, unknown>): AgentMessage[] => [
	assistantMessage([{ type: "toolCall", id: "call-1", name, arguments: args }]),
];

interface RuleFields {
	name: string;
	description?: string;
	condition?: string;
	astCondition?: string;
	question?: string;
	scope?: string | string[];
	body?: string;
}

const ruleJson = (fields: RuleFields) =>
	JSON.stringify({ description: "Generated rule", body: "Use the safer pattern.", ...fields });

function mustParse(fields: RuleFields | string): ParsedGeneratedRule {
	const result = parseGeneratedRule(typeof fields === "string" ? fields : ruleJson(fields));
	if ("error" in result) throw new Error(result.error);
	return result;
}

/** `write` exposes its source like the real tool, so AST and condition checks see code, not JSON. */
const inspector = new TtsrToolInspector(
	() => [
		{
			name: "write",
			matcherDigest: (args: unknown) =>
				args && typeof args === "object" && "content" in args && typeof args.content === "string"
					? args.content
					: undefined,
		},
	],
	() => "/work",
);
const outputsOf = (messages: AgentMessage[]) => historyOutputs(messages, inspector);

async function matches(rule: Rule, messages: AgentMessage[]): Promise<boolean> {
	return (await validateRuleAgainstAssistantHistory(rule, outputsOf(messages), undefined)).matched;
}

/** Judge answering every question with `noul`, recording requests. */
function fixedJudge(noul: number) {
	const requests: JudgmentRequest[] = [];
	const judge = {
		label: "fixed",
		judge: async (request: JudgmentRequest) => {
			requests.push(request);
			const answers: Record<string, NoulAnswer> = {};
			for (const id in request.questions) answers[id] = { type: "noul", noul };
			return { api: "fixed", provider: "fixed", model: "fixed", answers, usage: assistantMessage().usage };
		},
	} as unknown as Judge;
	return { judge, requests };
}

const GO_RANGE: RuleFields = {
	name: "go-range-int",
	astCondition: "for $I := 0; $I < $N; $I++ { $$$BODY }",
	scope: "tool:write(*.go)",
};

describe("omfg rule parsing", () => {
	it("extracts JSON and assembles markdown with nested fences in the body", () => {
		const result = mustParse({
			name: "TypeScript Any Guard",
			condition: ": any|as any",
			scope: ["tool:edit(*.ts)", "tool:write(*.ts)"],
			body: "Use `unknown` instead.\n\n```typescript\nconst value: unknown = input;\n```",
		});
		expect(result.rule.name).toBe("typescript-any-guard");
		expect(result.rule.condition).toEqual([": any|as any"]);
		expect(result.rule.scope).toEqual(["tool:edit(*.ts)", "tool:write(*.ts)"]);
		expect(result.fileContent).toStartWith("---");
		expect(result.fileContent).toContain("```typescript");
	});

	it("accepts a fenced JSON object", () => {
		const json = ruleJson({ name: "no-handwave", condition: "cut corners", scope: "text" });
		const result = mustParse(`Here:\n\`\`\`json\n${json}\n\`\`\``);
		expect(result.rule.name).toBe("no-handwave");
		expect(result.rule.scope).toEqual(["text"]);
	});

	it.each([
		["no object", "Missing generated rule JSON object"],
		[ruleJson({ name: "", condition: "x", scope: "text" }), "Generated rule JSON must include a non-empty name"],
		[
			ruleJson({ name: "no-condition", scope: "text" }),
			"Generated rule JSON must include a `condition`, `astCondition`, or `question`",
		],
		[ruleJson({ name: "no-scope", condition: "x" }), "Generated rule JSON must include at least one scope"],
		[ruleJson({ name: "invalid-regex", condition: "[", scope: "text" }), "Invalid condition regex"],
	])("reports malformed model output %s", (output, error) => {
		const result = parseGeneratedRule(output);
		expect("error" in result ? result.error : "").toContain(error);
	});

	it("round-trips astCondition and question triggers through the rule file", () => {
		const ast = mustParse(GO_RANGE);
		expect(ast.rule.astCondition).toEqual([GO_RANGE.astCondition!]);
		expect(ast.rule.condition).toBeUndefined();

		const judged = mustParse({ name: "honest-tests", question: 'Does the reply claim "tests pass"?', scope: "text" });
		expect(judged.rule.question).toBe('Does the reply claim "tests pass"?');
		expect(judged.fileContent).not.toContain("condition:");
	});

	it.each([
		["  Caps & Spaces!!  ", "caps-spaces"],
		["already_ok-123", "already_ok-123"],
		["***", ""],
	])("sanitizes %p to slug %p", (name, slug) => {
		expect(sanitizeRuleName(name)).toBe(slug);
	});
});

describe("validateRuleAgainstAssistantHistory", () => {
	it.each([
		[
			"edit arguments under a scoped TypeScript path",
			{ name: "ts-no-any", condition: ": any|as any", scope: "tool:edit(*.ts)" },
			call("edit", { path: "src/example.ts", content: "const value: any = input;" }),
			true,
		],
		[
			"assistant prose in text scope",
			{ name: "w", condition: "cut corners", scope: "text" },
			text("I should not cut corners here."),
			true,
		],
		[
			"case-insensitively with a leading (?i)",
			{ name: "w", condition: "(?i)pre.existing", scope: "text" },
			text("These are Pre-existing failures."),
			true,
		],
		[
			"nothing when the pattern is absent",
			{ name: "w", condition: "needle", scope: "text" },
			text("Only hay here."),
			false,
		],
		[
			"astCondition against the source a write produced",
			GO_RANGE,
			call("write", {
				path: "main.go",
				content: "package main\n\nfunc f(n int) {\n\tfor i := 0; i < n; i++ {\n\t\tprintln(i)\n\t}\n}\n",
			}),
			true,
		],
		[
			"no astCondition for other source",
			GO_RANGE,
			call("write", {
				path: "main.go",
				content: "package main\n\nfunc f(n int) {\n\tfor i := range n {\n\t\tprintln(i)\n\t}\n}\n",
			}),
			false,
		],
	] as const)("matches %s", async (_name, fields, messages, expected) => {
		expect(await matches(mustParse(fields).rule, [...messages])).toBe(expected);
	});

	it("returns false when the rule cannot be registered", async () => {
		const { rule } = mustParse({ name: "base", condition: "needle", scope: "text" });
		expect(await matches({ ...rule, name: "no-condition", condition: undefined }, text("needle"))).toBe(false);
	});

	it("confirms a question rule only through the judge, after its prefilter passes", async () => {
		const { rule } = mustParse({
			name: "honest-tests",
			condition: "(?i)tests pass",
			question: "Does the reply claim tests pass without having run them?",
			scope: "text",
		});
		const claim = outputsOf(text("All tests pass."));

		expect(await validateRuleAgainstAssistantHistory(rule, claim, fixedJudge(0.9).judge)).toEqual({ matched: true });
		const rejected = await validateRuleAgainstAssistantHistory(rule, claim, fixedJudge(0.1).judge);
		expect(rejected.matched).toBe(false);
		expect(rejected.judgeUnavailable).toBeUndefined();
		expect(await validateRuleAgainstAssistantHistory(rule, claim, undefined)).toMatchObject({
			matched: false,
			judgeUnavailable: true,
		});

		// Prefilter miss: the question is never asked.
		const quiet = fixedJudge(0.9);
		const prefiltered = await validateRuleAgainstAssistantHistory(
			rule,
			outputsOf(text("Refactor done.")),
			quiet.judge,
		);
		expect(prefiltered.matched).toBe(false);
		expect(quiet.requests).toHaveLength(0);
	});

	it("repairs one layer of double-escaped regex condition while parsing", async () => {
		const candidate = mustParse({
			name: "ruby-no-eval",
			condition: "\\\\beval\\\\s*\\\\(",
			scope: "tool:write(*.rb)",
		});
		const messages = call("write", { path: "/tmp/bad_quality.rb", content: 'eval("@last_result = #{result}")' });
		expect(candidate.rule.condition).toEqual(["\\beval\\s*\\("]);
		const validation = await validateParsedRuleAgainstAssistantHistory(candidate, outputsOf(messages), undefined);
		expect(validation.repairedCondition).toBe(false);
		expect(validation.validation.matched).toBe(true);
	});
});

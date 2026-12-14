import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Judge } from "@oh-my-pi/pi-ai";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { compileRuleCondition, type Rule } from "../../capability/rule";
import { buildRuleFromMarkdown, createSourceMeta } from "../../discovery/helpers";
import { judgeRules, TtsrManager, type TtsrOutput } from "../../export/ttsr";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { obfuscateTextWithBoundary } from "../../secrets/side-completion";
import type { TtsrToolInspector } from "../../session/ttsr-outputs";

export interface ParsedGeneratedRule {
	rule: Rule;
	fileContent: string;
}

interface RuleHistoryValidation {
	matched: boolean;
	feedback?: string;
	/** No judge could answer the rule's `question`; regenerating the rule cannot fix that. */
	judgeUnavailable?: boolean;
}

export type OmfgRuleSourceLevel = "project" | "user";

interface GeneratedRulePayload {
	name: string;
	description: string;
	condition?: string[];
	astCondition?: string[];
	question?: string;
	scope: string[];
	body: string;
}

const JSON_FENCE_PATTERN = /```(?:json)?\s*([\s\S]*?)```/i;
/** Most recent in-scope outputs a `question` rule is judged against during validation. */
const MAX_JUDGED_VALIDATION_OUTPUTS = 8;
const IGNORED_CONDITION_HINTS: Record<string, true> = { tool: true, text: true, any: true, true: true, false: true };

export function extractGeneratedRuleJson(text: string): string | null {
	const trimmed = text.trim();
	const fenced = JSON_FENCE_PATTERN.exec(trimmed)?.[1];
	return (fenced && extractBalancedJsonObject(fenced)) || extractBalancedJsonObject(trimmed);
}

export function sanitizeRuleName(rawName: string): string {
	return rawName
		.trim()
		.toLowerCase()
		.replace(/["'`]/g, "")
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[-_]+|[-_]+$/g, "");
}

export function buildOmfgRuleForPath(
	ruleName: string,
	fileContent: string,
	filePath: string,
	level: OmfgRuleSourceLevel,
): Rule {
	return buildRuleFromMarkdown(ruleName, fileContent, filePath, createSourceMeta("omfg", filePath, level), {
		ruleName,
	});
}

/** Completed assistant outputs in `messages`, as TTSR rules see them. */
export function historyOutputs(messages: readonly AgentMessage[], inspector: TtsrToolInspector): TtsrOutput[] {
	return messages.filter(isAssistantMessage).flatMap(message => inspector.outputs(message));
}

/** Accepts a regex condition as-is, or once-unescaped when only that form compiles. */
function normalizeConditionRegex(condition: string): string | { error: string } {
	try {
		compileRuleCondition(condition);
		return condition;
	} catch (originalError) {
		const repaired = unescapeRegexConditionOnce(condition);
		if (repaired !== condition) {
			try {
				compileRuleCondition(repaired);
				return repaired;
			} catch {}
		}
		return { error: `Invalid condition regex ${JSON.stringify(condition)}: ${errorMessage(originalError)}` };
	}
}

function unescapeRegexConditionOnce(condition: string): string {
	return condition.replace(/\\\\/g, "\\");
}

export function parseGeneratedRule(text: string): ParsedGeneratedRule | { error: string } {
	const jsonText = extractGeneratedRuleJson(text);
	if (!jsonText) return { error: "Missing generated rule JSON object" };

	const payload = parseGeneratedRulePayload(jsonText);
	if ("error" in payload) return payload;

	const ruleName = sanitizeRuleName(payload.name);
	if (ruleName.length === 0) return { error: "Rule name must contain at least one letter or digit" };

	let condition: string[] | undefined;
	if (payload.condition) {
		const normalized = new Set<string>();
		for (const raw of payload.condition) {
			const result = normalizeConditionRegex(raw);
			if (typeof result !== "string") return result;
			normalized.add(result);
		}
		condition = [...normalized];
	}

	const fileContent = assembleRuleMarkdown({ ...payload, name: ruleName, condition });
	let rule: Rule;
	try {
		rule = buildOmfgRuleForPath(ruleName, fileContent, path.join(process.cwd(), `${ruleName}.md`), "project");
	} catch (error) {
		return { error: errorMessage(error) };
	}
	if (!new TtsrManager().addRule(rule)) return { error: "Rule has no valid trigger or reachable scope" };
	return { rule, fileContent };
}

function extractBalancedJsonObject(text: string): string | null {
	const start = text.indexOf("{");
	if (start === -1) return null;

	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const char = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
		} else if (char === '"') {
			inString = true;
		} else if (char === "{") {
			depth++;
		} else if (char === "}" && --depth === 0) {
			return text.slice(start, i + 1);
		}
	}
	return null;
}

function parseGeneratedRulePayload(jsonText: string): GeneratedRulePayload | { error: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(jsonText);
	} catch (error) {
		return { error: `Generated rule JSON is invalid: ${errorMessage(error)}` };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { error: "Generated rule JSON must be an object" };
	}

	const object = parsed as Record<string, unknown>;
	const name = stringField(object, "name");
	if (!name) return { error: "Generated rule JSON must include a non-empty name" };
	const description = stringField(object, "description") ?? stringField(object, "desc");
	if (!description) return { error: "Generated rule JSON must include a non-empty description" };

	const condition = stringArrayField(object, "condition") ?? stringArrayField(object, "cond");
	const astCondition = stringArrayField(object, "astCondition");
	const question = stringField(object, "question");
	if (!condition && !astCondition && !question) {
		return { error: "Generated rule JSON must include a `condition`, `astCondition`, or `question`" };
	}

	const scope = stringArrayField(object, "scope");
	if (!scope) return { error: "Generated rule JSON must include at least one scope" };
	const body = stringField(object, "body");
	if (!body) return { error: "Generated rule JSON must include a non-empty body" };

	return { name, description, condition, astCondition, question, scope, body };
}

/** Trimmed non-empty string, else undefined. */
function stringField(object: Record<string, unknown>, key: string): string | undefined {
	const value = object[key];
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

/** A string or string array, trimmed, de-duplicated and non-empty, else undefined. */
function stringArrayField(object: Record<string, unknown>, key: string): string[] | undefined {
	const value = object[key];
	const raw: unknown[] = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
	const items = new Set<string>();
	for (const item of raw) {
		const trimmed = typeof item === "string" ? item.trim() : "";
		if (trimmed) items.add(trimmed);
	}
	return items.size > 0 ? [...items] : undefined;
}

function assembleRuleMarkdown(payload: GeneratedRulePayload): string {
	const lines = ["---", `name: ${payload.name}`, `description: ${JSON.stringify(payload.description)}`];
	if (payload.condition) lines.push(`condition: ${formatFrontmatterStringArray(payload.condition)}`);
	if (payload.astCondition) lines.push(`astCondition: ${formatFrontmatterStringArray(payload.astCondition)}`);
	if (payload.question) lines.push(`question: ${JSON.stringify(payload.question)}`);
	lines.push(
		`scope: ${formatFrontmatterStringArray(payload.scope)}`,
		"---",
		"",
		payload.body.trim().replace(/\r\n?/g, "\n"),
	);
	return lines.join("\n");
}

function formatFrontmatterStringArray(values: readonly string[]): string {
	return values.length === 1 ? JSON.stringify(values[0]) : `[${values.map(v => JSON.stringify(v)).join(", ")}]`;
}

/**
 * Check a rule against earlier assistant outputs the way TTSR would evaluate
 * them live: `condition`/`astCondition` must match an in-scope output; a
 * `question` rule must pass its scope/prefilter and get a yes from `judge` on
 * one of the most recent in-scope outputs.
 */
export async function validateRuleAgainstAssistantHistory(
	rule: Rule,
	outputs: readonly TtsrOutput[],
	judge: Judge | undefined,
	obfuscator?: SecretObfuscator,
): Promise<RuleHistoryValidation> {
	const manager = new TtsrManager();
	if (!manager.addRule(rule)) {
		return {
			matched: false,
			feedback: "TTSR rejected the rule: it has no valid trigger or its scope cannot reach any stream.",
		};
	}
	if (rule.question !== undefined) {
		return validateQuestionRule(rule, rule.question, manager, outputs, judge, obfuscator);
	}

	const matches: TtsrOutput[] = [];
	for (const output of outputs) {
		if (output.content.length === 0) continue;
		manager.resetBuffer();
		if (
			manager.checkSnapshot(output.content, output.context).length > 0 ||
			(await manager.checkAstSnapshot(output.content, output.context)).length > 0
		) {
			matches.push(output);
		}
	}
	if (matches.length === 0) return { matched: false, feedback: buildNoMatchFeedback(rule, outputs) };
	const scopeFeedback = buildScopeFeedback(rule, matches);
	return scopeFeedback ? { matched: false, feedback: scopeFeedback } : { matched: true };
}

async function validateQuestionRule(
	rule: Rule,
	question: string,
	manager: TtsrManager,
	outputs: readonly TtsrOutput[],
	judge: Judge | undefined,
	obfuscator?: SecretObfuscator,
): Promise<RuleHistoryValidation> {
	const reachable: TtsrOutput[] = [];
	for (const output of outputs) {
		if ((await manager.judgedCandidates(output.content, output.context)).length > 0) reachable.push(output);
	}
	if (reachable.length === 0) return { matched: false, feedback: buildNoMatchFeedback(rule, outputs) };
	if (!judge) {
		return {
			matched: false,
			judgeUnavailable: true,
			feedback: "No judge model is available (see `ttsr.judge`), so the question could not be confirmed.",
		};
	}

	const recent = reachable.slice(-MAX_JUDGED_VALIDATION_OUTPUTS);
	let verdicts: Rule[][];
	try {
		verdicts = await Promise.all(
			recent.map(output => {
				const safeOutput = obfuscator?.obfuscates()
					? { ...output, content: obfuscateTextWithBoundary(obfuscator, output.content) }
					: output;
				return judgeRules(judge, safeOutput, [{ rule, question }]);
			}),
		);
	} catch (error) {
		return { matched: false, judgeUnavailable: true, feedback: `The judge failed: ${errorMessage(error)}` };
	}
	if (verdicts.some(flagged => flagged.length > 0)) return { matched: true };
	const subjects = recent.map(output => output.subject).join(", ");
	return {
		matched: false,
		feedback: `The judge answered no to question ${JSON.stringify(question)} for every in-scope output checked (${subjects}). Rephrase the question so the offending output clearly answers yes, or prefer a \`condition\`/\`astCondition\` if the offending output has a literal or structural signature.`,
	};
}

/** Validates `candidate`; on a miss, retries once with its conditions unescaped and keeps that repair if it matches. */
export async function validateParsedRuleAgainstAssistantHistory(
	candidate: ParsedGeneratedRule,
	outputs: readonly TtsrOutput[],
	judge: Judge | undefined,
	obfuscator?: SecretObfuscator,
): Promise<{ candidate: ParsedGeneratedRule; validation: RuleHistoryValidation; repairedCondition: boolean }> {
	const validation = await validateRuleAgainstAssistantHistory(candidate.rule, outputs, judge, obfuscator);
	const repaired = validation.matched ? undefined : repairEscapedConditions(candidate);
	if (repaired) {
		const repairedValidation = await validateRuleAgainstAssistantHistory(repaired.rule, outputs, judge, obfuscator);
		if (repairedValidation.matched) {
			return { candidate: repaired, validation: repairedValidation, repairedCondition: true };
		}
	}
	return { candidate, validation, repairedCondition: false };
}

function repairEscapedConditions({ rule }: ParsedGeneratedRule): ParsedGeneratedRule | undefined {
	const { condition: original, scope } = rule;
	if (!original?.length || !scope?.length) return undefined;
	const condition = original.map(unescapeRegexConditionOnce);
	if (condition.every((value, i) => value === original[i])) return undefined;

	const fileContent = assembleRuleMarkdown({
		name: rule.name,
		description: rule.description ?? rule.name,
		condition,
		astCondition: rule.astCondition,
		question: rule.question,
		scope,
		body: rule.content,
	});
	const level = rule._source.level === "user" ? "user" : "project";
	return { rule: buildOmfgRuleForPath(rule.name, fileContent, rule.path, level), fileContent };
}

function describeTriggers(rule: Rule): string {
	const parts: string[] = [];
	if (rule.condition) parts.push(`condition ${formatRuleList(rule.condition)}`);
	if (rule.astCondition) parts.push(`astCondition ${formatRuleList(rule.astCondition)}`);
	if (rule.question) parts.push(`question ${JSON.stringify(rule.question)}`);
	return parts.join(" / ");
}

function buildNoMatchFeedback(rule: Rule, outputs: readonly TtsrOutput[]): string {
	const lines = [
		rule.question
			? `No assistant output within scope ${formatRuleList(rule.scope)} passed ${describeTriggers(rule)}; the question was never asked.`
			: `No assistant output matched ${describeTriggers(rule)} within scope ${formatRuleList(rule.scope)}.`,
	];
	if (outputs.length === 0) {
		lines.push("No assistant replies, reasoning, or tool calls were available to check.");
		return lines.join("\n");
	}

	const hints = extractConditionHints([...(rule.condition ?? []), ...(rule.astCondition ?? [])]);
	const shown = outputs.slice(0, 5);
	lines.push("Checked outputs:");
	for (const output of shown) {
		lines.push(`- ${output.subject}: ${JSON.stringify(excerptForOutput(output.content, hints))}`);
	}
	if (outputs.length > shown.length) lines.push(`- ... ${outputs.length - shown.length} more output(s)`);
	lines.push(
		'edit/write calls are checked as the written source text; other tool calls as serialized JSON arguments, where quotes appear escaped (\\").',
		"If the trigger looks right, fix the scope so it reaches the offending tool and file glob.",
	);
	return lines.join("\n");
}

/** Feedback when a trigger matched a file-specific tool call but the scope is broader than it (bare tool, or text). */
function buildScopeFeedback(rule: Rule, matches: readonly TtsrOutput[]): string | undefined {
	let toolMatch: TtsrOutput | undefined;
	let recommendedScope = "";
	for (const match of matches) {
		const { source, toolName, filePaths } = match.context;
		const glob = source === "tool" && toolName ? extensionGlob(filePaths) : undefined;
		if (glob) {
			toolMatch = match;
			recommendedScope = `tool:${toolName}(${glob})`;
			break;
		}
	}
	if (!toolMatch) return undefined;

	const tokens = (rule.scope ?? []).map(token => token.trim().toLowerCase());
	const problems: string[] = [];
	if (tokens.length === 0 || tokens.some(token => token === "tool" || token === "toolcall")) {
		problems.push(`scope ${formatRuleList(rule.scope)} is broader than the matching file-specific tool call`);
	}
	if (tokens.includes("text")) {
		problems.push("scope includes `text`, but the offending content was confirmed in tool arguments");
	}
	if (problems.length === 0) return undefined;

	return `The trigger matched the ${toolMatch.subject}, but ${problems.join("; ")}. Use a narrow scope such as ${JSON.stringify(
		recommendedScope,
	)} and do not repeat the failed scope ${formatRuleList(rule.scope)}.`;
}

function extensionGlob(filePaths: readonly string[] | undefined): string | undefined {
	for (const filePath of filePaths ?? []) {
		const extension = path.extname(filePath.replaceAll("\\", "/")).toLowerCase();
		if (extension.length > 1) return `*${extension}`;
	}
	return undefined;
}

function formatRuleList(values: readonly string[] | undefined): string {
	return values?.length ? values.map(value => JSON.stringify(value)).join(", ") : "<default>";
}

function extractConditionHints(conditions: readonly string[]): string[] {
	const hints = new Set<string>();
	for (const condition of conditions) {
		for (const match of condition.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? []) {
			const normalized = match.toLowerCase();
			if (!Object.hasOwn(IGNORED_CONDITION_HINTS, normalized)) hints.add(normalized);
		}
	}
	return [...hints];
}

/** Whitespace-collapsed excerpt of `text`, centred on the earliest hint when it is too long. */
function excerptForOutput(text: string, hints: readonly string[]): string {
	const normalized = text.replace(/\s+/g, " ");
	if (normalized.length <= 260) return normalized;

	const lower = normalized.toLowerCase();
	const indexes = hints.map(hint => lower.indexOf(hint)).filter(index => index !== -1);
	if (indexes.length === 0) return `${normalized.slice(0, 260)}…`;

	const bestIndex = Math.min(...indexes);
	const start = Math.max(0, bestIndex - 120);
	const end = Math.min(normalized.length, bestIndex + 140);
	return `${start > 0 ? "…" : ""}${normalized.slice(start, end)}${end < normalized.length ? "…" : ""}`;
}

function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
	const candidate = message as { role?: unknown; content?: unknown };
	return candidate.role === "assistant" && Array.isArray(candidate.content);
}

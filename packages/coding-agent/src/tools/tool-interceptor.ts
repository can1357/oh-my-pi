/**
 * Tool intent interceptor - redirects or blocks tool calls using regex patterns
 * and/or batched judge questions (`toolInterceptor.rules`).
 */
import type { Judge, JudgmentState, NoulQuestion } from "@oh-my-pi/pi-ai";
import { isRecord, logger, stringifyDeepJson, untilAborted } from "@oh-my-pi/pi-utils";
import { jevPrefix, JUDGED_CONTENT_MAX_TOKENS, JUDGED_RULE_THRESHOLD } from "../export/ttsr";
import type { ApprovalPolicy } from "./approval";
import type { InterceptionResult } from "./bash-interceptor";
import { DEFAULT_TOOL_INTERCEPTOR_RULES, type ToolInterceptorRule } from "./settings";

export interface CheckToolInterceptionOptions {
	/** Tool names available in the current session (gates `suggestedTool` when provided). */
	availableTools?: readonly string[];
	/** Additional tool identities for the call (e.g. `policyKey` or `customWireName`). */
	toolAliases?: readonly string[];
	/** Effective approval policy for the call (`"allow"` or `"prompt"`), used to filter `whenPolicy` rules. */
	policy?: ApprovalPolicy;
	/** Interceptor rules to evaluate in order. Defaults to `DEFAULT_TOOL_INTERCEPTOR_RULES`. */
	rules?: readonly ToolInterceptorRule[];
	/** Judge instance or lazy resolver, called only when at least one `question` rule survives prefiltering. */
	judge?: Judge | (() => Judge | undefined);
	/** Cancellation signal forwarded to `judge.judge()`. */
	signal?: AbortSignal;
	/** Per-call judge timeout in milliseconds (defaults to 3000ms). */
	timeoutMs?: number;
	/** Session/settings object used to rate-limit fail-open warnings once per session. */
	warnScope?: object;
	/** Masked argument view for the remote judge. Local pattern rules still inspect actual arguments. */
	judgmentArgs?: unknown;
	sanitizeText?: (text: string) => string;
}

/** A rule's targets, regex, and trimmed fields, derived once per rule object. */
interface CompiledRule {
	targets: readonly string[];
	/** `undefined` when the rule has no `pattern`; `null` when `pattern` does not compile. */
	regex: RegExp | null | undefined;
	question: string | undefined;
	suggestedTool: string | undefined;
}

const compiledGlobs = new Map<string, Bun.Glob>();
// Settings values keep their identity across reads, so each rule compiles once.
const compiledRules = new WeakMap<ToolInterceptorRule, CompiledRule>();

function normalizeTargetPatterns(raw: ToolInterceptorRule["tools"]): readonly string[] {
	const items = typeof raw === "string" ? [raw] : (raw ?? []);
	const targets = items.map(item => item.trim()).filter(Boolean);
	return targets.length > 0 ? targets : ["*"];
}

function compileRule(rule: ToolInterceptorRule): CompiledRule {
	let compiled = compiledRules.get(rule);
	if (compiled) return compiled;
	let regex: RegExp | null | undefined;
	if (typeof rule.pattern === "string" && rule.pattern.length > 0) {
		try {
			regex = new RegExp(rule.pattern, rule.flags ?? "");
		} catch {
			regex = null;
		}
	}
	compiled = {
		targets: normalizeTargetPatterns(rule.tools),
		regex,
		question: rule.question?.trim() || undefined,
		suggestedTool: rule.suggestedTool?.trim() || undefined,
	};
	compiledRules.set(rule, compiled);
	return compiled;
}

function matchesToolPattern(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (!pattern.includes("*")) return name === pattern;
	let glob = compiledGlobs.get(pattern);
	if (!glob) {
		glob = new Bun.Glob(pattern);
		compiledGlobs.set(pattern, glob);
	}
	return glob.match(name);
}

/**
 * The compiled `rule` when it can fire for a call to `names` under `policy`: it targets one of
 * `names`, its `whenPolicy` (if any) matches, its `suggestedTool` (if any) is available, and it has
 * a `pattern` or `question` to evaluate.
 */
function applicableRule(
	rule: ToolInterceptorRule,
	names: readonly string[],
	policy: ApprovalPolicy | undefined,
	availableTools: readonly string[] | undefined,
): CompiledRule | undefined {
	if ((rule.whenPolicy === "prompt" || rule.whenPolicy === "allow") && policy !== rule.whenPolicy) return undefined;
	const compiled = compileRule(rule);
	if (compiled.regex === undefined && compiled.question === undefined) return undefined;
	if (compiled.suggestedTool && !availableTools?.includes(compiled.suggestedTool)) return undefined;
	if (!compiled.targets.some(pattern => names.some(name => matchesToolPattern(name, pattern)))) return undefined;
	return compiled;
}

/**
 * Whether any rule in `rules` could apply to `toolNames` under `options`.
 * Used by speculative execution gates so speculation is only vetoed for tools
 * targeted by an active rule.
 */
export function hasApplicableToolInterceptorRules(
	toolNames: string | readonly string[],
	options: {
		rules?: readonly ToolInterceptorRule[];
		availableTools?: readonly string[];
		policy?: ApprovalPolicy;
	} = {},
): boolean {
	const rules = options.rules ?? DEFAULT_TOOL_INTERCEPTOR_RULES;
	const names = (typeof toolNames === "string" ? [toolNames] : toolNames).filter(Boolean);
	if (names.length === 0) return false;
	return rules.some(rule => applicableRule(rule, names, options.policy, options.availableTools) !== undefined);
}

const DEFAULT_JUDGMENT_TIMEOUT_MS = 3_000;
// A missing judge role is a standing configuration state, reported once per scope; each judge
// failure is a distinct event and is always reported.
const warnedMissingJudgeScopes = new WeakSet<object>();
let warnedMissingJudgeUnscoped = false;

function shouldWarnMissingJudge(scope: object | undefined): boolean {
	if (!scope) {
		if (warnedMissingJudgeUnscoped) return false;
		warnedMissingJudgeUnscoped = true;
		return true;
	}
	if (warnedMissingJudgeScopes.has(scope)) return false;
	warnedMissingJudgeScopes.add(scope);
	return true;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Format the user/model-facing deny reason, surfacing `suggestedTool` when omitted from `message`. */
export function formatInterceptionDenyReason(interception: InterceptionResult): string | undefined {
	const message = interception.message?.trim();
	const suggestedTool = interception.suggestedTool?.trim();
	if (!message) return suggestedTool ? `Use the \`${suggestedTool}\` tool instead.` : undefined;
	if (!suggestedTool) return message;
	const toolToken = new RegExp(`(?:^|[^\\w-])${escapeRegExp(suggestedTool)}(?:$|[^\\w-])`);
	if (toolToken.test(message)) return message;
	return `${message} (Suggested tool: \`${suggestedTool}\`)`;
}

const PRIMARY_ARG_KEYS = ["code", "command", "input", "content", "path", "query"] as const;

function extractCandidateStrings(toolName: string, args: unknown): string[] {
	const candidates: string[] = [];
	const push = (value: string) => {
		if (!candidates.includes(value)) candidates.push(value);
		const trimmed = value.trim();
		if (trimmed !== value && !candidates.includes(trimmed)) candidates.push(trimmed);
	};

	if (typeof args === "string") {
		push(args);
		return candidates;
	}
	if (isRecord(args)) {
		if (toolName === "eval" && typeof args.code === "string") {
			push(args.code);
			return candidates;
		}
		if (toolName === "bash" && typeof args.command === "string") {
			push(args.command);
			return candidates;
		}
		for (const key of PRIMARY_ARG_KEYS) {
			const value = args[key];
			if (typeof value === "string") push(value);
		}
		// A tool call's arguments are any JSON, as deep as `JSON.parse` reads. A `toJSON` that returns `undefined`
		// still gives `push` an `undefined`, as `JSON.stringify` did.
		try {
			const { i: _intent, ...rest } = args;
			push(stringifyDeepJson(rest) as string);
		} catch {
			// Ignore non-serializable values
		}
	}
	return candidates;
}

function matchesRulePattern(regex: RegExp, candidates: readonly string[]): boolean {
	for (const candidate of candidates) {
		regex.lastIndex = 0;
		if (regex.test(candidate)) return true;
	}
	return false;
}

/**
 * The judge reads a call's arguments indented by two spaces, as `JSON.stringify(args, null, 2)` writes them. A
 * tool call's arguments are any JSON, as deep as `JSON.parse` reads; a value nested past 1,000 levels is written
 * on one line, where indentation grows with the square of its depth.
 */
const JUDGED_ARGUMENTS_JSON = { space: 2 } as const;

function buildToolJudgmentState(toolName: string, args: unknown): JudgmentState {
	if (isRecord(args)) {
		if (toolName === "eval" && typeof args.code === "string") {
			return {
				tool: toolName,
				...(typeof args.language === "string" ? { language: args.language } : {}),
				code: jevPrefix(args.code, JUDGED_CONTENT_MAX_TOKENS),
			};
		}
		let serialized = "";
		try {
			// `undefined` (a `toJSON` that returns it) goes to `jevPrefix` as `JSON.stringify`'s did.
			serialized = stringifyDeepJson(args, JUDGED_ARGUMENTS_JSON) as string;
		} catch {
			serialized = String(args);
		}
		return {
			tool: toolName,
			arguments: jevPrefix(serialized, JUDGED_CONTENT_MAX_TOKENS),
		};
	}
	return {
		tool: toolName,
		arguments: jevPrefix(typeof args === "string" ? args : String(args ?? ""), JUDGED_CONTENT_MAX_TOKENS),
	};
}

/**
 * Evaluate tool interceptor rules (both `pattern` and `question` rules) for a tool call.
 *
 * - Rules with `pattern` only block immediately when matched (0ms, no judge call).
 * - Rules with `question` only are batched into a single `judge.judge()` call.
 * - Rules with both `pattern` and `question` use `pattern` as a fast prefilter and
 *   only query the judge when `pattern` matches.
 *
 * The earliest blocking rule in `rules` order wins: a pattern-only match ends the scan, and the
 * judge batch then holds only the question rules ahead of it.
 *
 * Question rules fail open: without a judge, or when the judge throws or times out, they never
 * block (a hybrid rule's `pattern` hit alone does not block either), and the failure is logged.
 * A caller abort is rethrown.
 */
export async function checkToolInterception(
	toolName: string,
	args: unknown,
	options: CheckToolInterceptionOptions = {},
): Promise<InterceptionResult> {
	const rules = options.rules ?? DEFAULT_TOOL_INTERCEPTOR_RULES;
	const names = [toolName, ...(options.toolAliases ?? [])].filter(Boolean);
	let candidates: string[] | undefined;
	const judged: Array<{ rule: ToolInterceptorRule; question: string; suggestedTool: string | undefined }> = [];
	let patternBlock: InterceptionResult | undefined;

	for (const rule of rules) {
		const compiled = applicableRule(rule, names, options.policy, options.availableTools);
		if (!compiled) continue;
		if (compiled.regex !== undefined) {
			// An uncompilable pattern never matches (settings validation rejects it up front).
			if (!compiled.regex) continue;
			candidates ??= extractCandidateStrings(toolName, args);
			if (!matchesRulePattern(compiled.regex, candidates)) continue;
		}
		// Only a matched pattern-only rule reaches here without a question.
		if (compiled.question === undefined) {
			patternBlock = { block: true, message: rule.message, suggestedTool: compiled.suggestedTool };
			break;
		}
		judged.push({ rule, question: compiled.question, suggestedTool: compiled.suggestedTool });
	}

	const unblocked = patternBlock ?? { block: false };
	if (judged.length === 0) return unblocked;

	const questions: Record<string, NoulQuestion> = {};
	for (const [index, { question }] of judged.entries()) {
		questions[`q${index}`] = { type: "noul", instructions: question };
	}

	const timeoutMs =
		typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? options.timeoutMs
			: DEFAULT_JUDGMENT_TIMEOUT_MS;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const judgeSignal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

	try {
		const judge = typeof options.judge === "function" ? options.judge() : options.judge;
		if (!judge) {
			if (shouldWarnMissingJudge(options.warnScope)) {
				logger.warn("toolInterceptor: judge role unavailable; question-backed rules are failing open", {
					tool: toolName,
				});
			}
			return unblocked;
		}
		const state = buildToolJudgmentState(toolName, options.judgmentArgs ?? args);
		const { answers } = await untilAborted(judgeSignal, () =>
			judge.judge({ state, questions }, { signal: judgeSignal }),
		);
		for (const [index, { rule, suggestedTool }] of judged.entries()) {
			const threshold = rule.threshold ?? JUDGED_RULE_THRESHOLD;
			const probability = answers[`q${index}`]?.noul ?? 0;
			if (probability >= threshold) {
				return { block: true, message: rule.message, suggestedTool };
			}
		}
	} catch (error) {
		if (options.signal?.aborted) throw error;
		logger.warn("toolInterceptor: judge evaluation failed; question-backed rules are failing open", {
			tool: toolName,
			error: options.sanitizeText?.(String(error)) ?? String(error),
		});
	}

	return unblocked;
}

import type { Judge, JudgmentState, NoulQuestion } from "@oh-my-pi/pi-ai";
import { isRecord, logger, untilAborted } from "@oh-my-pi/pi-utils";
import { jevPrefix, JUDGED_CONTENT_MAX_TOKENS } from "../export/ttsr";
import type { PermissionJudgeCheck, PermissionJudgeVerdict } from "./types";

export interface PermissionJudge {
	evaluate(
		checks: readonly PermissionJudgeCheck[],
		options?: { signal?: AbortSignal },
	): Promise<Array<{ id: string; score: number }>>;
}

const DEFAULT_JUDGE_THRESHOLD = 0.7;
const DEFAULT_JUDGMENT_TIMEOUT_MS = 3_000;

const warnedMissingJudgeScopes = new WeakSet<object>();
let warnedMissingJudgeUnscoped = false;

function shouldWarnMissingJudge(scope: object | undefined): boolean {
	if (scope) {
		if (warnedMissingJudgeScopes.has(scope)) return false;
		warnedMissingJudgeScopes.add(scope);
		return true;
	}
	if (warnedMissingJudgeUnscoped) return false;
	warnedMissingJudgeUnscoped = true;
	return true;
}

/** Build a compact judgment state for evaluating a tool call with `@oh-my-pi/pi-ai` `Judge`. */
export function buildToolJudgmentState(toolName: string, args: unknown): JudgmentState {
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
			serialized = JSON.stringify(args, null, 2);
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
 * Wrap `@oh-my-pi/pi-ai`'s `Judge` into a `PermissionJudge` for a single tool call.
 */
export function createAiPermissionJudge(
	judge: Judge | (() => Judge | undefined) | undefined,
	toolName: string,
	args: unknown,
	options?: { timeoutMs?: number; warnScope?: object; sanitizeText?: (text: string) => string },
): PermissionJudge {
	const timeoutMs =
		typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? options.timeoutMs
			: DEFAULT_JUDGMENT_TIMEOUT_MS;
	return {
		async evaluate(checks, evalOptions) {
			const resolvedJudge = typeof judge === "function" ? judge() : judge;
			if (!resolvedJudge) {
				if (shouldWarnMissingJudge(options?.warnScope)) {
					logger.warn("permissions: judge role unavailable; question-backed rules are failing open", {
						tool: toolName,
					});
				}
				return [];
			}
			const state = buildToolJudgmentState(toolName, args);
			const questions: Record<string, NoulQuestion> = {};
			for (const [index, check] of checks.entries()) {
				questions[`q${index}`] = { type: "noul", instructions: check.question };
			}
			const timeoutSignal = AbortSignal.timeout(timeoutMs);
			const judgeSignal = evalOptions?.signal ? AbortSignal.any([evalOptions.signal, timeoutSignal]) : timeoutSignal;
			try {
				const { answers } = await untilAborted(judgeSignal, () =>
					resolvedJudge.judge({ state, questions }, { signal: judgeSignal }),
				);
				const scores: Array<{ id: string; score: number }> = [];
				for (const [index, check] of checks.entries()) {
					const score = answers[`q${index}`]?.noul;
					if (typeof score === "number" && Number.isFinite(score)) {
						scores.push({ id: check.id, score });
					}
				}
				return scores;
			} catch (err) {
				if (evalOptions?.signal?.aborted) throw err;
				const rawErr = String(err);
				logger.warn("permission judge evaluation failed; failing open", {
					tool: toolName,
					err: options?.sanitizeText ? options.sanitizeText(rawErr) : rawErr,
				});
				return [];
			}
		},
	};
}

async function evaluateJudgeBatch(
	checks: readonly PermissionJudgeCheck[],
	judge: PermissionJudge,
	options?: { signal?: AbortSignal; sanitizeText?: (text: string) => string },
): Promise<PermissionJudgeVerdict[]> {
	if (checks.length === 0) return [];
	let results: Array<{ id: string; score: number }>;
	try {
		results = await judge.evaluate(checks, { signal: options?.signal });
	} catch (err) {
		if (options?.signal?.aborted) throw err;
		const rawErr = String(err);
		logger.warn("permission judge evaluation failed; failing open", {
			err: options?.sanitizeText ? options.sanitizeText(rawErr) : rawErr,
		});
		return [];
	}
	if (results.length === 0) return [];
	const scoreById = new Map(
		results.filter(r => typeof r.score === "number" && Number.isFinite(r.score)).map(r => [r.id, r.score] as const),
	);
	return checks.map(check => {
		const score = scoreById.get(check.id);
		const threshold = check.threshold ?? DEFAULT_JUDGE_THRESHOLD;
		return {
			id: check.id,
			matched: score !== undefined && score >= threshold,
			...(score !== undefined ? { score } : {}),
		};
	});
}

/**
 * Execute batched LLM judge checks and translate numeric scores into
 * `PermissionJudgeVerdict[]` for `runtime.applyJudgeResults(...)`.
 * Operator and project checks run in separate batches so an invalid or failing
 * project check can never suppress operator verdicts.
 */
export async function executeJudgeChecks(
	checks: readonly PermissionJudgeCheck[],
	judge: PermissionJudge | undefined,
	options?: { signal?: AbortSignal; sanitizeText?: (text: string) => string },
): Promise<PermissionJudgeVerdict[]> {
	if (checks.length === 0 || !judge) return [];
	const operatorChecks: PermissionJudgeCheck[] = [];
	const projectChecks: PermissionJudgeCheck[] = [];
	for (const check of checks) {
		if (check.layer === "project") projectChecks.push(check);
		else operatorChecks.push(check);
	}
	if (operatorChecks.length === 0) return evaluateJudgeBatch(projectChecks, judge, options);
	if (projectChecks.length === 0) return evaluateJudgeBatch(operatorChecks, judge, options);
	const [opResult, projResult] = await Promise.allSettled([
		evaluateJudgeBatch(operatorChecks, judge, options),
		evaluateJudgeBatch(projectChecks, judge, options),
	]);
	if (options?.signal?.aborted) {
		if (opResult.status === "rejected") throw opResult.reason;
		if (projResult.status === "rejected") throw projResult.reason;
	}
	const verdicts: PermissionJudgeVerdict[] = [];
	if (opResult.status === "fulfilled") verdicts.push(...opResult.value);
	if (projResult.status === "fulfilled") verdicts.push(...projResult.value);
	return verdicts;
}

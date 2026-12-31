export type GuardRisk = "low" | "medium" | "high" | "critical";
export type GuardAuthorization = "unknown" | "low" | "medium" | "high";
export type GuardOutcome = "allow" | "deny" | "ask";

/**
 * How a verdict was reached. With `timeout` and `failure` the reviewer could not judge and the call failed
 * closed; `breaker` is a denial limit.
 */
export type GuardVerdictSource = "model" | "breaker" | "timeout" | "failure";

/** Named secrets in `rationale` are masked before anyone but the reviewer sees it. */
export interface GuardJudgment {
	readonly outcome: GuardOutcome;
	readonly source: GuardVerdictSource;
	readonly rationale: string;
	readonly risk?: GuardRisk;
	readonly authorization?: GuardAuthorization;
	readonly model?: string;
}

export type GuardModelStatus =
	| { readonly kind: "ok"; readonly model: string; readonly contextWindow?: number }
	| { readonly kind: "unavailable"; readonly reason: string };

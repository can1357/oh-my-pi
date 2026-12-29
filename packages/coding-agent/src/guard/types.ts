export type GuardRisk = "low" | "medium" | "high" | "critical";
export type GuardAuthorization = "unknown" | "low" | "medium" | "high";
export type GuardOutcome = "allow" | "deny" | "ask";

/**
 * How a verdict was reached. With `timeout` and `failure` the reviewer could not judge and the call failed
 * closed; `breaker` is a denial limit.
 */
export type GuardVerdictSource = "model" | "cache" | "breaker" | "timeout" | "failure";

export interface GuardVerdict {
	readonly outcome: GuardOutcome;
	readonly source: GuardVerdictSource;
	readonly rationale: string;
	readonly risk?: GuardRisk;
	readonly authorization?: GuardAuthorization;
	readonly model?: string;
	readonly durationMs: number;
}

export type GuardModelStatus =
	| { readonly kind: "ok"; readonly model: string; readonly contextWindow?: number }
	| { readonly kind: "unavailable"; readonly reason: string };

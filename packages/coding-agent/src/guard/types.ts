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

export interface GuardDenial {
	readonly id: string;
	readonly toolCallId: string;
	readonly toolName: string;
	/** One-line, sanitized summary of the blocked action for lists; named secrets redacted. */
	readonly summary: string;
	/** Why the reviewer blocked it; named secrets redacted. */
	readonly rationale: string;
	readonly at: number;
}

/** `customType` of the note that tells the agent the user approved a call guard blocked. */
export const GUARD_APPROVAL_MESSAGE_TYPE = "guard-approval";

/** `details` of a {@link GUARD_APPROVAL_MESSAGE_TYPE} message: the denied call the user approved. */
export interface GuardApprovalDetails {
	summary: string;
	toolName: string;
	toolCallId: string;
}

export interface GuardStats {
	readonly reviews: number;
	readonly allowed: number;
	readonly denied: number;
	readonly escalated: number;
	readonly failures: number;
	readonly meanLatencyMs: number;
}

export type GuardModelStatus =
	| { readonly kind: "ok"; readonly model: string; readonly contextWindow?: number }
	| { readonly kind: "unavailable"; readonly reason: string };

/** Session-scoped guard state the UI reads. Owned by the session; never process-global. */
export interface GuardStateView {
	readonly pendingReviews: number;
	readonly stats: GuardStats;
	readonly recentDenials: readonly GuardDenial[];
	/** The reviewer model while the approval mode is `guard`; `undefined` in every other mode. */
	readonly modelStatus: GuardModelStatus | undefined;
	/** The model a review would run on now, whatever the approval mode; reads only. */
	reviewerStatus(): GuardModelStatus;
	/** Allows one identical retry unless a user message, form submission or write has superseded the denial. */
	approveDenial(id: string): boolean;
	/** Returns an unsubscribe function. Fires on every change to the fields above. */
	subscribe(listener: () => void): () => void;
}

/**
 * Session event emitted around every guard review (AgentSession event stream, forwarded like other session
 * events to the interactive event controller, RPC and ACP). `end` carries the verdict; a review that ends in
 * `ask` is followed by the ordinary human approval dock.
 */
export type GuardReviewEvent =
	| {
			readonly type: "guard_review";
			readonly phase: "start";
			readonly toolCallId: string;
			readonly toolName: string;
	  }
	| {
			readonly type: "guard_review";
			readonly phase: "end";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly verdict: GuardVerdict;
	  };

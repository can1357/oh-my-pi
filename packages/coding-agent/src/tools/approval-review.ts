import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import type { ExtensionApprovalPrompt } from "../extensibility/extensions/types";
import type { ApprovalMode, ApprovalOutcome, ApprovalRequestOptions, ApprovalRequestSubject } from "./approval";

export interface ApprovalCall {
	/** The arguments that will run: after `tool_call` rewrites, named secrets masked. */
	readonly args: unknown;
	readonly cwd: string;
	/** True when `args` hides a named secret, so calls that differ only in it look the same. */
	readonly masked: boolean;
}

/**
 * What a reviewer concluded about one approval. `ask` hands the call to a person, or refuses it where nobody
 * can be asked. `via` says how the reviewer got there: a `model` judged the call, a `cache`d verdict repeated,
 * the operator allowed it once, a denial `limit` was reached, the user's input `changed` under the review, or
 * the review ended in a `failure`. A reviewer that did not judge can only ask.
 */
export type ApprovalReview = Readonly<
	| { decision: "allow"; via: "model" | "cache" | "allow-once"; reason: string }
	| { decision: "deny"; via: "model" | "cache"; reason: string }
	| { decision: "ask"; via: "model" | "limit" | "changed" | "failure"; reason: string }
>;

declare const reviewable: unique symbol;

export type ReviewableApproval = Readonly<ApprovalRequestSubject & { tier: ToolTier; call: ApprovalCall }> & {
	readonly [reviewable]: true;
};

export interface ApprovalReviewer {
	readonly mode: ApprovalMode;
	/**
	 * Judge `request` without changing any state, and return the commit that applies the result (a cache
	 * entry, a denial count, a spent allowance) and reports it. The broker calls the commit once,
	 * synchronously, and only while the request is still open, so a review that lost to another answer
	 * leaves no trace. Never rejects for a problem of its own: a reviewer that cannot judge commits to
	 * `ask`. Rejects only with `signal`'s reason.
	 */
	prepare(
		request: ReviewableApproval,
		prompt: ExtensionApprovalPrompt,
		signal: AbortSignal,
	): Promise<() => ApprovalReview>;
}

export function reviewableApproval(
	{ subject, resolved, call }: Pick<ApprovalRequestOptions, "subject" | "resolved" | "call">,
	reviewer: ApprovalReviewer | undefined,
): ReviewableApproval | undefined {
	if (!reviewer || !call || subject.approvalMode !== reviewer.mode || subject.safetyChecks) return undefined;
	if (resolved.policy !== "prompt" || resolved.source !== "mode" || resolved.override) return undefined;
	return { ...subject, tier: resolved.tier, call } as ReviewableApproval;
}

export function reviewRefusal(toolName: string, outcome: ApprovalOutcome, hasUI: boolean): string | undefined {
	if (outcome.by === "reviewer") {
		if (outcome.answer !== "deny") return undefined;
		return (
			`Blocked by reviewer: ${outcome.review.reason}\n` +
			"Do not try to reach the same outcome through a workaround, indirect execution, or a different tool. " +
			"Use a materially safer alternative, or stop and ask the user."
		);
	}
	if (!outcome.review || hasUI) return undefined;
	return (
		`"${toolName}" was not run: the reviewer did not approve it and no interactive UI is available to ask the user.\n` +
		`Reviewer: ${outcome.review.reason}\n` +
		"Do not try to reach the same outcome another way. Stop and ask the user."
	);
}

export function approvalPromptText(prompt: Pick<ExtensionApprovalPrompt, "full" | "review">): string {
	return prompt.review === undefined ? prompt.full : `${prompt.full}\nReviewer: ${prompt.review}`;
}

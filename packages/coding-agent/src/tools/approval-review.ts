import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import type { ExtensionApprovalPrompt } from "../extensibility/extensions/types";
import refusalTemplate from "../prompts/tools/approval-review-refused.md" with { type: "text" };
import type {
	ApprovalMode,
	ApprovalOutcome,
	ApprovalRequestOptions,
	ApprovalRequestSubject,
	ResolvedApproval,
} from "./approval";

export interface ApprovalCall {
	/** The arguments that will run: after `tool_call` rewrites, named secrets masked. */
	readonly args: unknown;
	readonly cwd: string;
	/** True when `args` hides a named secret, so calls that differ only in it look the same. */
	readonly masked: boolean;
	/** Files this call may change, omitted when the arguments hide a named secret. */
	readonly targets?: readonly string[];
}

/**
 * What a reviewer concluded about one approval. `ask` hands the call to a person, or refuses it where nobody
 * can be asked. `via` says how the reviewer got there: a `model` judged the call, a `cache`d verdict repeated,
 * the operator allowed it once, a denial `limit` was reached, the user's input `changed` under the review, or
 * the review ended in a `timeout` or another `failure`. A reviewer that did not judge can only ask.
 */
export type ApprovalReview = Readonly<
	| { decision: "allow"; via: "model" | "cache" | "allow-once"; reason: string }
	| { decision: "deny"; via: "model" | "cache"; reason: string }
	| { decision: "ask"; via: "model" | "limit" | "changed" | "timeout" | "failure"; reason: string }
>;

declare const reviewable: unique symbol;

export type ReviewableApproval = Readonly<ApprovalRequestSubject & { tier: ToolTier; call: ApprovalCall }> & {
	readonly [reviewable]: true;
};

export interface ApprovalReviewer {
	readonly mode: ApprovalMode;
	/** Instruction files loaded by this session, including their imports. */
	instructionFiles?(): readonly string[];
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
	/**
	 * Review calls again after a denial `limit` handed one over: the user approved it, or it was refused
	 * because nobody could be asked.
	 */
	limitLifted?(): void;
}

export function isReviewableApproval(
	mode: ApprovalMode,
	resolved: ResolvedApproval,
	reviewer: ApprovalReviewer | undefined,
): boolean {
	return reviewer?.mode === mode && resolved.policy === "prompt" && resolved.source === "mode" && !resolved.override;
}

export function reviewableApproval(
	{ subject, resolved, call }: Pick<ApprovalRequestOptions, "subject" | "resolved" | "call">,
	reviewer: ApprovalReviewer | undefined,
): ReviewableApproval | undefined {
	if (!call || subject.safetyChecks) return undefined;
	if (!isReviewableApproval(subject.approvalMode, resolved, reviewer)) return undefined;
	return { ...subject, tier: resolved.tier, call } as ReviewableApproval;
}

export function reviewRefusal(toolName: string, outcome: ApprovalOutcome, hasUI: boolean): string | undefined {
	if (outcome.answer !== "deny" || !outcome.review) return undefined;
	const denied = outcome.by === "reviewer";
	if (!denied && hasUI) return undefined;
	const { reason, via } = outcome.review;
	return prompt.render(refusalTemplate, { denied, timedOut: via === "timeout", tool: toolName, reason }).trim();
}

export function approvalPromptText(prompt: Pick<ExtensionApprovalPrompt, "full" | "review">): string {
	return prompt.review === undefined ? prompt.full : `${prompt.full}\nReviewer: ${prompt.review}`;
}

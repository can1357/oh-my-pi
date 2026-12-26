/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Guard in the transcript.
 *
 * - On a tool card: the review under way, the reviewer's allow as a compact mark, its deny as the
 *   "Blocked by guard" card. A live card takes its state from the session's `guard_review`
 *   events and a rebuilt one from the session's approval records ({@link guardVerdicts}), so
 *   both draw the same card.
 * - {@link GuardApprovalNotice}: the line left where the user allowed a blocked call once.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration, isRecord } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspToolProps } from "@oh-my-pi/pi-wire";
import type { GuardVerdict } from "../../guard/types";
import { sanitizeDisplayLine } from "../../extensibility/inventory/display-text";
import type { ToolActivity, ToolView } from "../tools/contract";
import { StatusBlock } from "./messages/notices";

/** Only live events include the model's risk assessment, name and latency. */
export type GuardResult = Pick<GuardVerdict, "outcome" | "rationale"> & Partial<GuardVerdict>;
export type GuardState = "reviewing" | GuardResult;

/** The mark a reviewed call's card carries: the review under way, or the reviewer's allow. */
export type GuardMark = { readonly state: "reviewing" } | { readonly state: "allowed"; readonly rationale: string };

/** Terminal facts of a blocked call's card (the `guard-blocked` look). */
export type GuardBlockedTerm = {
	readonly look: "guard-blocked";
	readonly action: ToolActivity;
	readonly rationale: string;
	/** How the verdict was reached: risk, authorization, model, time. */
	readonly facts: readonly string[];
};

export const GUARD_BLOCKED_TITLE = "Blocked by guard";

/** Whether the reviewer denied the call. */
export function isGuardDeny(review: GuardState | undefined): review is GuardResult & { outcome: "deny" } {
	return typeof review === "object" && review.outcome === "deny";
}

/** The mark `review` leaves on a card; none for a deny (its own card) or an escalation (the approval prompt). */
export function guardMark(review: GuardState | undefined): GuardMark | undefined {
	if (review === "reviewing") return { state: "reviewing" };
	if (review?.outcome !== "allow") return undefined;
	return { state: "allowed", rationale: sanitizeDisplayLine(review.rationale) };
}

/** A native tool badge shows the rationale as its tooltip. */
export function guardBadge(mark: GuardMark): NonNullable<TspToolProps["badges"]>[number] {
	if (mark.state === "reviewing") return { text: "guard: reviewing", tone: "accent" };
	return { text: "guard ✓", tone: "muted", ...(mark.rationale ? { title: mark.rationale } : {}) };
}

function verdictFacts(verdict: GuardResult): string[] {
	const facts: string[] = [];
	if (verdict.risk) facts.push(`risk ${verdict.risk}`);
	if (verdict.authorization) facts.push(`authorization ${verdict.authorization}`);
	if (verdict.source === "cache") facts.push("same call denied earlier");
	if (verdict.source === "breaker") facts.push("denial limit reached");
	if (verdict.model) facts.push(sanitizeDisplayLine(verdict.model));
	if (verdict.durationMs !== undefined && verdict.durationMs > 0) facts.push(formatDuration(verdict.durationMs));
	return facts;
}

/** The card of a call the reviewer denied: what was attempted and why it was blocked. */
export function guardBlockedView(action: ToolActivity, verdict: GuardResult, expanded: boolean): ToolView {
	const rationale = sanitizeDisplayLine(verdict.rationale);
	const facts = verdictFacts(verdict);
	const term: GuardBlockedTerm = { look: "guard-blocked", action, rationale, facts };
	return {
		head: {
			title: GUARD_BLOCKED_TITLE,
			target: action.detail ? `${action.label}: ${action.detail}` : action.label,
			targetKind: "text",
		},
		tone: "warning",
		body: [
			<text key="rationale" role="omp.guard.rationale" wrap="word" text={rationale} />,
			expanded && facts.length > 0 && (
				<text key="facts" role="omp.guard.facts" wrap="word" spans={[{ t: facts.join(" · "), s: "dim" }]} />
			),
		],
		term,
	};
}

/** The call a `guard-approval` message allowed, from the message's details; empty when it names none. */
export function guardApprovalSummary(details: unknown): string {
	return isRecord(details) && typeof details.summary === "string" ? sanitizeDisplayLine(details.summary) : "";
}

/**
 * The user allowed a blocked call once (`/guard denials`): one compact line naming the call. The
 * message's content is the note the agent reads, which the transcript does not show.
 */
export function GuardApprovalNotice(props: { details: unknown }): JSXNode {
	const summary = guardApprovalSummary(props.details);
	const symbols = currentTheme().symbols;
	const message: TspSpan[] = [{ t: "Allowed once" }];
	if (summary) message.push({ t: " · ", s: "dim" }, { t: summary, s: "dim" });
	return (
		<StatusBlock
			rows={[
				{
					parts: [
						{ text: `${symbols.symbol("status.success")} Allowed once`, color: "success" },
						summary ? { text: `${symbols.symbol("format.dash")} ${summary}`, color: "dim" } : undefined,
					],
					native: { tone: "success", message },
				},
			]}
		/>
	);
}

/** A session entry as the approval records are read from it. */
type RecordEntry = { readonly type: string; readonly customType?: string; readonly data?: unknown };

/** `entry`'s verdict and call when it records guard's own allow or deny (`tool_approval_resolved`). */
export function guardVerdictOf(
	entry: RecordEntry,
): { readonly toolCallId: string; readonly verdict: GuardResult } | undefined {
	if (entry.type !== "custom" || entry.customType !== "tool_approval_resolved" || !isRecord(entry.data))
		return undefined;
	const { toolCallId, by, approved, review } = entry.data;
	if (by !== "reviewer" || typeof toolCallId !== "string" || !isRecord(review)) return undefined;
	const { decision, reason, via } = review;
	if (decision !== "allow" && decision !== "deny") return undefined;
	if (typeof reason !== "string" || approved !== (decision === "allow")) return undefined;
	if (via !== "model" && via !== "cache" && !(via === "allow-once" && approved)) return undefined;
	return {
		toolCallId,
		verdict: { outcome: decision, rationale: reason, ...(via === "cache" ? { source: "cache" } : {}) },
	};
}

/** The reviewer's allow and deny verdicts by call id, as `entries` recorded them: what a rebuilt transcript marks its cards with. */
export function guardVerdicts(entries: readonly RecordEntry[]): Map<string, GuardResult> {
	const verdicts = new Map<string, GuardResult>();
	for (const entry of entries) {
		const recorded = guardVerdictOf(entry);
		if (recorded) verdicts.set(recorded.toolCallId, recorded.verdict);
	}
	return verdicts;
}

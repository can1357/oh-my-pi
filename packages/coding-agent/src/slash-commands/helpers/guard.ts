import { formatDuration } from "@oh-my-pi/pi-utils";
import type { GuardDenial } from "../../guard/types";
import { sanitizeDisplayLine } from "../../extensibility/inventory/display-text";
import type { AgentSession } from "../../session/agent-session";
import type { ApprovalMode } from "../../tools/approval";
import { cfgToolsApprovalMode } from "../../tools/settings";
import { toggleTarget } from "./spec-handlers";

/** The session surface guard commands read and drive. */
export type GuardSession = Pick<
	AgentSession,
	"approvalMode" | "approvalModePinned" | "setApprovalMode" | "guard" | "settings"
>;

/** The order `app.approvalMode.cycle` steps through: most asking first. */
export const APPROVAL_MODE_CYCLE: readonly ApprovalMode[] = [
	"always-ask",
	"always-ask-cached",
	"write",
	"guard",
	"yolo",
];

export const APPROVAL_MODE_NOTES: Readonly<Record<ApprovalMode, string>> = {
	"always-ask": "asks before every write and exec call",
	"always-ask-cached": "asks before file reads, writes and exec calls, and can remember answers",
	write: "asks before exec calls",
	guard: "a second model checks risky tool calls and blocks serious harm",
	yolo: "auto-approves all tools unless a policy blocks or asks",
};

/** One line naming `mode` and what it asks for. */
export function describeApprovalMode(mode: ApprovalMode): string {
	return `Approval mode: ${mode} (${APPROVAL_MODE_NOTES[mode]})`;
}

/** What a session started with `--yolo` (`--auto-approve`) answers to every request for another mode. */
const PINNED_YOLO =
	"Approval mode is pinned to yolo: this session was started with --yolo (--auto-approve), which approves every call.";

/** The mode guard replaced in each session, however guard was reached here: what turning it off returns to. */
const modeBeforeGuard = new WeakMap<GuardSession, ApprovalMode>();

/** Move the session to `mode`, remembering the mode guard replaces. */
function switchApprovalMode(session: GuardSession, mode: ApprovalMode): void {
	if (mode !== "guard") modeBeforeGuard.delete(session);
	else if (session.approvalMode !== "guard") modeBeforeGuard.set(session, session.approvalMode);
	session.setApprovalMode(mode);
}

/** The mode the user's configuration sets beneath this session's runtime override (`--approval-mode`, `/guard`). */
function configuredApprovalMode(session: GuardSession): ApprovalMode {
	const configured = session.settings.operatorUnderlyingValue(cfgToolsApprovalMode);
	return APPROVAL_MODE_CYCLE.find(mode => mode === configured) ?? cfgToolsApprovalMode.default;
}

/** Step the session to the next approval mode of {@link APPROVAL_MODE_CYCLE}; returns the line saying where it is now. */
export function cycleApprovalMode(session: GuardSession): string {
	if (session.approvalModePinned) return PINNED_YOLO;
	const at = APPROVAL_MODE_CYCLE.indexOf(session.approvalMode);
	const next = APPROVAL_MODE_CYCLE[(at + 1) % APPROVAL_MODE_CYCLE.length]!;
	switchApprovalMode(session, next);
	return describeApprovalMode(next);
}

/**
 * Turn guard on or off for the session and return the mode it is in afterwards. Off returns to
 * the mode guard replaced; a session that started in guard mode returns to its configured mode, or
 * `always-ask` when that is guard too.
 */
function setGuard(session: GuardSession, enable: boolean): ApprovalMode {
	const current = session.approvalMode;
	if (enable === (current === "guard")) return current;
	if (enable) {
		switchApprovalMode(session, "guard");
		return session.approvalMode;
	}
	const previous = modeBeforeGuard.get(session) ?? configuredApprovalMode(session);
	switchApprovalMode(session, previous === "guard" ? "always-ask" : previous);
	return session.approvalMode;
}

/** The reviewer model line: its name, or why none can run. */
function reviewerLine(session: GuardSession): string {
	const status = session.guard.modelStatus ?? session.guard.reviewerStatus();
	if (status.kind === "ok") return `Reviewer: ${sanitizeDisplayLine(status.model)}`;
	return `Reviewer: unavailable (${sanitizeDisplayLine(status.reason)}); risky calls ask you instead`;
}

/** `/permissions [mode]`: report or switch the session's approval mode. */
export function permissionsReply(args: string, session: GuardSession, tui: boolean): string | undefined {
	const arg = args.trim().toLowerCase();
	const mode = APPROVAL_MODE_CYCLE.find(mode => mode === arg);
	if (arg && mode === undefined) return undefined;
	if (session.approvalModePinned) return PINNED_YOLO;
	if (mode !== undefined) switchApprovalMode(session, mode);
	const current = describeApprovalMode(session.approvalMode);
	if (!tui && mode === "guard" && session.guard.modelStatus?.kind === "unavailable")
		return `${current}\n${reviewerLine(session)}`;
	return current;
}

/** `/guard status`: the mode, the reviewer model and this session's review counts. */
export function guardStatusText(session: GuardSession): string {
	const on = session.approvalMode === "guard";
	const { stats } = session.guard;
	const lines = [
		on ? "Guard: on" : `Guard: off (approval mode ${session.approvalMode})`,
		reviewerLine(session),
		`Reviews: ${stats.reviews} · allowed ${stats.allowed} · denied ${stats.denied} · escalated ${stats.escalated} · failed ${stats.failures}`,
	];
	if (stats.reviews > 0) lines.push(`Mean review time: ${formatDuration(Math.round(stats.meanLatencyMs))}`);
	return lines.join("\n");
}

/** A denial as a list row: the blocked action, and why it was blocked. */
export function guardDenialRow(denial: GuardDenial): { label: string; description: string } {
	return { label: sanitizeDisplayLine(denial.summary), description: sanitizeDisplayLine(denial.rationale) };
}

/** The session's recent denials, newest first. */
export function recentGuardDenials(session: GuardSession): GuardDenial[] {
	return session.guard.recentDenials.toSorted((a, b) => b.at - a.at);
}

/** A recent denial as a picker row. */
export interface GuardDenialChoice {
	/**
	 * The row's number and the blocked action. The number keeps two rows of one action apart; `#3`
	 * rather than `3.` so that no digit key picks a row.
	 */
	readonly label: string;
	readonly description: string;
	/** The denial this row allows ({@link GuardDenial.id}). */
	readonly id: string;
}

/** The session's recent denials as numbered picker rows, newest first; each row names its own denial. */
export function guardDenialChoices(session: GuardSession): GuardDenialChoice[] {
	return recentGuardDenials(session).map((denial, index) => {
		const row = guardDenialRow(denial);
		return { label: `#${index + 1} ${row.label}`, description: row.description, id: denial.id };
	});
}

/** `/guard denials` where nothing can be picked: the recent denials as a list. */
export function guardDenialsText(session: GuardSession): string {
	const denials = recentGuardDenials(session);
	if (denials.length === 0) return "Guard has not blocked anything recently.";
	const rows = denials.map(guardDenialRow).flatMap(row => [`  ${row.label}`, `    ${row.description}`]);
	return ["Recently blocked by guard:", ...rows].join("\n");
}

/** `/guard [on|off|status|denials]`: the reply, or `undefined` for arguments it rejects. */
export function guardReply(args: string, session: GuardSession, tui: boolean): string | undefined {
	const arg = args.trim().toLowerCase();
	if (arg === "status") return guardStatusText(session);
	if (arg === "denials") return guardDenialsText(session);
	const enable = toggleTarget(arg, session.approvalMode === "guard");
	if (enable === undefined) return undefined;
	if (session.approvalModePinned) return PINNED_YOLO;
	const mode = setGuard(session, enable);
	if (mode !== "guard") return `Guard off. ${describeApprovalMode(mode)}`;
	const status = session.guard.modelStatus;
	// The TUI warns about a missing reviewer itself, whichever way guard was turned on.
	if (!tui && status?.kind === "unavailable")
		return `Guard on, but no reviewer model is available (${sanitizeDisplayLine(status.reason)}): risky calls ask you instead.`;
	return "Guard on. It asks you only if a review fails or it reaches a denial limit.";
}

/**
 * Displaceable tool results and wait runs.
 *
 * A final `todo` snapshot gives way to the next update. A settled `wait` card stays open for what
 * lands next when it is a waiting poll (its watched jobs all still run), a wait cut short by a
 * message, or a wait that ran out with nothing to show (`expired`). A `wait` call landing directly
 * below an open wait card takes its place: the earlier card leaves the transcript and the new one
 * carries the run ({@link WaitRun}): the waits counted, the time the earlier card's clock showed and
 * the output its jobs reported. Consecutive waits so read as one call, re-armed. Errors and waits
 * that delivered news (a settled or cancelled job, new output) never stay open. Of parallel waits in
 * one message only the last to return stays open; each earlier one seals in place as the next returns.
 *
 * Only the job output that woke a wait (an `async-notify` notice landing below a wait cut short)
 * joins its card instead of drawing a block of its own. A notice below an expired wait arrived after
 * that wait gave up, so it woke nothing: it draws its own block and, being visible, closes the
 * expired card in place. Anything else visible landing below an open card closes it too, keeping
 * the waits on either side apart; a bare waiting poll alone stays open, as the next poll's snapshot
 * supersedes it.
 *
 * The live event path (`EventController`) and the transcript replay (`UiHelpers.replaySteps`) fold
 * both the same way.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { CustomMessage } from "../../session/messages";
import {
	ASYNC_NOTIFY_MESSAGE_TYPE,
	type AsyncNotifyDetails,
	type AsyncNotifyReport,
} from "../../session/transcript/messages";
import { type CoordinationDetails, isOpenWaitDetails, isWaitingPollDetails } from "../../tools/details/wait";
import type { Transcript } from "../../ui/shell/transcript";
import type { WaitRun } from "../../ui/tools/wait";
import type { PendingTool } from "../types";

/** Output lines a wait run keeps per job or service; older ones only count. */
const RUN_MAX_LINES = 200;

/** The tool a displaceable result can give way to. */
export type DisplaceableToolName = "wait" | "todo";

/** Which tool may displace `tool`'s card; sealed cards and errors stay. */
export function displaceableBy(tool: PendingTool): DisplaceableToolName | undefined {
	const call = tool.call;
	if (!call) return undefined;
	const { result, partial, sealed } = call.facts;
	const current = result();
	if (sealed() || !current || current.isError === true) return undefined;
	if (call.name === "wait" && isOpenWaitDetails(current.details)) return "wait";
	if (call.name === "todo" && !partial() && isRecord(current.details) && Array.isArray(current.details.phases)) {
		return "todo";
	}
	return undefined;
}

/**
 * Joins `message` to the open wait card `tool` when it is the job output that woke it (an
 * `async-notify` notice). False when the card can't take it: another message, a card no longer
 * open, an expired wait (the notice came after it gave up), or one already in terminal scrollback.
 * The caller then draws the message itself.
 */
export function joinNotify(tool: PendingTool, message: AgentMessage, transcript: Transcript): boolean {
	if (message.role !== "custom" || message.customType !== ASYNC_NOTIFY_MESSAGE_TYPE) return false;
	const call = tool.call;
	if (!call || displaceableBy(tool) !== "wait" || transcript.retired(tool.block)) return false;
	if ((call.facts.result()?.details as CoordinationDetails | undefined)?.expired === true) return false;
	const reports = (message as CustomMessage<AsyncNotifyDetails>).details?.reports ?? [];
	const run = call.run;
	call.setRun({
		waits: run?.waits ?? 1,
		earlierMs: run?.earlierMs ?? 0,
		reports: mergeReports(run?.reports ?? [], reports),
	});
	return true;
}

/**
 * Settles the open wait card `tool` as the next block lands. When it is a `wait` call
 * (`nextToolName`), the card leaves the transcript and its run, one wait longer, is returned for the
 * new card to carry (`ToolCall.setRun`); anything else seals the card in place.
 */
export function settleOpenWait(
	tool: PendingTool,
	nextToolName: string | undefined,
	transcript: Transcript,
): WaitRun | undefined {
	const call = tool.call;
	const displaced = nextToolName === "wait" && displaceableBy(tool) === "wait" && !transcript.retired(tool.block);
	// Sealing settles the card and stops a waiting poll's spinner (and its clock).
	tool.seal();
	if (!call || !displaced) return undefined;
	transcript.remove(tool.block);
	const run = call.run;
	return {
		waits: (run?.waits ?? 1) + 1,
		// The card's clock already counts on from the earlier waits of its run.
		earlierMs: call.state().elapsedMs ?? run?.earlierMs ?? 0,
		reports: run?.reports ?? [],
	};
}

/**
 * Something visible landed below the open wait card `tool`: a card holding job output, a wait cut
 * short or an expired wait is final history then and seals. A bare waiting poll stays open: the
 * next poll still replaces it. True when the card sealed.
 */
export function closeOpenWait(tool: PendingTool): boolean {
	const call = tool.call;
	if (!call?.run && isWaitingPollDetails(call?.facts.result()?.details)) return false;
	tool.seal();
	return true;
}

/** `earlier` with `later`'s lines added per source, keeping each source's latest {@link RUN_MAX_LINES}. */
function mergeReports(earlier: readonly AsyncNotifyReport[], later: readonly AsyncNotifyReport[]): AsyncNotifyReport[] {
	const merged = new Map(earlier.map(report => [`${report.type}:${report.id}`, report]));
	for (const report of later) {
		const key = `${report.type}:${report.id}`;
		const known = merged.get(key);
		const lines = known ? [...known.lines, ...report.lines] : [...report.lines];
		const dropped = Math.max(0, lines.length - RUN_MAX_LINES);
		merged.set(key, {
			...report,
			lines: lines.slice(dropped),
			omitted: (known?.omitted ?? 0) + report.omitted + dropped,
			stopped: known?.stopped === true || report.stopped,
		});
	}
	return [...merged.values()];
}

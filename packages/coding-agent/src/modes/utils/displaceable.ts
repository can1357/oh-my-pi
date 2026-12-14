/**
 * Displaceable tool results and wait runs.
 *
 * A `wait` poll whose watched jobs all still run gives way to the next poll, and a final `todo`
 * snapshot to the next update. A wait cut short by a message stays open for what lands next: the
 * job output that woke it (an `async-notify` notice) joins its card instead of drawing a block of
 * its own, and the next `wait` takes the place of a card holding such output, carrying its waits,
 * time and output ({@link WaitRun}). A run of waits on jobs that report output so reads as one call.
 * Anything visible landing below a card holding output closes it in place.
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
import { isOpenWaitDetails, isWaitingPollDetails } from "../../tools/details/wait";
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
 * open, or one already in terminal scrollback. The caller then draws the message itself.
 */
export function joinNotify(tool: PendingTool, message: AgentMessage, transcript: Transcript): boolean {
	if (message.role !== "custom" || message.customType !== ASYNC_NOTIFY_MESSAGE_TYPE) return false;
	const call = tool.call;
	if (!call || displaceableBy(tool) !== "wait" || transcript.retired(tool.block)) return false;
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
 * (`nextToolName`), a card holding job output leaves the transcript and its run is returned for
 * the new card to carry (`ToolCall.setRun`), and a bare waiting poll just leaves; anything
 * else seals the card in place.
 */
export function settleOpenWait(
	tool: PendingTool,
	nextToolName: string | undefined,
	transcript: Transcript,
): WaitRun | undefined {
	const call = tool.call;
	const run = call?.run;
	const result = call?.facts.result();
	const displaced = nextToolName === "wait" && displaceableBy(tool) === "wait" && !transcript.retired(tool.block);
	// Sealing settles the card and stops a waiting poll's spinner (and its clock).
	tool.seal();
	if (!displaced) return undefined;
	if (run) {
		transcript.remove(tool.block);
		return { ...run, waits: run.waits + 1, earlierMs: call?.state().elapsedMs ?? run.earlierMs };
	}
	if (isWaitingPollDetails(result?.details)) transcript.remove(tool.block);
	return undefined;
}

/**
 * Something visible landed below the open wait card `tool`: a card holding job output, or a wait
 * cut short, is final history then and seals. A bare waiting poll stays open: the next poll still
 * replaces it. True when the card sealed.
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

import type { ShellTrace, ShellTraceCommandTag, ShellTraceHistoryEvent } from "@oh-my-pi/pi-wire";
import { type BashOutputFormat, shellOutputFormat } from "./format";

type Event = ShellTraceHistoryEvent;

function tagKey(tag: ShellTraceCommandTag): string {
	return `${tag.run}:${tag.vpid}:${tag.seq}`;
}

/**
 * Classify each Output by the command that wrote it. The shell decided the format from the writer's
 * pipeline invocation; this only checks that the bytes are that command's stdout and that it succeeded.
 * `differencesOnly`: the run exited 1, as `diff` does when its inputs differ; only a patch survives.
 */
export function bashTraceProducers(
	trace: ShellTrace,
	differencesOnly = false,
): (event: Event) => BashOutputFormat | undefined {
	if (!trace.history?.length || trace.historyTruncated || !trace.formats?.length) return () => undefined;
	const formats = new Map<string, BashOutputFormat | undefined>();
	for (const { command, fmt } of trace.formats) formats.set(tagKey(command), shellOutputFormat(fmt));
	const status = new Map<string, number>();
	const expanded = new Map<string, number>();
	const diffs = new Set<string>();
	let descriptorsKnownUntil = Number.POSITIVE_INFINITY;
	for (const event of trace.history) {
		if (event.kind === "CmdEnd" && event.command && event.status !== undefined) {
			status.set(tagKey(event.command), event.status);
		}
		if (event.kind !== "CmdExpanded") continue;
		if (event.command) {
			expanded.set(tagKey(event.command), event.seq);
			if (event.argv?.[0] === "diff") diffs.add(tagKey(event.command));
		}
		// `exec` without a program can permanently join stderr to stdout for every later command.
		if (
			event.resolved === "intrinsic" &&
			event.argv?.[0] === "exec" &&
			event.argv.length === 1 &&
			event.seq < descriptorsKnownUntil
		) {
			descriptorsKnownUntil = event.seq;
		}
	}
	const settled = trace.status !== undefined;
	return event => {
		const tag = event.command;
		// Merged stderr is journaled on fd 1 with its own origin: it is never the command's format.
		if (event.kind !== "Output" || event.fd !== 1 || event.origin_fd !== undefined) return undefined;
		if (!tag || event.contributors?.length) return undefined;
		if (event.vpid !== undefined && event.vpid !== tag.vpid) return undefined;
		const key = tagKey(tag);
		if ((expanded.get(key) ?? Number.POSITIVE_INFINITY) >= descriptorsKnownUntil) return undefined;
		const format = formats.get(key);
		if (!format) return undefined;
		// A failed writer printed an error, not the format; a writer still running proves nothing yet.
		// A standalone `diff` exits 1 when its inputs differ, its patch intact.
		const code = status.get(key);
		const differs = code === 1 && diffs.has(key);
		// After exit 1 only a patch survives: the run's status may be diff reporting differences.
		const patch = typeof format === "object" && format.kind === "git" && format.view.startsWith("patch");
		if (differencesOnly && !patch) return undefined;
		if (code === undefined) return settled ? undefined : format;
		return code === 0 || differs ? format : undefined;
	};
}

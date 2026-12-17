/** How mutex holders and waiters are named to models and operators. */
import * as path from "node:path";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { escapeHarnessTags } from "../session/harness-tags";
import { TRUNCATE_LENGTHS } from "../utils/render-utils";
import { truncateToWidth } from "../utils/text-width";
import type { CoordHold, CoordMutex, CoordState } from "./protocol";

/** How long a claim has stood: whole seconds under a minute, then {@link formatDuration}. */
export function claimAge(since: number, now = Date.now()): string {
	const ms = Math.max(1_000, now - since);
	return ms < 60_000 ? `${Math.floor(ms / 1_000)}s` : formatDuration(ms - (ms % 1_000));
}

/** What instance `pid` goes by: its session title cut to a title's length, else the directory it runs in with its pid. */
export function instanceName(state: CoordState | undefined, pid: number): string {
	const instance = state?.instances.find(candidate => candidate.pid === pid);
	if (instance?.title) return truncateToWidth(escapeHarnessTags(instance.title), TRUNCATE_LENGTHS.TITLE);
	return instance?.project ? `${path.basename(instance.project)}:${pid}` : `pid ${pid}`;
}

/** The instance `pid` as its peers address it: its name and its mesh address. */
export function instanceLabel(state: CoordState | undefined, pid: number, selfPid: number): string {
	if (pid === selfPid) return "this session";
	return `"${instanceName(state, pid)}" (agent://${pid})`;
}

/** Who a claim belongs to, from the point of view of `self`. */
export function holdLabel(
	state: CoordState | undefined,
	hold: CoordHold,
	self: { pid: number; agent?: string },
): string {
	if (hold.pid === self.pid && hold.agent === self.agent) return "you";
	const instance = instanceLabel(state, hold.pid, self.pid);
	if (hold.agent === MAIN_AGENT_ID) return hold.pid === self.pid ? "this session's main agent" : instance;
	return hold.pid === self.pid ? `agent \`${hold.agent}\` of this session` : `agent \`${hold.agent}\` of ${instance}`;
}

/** One claim with its age and reason: `<who>, for 4m12s: <reason>`. */
export function holdLine(
	state: CoordState | undefined,
	hold: CoordHold,
	self: { pid: number; agent?: string },
	now = Date.now(),
): string {
	const reason = hold.reason ? `: ${escapeHarnessTags(hold.reason)}` : "";
	return `${holdLabel(state, hold, self)}, for ${claimAge(hold.since, now)}${reason}`;
}

/** Every taken mutex, one block each, as `mutex list` prints it. */
export function mutexListing(state: CoordState, self: { pid: number; agent?: string }, now = Date.now()): string {
	if (state.mutexes.length === 0) return "No mutex is held.";
	return state.mutexes
		.map((mutex: CoordMutex) => {
			const lines = [`${mutex.name}: held by ${holdLine(state, mutex.holder, self, now)}`];
			mutex.waiters.forEach((waiter, index) => {
				lines.push(`  ${index + 1}. waiting: ${holdLine(state, waiter, self, now)}`);
			});
			return lines.join("\n");
		})
		.join("\n");
}

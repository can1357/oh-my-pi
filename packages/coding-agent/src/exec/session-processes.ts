/**
 * Processes a session's bash tool calls left running after the calls returned.
 *
 * Every bash tool run carries {@link BASH_SESSION_ENV}`=`{@link bashSessionTag}: the session
 * id plus the pid of the omp process that ran the call. Descendants inherit it across
 * reparenting and `setsid`, so the environment is the membership test (`cmd &`, `(cmd &)`,
 * `nohup cmd &`), together with the externals the session's shells hold (macOS hides the
 * environment of Apple-signed binaries). The pid decides ownership ({@link ownedTagged}):
 * another live omp opening the same session id (`omp render` on a copy of a live session, a
 * second resume) never sees, reminds about, or reaps the processes of the one running it,
 * while the orphans of an omp that is gone (crashed or killed before its session-end reap)
 * pass to the process resuming the session. Only roots are reported: a member whose parent is
 * not a member. Their descendants belong to them. A process that detached itself into a session
 * the shell did not start ({@link detachedItself}) only inherited the tag: it and the root above
 * it are left alone. The shared omp daemon and the units it starts for a bash call never carry
 * it ({@link withoutBashSession}).
 */
import {
	type HeldProcess,
	killProcessFamily,
	listProcessesWithEnvPrefix,
	processInfo,
	startedSession,
	type TaggedProcess,
} from "@oh-my-pi/pi-natives";

/** Environment variable naming the agent session whose bash tool call started a process. */
export const BASH_SESSION_ENV = "OMP_BASH_SESSION";

/**
 * {@link BASH_SESSION_ENV} value for the processes this omp process's bash calls start under
 * `sessionId`; empty when there is no session.
 */
export function bashSessionTag(sessionId: string): string {
	return sessionId ? `${sessionId}@${process.pid}` : "";
}

/**
 * `env` without {@link BASH_SESSION_ENV}, for the shared omp daemon and what it starts. A bash call's
 * environment reaches them, but they serve every session: tagged, they would be reported as leftovers
 * of the session that asked for them and killed at its end.
 */
export function withoutBashSession(env: Record<string, string>): Record<string, string> {
	if (!(BASH_SESSION_ENV in env)) return env;
	const { [BASH_SESSION_ENV]: _tag, ...rest } = env;
	return rest;
}

/** A leftover root: `nohup` when it ignores SIGHUP, else `&`. */
export interface LeftoverProcess {
	pid: number;
	command: string;
	/** ms since the epoch */
	startedAt: number;
	kind: "&" | "nohup";
}

/**
 * Leftover roots of the processes tagged with `sessionId` that this omp process owns
 * ({@link ownedTagged}) plus `held` (externals the session's
 * shells hold: macOS hides the env of platform binaries, so the tag scan misses
 * `/bin/sleep 9 &`), minus the roots holding one of `excludedPids` (running bash calls,
 * service units) or a process that detached itself in their tree. A held process the shell's
 * `nohup` started is `nohup` even though that `nohup` leaves SIGHUP unmasked.
 *
 * `excludedAfterScan` is read once the process table is collected and joins `excludedPids`
 * before any root is chosen: pids that keep changing (a running job's externals) and were
 * started during the scan go through the same ancestry checks as the rest.
 */
export function listLeftoverProcesses(
	sessionId: string,
	held: readonly HeldProcess[],
	excludedPids: Iterable<number>,
	excludedAfterScan: () => Iterable<number>,
): LeftoverProcess[] {
	if (!sessionId) return [];
	const procs = ownedTagged(sessionId, listProcessesWithEnvPrefix(BASH_SESSION_ENV, `${sessionId}@`));
	const seen = new Set(procs.map(proc => proc.pid));
	const unseen = held.filter(proc => !seen.has(proc.pid)).map(proc => proc.pid);
	if (unseen.length > 0) procs.push(...processInfo(unseen));
	const detached = new Set(held.filter(proc => proc.detached).map(proc => proc.pid));
	const excluded = new Set(excludedPids);
	for (const pid of excludedAfterScan()) excluded.add(pid);
	const ownTag = bashSessionTag(sessionId);
	// Session leaders whose liveness decides detachment, resolved in one snapshot for all members.
	const unrecordedSids = new Set<number>();
	for (const proc of procs) {
		if (proc.envValue === ownTag && proc.sid !== proc.pid && proc.sid > 0 && !startedSession(proc.sid)) {
			unrecordedSids.add(proc.sid);
		}
	}
	const liveSids = new Set(unrecordedSids.size > 0 ? processInfo([...unrecordedSids]).map(proc => proc.pid) : []);
	for (const proc of procs) if (detachedItself(proc, ownTag, liveSids)) excluded.add(proc.pid);
	// Real ppids for pids the env scan misses (macOS hides the env of Apple-signed binaries),
	// resolved in batched snapshots so the walk costs a couple of scans, not one per ancestor.
	const realPpids = new Map<number, number>();
	if (excluded.size > 0) {
		const known = new Map(procs.map(proc => [proc.pid, proc.ppid]));
		const attempted = new Set<number>();
		let frontier = new Set<number>(excluded);
		for (const ppid of known.values()) if (ppid > 1 && !known.has(ppid)) frontier.add(ppid);
		while (frontier.size > 0) {
			frontier = new Set([...frontier].filter(pid => !attempted.has(pid)));
			for (const pid of frontier) attempted.add(pid);
			for (const proc of processInfo([...frontier])) {
				known.set(proc.pid, proc.ppid);
				realPpids.set(proc.pid, proc.ppid);
				if (proc.ppid > 1 && proc.ppid !== proc.pid && !known.has(proc.ppid)) frontier.add(proc.ppid);
			}
		}
	}
	return leftoverRoots(procs, excluded, detached, realPpids);
}

/**
 * Whether `proc`, tagged `ownTag` by this omp process, detached itself from the bash call that
 * started it (`setsid`: a daemon such as `ovnfs serve`, `setsid cmd`, or a double-forking one
 * such as `git fsmonitor--daemon`). The shell makes each external it spawns a session leader
 * that stays this process's child until it exits, so a session leader with another parent
 * started its session itself. So did a process whose session this process never started and
 * whose leader is gone: the intermediate of a double fork. `sh -c 'cmd &'` stays a leftover,
 * as the shell started `sh`'s session. Undecidable for the orphans of a gone omp: the shell's
 * own externals lost their parent too, so those stay leftovers. `liveSids` holds the live
 * leaders among the sessions this process never started.
 */
function detachedItself(proc: TaggedProcess, ownTag: string, liveSids: ReadonlySet<number>): boolean {
	if (proc.envValue !== ownTag) return false;
	if (proc.sid === proc.pid) return proc.ppid !== process.pid;
	return proc.sid > 0 && !startedSession(proc.sid) && !liveSids.has(proc.sid);
}

/**
 * The processes of `tagged` (scanned for `sessionId`'s tag prefix) this omp process owns: those
 * its own bash calls tagged, and those whose tagging omp is gone. A tag's owner is live while a
 * process holds its pid that started no later than the tagged process; one started after it took
 * a reused pid. `lookup` resolves the owner pids ({@link processInfo}).
 */
export function ownedTagged(
	sessionId: string,
	tagged: readonly TaggedProcess[],
	lookup: (pids: number[]) => TaggedProcess[] = processInfo,
): TaggedProcess[] {
	const prefix = `${sessionId}@`;
	const ownerOf = (proc: TaggedProcess): number | undefined => {
		const owner = proc.envValue?.startsWith(prefix) ? proc.envValue.slice(prefix.length) : "";
		return /^[1-9]\d*$/.test(owner) ? Number(owner) : undefined;
	};
	const foreign = new Set<number>();
	for (const proc of tagged) {
		const owner = ownerOf(proc);
		if (owner !== undefined && owner !== process.pid) foreign.add(owner);
	}
	const holders = new Map(foreign.size > 0 ? lookup([...foreign]).map(proc => [proc.pid, proc]) : []);
	return tagged.filter(proc => {
		const owner = ownerOf(proc);
		if (owner === undefined) return false;
		if (owner === process.pid) return true;
		const holder = holders.get(owner);
		return holder === undefined || holder.startedAt > proc.startedAt;
	});
}

/**
 * Tagged roots of `tagged` neither in `excluded` nor descended (within `tagged`) from it; a
 * root is `nohup` when it ignores SIGHUP or is in `detached`. `realPpids` carries ppids for
 * pids missing from `tagged` (macOS hides the env of Apple-signed binaries); without it the
 * excluded-ancestor checks only see the tagged chain. Pure: all lookups happen up front.
 */
export function leftoverRoots(
	tagged: readonly TaggedProcess[],
	excluded: ReadonlySet<number>,
	detached: ReadonlySet<number> = new Set(),
	realPpids: ReadonlyMap<number, number> = new Map(),
): LeftoverProcess[] {
	const byPid = new Map(tagged.map(proc => [proc.pid, proc]));
	/** Real ppid of `pid`: the tagged entry when present, else the pre-resolved snapshot. */
	const ppidOf = (pid: number): number => byPid.get(pid)?.ppid ?? realPpids.get(pid) ?? 0;
	const roots: LeftoverProcess[] = [];
	if (excluded.size === 0) {
		for (const proc of tagged) {
			if (byPid.has(proc.ppid)) continue;
			roots.push({
				pid: proc.pid,
				command: proc.command,
				startedAt: proc.startedAt,
				kind: proc.ignoresHangup || detached.has(proc.pid) ? "nohup" : "&",
			});
		}
		return roots;
	}
	// The root above an excluded pid owns it: killing that root's family would take it down.
	const excludedRoots = new Set<number>();
	for (const pid of excluded) {
		let top: number | undefined;
		for (let cur = pid; cur > 1; cur = ppidOf(cur)) {
			if (byPid.has(cur)) top = cur;
			if (ppidOf(cur) === cur) break;
		}
		if (top !== undefined) excludedRoots.add(top);
	}
	/** A tagged process is under an excluded pid when its real parent chain reaches one: the
	 * env scan misses Apple-signed intermediates (macOS), so the tagged chain alone is not enough. */
	const underExcluded = (proc: TaggedProcess): boolean => {
		for (let cur = proc.ppid; cur > 1; cur = ppidOf(cur)) {
			if (excluded.has(cur) || ppidOf(cur) === cur) return excluded.has(cur);
		}
		return false;
	};
	for (const proc of tagged) {
		if (byPid.has(proc.ppid) || excludedRoots.has(proc.pid) || underExcluded(proc)) continue;
		roots.push({
			pid: proc.pid,
			command: proc.command,
			startedAt: proc.startedAt,
			kind: proc.ignoresHangup || detached.has(proc.pid) ? "nohup" : "&",
		});
	}
	return roots;
}

/** SIGKILL all owned, unregistered leftover families, irrespective of SIGHUP disposition. */
export function killLeftoverProcesses(leftovers: readonly LeftoverProcess[]): number {
	return leftovers.length ? killProcessFamily(leftovers.map(proc => proc.pid)) : 0;
}

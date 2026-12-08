/**
 * The ACP agent subprocess. It runs in its own session/process group
 * (`setsid`), so shutdown signals that group plus a pre-signal snapshot of its
 * descendants (which catches helpers that started their own session) and
 * nothing else.
 */
import * as fs from "node:fs";
import { ndJsonStream, type Stream } from "@oh-my-pi/pi-utils/acp";

/** Bytes of agent stderr kept for a brief failure line. */
const STDERR_TAIL = 4096;
const POLL_MS = 50;

/** A running ACP agent child. */
export interface AgentProcess {
	readonly pid: number;
	readonly stream: Stream;
	/** Exit code, or null when killed by a signal. */
	readonly exited: Promise<number | null>;
	/** Last bytes the agent wrote to stderr (unredacted; callers redact). */
	stderrTail(): string;
	/** Ends the agent: stdin EOF, then SIGTERM, then SIGKILL to its tree. */
	terminate(graceMs?: number): Promise<void>;
}

/** Options for {@link spawnAgent}. */
export interface SpawnOptions {
	cwd: string;
	/** Child environment; omitted inherits this process's environment unchanged. */
	env?: Record<string, string | undefined>;
}

/** Spawns `argv` as an ACP agent speaking newline-delimited JSON-RPC on stdio. */
export function spawnAgent(argv: string[], options: SpawnOptions): AgentProcess {
	const child = Bun.spawn(argv, {
		cwd: options.cwd,
		env: options.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		detached: process.platform !== "win32",
	});
	let stderr = "";
	void (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of child.stderr) {
			stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-STDERR_TAIL);
		}
	})().catch(() => undefined);
	let stdinOpen = true;
	const closeStdin = async () => {
		if (!stdinOpen) return;
		stdinOpen = false;
		try {
			await child.stdin.end();
		} catch {
			// The agent already closed its end.
		}
	};
	const input = new WritableStream<Uint8Array>({
		write: async chunk => {
			child.stdin.write(chunk);
			await child.stdin.flush();
		},
		close: closeStdin,
	});
	const exited = child.exited.then(code => (child.signalCode ? null : code));
	const pid = child.pid;
	return {
		pid,
		stream: ndJsonStream(input, child.stdout),
		exited,
		stderrTail: () => stderr,
		async terminate(graceMs = 2000) {
			const tree = snapshotDescendants(pid);
			await closeStdin();
			if ((await settles(exited, graceMs)) && !treeAlive(pid, tree)) return;
			signalTree(pid, tree, "SIGTERM");
			if (await waitTreeGone(pid, tree, graceMs)) return;
			signalTree(pid, tree, "SIGKILL");
			await waitTreeGone(pid, tree, graceMs);
		},
	};
}

/** A process identified by pid plus its kernel start time, so a reused pid is never signalled. */
export interface TrackedProcess {
	pid: number;
	startTime: string;
}

/** Fields after the `comm` field of `/proc/<pid>/stat`: [state, ppid, pgrp, …]; starttime is index 19. */
function readStat(pid: number): { state: string; ppid: number; startTime: string } | undefined {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { state: fields[0], ppid: Number(fields[1]), startTime: fields[19] };
	} catch {
		return undefined;
	}
}

/** Every live descendant of `root` (Linux `/proc`; empty elsewhere). */
export function snapshotDescendants(root: number): TrackedProcess[] {
	let entries: string[];
	try {
		entries = fs.readdirSync("/proc");
	} catch {
		return [];
	}
	const children = new Map<number, Array<{ pid: number; startTime: string }>>();
	for (const entry of entries) {
		const pid = Number(entry);
		if (!Number.isInteger(pid) || pid <= 1) continue;
		const stat = readStat(pid);
		if (!stat) continue;
		const siblings = children.get(stat.ppid) ?? [];
		siblings.push({ pid, startTime: stat.startTime });
		children.set(stat.ppid, siblings);
	}
	const found: TrackedProcess[] = [];
	const queue = [root];
	while (queue.length > 0) {
		const parent = queue.pop();
		if (parent === undefined) break;
		for (const child of children.get(parent) ?? []) {
			found.push(child);
			queue.push(child.pid);
		}
	}
	return found;
}

/** Same pid and start time, and not a zombie awaiting its reaper. */
function isSameProcess(tracked: TrackedProcess): boolean {
	const stat = readStat(tracked.pid);
	return stat !== undefined && stat.state !== "Z" && stat.startTime === tracked.startTime;
}

/** True for a pid that may be negated into a process-group target: never 0, 1, or our own group. */
function isSignalableGroup(pid: number): boolean {
	return Number.isInteger(pid) && pid > 1 && pid !== process.pid && process.platform !== "win32";
}

function groupAlive(pid: number): boolean {
	if (!isSignalableGroup(pid)) return false;
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

function treeAlive(pid: number, tree: TrackedProcess[]): boolean {
	return groupAlive(pid) || tree.some(isSameProcess);
}

function signalTree(pid: number, tree: TrackedProcess[], signal: NodeJS.Signals): void {
	const send = (target: number) => {
		try {
			process.kill(target, signal);
		} catch {
			// ESRCH: already gone.
		}
	};
	if (isSignalableGroup(pid)) send(-pid);
	else send(pid);
	for (const tracked of tree) if (isSameProcess(tracked)) send(tracked.pid);
}

async function waitTreeGone(pid: number, tree: TrackedProcess[], ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (treeAlive(pid, tree)) {
		if (Date.now() >= deadline) return false;
		await Bun.sleep(POLL_MS);
	}
	return true;
}

async function settles(promise: Promise<unknown>, ms: number): Promise<boolean> {
	const timer = Bun.sleep(ms).then(() => false);
	return Promise.race([promise.then(() => true), timer]);
}

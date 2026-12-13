/**
 * File protocol of `omp debug`: out-of-band debug actions on a live omp process.
 *
 * The client writes `<pid>.json` (a {@link DebugRequest}) under
 * {@link getDebugSignalDir}, sends the process SIGUSR2, and waits for
 * `<pid>.done` (a {@link DebugResult}). The handler (`./debug-signal`)
 * consumes the request; an absent one means {@link DEFAULT_DEBUG_REQUEST}.
 *
 * SIGUSR2 terminates a process that does not handle it, so a handler-carrying
 * process advertises itself with `<pid>.ready` (a {@link DebugReadyRecord},
 * removed on exit), and the client signals only a live process whose start
 * time matches that record ({@link checkDebugTarget}).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getDebugSignalDir, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { isSameProcess, processStartTime } from "../daemon/children";
import { writeFileAtomically } from "@oh-my-pi/pi-utils/atomic-file";
import type * as DebugSignal from "./debug-signal";

/** Actions a live process runs on SIGUSR2. */
export const DEBUG_ACTIONS = ["profile", "report", "memory"] as const;

/** One of {@link DEBUG_ACTIONS}. */
export type DebugAction = (typeof DEBUG_ACTIONS)[number];

/** Profile length when a request names none. */
export const DEFAULT_PROFILE_SECONDS = 10;

/** Longest profile a request may ask for. */
export const MAX_PROFILE_SECONDS = 600;

/** A parsed debug request. */
export interface DebugRequest {
	readonly action: DebugAction;
	/** Profile length (`profile` only). */
	readonly seconds: number;
	/** Client token echoed into the result, so a client never reads another request's result. */
	readonly id?: string;
}

/** What SIGUSR2 runs when no request file exists. */
export const DEFAULT_DEBUG_REQUEST: DebugRequest = { action: "profile", seconds: DEFAULT_PROFILE_SECONDS };

/** Outcome the handler writes to `<pid>.done`. */
export type DebugResult =
	| {
			readonly ok: true;
			readonly action: DebugAction;
			readonly path: string;
			readonly summary?: string;
			readonly id?: string;
	  }
	| { readonly ok: false; readonly action: string; readonly error: string; readonly id?: string };

/** Request file of `pid`. */
export function debugRequestPath(pid: number, dir: string = getDebugSignalDir()): string {
	return path.join(dir, `${pid}.json`);
}

/** Result file of `pid`. */
export function debugDonePath(pid: number, dir: string = getDebugSignalDir()): string {
	return path.join(dir, `${pid}.done`);
}

/** Capability record of `pid`: present while it handles SIGUSR2 debug requests. */
export function debugReadyPath(pid: number, dir: string = getDebugSignalDir()): string {
	return path.join(dir, `${pid}.ready`);
}

/** Contents of `<pid>.ready`: who advertises the handler, with its start time as the pid-reuse guard. */
export interface DebugReadyRecord {
	readonly pid: number;
	/** Process start time, ms since the Unix epoch (`Process.startTime()`). */
	readonly startedAt: number;
}

/**
 * Handle SIGUSR2 debug requests in this process and advertise it with `<pid>.ready`
 * (removed on exit). Not advertised when the platform cannot report the process
 * start time, since clients could not tell this process from a reused pid.
 */
export function registerDebugSignal(dir: string = getDebugSignalDir()): void {
	postmortem.setDebugSignalHandler(async () => {
		const { handleDebugSignal }: typeof DebugSignal = require("./debug-signal");
		await handleDebugSignal();
	});
	const startedAt = processStartTime(process.pid);
	if (startedAt === undefined) return;
	const file = debugReadyPath(process.pid, dir);
	const record: DebugReadyRecord = { pid: process.pid, startedAt };
	postmortem.register("debug-signal-ready", () => fs.rmSync(file, { force: true }), { exitOnly: true });
	fs.promises
		.mkdir(dir, { recursive: true })
		.then(() => writeFileAtomically(file, `${JSON.stringify(record)}\n`))
		.catch(error => logger.warn("Failed to advertise the debug signal handler", { err: error }));
}

/**
 * Why `pid` must not get SIGUSR2, or `undefined` when it advertises the handler:
 * its ready record exists and names the live process by start time. A record left
 * by a dead or replaced process is removed.
 */
export async function checkDebugTarget(pid: number, dir: string = getDebugSignalDir()): Promise<string | undefined> {
	const file = debugReadyPath(pid, dir);
	let text: string;
	try {
		text = await Bun.file(file).text();
	} catch (error) {
		if (!isEnoent(error)) throw error;
		return `pid ${pid} does not advertise the omp debug handler (no ${file}): it is not an omp session, or an omp without \`omp debug\` support; not signalling it`;
	}
	let record: unknown;
	try {
		record = JSON.parse(text);
	} catch {
		record = undefined;
	}
	const startedAt = isRecord(record) && record.pid === pid ? record.startedAt : undefined;
	if (typeof startedAt === "number" && isSameProcess(pid, startedAt)) return undefined;
	await fs.promises.rm(file, { force: true });
	return `pid ${pid} is not the omp that advertised the debug handler (stale ${file}, removed); not signalling it`;
}

/** Whether `value` names a {@link DebugAction}. */
export function isDebugAction(value: unknown): value is DebugAction {
	return typeof value === "string" && (DEBUG_ACTIONS as readonly string[]).includes(value);
}

/** Validate a profile length in seconds; throws with a user-facing message. */
export function validateProfileSeconds(seconds: unknown): number {
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_PROFILE_SECONDS) {
		throw new Error(`seconds must be a number in (0, ${MAX_PROFILE_SECONDS}], got ${JSON.stringify(seconds)}`);
	}
	return seconds;
}

/** Parse a request file's text; `undefined` (no file) is {@link DEFAULT_DEBUG_REQUEST}. Throws on malformed input. */
export function parseDebugRequest(text: string | undefined): DebugRequest {
	if (text === undefined || text.trim() === "") return DEFAULT_DEBUG_REQUEST;
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		throw new Error(`debug request is not JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(data)) throw new Error("debug request must be a JSON object");
	const { action, seconds, id } = data;
	if (!isDebugAction(action)) {
		throw new Error(`unknown debug action ${JSON.stringify(action)}; expected ${DEBUG_ACTIONS.join(", ")}`);
	}
	if (id !== undefined && typeof id !== "string") throw new Error("debug request id must be a string");
	return {
		action,
		seconds: seconds === undefined ? DEFAULT_PROFILE_SECONDS : validateProfileSeconds(seconds),
		...(id === undefined ? {} : { id }),
	};
}

/** Parse a result file's text; `undefined` when it is not a {@link DebugResult}. */
export function parseDebugResult(text: string): DebugResult | undefined {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isRecord(data) || typeof data.action !== "string") return undefined;
	if (data.ok === true && isDebugAction(data.action) && typeof data.path === "string") return data as DebugResult;
	if (data.ok === false && typeof data.error === "string") return data as DebugResult;
	return undefined;
}

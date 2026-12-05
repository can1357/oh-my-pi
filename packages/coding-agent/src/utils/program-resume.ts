/**
 * OSC 7577 Program Resume Protocol reporting
 * (https://www.superlogical.com/rex/docs/build/program-resume).
 *
 * When the host terminal supplies `OSC7577_TOKEN`, omp captures it in memory
 * and removes it from `process.env` and the OS environment, so the native shell, PTYs and
 * spawns given an explicit env do not inherit it (a `Bun.spawn` without one still passes
 * Bun's launch snapshot). As the session starts, persists
 * to disk, switches, forks, or changes working directory, omp reports its
 * exact `--restore` command and working directory authenticated with SHA-256.
 *
 * Per protocol:
 * - User-initiated quit (`shutdown()`) sends `clear=1` so the exited session
 *   is not brought back on the next terminal restart.
 * - `/restart` does NOT send `clear=1` and forwards the captured token and launcher
 *   prefix only to the replacement omp process on the same PTY.
 * - SIGHUP, SIGTERM, terminal loss, and crashes do NOT send `clear=1`.
 * - Resuming from a stop (`SIGCONT`) re-emits a fresh report with the current
 *   timestamp.
 */
import * as crypto from "node:crypto";
import * as path from "node:path";
import { writeTerminalSequence } from "@oh-my-pi/pi-tui/driver/session";
import { getActiveProfile, isTerminalHeadless } from "@oh-my-pi/pi-utils";
import { readLaunchEnv } from "@oh-my-pi/pi-utils/launch-env";
import { restartArgv } from "../cli/flag-tables";
import { resolveRestartCmd } from "../subprocess/worker-client";

import {
	captureProgramResumePrefix,
	captureProgramResumeToken,
	getProgramResumePrefix,
	getProgramResumeToken,
	hasControlChar,
	isValidProgram,
	resetProgramResumeTokenForTests,
} from "./program-resume-token";

const OSC_7577 = "\x1b]7577;";
const ST = "\x1b\\";
/** Protocol minimum sequence length limit (`OSC` through `ST`). */
const MAX_SEQUENCE_BYTES = 2048;
/** Protocol minimum `argv` element count limit. */
const MAX_ARGV_ELEMENTS = 64;
/** Live session metadata read when emitting OSC 7577 resume reports. */
export interface ProgramResumeSource {
	/** Resolved session file path when materialized on disk (`isSessionOnDisk()`), else undefined. */
	sessionFile(): string | undefined;
	/** Current session working directory. */
	cwd(): string;
	/** Optional override for process.argv.slice(2), for tests. */
	launchArgs?(): string[];
	/** Optional override for the omp executable command, for tests; the launcher prefix is still prepended. */
	baseCmd?(): string[];
	/** Optional clock override returning Unix seconds, for tests. */
	nowSeconds?(): number;
}

const runtime: {
	/** Live source queried to build the current resume command. */
	source: ProgramResumeSource | undefined;
	/** Semantic key of the last report written (argv + cwd), for dedup. */
	reportedKey: string | undefined;
	/** True once a report has been emitted and not yet cleared. */
	active: boolean;
	/** Latched at teardown so late callbacks cannot write into the parent shell. */
	disposed: boolean;
} = {
	source: undefined,
	reportedKey: undefined,
	active: false,
	disposed: false,
};

/**
 * Build the argv to relaunch/resume omp with its current flags, active profile,
 * current working directory (when `--cwd` was supplied at launch), and optional
 * on-disk `sessionFile` (`--restore`). Shared by `/restart` and OSC 7577 reporting.
 */
export function buildResumeArgv(
	sessionFile: string | undefined,
	cwd: string,
	options?: { launchArgs?: string[]; baseCmd?: string[] },
): string[] {
	const launchArgs = options?.launchArgs ?? process.argv.slice(2);
	const activeProfile = getActiveProfile();
	const dropped = new Map<string, string>();
	const cmd = [
		...(options?.baseCmd ?? resolveRestartCmd()),
		// `--restore <file>` goes directly after the base command so trust rules can match
		// `<base> --restore <under-pattern>` with kept launch flags following (OSC 7577).
		...(sessionFile ? ["--restore", path.resolve(sessionFile)] : []),
		...restartArgv(
			launchArgs,
			{
				"--cwd": true,
				...(activeProfile ? { "--profile": true } : undefined),
			},
			dropped,
		),
	];
	if (dropped.get("--cwd")) cmd.push("--cwd", path.resolve(cwd));
	if (activeProfile) cmd.push("--profile", activeProfile);
	return cmd;
}

function signBody(body: string, token: string): string {
	const mac = crypto.createHash("sha256").update(`${body}:${token}`).digest("hex");
	return `${OSC_7577}${body}:mac=${mac}${ST}`;
}

/**
 * Format an OSC 7577 set report for `argv` and `cwd` authenticated with `token`.
 * Returns `undefined` when the command violates protocol constraints (invalid
 * `argv[0]`, control characters, relative `cwd`, >64 args, or >2048 bytes).
 */
export function formatResumeReport(
	argv: readonly string[],
	cwd: string,
	token: string,
	options?: { pid?: number; time?: number },
): string | undefined {
	const pid = options?.pid ?? process.pid;
	const time = options?.time ?? runtime.source?.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
	if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(time) || time <= 0) return undefined;
	if (argv.length === 0 || argv.length > MAX_ARGV_ELEMENTS) return undefined;
	if (!isValidProgram(argv[0])) return undefined;
	for (const arg of argv) {
		if (hasControlChar(arg)) return undefined;
	}
	if (!cwd || !path.isAbsolute(cwd) || hasControlChar(cwd)) return undefined;

	const encodedArgv = argv.map(a => (a.length > 0 ? Buffer.from(a, "utf8").toString("base64") : "")).join(",");
	const encodedCwd = Buffer.from(cwd, "utf8").toString("base64");
	const body = `pid=${pid}:time=${time}:argv=${encodedArgv}:cwd=${encodedCwd}`;
	const seq = signBody(body, token);
	if (Buffer.byteLength(seq, "utf8") > MAX_SEQUENCE_BYTES) return undefined;
	return seq;
}

/** Format an OSC 7577 `clear=1` report authenticated with `token`. */
export function formatResumeClear(token: string, options?: { pid?: number; time?: number }): string | undefined {
	const pid = options?.pid ?? process.pid;
	const time = options?.time ?? runtime.source?.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
	if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(time) || time <= 0) return undefined;
	return signBody(`pid=${pid}:time=${time}:clear=1`, token);
}

function writeClearNow(): void {
	const token = getProgramResumeToken();
	if (!runtime.active || !token) return;
	if (!process.stdout.isTTY || isTerminalHeadless()) return;
	const seq = formatResumeClear(token);
	runtime.active = false;
	runtime.reportedKey = undefined;
	if (seq) writeTerminalSequence(seq);
}

/**
 * Initialize OSC 7577 reporting for an interactive session and emit the
 * initial resume report if a token was supplied by the terminal.
 */
export function initProgramResume(source: ProgramResumeSource): void {
	captureProgramResumeToken();
	// No-op after the CLI's startup capture. A host that never ran cli.ts has already had pi-utils/env load dotenv
	// files into process.env, so only the exec-time procfs snapshot (Linux) can tell the launcher's value apart.
	captureProgramResumePrefix(() => readLaunchEnv({ snapshot: false }) ?? new Map());
	runtime.source = source;
	runtime.disposed = false;
	runtime.reportedKey = undefined;
	reportProgramResume();
}

/**
 * Report the current resume command and working directory via OSC 7577 when
 * they changed since the last report. If the command can no longer be
 * represented within protocol rules, sends `clear=1` so no stale record stays.
 */
export function reportProgramResume(): void {
	const token = getProgramResumeToken();
	if (runtime.disposed || !token || !runtime.source) return;
	if (!process.stdout.isTTY || isTerminalHeadless()) return;
	const sessionFile = runtime.source.sessionFile();
	const cwd = path.resolve(runtime.source.cwd());
	const argv = buildResumeArgv(sessionFile, cwd, {
		launchArgs: runtime.source.launchArgs?.(),
		baseCmd: [...(getProgramResumePrefix() ?? []), ...(runtime.source.baseCmd?.() ?? resolveRestartCmd())],
	});
	const key = JSON.stringify({ argv, cwd });
	if (key === runtime.reportedKey) return;

	const seq = formatResumeReport(argv, cwd, token);
	if (!seq) {
		// Protocol: when the new command cannot be reported, clear any earlier record.
		writeClearNow();
		return;
	}
	writeTerminalSequence(seq);
	runtime.reportedKey = key;
	runtime.active = true;
}

/**
 * Re-send a fresh OSC 7577 report with the current timestamp after resuming
 * from a stop (`SIGCONT`) or regaining the terminal.
 */
export function resendProgramResume(): void {
	runtime.reportedKey = undefined;
	reportProgramResume();
}

/**
 * Remove the terminal's OSC 7577 record on user-initiated exit (`shutdown()`),
 * and latch reporting off so no late callback writes into the parent shell.
 *
 * MUST NOT be called on SIGHUP, SIGTERM, terminal loss, or `/restart`.
 */
export function clearProgramResume(): void {
	writeClearNow();
	runtime.disposed = true;
	runtime.source = undefined;
}

/**
 * Latch reporting off without clearing the terminal's record (used during
 * `/restart` and non-user teardown so the record survives terminal loss).
 */
export function disposeProgramResume(): void {
	runtime.disposed = true;
	runtime.source = undefined;
}

/** Reset module state for unit tests. */
export function resetProgramResumeForTests(): void {
	resetProgramResumeTokenForTests();
	runtime.source = undefined;
	runtime.reportedKey = undefined;
	runtime.active = false;
	runtime.disposed = false;
}

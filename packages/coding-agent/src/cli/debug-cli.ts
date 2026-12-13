/**
 * CLI handler for `omp debug <action> <pid>`: run a debug action on a live omp
 * process through the SIGUSR2 file protocol (`../debug/debug-request`).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isPidAlive } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import {
	type DebugAction,
	type DebugResult,
	DEFAULT_PROFILE_SECONDS,
	debugDonePath,
	debugRequestPath,
	checkDebugTarget,
	parseDebugResult,
	validateProfileSeconds,
} from "../debug/debug-request";
import { writeFileAtomically } from "@oh-my-pi/pi-utils/atomic-file";

/** Wait for a non-profile action, and beyond the window for `profile`, when `--timeout` is not given. */
const DEFAULT_TIMEOUT_SECONDS = 60;
const POLL_MS = 100;

/** Parsed `omp debug` invocation. */
export interface DebugCommandArgs {
	action: DebugAction;
	pid: string | undefined;
	seconds?: number;
	timeoutSeconds?: number;
	json: boolean;
}

/** Run `omp debug`; failures print to stderr and set exit code 1. */
export async function runDebugCommand(args: DebugCommandArgs): Promise<void> {
	try {
		const result = await requestDebugAction(args);
		if (args.json) {
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			if (!result.ok) process.exitCode = 1;
			return;
		}
		if (!result.ok) throw new Error(`omp debug ${result.action} failed in the target: ${result.error}`);
		process.stdout.write(`${chalk.green(`${result.action} saved:`)} ${result.path}\n`);
		if (result.summary) process.stdout.write(`${result.summary}\n`);
	} catch (error) {
		console.error(chalk.red(error instanceof Error ? error.message : String(error)));
		process.exitCode = 1;
	}
}

/**
 * Write the request, signal `pid`, and wait for its result; throws on a bad target or timeout.
 * `pid` is signalled only when it advertises the handler (`checkDebugTarget`); `dir` defaults to `~/.omp/debug`.
 */
export async function requestDebugAction(args: DebugCommandArgs, dir?: string): Promise<DebugResult> {
	const pid = Number(args.pid);
	if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`pid must be a positive integer, got ${args.pid}`);
	if (pid === process.pid) throw new Error("omp debug cannot target itself");
	if (!isPidAlive(pid)) throw new Error(`No process with pid ${pid}`);
	const seconds =
		args.action === "profile" ? validateProfileSeconds(args.seconds ?? DEFAULT_PROFILE_SECONDS) : undefined;
	const timeoutSeconds = args.timeoutSeconds ?? (seconds ?? 0) + DEFAULT_TIMEOUT_SECONDS;
	if (!(timeoutSeconds > 0)) throw new Error(`--timeout must be positive, got ${timeoutSeconds}`);
	const refusal = await checkDebugTarget(pid, dir);
	if (refusal) throw new Error(refusal);

	const id = crypto.randomUUID();
	const requestFile = debugRequestPath(pid, dir);
	const doneFile = debugDonePath(pid, dir);
	await fs.mkdir(path.dirname(requestFile), { recursive: true });
	await fs.rm(doneFile, { force: true });
	await writeFileAtomically(requestFile, `${JSON.stringify({ action: args.action, seconds, id })}\n`);
	try {
		process.kill(pid, "SIGUSR2");
	} catch (error) {
		await fs.rm(requestFile, { force: true });
		throw new Error(`Cannot signal pid ${pid}: ${error instanceof Error ? error.message : String(error)}`);
	}

	const deadline = Date.now() + timeoutSeconds * 1000;
	while (Date.now() < deadline) {
		const result = await readResult(doneFile, id);
		if (result) {
			await fs.rm(doneFile, { force: true });
			return result;
		}
		if (!isPidAlive(pid)) {
			await fs.rm(requestFile, { force: true });
			throw new Error(`pid ${pid} exited before answering`);
		}
		await Bun.sleep(POLL_MS);
	}
	// A request still on disk was never consumed.
	if (await ownsRequest(requestFile, id)) {
		await fs.rm(requestFile, { force: true });
		throw new Error(
			`pid ${pid} did not pick up the request within ${timeoutSeconds} s: another debug action is still running there, or its main thread is blocked`,
		);
	}
	throw new Error(
		`pid ${pid} took the request but did not finish within ${timeoutSeconds} s (its main thread may be blocked); raise --timeout`,
	);
}

/** The result in `doneFile` when it answers request `id`. */
async function readResult(doneFile: string, id: string): Promise<DebugResult | undefined> {
	let text: string;
	try {
		text = await Bun.file(doneFile).text();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	const result = parseDebugResult(text);
	return result?.id === id ? result : undefined;
}

/** Whether `requestFile` still holds request `id`. */
async function ownsRequest(requestFile: string, id: string): Promise<boolean> {
	try {
		return (await Bun.file(requestFile).text()).includes(id);
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

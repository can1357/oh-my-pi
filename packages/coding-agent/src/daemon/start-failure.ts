/**
 * Shared record of a daemon that could not start (`start-failure.json` in the
 * runtime dir). The lock holder writes it when startup fails and removes it
 * once it listens; clients read it before spawning, so a persistent failure
 * (a runtime dir on a filesystem that cannot bind sockets, say) backs off
 * across every caller instead of spawning, and logging, one daemon per dial.
 */
import * as fs from "node:fs/promises";
import { errorMessage, isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import { daemonDir, daemonEndpoint, daemonStartFailurePath, daemonTcpAddress } from "./paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV } from "./protocol";

/** Wait after the first failure before another start may be attempted; doubles per repeat. */
const RETRY_BASE_MS = 5_000;
/** Longest wait between start attempts of a failure that keeps repeating. */
const RETRY_MAX_MS = 10 * 60_000;

export interface DaemonStartFailure {
	/** Endpoint the failed daemon was to serve. */
	address: string;
	message: string;
	code?: string;
	/** First failure of this kind, epoch ms. */
	firstAt: number;
	/** Latest failure, epoch ms. */
	lastAt: number;
	/** Consecutive failed starts with the same address, message and code. */
	attempts: number;
}

/** Thrown by a daemon on the first startup failure of a kind; repeats exit without it. */
export class DaemonStartError extends Error {
	constructor(failure: DaemonStartFailure, cause: unknown) {
		super(describeStartFailure(failure), { cause });
		this.name = "DaemonStartError";
	}
}

/** Where the daemon listens: `OMP_DAEMON_TCP=host:port`, else its local endpoint. */
export function daemonAddress(): string {
	return daemonTcpAddress() ? `${DAEMON_TCP_ENV}=${process.env[DAEMON_TCP_ENV]}` : daemonEndpoint();
}

/** Epoch ms before which no client should spawn another daemon for `failure`. */
export function startRetryAt(failure: DaemonStartFailure): number {
	return failure.lastAt + Math.min(RETRY_BASE_MS * 2 ** (failure.attempts - 1), RETRY_MAX_MS);
}

function parseFailure(value: unknown): DaemonStartFailure | undefined {
	if (!isRecord(value)) return undefined;
	const { address, message, code, firstAt, lastAt, attempts } = value;
	if (typeof address !== "string" || typeof message !== "string") return undefined;
	if (typeof firstAt !== "number" || typeof lastAt !== "number" || typeof attempts !== "number") return undefined;
	if (code !== undefined && typeof code !== "string") return undefined;
	return { address, message, code, firstAt, lastAt, attempts };
}

/** The current failure record; undefined when absent or unreadable. */
export async function readStartFailure(): Promise<DaemonStartFailure | undefined> {
	let text: string;
	try {
		text = await fs.readFile(daemonStartFailurePath(), "utf8");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	try {
		return parseFailure(JSON.parse(text));
	} catch {
		// A torn or foreign file holds no backoff; the next failed start rewrites it.
		return undefined;
	}
}

/**
 * Record a failed start (the caller holds the daemon lock). Repeats of the
 * same failure keep the first timestamp and count up; any other failure
 * starts a new record.
 */
export async function recordStartFailure(error: unknown): Promise<DaemonStartFailure> {
	const now = Date.now();
	const address = daemonAddress();
	const message = errorMessage(error);
	const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
	const previous = await readStartFailure().catch(() => undefined);
	const failure: DaemonStartFailure =
		previous && previous.address === address && previous.message === message && previous.code === code
			? { ...previous, lastAt: now, attempts: previous.attempts + 1 }
			: { address, message, code, firstAt: now, lastAt: now, attempts: 1 };
	const file = daemonStartFailurePath();
	const temp = `${file}.${process.pid}.tmp`;
	await Bun.write(temp, JSON.stringify(failure));
	await fs.rename(temp, file);
	return failure;
}

/** Actionable description of a failed start, naming the endpoint and the runtime dir. */
export function describeStartFailure(failure: DaemonStartFailure): string {
	const code = failure.code ? ` (${failure.code})` : "";
	const times =
		failure.attempts > 1 ? ` ${failure.attempts} times since ${new Date(failure.firstAt).toISOString()}` : "";
	// Only an OS error (it carries a code) points at the endpoint itself.
	let hint = "";
	if (failure.code && daemonTcpAddress()) hint = ` Check that ${DAEMON_TCP_ENV} names a free local address.`;
	else if (failure.code && process.platform !== "win32") {
		hint = ` The runtime dir must be on a local filesystem that supports Unix sockets; set ${DAEMON_DIR_ENV} to move it.`;
	}
	return (
		`The omp daemon failed to start${times} at ${failure.address}: ${failure.message}${code}. ` +
		`Runtime dir: ${daemonDir()}.${hint}`
	);
}

/** Client-side error while a recorded failure holds back new starts. */
export function startBackoffError(failure: DaemonStartFailure): Error {
	const retryAt = new Date(startRetryAt(failure)).toISOString();
	return new Error(
		`${describeStartFailure(failure)} Next start attempt after ${retryAt}; remove ${daemonStartFailurePath()} to retry now.`,
	);
}

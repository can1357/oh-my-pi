/**
 * Shared automation Chromium supervised by the omp daemon: instead of every omp process launching (and sometimes
 * orphaning) a private Chromium, the headless kind attaches to one daemon-supervised Chrome per project directory.
 * Every attached process holds a lease; the daemon stops Chrome shortly after the last lease goes, so Chrome never
 * outlives omp, while a daemon crash or upgrade keeps it. `open` is find-or-start in the daemon, so concurrent
 * acquisitions across processes converge on a single launch.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	acquireFileLock,
	errorMessage,
	type FileLockHandle,
	getDaemonRuntimeDir,
	logger,
	sanitizeText,
	withTimeout,
} from "@oh-my-pi/pi-utils";
import { daemonClient } from "../../daemon/client";
import type { UnitPolicy, UnitSnapshot } from "../../daemon/daemon-types";
import { canonicalProjectDir } from "../../daemon/paths";
import { type DaemonClient, type OpenRequest, type OpenResult, projectScope } from "../../daemon/protocol";
import { workerEnvFromParent } from "../../subprocess/worker-client";
import { ToolError, throwIfAborted } from "../tool-errors";
import { findProfileLockOwner, probeCdpStatus } from "./attach";
import { discardOwnedProfileSessions, resolveSharedBrowserLaunchSpec, seedOwnedProfilePreferences } from "./launch";
import type { SharedTargetScope } from "./orphan-registry";
import { describeUnit, isLiveUnit, type UnitIdentity, UnitLease } from "./unit-lease";

/** Chrome prints this on stderr once the CDP listener is up; the daemon's ready check captures the line. */
const READY_LOG_PATTERN = String.raw`DevTools listening on ws://\S+`;
const READY_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;
/**
 * How long a just-started Chrome may take to serve /json/version after printing its endpoint: the listener is up
 * before startup finishes (a cold first launch answers seconds later), so one silent probe is not a failure.
 */
const FRESH_ANSWER_WAIT_MS = 10_000;
const FRESH_ANSWER_RETRY_MS = 200;
/** Lines of Chrome's output a failed start reports. */
const OUTPUT_TAIL_LINES = 6;
/**
 * Chrome dies shortly after the project's last omp client lets go (`hold: "leases"`). Detached, a daemon crash or
 * upgrade leaves it running: the next daemon re-adopts it and stops it unless a returning client retakes a lease.
 */
const SHARED_BROWSER_POLICY: Partial<UnitPolicy> = {
	hold: "leases",
	idleMs: 3_000,
	onIdle: "stop",
	restart: "no",
	survive: "detached",
};
/** Longest one client holds the profile claim through a cold start (ready and answer waits plus IPC slack). */
const PROFILE_CLAIM_WAIT_MS = READY_TIMEOUT_MS + FRESH_ANSWER_WAIT_MS + 15_000;
const PROFILE_CLAIM_RETRY_MS = 100;
/** Grace given to Chrome to exit before the daemon kills it; matches `omp ps stop`. */
const STOP_TIMEOUT_MS = 5_000;
/** Hard bound on one post-cleanup reachability check (both probes and the stop), so its single-flight entry clears. */
const HEALTH_CHECK_BUDGET_MS = 15_000;
/**
 * Hard cap on one probe attempt: the probe's HTTP budget plus the connect window before it starts (`rawHttpGet` awaits
 * `Bun.connect` before its timer runs, so a stalled TCP connect would otherwise outlive the health budget).
 */
const PROBE_ATTEMPT_CAP_MS = PROBE_TIMEOUT_MS + 1_500;
/** Marker for a probe the cap abandoned, as opposed to a probe that failed on its own terms. */
const PROBE_STALLED = "Shared browser probe did not settle";

/** Daemon-supervised browser endpoint one omp process attached to. */
export interface SharedBrowserEndpoint {
	wsEndpoint: string;
	/** The daemon-launched Chrome's process, which owns its windows on screen. */
	pid?: number;
	/** Unit key (`omp.browser.headless`/`omp.browser.headed`). */
	daemonName: string;
	/** Canonical project directory of the unit's scope. */
	projectDir: string;
	/** Keeps Chrome alive while this process uses it; release on dispose. */
	lease: UnitLease;
}

/** Stable unit key of the shared automation browser. */
export function sharedBrowserDaemonName(headless: boolean): string {
	return headless ? "omp.browser.headless" : "omp.browser.headed";
}

/** True for the project-shared browser units. */
export function isSharedBrowserUnit(unit: UnitSnapshot): boolean {
	return (
		unit.kind === "proc" &&
		unit.scope.kind === "project" &&
		(unit.key === sharedBrowserDaemonName(true) || unit.key === sharedBrowserDaemonName(false))
	);
}

/** Stable per-project profile, reused across launches. */
function sharedBrowserProfileDir(projectDir: string, name: string): string {
	return path.join(getDaemonRuntimeDir(projectDir), `${name}.profile`);
}

function wsEndpointOf(unit: UnitSnapshot | undefined): string | undefined {
	return unit?.readyMatch?.match(/ws:\/\/\S+/)?.[0];
}

/** CDP liveness probe: the ws endpoint host must answer /json/version. */
async function probeEndpoint(wsEndpoint: string): Promise<boolean> {
	let host: string;
	try {
		host = new URL(wsEndpoint).host;
	} catch {
		return false;
	}
	const status = await probeCdpStatus(`http://${host}/json/version`, { timeoutMs: PROBE_TIMEOUT_MS });
	return status !== null && status >= 200 && status < 300;
}

/**
 * Ensure the project-shared automation Chromium is running and reachable, launching it under the daemon when needed,
 * and take a lease on it.
 *
 * Chromium reads Preferences only at startup and rewrites them from memory, so only the launching client may prepare
 * the profile, before the launch. The profile claim makes adopt-or-start one decision per profile. A live but
 * unreachable Chrome is replaced once, on a freshly prepared profile. Throws a ToolError naming why the shared path
 * is unavailable: the browser holding the profile when one does, otherwise the tail of Chrome's output. Per-open
 * process flags are absent: a running shared Chromium cannot be relaunched for one tab, so invalid-certificate
 * handling stays page-scoped through CDP.
 */
export async function ensureSharedBrowser(opts: {
	projectDir: string;
	headless: boolean;
	viewport?: { width: number; height: number };
	signal?: AbortSignal;
}): Promise<SharedBrowserEndpoint> {
	const projectDir = await canonicalProjectDir(opts.projectDir);
	const name = sharedBrowserDaemonName(opts.headless);
	const userDataDir = sharedBrowserProfileDir(projectDir, name);
	const launch = await resolveSharedBrowserLaunchSpec({
		headless: opts.headless,
		userDataDir,
		viewport: opts.viewport,
	});
	if (!launch) throw new ToolError("Shared browser daemon unavailable: no Chromium executable could be resolved");
	await fs.mkdir(userDataDir, { recursive: true });
	const client = await daemonClient();
	throwIfAborted(opts.signal);
	const identity: UnitIdentity = { kind: "proc", scope: projectScope(projectDir), key: name };
	const request: OpenRequest = {
		...identity,
		label: opts.headless ? "Shared headless Chromium" : "Shared Chromium",
		proc: {
			application: launch.executablePath,
			args: launch.args,
			env: workerEnvFromParent(),
			cwd: projectDir,
			pty: false,
			ready: { log: READY_LOG_PATTERN, timeoutMs: READY_TIMEOUT_MS },
			window: !opts.headless,
		},
		policy: SHARED_BROWSER_POLICY,
	};
	const claim = await claimProfile(userDataDir, opts.signal);
	try {
		const existing = await describeUnit(client, identity, opts.signal);
		let reason: string | undefined;
		if (isLiveUnit(existing)) {
			const adopted = await openShared(client, request, projectDir, launch.executablePath, false, opts.signal);
			if (!("reason" in adopted)) return adopted;
			reason = `the running Chrome (pid ${existing?.pids[0] ?? "?"}) was unusable (${adopted.reason}), so it was stopped`;
		}
		// Without the claim the profile cannot be prepared (an unprepared start restores the stale session).
		if (!claim) {
			throw new ToolError(
				`Shared browser daemon unavailable: ${reason ? `${reason}, and ` : ""}another omp process held the shared browser profile while starting Chrome. \`omp ps\` lists the ${name} unit.`,
			);
		}
		await seedOwnedProfilePreferences(userDataDir);
		await discardOwnedProfileSessions(userDataDir);
		const replace = reason !== undefined;
		const started = await openShared(client, request, projectDir, launch.executablePath, replace, opts.signal);
		if (!("reason" in started)) return started;
		// A live instance on the profile refuses the new Chrome, which exits 21 (profile in use). The daemon adopts
		// no Chromium it did not start, such as the one a pre-19.0 omp's per-project broker runs.
		const holder = started.exited ? await findProfileLockOwner(userDataDir) : null;
		if (holder) {
			throw new ToolError(
				`Shared browser daemon unavailable: ${reason ? `${reason}, and ` : ""}its profile ${userDataDir} is held by ${holder.executable} (pid ${holder.owner.pid}), which the omp daemon does not manage: the shared browser of an older omp version, or another process. Close it, or end the older omp sessions in this project, then retry.`,
			);
		}
		throw new ToolError(
			`Shared browser daemon unavailable: ${reason ? `${reason}; its replacement failed: ` : ""}${started.reason}. \`omp ps\` lists the ${name} unit.`,
		);
	} finally {
		claim?.release();
	}
}

/**
 * Open (adopt or start) the shared unit and probe it: the endpoint with a held lease, or why not (unit stopped)
 * and whether Chrome exited on its own.
 */
async function openShared(
	client: DaemonClient,
	request: OpenRequest,
	projectDir: string,
	executablePath: string,
	replace: boolean,
	signal?: AbortSignal,
): Promise<SharedBrowserEndpoint | { reason: string; exited: boolean }> {
	let opened: OpenResult;
	try {
		opened = await client.open({ ...request, replace }, signal);
	} catch (error) {
		throwIfAborted(signal);
		const message = errorMessage(error);
		logger.debug("Shared browser open failed", { name: request.key, error: message });
		return { reason: `the daemon refused to start Chrome (${executablePath}): ${message}`, exited: false };
	}
	const lease = new UnitLease(client, request, opened);
	const unit = lease.unit;
	const wsEndpoint = wsEndpointOf(unit);
	let answers: boolean;
	try {
		answers = wsEndpoint !== undefined && (await endpointAnswers(client, unit, wsEndpoint, opened.created, signal));
	} catch (error) {
		// An abort mid-wait must not leave the lease holding the shared Chrome past its idle policy.
		await lease.release();
		throw error;
	}
	if (wsEndpoint && answers) {
		return { wsEndpoint, pid: unit.pids[0], daemonName: request.key, projectDir, lease };
	}
	await lease.release();
	// The open-time snapshot predates the probes; only a fresh one tells a Chrome that died from a silent one.
	const latest = (await describeUnit(client, unit.id, signal)) ?? unit;
	const exit = `${latest.exitCode === undefined ? "" : ` with code ${latest.exitCode}`}${latest.exitReason ? ` (${latest.exitReason})` : ""}`;
	const exited = !isLiveUnit(latest);
	const failure = exited
		? `Chrome (${executablePath}) exited${exit} ${wsEndpoint ? "after printing its DevTools endpoint" : "before it was ready"}`
		: !wsEndpoint
			? `Chrome (${executablePath}) printed no DevTools endpoint within ${READY_TIMEOUT_MS / 1000}s`
			: `Chrome (${executablePath}) did not answer on its DevTools endpoint${opened.created ? ` within ${FRESH_ANSWER_WAIT_MS / 1000}s` : ""}`;
	const tail = await outputTail(client, unit.id, signal);
	if (!exited) await stopUnit(client, unit, signal);
	return { reason: tail ? `${failure}; its last output: ${tail}` : failure, exited };
}

/**
 * Whether the unit's CDP endpoint answers. A Chrome this open just started gets {@link FRESH_ANSWER_WAIT_MS} while it
 * stays live; an adopted one has been serving since its own start, so one silent probe condemns it.
 */
async function endpointAnswers(
	client: DaemonClient,
	unit: UnitSnapshot,
	wsEndpoint: string,
	fresh: boolean,
	signal?: AbortSignal,
): Promise<boolean> {
	const deadline = Date.now() + (fresh ? FRESH_ANSWER_WAIT_MS : 0);
	while (!(await probeEndpoint(wsEndpoint))) {
		throwIfAborted(signal);
		if (Date.now() >= deadline || !isLiveUnit(await describeUnit(client, unit.id, signal))) return false;
		await Bun.sleep(FRESH_ANSWER_RETRY_MS);
	}
	return true;
}

/** Claim the shared profile; null when another client held it past the wait. */
async function claimProfile(userDataDir: string, signal?: AbortSignal): Promise<FileLockHandle | null> {
	try {
		return await acquireFileLock(userDataDir, {
			retries: Math.ceil(PROFILE_CLAIM_WAIT_MS / PROFILE_CLAIM_RETRY_MS),
			retryDelayMs: PROFILE_CLAIM_RETRY_MS,
			signal,
		});
	} catch (error) {
		throwIfAborted(signal);
		logger.warn("Shared browser profile stayed claimed", { userDataDir, error: errorMessage(error) });
		return null;
	}
}

/** Stop exactly this generation of the unit; the resulting snapshot, or undefined when the daemon refused. */
async function stopUnit(
	client: DaemonClient,
	unit: UnitSnapshot,
	signal?: AbortSignal,
): Promise<UnitSnapshot | undefined> {
	try {
		const request = { op: "stop", unit: unit.id, timeoutMs: STOP_TIMEOUT_MS, generation: unit.generation } as const;
		return (await client.request(request, signal)).unit;
	} catch (error) {
		throwIfAborted(signal);
		logger.debug("Shared browser stop failed", { name: unit.key, error: errorMessage(error) });
		return undefined;
	}
}

/**
 * Restart a project-shared browser for `omp ps`. The daemon's own restart would reopen every page the stopped process
 * had open, so this holds the profile claim, stops the unit, prepares the profile as for a cold start, then relaunches.
 */
export async function restartSharedBrowser(unit: UnitSnapshot, signal?: AbortSignal): Promise<UnitSnapshot> {
	if (unit.scope.kind !== "project") throw new Error(`${unit.key} is not a project-shared browser`);
	const userDataDir = sharedBrowserProfileDir(unit.scope.dir, unit.key);
	const client = await daemonClient();
	const claim = await claimProfile(userDataDir, signal);
	if (!claim) throw new Error(`${unit.key} is being started by another omp process; try again shortly`);
	try {
		const stopped = (await client.request({ op: "stop", unit: unit.id, timeoutMs: STOP_TIMEOUT_MS }, signal)).unit;
		if (isLiveUnit(stopped)) {
			throw new Error(`${unit.key} is still ${stopped.state} after the stop; it was not restarted`);
		}
		await seedOwnedProfilePreferences(userDataDir);
		await discardOwnedProfileSessions(userDataDir);
		return (await client.request({ op: "restart", unit: unit.id }, signal)).unit;
	} finally {
		claim.release();
	}
}

/** The last lines Chrome printed under the daemon, one line; empty when the daemon has none to give. */
async function outputTail(client: DaemonClient, unitId: string, signal?: AbortSignal): Promise<string> {
	try {
		const result = await client.request(
			{ op: "logs", unit: unitId, lines: OUTPUT_TAIL_LINES, head: false, follow: false, timeoutMs: 1_000 },
			signal,
		);
		return sanitizeText(result.text)
			.split("\n")
			.map(line => line.trim())
			.filter(line => line.length > 0)
			.join(" | ");
	} catch {
		throwIfAborted(signal);
		return "";
	}
}

/** Seams for {@link stopSharedBrowserIfUnreachable}; the defaults hit the real daemon and CDP probe. */
export interface SharedBrowserHealthDeps {
	client?: DaemonClient;
	probe?: (wsEndpoint: string) => Promise<boolean>;
	signal?: AbortSignal;
	/** Override the per-attempt probe cap ({@link PROBE_ATTEMPT_CAP_MS}); slower values are only for tests. */
	probeCapMs?: number;
}

/** In-flight checks per shared browser unit, so the tabs of one failed sweep share one stop round. */
const reachabilityChecks = new Map<string, Promise<boolean>>();

/**
 * Stop the project-shared browser when its CDP endpoint has stopped answering, so a Chromium that wedged after
 * attaching (a 9.1 GB browser survived 19 h in the 2026-09-27 incident) is replaced and its leaked targets die with it.
 * Two silent probes in a row gate the stop (one slow answer is not a wedge, and the stop costs every session its
 * tabs), and the stop names the generation that failed them. A unit not yet ready is left to the acquire path.
 * Concurrent failed closes share one check. Never throws; true only when the daemon confirmed the stop.
 */
export function stopSharedBrowserIfUnreachable(
	scope: SharedTargetScope,
	deps: SharedBrowserHealthDeps = {},
): Promise<boolean> {
	const key = `${scope.projectDir}\u0000${scope.daemonName}`;
	const inFlight = reachabilityChecks.get(key);
	if (inFlight) return inFlight;
	// The outer race guarantees the check (and its single-flight entry) settles even when an await underneath cannot
	// be bounded from here (a daemon socket connect, a TCP connect that never opens).
	const run = withTimeout(
		checkSharedBrowserReachable(scope, deps),
		HEALTH_CHECK_BUDGET_MS,
		"Shared browser reachability check exceeded its budget",
	).catch(() => false);
	reachabilityChecks.set(key, run);
	void run.finally(() => {
		if (reachabilityChecks.get(key) === run) reachabilityChecks.delete(key);
	});
	return run;
}

/** One reachability round. Resolves false for every non-destructive outcome; never rejects. */
async function checkSharedBrowserReachable(scope: SharedTargetScope, deps: SharedBrowserHealthDeps): Promise<boolean> {
	const signal = deps.signal ?? AbortSignal.timeout(HEALTH_CHECK_BUDGET_MS);
	const deadlineAt = Date.now() + HEALTH_CHECK_BUDGET_MS;
	try {
		const client = deps.client ?? (await daemonClient());
		const identity: UnitIdentity = { kind: "proc", scope: projectScope(scope.projectDir), key: scope.daemonName };
		const existing = await describeUnit(client, identity, signal);
		if (!existing || !isLiveUnit(existing)) return false;
		const wsEndpoint = wsEndpointOf(existing);
		// No endpoint stamped yet: still starting; stopping would race a cross-process start the acquire path owns.
		if (!wsEndpoint) return false;
		const probe = deps.probe ?? probeEndpoint;
		/**
		 * `silent` when the endpoint did not answer 2xx in time (refused, stalled, non-2xx, slow, or capped): the
		 * sessions sharing it cannot drive it either. `answered` on a 2xx; `unknown` once the health budget is spent.
		 */
		async function probeAttempt(endpoint: string): Promise<"answered" | "silent" | "unknown"> {
			const capMs = Math.min(deps.probeCapMs ?? PROBE_ATTEMPT_CAP_MS, deadlineAt - Date.now());
			if (capMs <= 0) return "unknown";
			try {
				return (await withTimeout(probe(endpoint), capMs, PROBE_STALLED)) ? "answered" : "silent";
			} catch (error) {
				// Only the cap means "no answer"; a probe failing on its own terms is not evidence against the browser.
				if (error instanceof Error && error.message === PROBE_STALLED) return "silent";
				throw error;
			}
		}
		if ((await probeAttempt(wsEndpoint)) !== "silent") return false;
		if ((await probeAttempt(wsEndpoint)) !== "silent") return false;
		// The stop targets only the generation that failed the probes. `stopUnit` absorbs a refused stop, so only a
		// terminal snapshot proves it: reporting a stop that never happened would make the caller forget open targets.
		const stopped = await stopUnit(client, existing, signal);
		if (stopped?.state !== "exited" && stopped?.state !== "failed") {
			logger.debug("Shared browser stop was not confirmed", { daemon: scope.daemonName, state: stopped?.state });
			return false;
		}
		logger.warn("Stopped the project-shared browser after a cleanup failure", {
			daemon: scope.daemonName,
			projectDir: scope.projectDir,
			reason: "its CDP endpoint stopped answering",
		});
		return true;
	} catch (error) {
		logger.debug("Shared browser reachability check failed", {
			daemon: scope.daemonName,
			error: errorMessage(error),
		});
		return false;
	}
}

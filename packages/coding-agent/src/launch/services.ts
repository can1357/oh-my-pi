/** Session-owned named services: `proc` units of the omp daemon in the session's project scope. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TERMINAL_STATES } from "../cli/ps-model";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tools/tool-errors";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import { compileNotifyPattern } from "../async/notify";
import { canonicalProjectDir, DaemonTimeoutError, daemonClient } from "../daemon/client";
import { daemonDir, unitLogDir } from "../daemon/paths";
import {
	DAEMON_OUTPUT_PATTERN_FLAGS,
	type DaemonClient,
	type DaemonLogs,
	type DaemonOp,
	type DaemonResult,
	type ProcSpec,
	projectScope,
	scopeKey,
	type UnitPolicy,
	type UnitScope,
	type UnitSnapshot,
} from "../daemon/protocol";
import { shellProcessCommand } from "../exec/shell-process";
import { shellJobController } from "../exec/shell-job-controller";
import { isUrlPath } from "../internal-urls/url-filesystem";
import type { ToolSession } from "../tools";
import { isSharedBrowserUnit } from "../tools/browser/shared-daemon";
import { resolveToCwd } from "../tools/path-utils";
import { cfgLaunchEnabled, cfgLaunchOwnerNotifications, cfgLaunchPersist } from "../tools/settings";
import { awaitServiceObservationBarrier } from "./diagnostic-observers";

/** Unit kind of every named service. */
const SERVICE_KIND = "proc";
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const SERVICE_NAME_RULE = "Service name must be 1-48 letters, numbers, dots, underscores, or hyphens";

export interface ServiceReady {
	log?: string;
	port?: number;
	host?: string;
	timeout?: number;
}
export interface ServiceStart {
	name: string;
	command: string;
	cwd?: string;
	pty?: boolean;
	ready?: ServiceReady;
	/** Regex; each output line it matches is reported to the owning session while the service runs. */
	notify?: string;
	/** Overlay on the configured shell env; wins over it. */
	env?: Record<string, string>;
	/**
	 * Script the service's shell sources first: the mounts behind the URL paths its command may
	 * name (`local://…`, a URL `cwd`), then the functions and aliases of the session starting it.
	 */
	seed?: string;
}

/** The script a service's shell sources, beside the daemon's other per-service files. */
const SERVICE_SEED_FILE = "shell.sh";

const serviceStateKey = Symbol("ownedServices");
interface OwnedService {
	id: string;
	startedAt: number;
	scope: UnitScope;
	/** The unit lives on this process's lease, which must be retaken after a daemon reconnect. */
	leased: boolean;
}
interface ServiceSession extends ToolSession {
	[serviceStateKey]?: {
		owned: Map<string, OwnedService>;
		/**
		 * Units this session started or adopted on its lease without an owner
		 * (`launch.ownerNotifications: false`): no owner events track them, but the
		 * lease must still be retaken after a daemon reconnect, by key → scope.
		 */
		unownedLeases: Map<string, { scope: UnitScope; id: string }>;
		listeners: Set<() => void>;
		subscribed: boolean;
	};
}
function serviceState(session: ToolSession): NonNullable<ServiceSession[typeof serviceStateKey]> {
	return ((session as ServiceSession)[serviceStateKey] ??= {
		owned: new Map(),
		unownedLeases: new Map(),
		listeners: new Set(),
		subscribed: false,
	});
}

async function sessionScope(session: ToolSession): Promise<UnitScope> {
	return projectScope(await canonicalProjectDir(session.cwd));
}

/** Directory of the daemon-side files omp keeps for one named service in one project. */
function serviceFilesDir(scope: UnitScope, name: string): string {
	const scopeHash = Bun.hash
		.wyhash(scope.kind === "project" ? scope.dir : scope.kind)
		.toString(16)
		.padStart(16, "0");
	return path.join(daemonDir(), "services", scopeHash, name);
}

/** Write the script `name`'s shell sources at each start, where a daemon-side relaunch finds it again. */
async function writeServiceSeed(scope: UnitScope, name: string, seed: string): Promise<string> {
	const dir = serviceFilesDir(scope, name);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, SERVICE_SEED_FILE);
	await fs.writeFile(file, seed, { mode: 0o600 });
	return file;
}

export function hasLiveOwnedService(session: ToolSession): boolean {
	return ((session as ServiceSession)[serviceStateKey]?.owned.size ?? 0) > 0;
}

/** Names already tracked by this session; reading them makes no daemon request. */
export function liveOwnedServiceNames(session: ToolSession): string[] {
	return [...serviceState(session).owned.keys()];
}

export function waitForOwnedServiceCompletion(session: ToolSession, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted || !hasLiveOwnedService(session)) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	const pending = serviceState(session).listeners;
	const finish = (): void => {
		pending.delete(finish);
		signal?.removeEventListener("abort", finish);
		resolve();
	};
	pending.add(finish);
	signal?.addEventListener("abort", finish, { once: true });
	return promise;
}

function serviceOwner(session: ToolSession): string | null | undefined {
	return session.getSessionId?.() ?? session.getAgentId?.();
}

/**
 * Owner recorded on a unit this session starts or adopts: none when the project opts out of
 * owner notifications (`launch.ownerNotifications: false`), unless an explicit `notify` regex
 * needs an owner to report to.
 */
function openOwner(session: ToolSession, notify?: string): string | undefined {
	if (notify === undefined && !cfgLaunchOwnerNotifications.get(session.settings)) return undefined;
	return serviceOwner(session) ?? undefined;
}

function track(session: ToolSession, unit: UnitSnapshot): void {
	if (unit.kind !== SERVICE_KIND) return;
	const owner = serviceOwner(session);
	if (unit.owner !== owner) return;
	const services = serviceState(session).owned;
	if (TERMINAL_STATES[unit.state]) services.delete(unit.key);
	else
		services.set(unit.key, {
			id: unit.id,
			startedAt: unit.startedAt,
			scope: unit.scope,
			leased: unit.policy.hold === "leases",
		});
}

/** Remember a unit this session opened on its lease without an owner, so a daemon reconnect retakes the lease. */
function trackUnownedLease(session: ToolSession, unit: UnitSnapshot): void {
	const leases = serviceState(session).unownedLeases;
	// An owned, non-lease or ended unit under this name is no longer ours to keep leased.
	if (unit.owner !== undefined || unit.policy.hold !== "leases" || TERMINAL_STATES[unit.state])
		leases.delete(unit.key);
	else leases.set(unit.key, { scope: unit.scope, id: unit.id });
}

function notifyListeners(session: ToolSession): void {
	for (const listener of serviceState(session).listeners) listener();
}

/** Give back a lease a reconnect retake must not keep. A missing lease is already gone. */
function releaseLease(client: DaemonClient, lease: string | undefined): void {
	if (lease !== undefined) void client.request({ op: "release", lease }).catch(() => undefined);
}

function warnRetakeFailed(key: string, error: unknown): void {
	logger.warn("Failed to retake a service lease after a daemon reconnect", {
		service: key,
		error: error instanceof Error ? error.message : String(error),
	});
}

function subscribe(session: ToolSession, client: DaemonClient): void {
	const owner = serviceOwner(session);
	if (!owner) return;
	const state = serviceState(session);
	if (state.subscribed) return;
	state.subscribed = true;
	const unsubscribe = client.onCompletion(owner, event => {
		const tracked = serviceState(session).owned.get(event.unit.key);
		if (tracked?.id === event.unit.id && tracked.startedAt === event.unit.startedAt) {
			track(session, event.unit);
			notifyListeners(session);
		}
		return session.queueLaunchCompletion?.(event);
	});
	const unsubscribeNotify = client.onNotify(owner, event => {
		const { unit } = event;
		// The match proves the service live: track it, so `running` answers even before this session lists its services.
		track(session, unit);
		session.queueServiceNotify?.({
			id: unit.key,
			type: "service",
			pattern: event.pattern,
			running: () => serviceState(session).owned.get(unit.key)?.id === unit.id,
			owner,
			lines: event.lines,
			omitted: event.omitted,
			stopped: event.stopped,
		});
	});
	// Leases died with the old connection: retake them before the units' idle grace runs out.
	const unsubscribeReconnect = client.onReconnect(() => {
		for (const [key, { leased, scope, id }] of serviceState(session).owned) {
			if (!leased) continue;
			client
				.open({ kind: SERVICE_KIND, scope, key, owner, awaitReady: false })
				.then(result => {
					const owned = serviceState(session).owned;
					// A completion settled this entry while the open was in flight: writing the older
					// running snapshot back would block wait.
					if (owned.get(key)?.id !== id) return releaseLease(client, result.lease);
					// The name now holds a different unit (another session's replacement): not ours to keep.
					if (result.unit.id !== id) {
						owned.delete(key);
						notifyListeners(session);
						return releaseLease(client, result.lease);
					}
					track(session, result.unit);
					// The unit changed owner or stopped living on leases: give the lease back.
					if (result.unit.owner !== owner || result.unit.policy.hold !== "leases") {
						releaseLease(client, result.lease);
					}
				})
				.catch(error => warnRetakeFailed(key, error));
		}
		// Retaken without an owner, so opting out of owner notifications stays in force.
		for (const [key, { scope, id }] of serviceState(session).unownedLeases) {
			client
				.open({ kind: SERVICE_KIND, scope, key, awaitReady: false })
				.then(result => {
					// The name now holds a different unit (another session's replacement): it is not ours to keep.
					if (result.unit.id !== id) {
						// Only forget the entry this retake was for: a service this session started under the
						// same name while the retake was pending is tracked under its own id and stays.
						const leases = serviceState(session).unownedLeases;
						if (leases.get(key)?.id === id) leases.delete(key);
						return releaseLease(client, result.lease);
					}
					trackUnownedLease(session, result.unit);
					// The unit turned owned or stopped living on leases: give the lease back.
					if (result.unit.owner !== undefined || result.unit.policy.hold !== "leases") {
						releaseLease(client, result.lease);
					}
				})
				.catch(error => warnRetakeFailed(key, error));
		}
	});
	const detach = (): void => {
		unsubscribeNotify();
		unsubscribeReconnect();
		unsubscribe({ preservePending: true });
		state.subscribed = false;
		state.owned.clear();
		state.unownedLeases.clear();
		notifyListeners(session);
	};
	session.registerDisposeCallback?.(detach);
	// The previous session stays resumable (`/resume`, fork parent), so keep its completions
	// queued in the daemon for replay when that session id re-subscribes. Its services' `notify`
	// matches are not kept: they reach it again once it does.
	session.registerSessionChangeCallback?.(detach);
}

async function request<O extends DaemonOp>(
	session: ToolSession,
	operation: O,
	signal?: AbortSignal,
): Promise<DaemonResult<O["op"]>> {
	// The first connect (and daemon spawn) is shared: a caller's abort leaves it running for the others.
	await untilAborted(signal, () => awaitServiceObservationBarrier(serviceOwner(session)));
	const client = await untilAborted(signal, daemonClient);
	subscribe(session, client);
	return client.request(operation, signal);
}

/** Diagnostic observation handle for a single project scope, independent of owned completion delivery. */
export interface ServiceObservationHandle {
	/** List current `proc` services in this project scope. */
	list(signal?: AbortSignal): Promise<UnitSnapshot[]>;
	/** Update the set of observed owners without re-subscribing. */
	setOwners(owners: ReadonlySet<string>): void;
	/** Stop observing settled service transitions. */
	dispose(): void;
}

/**
 * Observe settled `proc` service generations (`restarting`, `exited`, `failed`) for `owners`
 * in `cwd`'s project scope without claiming owned completion delivery, acknowledging pending
 * completions, or keeping the process event loop alive. Resolves once the daemon acknowledges
 * `watch`, establishing a barrier for any fast service launched afterward.
 */
export async function observeProjectServices(
	cwd: string,
	owners: ReadonlySet<string>,
	listener: (unit: UnitSnapshot) => void,
	onGap?: (reason: string) => void,
): Promise<ServiceObservationHandle> {
	const [client, canonicalDir] = await Promise.all([daemonClient(), canonicalProjectDir(cwd)]);
	const scope = projectScope(canonicalDir);
	const expectedScopeKey = scopeKey(scope);
	let watchedOwners = new Set(owners);
	let disposed = false;
	let armed = false;
	const unsubscribe = client.onUnit(
		event => {
			if (disposed || event.removed) return;
			const { unit } = event;
			if (unit.kind !== SERVICE_KIND) return;
			if (unit.state !== "restarting" && !TERMINAL_STATES[unit.state]) return;
			if (scopeKey(unit.scope) !== expectedScopeKey) return;
			if (!unit.owner || !watchedOwners.has(unit.owner)) return;
			listener(unit);
		},
		{
			keepAlive: false,
			onGap: reason => {
				if (armed && !disposed) onGap?.(reason);
			},
		},
	);
	try {
		await client.request({ op: "watch" });
		armed = true;
	} catch (error) {
		unsubscribe();
		throw error;
	}
	return {
		async list(signal?: AbortSignal): Promise<UnitSnapshot[]> {
			const { units } = await client.request({ op: "list", scope, kind: SERVICE_KIND }, signal);
			return units;
		},
		setOwners(next: ReadonlySet<string>): void {
			watchedOwners = new Set(next);
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			unsubscribe();
		},
	};
}

async function serviceRef(
	session: ToolSession,
	name: string,
): Promise<{ kind: string; scope: UnitScope; key: string }> {
	return { kind: SERVICE_KIND, scope: await sessionScope(session), key: name };
}

/** Exclusions for leftover cleanup, across projects. Does not subscribe or change a session's owned units. */
export async function listRegisteredServicePids(signal: AbortSignal): Promise<number[]> {
	const client = await untilAborted(signal, daemonClient);
	const { units } = await client.request({ op: "list", kind: SERVICE_KIND }, signal);
	return units.flatMap(unit => unit.pids);
}

export async function listServices(session: ToolSession, signal?: AbortSignal): Promise<UnitSnapshot[]> {
	const { units } = await request(
		session,
		{ op: "list", scope: await sessionScope(session), kind: SERVICE_KIND },
		signal,
	);
	const owner = serviceOwner(session);
	serviceState(session).owned.clear();
	for (const unit of units) if (unit.owner === owner) track(session, unit);
	return units;
}

/**
 * {@link listServices} for callers whose jobs and agents live in-process (`wait`,
 * `proc://`): a daemon failure (timeout, crash) must not hide that state. Returns
 * the failure message alongside an empty list; owned-service tracking keeps its
 * last known state. A caller abort still throws.
 */
export async function listServicesTolerant(
	session: ToolSession,
	signal?: AbortSignal,
): Promise<{ services: UnitSnapshot[]; error?: string }> {
	try {
		return { services: await listServices(session, signal) };
	} catch (error) {
		if (signal?.aborted) throw error;
		const message = error instanceof Error ? error.message : String(error);
		logger.warn("Daemon list failed; continuing without service state", { error: message });
		return { services: [], error: message };
	}
}

export async function findService(
	session: ToolSession,
	name: string,
	signal?: AbortSignal,
): Promise<UnitSnapshot | undefined> {
	return (await listServices(session, signal)).find(unit => unit.key === name);
}

/** Output log of a service unit, as the daemon writes it. */
export function serviceUnitLogPath(unit: UnitSnapshot): string {
	return path.join(unitLogDir(unit.id), "output.log");
}

/** Output log of service `name`; undefined when the daemon has no such service. */
export async function serviceLogPath(session: ToolSession, name: string): Promise<string | undefined> {
	const unit = await findService(session, name);
	return unit ? serviceUnitLogPath(unit) : undefined;
}

async function readServiceLogs(
	session: ToolSession,
	name: string,
	lines: number,
	signal?: AbortSignal,
): Promise<DaemonLogs> {
	const result = await request(
		session,
		{
			op: "logs",
			unit: await serviceRef(session, name),
			lines,
			head: false,
			follow: false,
			timeoutMs: 1_000,
		},
		signal,
	);
	track(session, result.unit);
	return result;
}

/** A service's last `lines` output lines in plain text for shell pipelines (`o2ctl services logs`), redraws resolved. */
export async function serviceLogTail(
	session: ToolSession,
	name: string,
	lines: number,
	signal?: AbortSignal,
): Promise<string> {
	return (await readServiceLogs(session, name, lines, signal)).text;
}

export async function serviceLogsWithRows(
	session: ToolSession,
	name: string,
	signal?: AbortSignal,
): Promise<{ text: string; terminalRows?: string[] }> {
	const result = await readServiceLogs(session, name, 1_000, signal);
	return {
		text: result.text.replace(/\n$/, ""),
		...(result.terminalOutput ? { terminalRows: result.terminalOutput.split("\n") } : {}),
	};
}

export async function serviceLogs(session: ToolSession, name: string, signal?: AbortSignal): Promise<string> {
	return (await serviceLogsWithRows(session, name, signal)).text;
}

/**
 * Directory a service process starts in. An absolute path is already resolved —
 * a hoisted shell `cd /` is the filesystem root — so it must not be passed
 * through the tool-input alias again. Relative paths still use that alias.
 */
function serviceDirectory(cwd: string | undefined, sessionCwd: string): string {
	const requested = cwd ?? sessionCwd;
	return path.isAbsolute(requested) ? requested : resolveToCwd(requested, sessionCwd);
}

/**
 * Start a session-owned service and wait for its requested readiness condition.
 * `readyInterrupt` ends only the readiness wait, after the daemon acknowledged
 * the launch: the call then resolves `readyInterrupted` with the launched
 * snapshot while the service keeps starting. Validation, connection, and launch
 * failures still reject. `notifyArmed` reports whether a `notify` regex is watched.
 */
export async function startService(
	session: ToolSession,
	params: ServiceStart,
	signal?: AbortSignal,
	readyInterrupt?: AbortSignal,
): Promise<{
	daemon: UnitSnapshot;
	readyTimedOut: boolean;
	readyInterrupted: boolean;
	notifyArmed: boolean;
}> {
	if (!cfgLaunchEnabled.get(session.settings)) throw new ToolError("Service launch is disabled in this session.");
	if (!SERVICE_NAME.test(params.name)) throw new ToolError(SERVICE_NAME_RULE);
	const ready = params.ready;
	if (ready?.port !== undefined && (!Number.isInteger(ready.port) || ready.port < 1 || ready.port > 65_535))
		throw new ToolError("ready.port must be an integer from 1 to 65535");
	if (ready && !ready.log && ready.port === undefined) throw new ToolError("ready requires log or port");
	if (ready?.log) {
		try {
			new RegExp(ready.log, DAEMON_OUTPUT_PATTERN_FLAGS);
		} catch (error) {
			throw new ToolError(`Invalid readiness regex: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (params.notify) compileNotifyPattern(params.notify);
	const scope = await sessionScope(session);
	const shell = session.settings.getShellConfig();
	// The service is a shell process: the bash tool's shell, with omp's utilities and the mounts
	// its script makes. A URL directory is entered by that shell; the process starts on the host.
	const urlCwd = params.cwd !== undefined && isUrlPath(params.cwd) ? params.cwd : undefined;
	const source = params.seed ? await writeServiceSeed(scope, params.name, params.seed) : undefined;
	const proc: ProcSpec = {
		...shellProcessCommand({
			command: `${shell.prefix ? `${shell.prefix} ` : ""}${params.command}`,
			source,
			cwd: urlCwd,
		}),
		env: { ...shell.env, ...params.env },
		cwd: serviceDirectory(urlCwd === undefined ? params.cwd : undefined, session.cwd),
		pty: params.pty ?? true,
		ready: ready
			? {
					log: ready.log,
					port: ready.port,
					host: ready.host,
					timeoutMs: Math.round(Math.max(0.05, Math.min(3_600, ready.timeout ?? 30)) * 1_000),
				}
			: undefined,
		notify: params.notify,
	};
	const persist = cfgLaunchPersist.get(session.settings);
	// Session services live on this process's lease; persistent ones until stopped.
	const policy: Partial<UnitPolicy> = persist
		? { hold: "persist", restart: "no", survive: "exec" }
		: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" };
	const ref = { kind: SERVICE_KIND, scope, key: params.name };
	const opened = await request(
		session,
		{
			op: "open",
			...ref,
			label: params.name,
			proc,
			policy,
			owner: openOwner(session, params.notify),
			replace: true,
			awaitReady: readyInterrupt === undefined,
			lease: !persist,
		},
		signal,
	).catch(async (error: unknown) => {
		if (!(error instanceof DaemonTimeoutError)) throw error;
		// The daemon may have started the service anyway: say where it stands.
		const described = await request(session, { op: "describe", unit: ref }, signal).catch(() => undefined);
		const pid = described?.unit.pids[0];
		const state = described
			? `${params.name} is ${described.unit.state}${pid === undefined ? "" : ` (pid ${pid})`}; read proc://${params.name}`
			: "the daemon did not answer a status request either";
		throw new ToolError(`Service start request timed out; ${state}.`);
	});
	const launched = opened.unit;
	track(session, launched);
	trackUnownedLease(session, launched);
	const notifyArmed = params.notify !== undefined;
	const readyPending = (unit: UnitSnapshot): boolean =>
		proc.ready !== undefined && unit.readyAt === undefined && !TERMINAL_STATES[unit.state];
	if (!readyInterrupt || !readyPending(launched))
		return { daemon: launched, readyTimedOut: readyPending(launched), readyInterrupted: false, notifyArmed };
	const timeoutMs = Math.max(0, (proc.ready?.timeoutMs ?? 0) - (Date.now() - launched.startedAt));
	try {
		const waited = await request(
			session,
			{ op: "wait", unit: ref, for: "ready", timeoutMs },
			signal ? AbortSignal.any([signal, readyInterrupt]) : readyInterrupt,
		);
		track(session, waited.unit);
		// A pre-ready exit is reported by its terminal state, not as a timeout.
		return {
			daemon: waited.unit,
			readyTimedOut: !waited.matched && !TERMINAL_STATES[waited.unit.state],
			readyInterrupted: false,
			notifyArmed,
		};
	} catch (error) {
		if (readyInterrupt.aborted && !signal?.aborted)
			return { daemon: launched, readyTimedOut: false, readyInterrupted: true, notifyArmed };
		throw error;
	}
}

/**
 * Adopt the running process `pid` as session service `name` (`o2ctl services add`), without
 * restarting it: listed, supervised, and stopped like a started service, with the file its
 * stdout (else stderr) writes to as its output. Fails when `name` is taken by a live service,
 * `pid` is no live process of this user, or it is already a unit's process.
 */
export async function adoptService(
	session: ToolSession,
	name: string,
	pid: number,
	signal?: AbortSignal,
): Promise<{ unit: UnitSnapshot; retiredJobId?: string }> {
	if (!cfgLaunchEnabled.get(session.settings)) throw new ToolError("Service launch is disabled in this session.");
	if (!SERVICE_NAME.test(name)) throw new ToolError(SERVICE_NAME_RULE);
	if (pid === process.pid) throw new ToolError(`pid ${pid} is this omp process`);
	const retire =
		session.asyncJobManager &&
		shellJobController(session.asyncJobManager).prepareAdoption(pid, {
			ownerId: session.getAgentId?.() ?? undefined,
		});
	const persist = cfgLaunchPersist.get(session.settings);
	const { unit } = await request(
		session,
		{
			op: "open",
			...(await serviceRef(session, name)),
			label: name,
			adopt: pid,
			// Held like a started service: on this process's lease, or until stopped.
			policy: persist ? { hold: "persist" } : { hold: "leases", idleMs: 0, onIdle: "stop" },
			owner: openOwner(session),
			awaitReady: false,
			lease: !persist,
		},
		signal,
	);
	const retiredJobId = retire?.();
	track(session, unit);
	trackUnownedLease(session, unit);
	return { unit, retiredJobId };
}

export async function sendService(
	session: ToolSession,
	name: string,
	content: string,
	signal?: AbortSignal,
): Promise<UnitSnapshot> {
	const data = /[\r\n]$/.test(content) ? content : `${content}\r`;
	const { unit } = await request(session, { op: "send", unit: await serviceRef(session, name), data }, signal);
	track(session, unit);
	return unit;
}

export async function stopService(session: ToolSession, name: string, signal?: AbortSignal): Promise<UnitSnapshot> {
	const { unit } = await request(
		session,
		{ op: "stop", unit: await serviceRef(session, name), timeoutMs: 5_000 },
		signal,
	);
	track(session, unit);
	serviceState(session).unownedLeases.delete(name);
	return unit;
}

/** Read a named service's current status from this project's registry. */
export async function describeService(session: ToolSession, name: string, signal?: AbortSignal): Promise<UnitSnapshot> {
	const { unit } = await request(session, { op: "describe", unit: await serviceRef(session, name) }, signal);
	track(session, unit);
	return unit;
}

/** Restart a service from its saved launch command; adopted services have no such command. */
export async function restartService(session: ToolSession, name: string, signal?: AbortSignal): Promise<UnitSnapshot> {
	const { unit } = await request(session, { op: "restart", unit: await serviceRef(session, name) }, signal);
	track(session, unit);
	return unit;
}

/** Remove an adopted service from the project registry without signalling its process. */
export async function detachService(session: ToolSession, name: string, signal?: AbortSignal): Promise<UnitSnapshot> {
	const { unit } = await request(session, { op: "detach", unit: await serviceRef(session, name) }, signal);
	const { owned, unownedLeases } = serviceState(session);
	unownedLeases.delete(name);
	if (owned.get(name)?.id === unit.id) {
		owned.delete(name);
		notifyListeners(session);
	}
	return unit;
}

export async function modeService(
	session: ToolSession,
	name: string,
	mode: "persist" | "session" | "detached",
	signal?: AbortSignal,
): Promise<UnitSnapshot> {
	const ref = await serviceRef(session, name);
	// Detaching relaunches the service, which would start the shared Chrome on an
	// unprepared profile and reopen its previous pages.
	if (mode === "detached" && isSharedBrowserUnit((await request(session, { op: "describe", unit: ref }, signal)).unit))
		throw new Error(`${name} is omp's project-shared browser and cannot be detached`);
	// A session-held service lives on a lease and `mode` takes none: hold one first, or the
	// daemon's idle policy (idleMs 0) stops the service the moment it turns session-held.
	const lease =
		mode === "session"
			? (
					await request(
						session,
						{ op: "open", ...ref, owner: serviceOwner(session) ?? undefined, awaitReady: false },
						signal,
					)
				).lease
			: undefined;
	let unit: UnitSnapshot;
	try {
		({ unit } = await request(session, { op: "mode", unit: ref, mode }, signal));
	} catch (error) {
		// The service did not turn session-held: the lease taken for it would pin it until this connection closes.
		if (lease !== undefined) {
			await request(session, { op: "release", lease }).catch(releaseError =>
				logger.debug("Failed to release a service lease after a failed mode change", {
					service: name,
					error: releaseError instanceof Error ? releaseError.message : String(releaseError),
				}),
			);
		}
		throw error;
	}
	track(session, unit);
	// A quiet (ownerless) service turned session-held now lives on this lease; turned persistent or detached, it no longer does.
	trackUnownedLease(session, unit);
	return unit;
}

export function serviceStatus(unit: UnitSnapshot): string {
	const age = formatDuration(Math.max(0, (unit.exitedAt ?? Date.now()) - unit.startedAt));
	const pid = unit.pids[0];
	return `${unit.key} [service] — ${unit.state} — up ${age}${pid === undefined ? "" : ` — pid ${pid}`}${unit.policy.hold === "persist" ? " — persistent" : ""}${unit.policy.hold === "detached" ? " — detached" : ""}${unit.adopted ? " — adopted" : ""}`;
}

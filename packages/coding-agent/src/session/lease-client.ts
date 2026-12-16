import * as fs from "node:fs";
import * as path from "node:path";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { SESSION_LEASE_WORKER_ARG } from "../cli/worker-selectors";
import { probeDaemon } from "../daemon/client";
import { daemonDir, daemonEndpoint } from "../daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient } from "../daemon/protocol";
import type * as LiveProjectMove from "./live-project-move";
import type * as SessionStorage from "./session-storage";
import { SESSION_LEASES_KIND, remapMovePath, type MoveControl, type SessionOwnerInfo } from "./move-control";

export type LeaseRequest =
	| { method: "claim"; params: { profile: string; key: string; session?: SessionOwnerInfo } }
	| { method: "release"; params: { profile: string; key: string } }
	| { method: "updateOwner"; params: { profile: string; key: string; session: SessionOwnerInfo } }
	| { method: "probe"; params: { profile: string; ids: readonly string[] } };
export type LeaseReply = { result: boolean | boolean[] | null | undefined } | { error: string };
export type LeaseWorkerInput =
	| { type: "init"; replies: MessagePort; state: Int32Array; dir: string; tcp?: string }
	| ({ type: "request" } & LeaseRequest)
	| { type: "ack"; id: string; error?: string };
export type LeaseWorkerEvent = { type: "control"; id: string; control: MoveControl } | { type: "lost"; error: string };

// Storage is synchronous. Only this worker runs the asynchronous daemon client; its
// dedicated reply port and futex do not pump user code inside a storage mutation.
class LeaseBridge {
	readonly #worker: Worker;
	readonly #state = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT)); // [reply counter, connection lost, handoff wait ms]
	readonly #replies: MessagePort;
	#controls: Promise<void> = Promise.resolve();
	#closed = false;

	constructor(
		readonly endpoint: string,
		dir: string,
		tcp: string | undefined,
	) {
		const entry = workerHostEntry();
		this.#worker = entry
			? new Worker(entry, { type: "module", argv: [SESSION_LEASE_WORKER_ARG] })
			: new Worker(new URL("./lease-worker.ts", import.meta.url).href, { type: "module" });
		this.#worker.unref();
		const { port1, port2 } = new MessageChannel();
		this.#replies = port1;
		this.#worker.addEventListener("message", (event: MessageEvent<LeaseWorkerEvent>) => {
			const message = event.data;
			if (message.type === "lost") this.close();
			else this.#controls = this.#controls.then(() => this.#apply(message.id, message.control));
		});
		this.#worker.addEventListener("close", () => this.close());
		this.#worker.addEventListener("error", () => this.close());
		this.#worker.postMessage(
			{ type: "init", replies: port2, state: this.#state, dir, tcp } satisfies LeaseWorkerInput,
			[port2],
		);
	}

	async #apply(id: string, control: MoveControl): Promise<void> {
		try {
			if (control.phase === "freeze") {
				for (const id of control.ids) {
					if (heldKeys.get(`session:${id}`)?.rawHolders) {
						throw new Error(`Session ${id} has an uncooperative session holder`);
					}
				}
			}
			// The runtime depends on storage. Load it in the claiming realm only on an inbound move.
			const { applyMoveControl }: typeof LiveProjectMove = require("./live-project-move");
			await applyMoveControl(control);
			if (control.phase === "moved") {
				for (const held of heldKeys.values()) {
					if (!held.session) continue;
					held.session = {
						...held.session,
						file: remapMovePath(held.session.file, control.paths),
						cwd: held.session.cwd ? remapMovePath(held.session.cwd, control.paths) : held.session.cwd,
						directories: held.session.directories?.map(dir => remapMovePath(dir, control.paths)),
					};
				}
			}
			if (!this.#closed) this.#worker.postMessage({ type: "ack", id } satisfies LeaseWorkerInput);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			if (!this.#closed) this.#worker.postMessage({ type: "ack", id, error: detail } satisfies LeaseWorkerInput);
			else logger.error("Session move notification failed after the connection closed", { error: detail });
		}
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		Atomics.store(this.#state, 1, 1);
		if (bridges.get(this.endpoint) === this) bridges.delete(this.endpoint);
		this.#replies.close();
		this.#worker.terminate();
		for (const lease of heldKeys.values()) {
			if (lease.client !== this) continue;
			lease.client = null;
			if (lease.session || !lease.share) watchOffline(lease, this.endpoint);
		}
		// Do not invent a thaw on transport loss: the coordinator might already
		// have published paths this realm has not received.
	}

	/** The daemon connection is gone; its claims wait in the daemon for this process to take them back. */
	get lost(): boolean {
		return Atomics.load(this.#state, 1) !== 0;
	}

	/**
	 * One synchronous request. A daemon that does not answer in time stalls the endpoint (see
	 * {@link stalled}): the bridge closes, a probe throws, and anything else gets the offline answer.
	 */
	request(request: LeaseRequest): boolean | boolean[] | null | undefined {
		if (this.lost) throw new Error("Session lease daemon connection was lost");
		const seen = Atomics.load(this.#state, 0);
		Atomics.store(this.#state, 2, 0);
		this.#worker.postMessage({ type: "request", ...request } satisfies LeaseWorkerInput);
		if (Atomics.wait(this.#state, 0, seen, 10_000) === "timed-out") {
			const handoff = Atomics.load(this.#state, 2);
			if (!handoff || Atomics.wait(this.#state, 0, seen, handoff) === "timed-out") {
				// A claim the daemon still grants on this connection stays this process's to take back.
				this.close();
				const delayMs = Math.min((stalls.get(this.endpoint)?.delayMs ?? STALL_MIN_MS / 2) * 2, STALL_MAX_MS);
				stalls.set(this.endpoint, { retryAt: Date.now() + delayMs, delayMs });
				if (request.method === "probe") throw new Error("Session lease probe timed out");
				logger.warn("Session lease request timed out; continuing without the daemon", {
					method: request.method,
					retryInMs: delayMs,
				});
				return null;
			}
		}
		stalls.delete(this.endpoint);
		const reply: LeaseReply | undefined = receiveMessageOnPort(this.#replies)?.message;
		if (!reply) throw new Error("Session lease daemon connection was lost");
		if ("error" in reply) throw new Error(reply.error);
		return reply.result;
	}
}

const bridges = new Map<string, LeaseBridge>();
const STALL_MIN_MS = 1_000;
const STALL_MAX_MS = 60_000;
/** Endpoints whose daemon did not answer in time, and when a bridge may talk to each again. */
const stalls = new Map<string, { retryAt: number; delayMs: number }>();

/** Whether `endpoint`'s daemon recently left a request unanswered; until it may be asked again, claims stay offline. */
function stalled(endpoint: string): boolean {
	return Date.now() < (stalls.get(endpoint)?.retryAt ?? 0);
}

function daemonTarget() {
	const tcp = process.env[DAEMON_TCP_ENV];
	const socket = daemonEndpoint();
	return { endpoint: tcp ? `${socket}\u0000${tcp}` : socket, socket, tcp };
}

function bridge({ endpoint, socket, tcp } = daemonTarget()): LeaseBridge | undefined {
	if (stalled(endpoint)) return undefined;
	const existing = bridges.get(endpoint);
	if (existing && !existing.lost) return existing;
	// A lost bridge stays registered until the host handles its worker's `lost` event; a request
	// before then would fail (and fence offline enrollment) on a connection that is already gone.
	existing?.close();
	// The test runner must never reach the user's daemon, only one a test isolated via the env.
	if (!tcp && isBunTestRuntime() && !process.env[DAEMON_DIR_ENV]) return undefined;
	// No daemon to probe; avoid even creating a thread in an offline Unix process.
	if (!tcp && process.platform !== "win32" && !fs.lstatSync(socket, { throwIfNoEntry: false })) return undefined;
	const client = new LeaseBridge(endpoint, daemonDir(), tcp);
	bridges.set(endpoint, client);
	return client;
}

export interface LeaseHandle {
	assertHeld(): void;
	bindingGeneration(): number;
	release(): void;
}
interface HeldLease {
	key: string;
	profile: string;
	session?: SessionOwnerInfo;
	// Undefined starts offline; null forfeits a binding and requires a new broker claim.
	client: LeaseBridge | null | undefined;
	share: boolean;
	refs: number;
	rawHolders: number;
	// Handles predating the last publish rebind, excluding independent new publishers.
	reboundRefs?: number;
	quarantined?: { before: number; refs: number };
	generation: number;
	error?: Error;
}
let nextBindingGeneration = 1;
const heldKeys = new Map<string, HeldLease>();
const offline = new Map<HeldLease, string>();
// A managed descriptor can outlive the session's initial offline registration.
// A refused enrollment must also stop that descriptor from writing unlocked.
const failedProfiles = new Map<string, Set<HeldLease>>();
let retry: Timer | undefined;

function stopEmptyRetry(): void {
	if (!offline.size && retry) {
		clearTimeout(retry);
		retry = undefined;
	}
}

export class OfflineLeaseContention extends Error {}

function failEnrollment(lease: HeldLease, error: unknown): void {
	lease.error = error instanceof Error ? error : new Error(String(error));
	let failed = failedProfiles.get(lease.profile);
	if (!failed) failedProfiles.set(lease.profile, (failed = new Set()));
	failed.add(lease);
	logger.error("Could not enroll an offline session lease", { error: lease.error.message });
}

function enrollOffline(client: LeaseBridge): void {
	for (const [lease, endpoint] of offline) {
		if (endpoint !== client.endpoint || (lease.client === null && lease.session)) continue;
		try {
			const granted = client.request({
				method: "claim",
				params: { profile: lease.profile, key: lease.key, session: lease.session },
			});
			if (granted === null) return; // Endpoint present but still no running daemon.
			if (!granted)
				throw new OfflineLeaseContention(`Another writer holds ${lease.key}; cannot enroll an offline session`);
			lease.client = client;
			lease.generation = nextBindingGeneration++;
		} catch (error) {
			// The connection went away mid-pass: nothing was refused, so the next bridge retries.
			if (client.lost) return;
			failEnrollment(lease, error);
		}
		offline.delete(lease);
	}
	stopEmptyRetry();
}

/**
 * The endpoint's bridge after enrolling its offline claims. Enrollment can lose the bridge (a restarting
 * daemon refused the claim), so it is resolved again for the caller's own request.
 */
function enrolledBridge(target = daemonTarget()): LeaseBridge | undefined {
	const client = bridge(target);
	if (!client || !offline.size) return client;
	enrollOffline(client);
	return bridge(target);
}

function reclaimIdleSessions(endpoint: string): void {
	for (const [lease, address] of offline) {
		if (address !== endpoint || lease.client !== null || !lease.session) continue;
		const { FileSessionStorage }: typeof SessionStorage = require("./session-storage");
		try {
			new FileSessionStorage(lease.profile).hasSessionClaim(lease.session.id, lease.session.file);
		} catch (error) {
			logger.debug("Session claim recovery deferred", { error: String(error) });
		}
	}
}

async function retryOffline(): Promise<void> {
	const target = daemonTarget();
	const scheduled = retry;
	try {
		if (stalled(target.endpoint) || (!target.tcp && isBunTestRuntime() && !process.env[DAEMON_DIR_ENV])) return;
		const peer = await probeDaemon({ awaitRestart: false });
		if (!peer) return;
		peer.close();
		if (retry !== scheduled || target.endpoint !== daemonTarget().endpoint) return;
		const previous = bridges.get(target.endpoint);
		const client = enrolledBridge(target);
		if (client && client === previous) reclaimIdleSessions(target.endpoint);
	} catch (error) {
		for (const [pending, address] of offline) {
			if (address !== target.endpoint) continue;
			failEnrollment(pending, error);
			offline.delete(pending);
		}
	} finally {
		if (retry === scheduled) {
			retry = undefined;
			if (offline.size) scheduleRetry();
		}
	}
}

function scheduleRetry(): void {
	retry ??= setTimeout(retryOffline, 500).unref();
}

function watchOffline(lease: HeldLease, endpoint: string): void {
	offline.set(lease, endpoint);
	scheduleRetry();
}

function assertEnrollment(profile: string, key: string): void {
	const failed = failedProfiles.get(profile);
	if (!failed) return;
	for (const lease of failed) {
		if (!(lease.error instanceof OfflineLeaseContention) || lease.key === key) throw lease.error;
		if (!key.startsWith("publish:")) continue;
		const file =
			lease.session?.file ?? (lease.key.startsWith("publish:") ? lease.key.slice("publish:".length) : undefined);
		if (file && sameJournalPath(file, key.slice("publish:".length))) throw lease.error;
	}
}

function bindingLost(lease: HeldLease): boolean {
	return lease.client === null || lease.client?.lost === true;
}

function releaseBinding(lease: HeldLease): void {
	const client = lease.client;
	if (!client || client.lost) return;
	lease.client = null;
	client.request({ method: "release", params: { profile: lease.profile, key: lease.key } });
}

/** Whether two journal paths name the same file, through symlinks when both exist. */
export function sameJournalPath(left: string, right: string): boolean {
	if (path.resolve(left) === path.resolve(right)) return true;
	try {
		return fs.realpathSync(left) === fs.realpathSync(right);
	} catch {
		return false;
	}
}

function rebindLease(held: HeldLease, allowQuarantined = false): "held" | "contended" | "unavailable" {
	if (held.quarantined?.refs === held.refs && !allowQuarantined) return "unavailable";
	if (!bindingLost(held)) return "held";
	if (!held.share || held.refs === 0) return "unavailable";
	const client = bridge();
	if (!client) return "unavailable";
	try {
		const granted = client.request({
			method: "claim",
			params: { profile: held.profile, key: held.key, session: held.session },
		});
		if (granted === false) return "contended";
		if (granted !== true || client.lost) return "unavailable";
	} catch (error) {
		if (client.lost) return "unavailable";
		throw error;
	}
	held.client = client;
	if (offline.delete(held)) stopEmptyRetry();
	if (held.key.startsWith("publish:")) held.reboundRefs = held.refs;
	held.generation = nextBindingGeneration++;
	return "held";
}

function enrollOfflineLease(lease: HeldLease): void {
	if (lease.client !== undefined || lease.error) return;
	const client = bridge();
	if (!client) return;
	if (offline.has(lease)) {
		enrollOffline(client);
	} else {
		const granted = client.request({
			method: "claim",
			params: { profile: lease.profile, key: lease.key, session: lease.session },
		});
		if (granted === true && !client.lost) {
			lease.client = client;
			lease.generation = nextBindingGeneration++;
		} else if (granted === false)
			failEnrollment(lease, new OfflineLeaseContention(`Another writer holds ${lease.key}`));
	}
	assertEnrollment(lease.profile, lease.key);
}

/** Enroll an offline-held lease now that a daemon may be reachable; false when contention proves it is not held. */
export function enrollLocalLease(profile: string, key: string): boolean {
	const lease = localWriterLease(profile, key);
	if (!lease) return false;
	if (lease.client === undefined && !lease.quarantined) {
		try {
			enrollOfflineLease(lease);
		} catch {
			return false;
		}
	}
	return !bindingLost(lease);
}

/** A held key can be shared by managers/writers in this realm, but never by a GC reservation. */
export function claimLease(
	profile: string,
	key: string,
	{
		share,
		session,
		managed,
		recoverQuarantined,
	}: { share: boolean; session?: SessionOwnerInfo; managed?: boolean; recoverQuarantined?: boolean },
): LeaseHandle | null {
	let held = heldKeys.get(key);
	if (held?.profile === profile && held.error instanceof OfflineLeaseContention) return null;
	assertEnrollment(profile, key);
	if (held) {
		if (!share || !held.share || held.profile !== profile) return null;
		if (held.session && session && !sameJournalPath(held.session.file, session.file)) return null;
		const owner = managed && held.refs === held.rawHolders ? session : undefined;
		if (bindingLost(held)) {
			// Only storage can validate the journal before reclaiming a session.
			if (held.session || rebindLease(held, recoverQuarantined === true) !== "held") return null;
		} else {
			if (held.client === undefined) {
				try {
					enrollOfflineLease(held);
					if (bindingLost(held)) return null;
				} catch (error) {
					if (error === held.error && error instanceof OfflineLeaseContention) return null;
					throw error;
				}
			}
			if (owner) updateSessionOwner(profile, owner);
		}
		held.refs++;
		if (managed && held.client === undefined && !offline.has(held)) watchOffline(held, daemonTarget().endpoint);
	} else {
		const target = daemonTarget();
		const client = enrolledBridge(target);
		assertEnrollment(profile, key);
		const granted = client?.request({ method: "claim", params: { profile, key, session } });
		if (granted === false) return null;
		held = {
			key,
			profile,
			session,
			client: granted === true ? client : undefined,
			refs: 1,
			rawHolders: 0,
			generation: nextBindingGeneration++,
			share,
		};
		heldKeys.set(key, held);
		if (!held.client && (key.startsWith("session:") || managed)) watchOffline(held, target.endpoint);
	}
	const raw = session !== undefined && !managed;
	if (raw) held.rawHolders++;
	const claim = held;
	const openedAt = claim.generation;
	let released = false;
	return {
		assertHeld: () => {
			assertEnrollment(profile, key);
			if (claim.quarantined && openedAt < claim.quarantined.before) {
				throw new Error("Session lease daemon connection was lost");
			}
			if (claim.client === undefined) enrollOfflineLease(claim);
			const state = rebindLease(claim);
			if (state === "contended") throw new Error(`Another writer holds ${key}`);
			if (state === "unavailable") throw new Error("Session lease daemon connection was lost");
		},
		bindingGeneration: () => claim.generation,
		release: () => {
			if (released) return;
			released = true;
			if (raw) claim.rawHolders--;
			if (claim.reboundRefs && openedAt < claim.generation) claim.reboundRefs--;
			const quarantine = claim.quarantined;
			if (quarantine && openedAt < quarantine.before && --quarantine.refs === 0) claim.quarantined = undefined;
			if (--claim.refs !== 0) {
				// Fenced handles must not keep the journal locked after the last new writer closes.
				if (claim.quarantined?.refs === claim.refs) releaseBinding(claim);
				return;
			}
			heldKeys.delete(key);
			if (offline.delete(claim)) stopEmptyRetry();
			if (claim.error) {
				const failed = failedProfiles.get(profile)!;
				failed.delete(claim);
				if (!failed.size) failedProfiles.delete(profile);
			}
			releaseBinding(claim);
		},
	};
}

/** Update an existing writer's identity without dropping its ownership or acquiring another reference. */
export function updateSessionOwner(profile: string, session: SessionOwnerInfo): void {
	const key = `session:${session.id}`;
	assertEnrollment(profile, key);
	const held = heldKeys.get(key);
	if (!held?.session || held.profile !== profile) throw new Error(`No ownership claim on ${session.id}`);
	if (held.client === undefined) {
		enrolledBridge();
		assertEnrollment(profile, key);
	}
	if (bindingLost(held)) throw new Error(`No ownership claim on ${session.id}`);
	held.client?.request({ method: "updateOwner", params: { profile, key, session } });
	held.session = session;
}

function localWriterLease(profile: string, key: string): HeldLease | undefined {
	const lease = heldKeys.get(key);
	return lease?.profile === profile && lease.share && !lease.error ? lease : undefined;
}

/** This realm owns the session as a writer, not as a GC reservation. */
export function localLeaseHeld(profile: string, key: string): boolean {
	const lease = localWriterLease(profile, key);
	return lease !== undefined && !bindingLost(lease);
}

export function localSessionLeaseShared(profile: string, sessionId: string): boolean {
	return (localWriterLease(profile, `session:${sessionId}`)?.refs ?? 0) > 1;
}

export function localSessionGeneration(profile: string, sessionId: string): number | undefined {
	return localWriterLease(profile, `session:${sessionId}`)?.generation;
}

export function localLeaseLost(profile: string, key: string): boolean {
	const lease = localWriterLease(profile, key);
	return lease !== undefined && bindingLost(lease);
}

/** Fence only handles that survived the loss, even if another writer already rebound publication. */
export function forfeitPublishLease(profile: string, key: `publish:${string}`): void {
	const lease = localWriterLease(profile, key);
	if (!lease?.reboundRefs) return;
	lease.quarantined = { before: lease.generation, refs: lease.reboundRefs };
	if (lease.reboundRefs === lease.refs) releaseBinding(lease);
}

/** The journal path stored owner metadata names for a held session lease, if any. */
export function localLeaseOwnerFile(profile: string, key: string): string | undefined {
	return localWriterLease(profile, key)?.session?.file;
}

/** Reset local owner metadata without contacting the broker (a refused relocation restores the source). */
export function restoreLocalOwnerInfo(profile: string, owner: SessionOwnerInfo): void {
	const lease = heldKeys.get(`session:${owner.id}`);
	if (lease?.profile === profile && lease.share) lease.session = { ...owner };
}

/** This realm's stored owner metadata for a held session lease, if any. */
export function localSessionOwnerInfo(profile: string, sessionId: string): SessionOwnerInfo | undefined {
	const session = localWriterLease(profile, `session:${sessionId}`)?.session;
	return session ? { ...session } : undefined;
}

/** A validated session reclaim also restores its surviving publish handles. */
export function reclaimLocalLease(profile: string, key: string, publishKey?: `publish:${string}`): boolean {
	const lease = localWriterLease(profile, key);
	if (!lease || rebindLease(lease) !== "held") return false;
	const publish = publishKey && localWriterLease(profile, publishKey);
	if (publish) {
		publish.reboundRefs = 0;
		publish.quarantined = undefined;
	}
	return true;
}

/** Re-prove broker ownership with a balanced claim/release pair; false when another connection holds the key or the broker is unreachable mid-binding. */
export function revalidateLocalLease(profile: string, key: string): boolean {
	const lease = localWriterLease(profile, key);
	if (!lease) return false;
	// Only storage can recover a lost session after checking its journal path and header.
	if (bindingLost(lease)) return !key.startsWith("session:") && rebindLease(lease) === "held";
	const client = lease.client;
	if (!client) return true;
	try {
		const granted = client.request({
			method: "claim",
			params: { profile: lease.profile, key: lease.key, session: lease.session },
		});
		if (granted !== true) return false;
		client.request({ method: "release", params: { profile: lease.profile, key: lease.key } });
		return true;
	} catch {
		return false;
	}
}

export function tryAcquireSessionLease(sessionId: string, profile = getSessionsDir()): LeaseHandle | null {
	return claimLease(profile, `session:${sessionId}`, { share: false });
}

export interface SessionLeaseReport {
	held: string[];
	unknown: string[];
}

function hasLocalReservation(id: string): boolean {
	const lease = heldKeys.get(`session:${id}`);
	return lease !== undefined && !lease.error && !bindingLost(lease);
}

/** One non-acquiring broker probe for the whole batch. Local reservations count even offline. */
export function probeSessionLeases(ids: readonly string[], profile = getSessionsDir()): SessionLeaseReport {
	const report: SessionLeaseReport = { held: [], unknown: [] };
	if (!ids.length) return report;
	let remote: boolean[] | undefined;
	let failed = stalled(daemonTarget().endpoint);
	if (!failed && !ids.every(hasLocalReservation)) {
		try {
			const client = bridge();
			const result = client?.request({ method: "probe", params: { profile, ids } });
			if (Array.isArray(result)) remote = result;
		} catch {
			failed = true;
		}
	}
	for (const [index, id] of ids.entries()) {
		if (hasLocalReservation(id) || remote?.[index]) report.held.push(id);
		else if (failed) report.unknown.push(id);
	}
	return report;
}

export function isSessionLeaseHeld(id: string): boolean | null {
	const { held, unknown } = probeSessionLeases([id]);
	return unknown.length ? null : held.length !== 0;
}

/** Distribution smoke: exercise the bundled worker against the already-isolated, running daemon. */
export async function smokeTestSessionLeaseWorker(peer: DaemonClient): Promise<void> {
	const profile = getSessionsDir(daemonDir());
	const id = `smoke-${crypto.randomUUID()}`;
	const params = { profile, key: `session:${id}` };
	const lease = tryAcquireSessionLease(id, profile);
	if (!lease) throw new Error("Session lease worker smoke: first claim refused");
	try {
		const [held] = await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [id] });
		if (!held) throw new Error("Session lease worker smoke: daemon did not see the worker's claim");
	} finally {
		lease.release();
	}
	if (!(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", params))) {
		throw new Error("Session lease worker smoke: worker did not release its claim");
	}
	try {
		if (!probeSessionLeases([id], profile).held.includes(id)) {
			throw new Error("Session lease worker smoke: worker did not see the peer's claim");
		}
	} finally {
		await peer.call(SESSION_LEASES_KIND, "release", params);
	}
}

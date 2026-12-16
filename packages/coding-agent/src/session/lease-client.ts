import * as fs from "node:fs";
import * as path from "node:path";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { FileLock } from "@oh-my-pi/pi-natives";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { SESSION_LEASE_WORKER_ARG } from "../cli/worker-selectors";
import { daemonDir, daemonEndpoint, moduleStateDir } from "../daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient } from "../daemon/protocol";
import type * as LiveProjectMove from "./live-project-move";
import { SESSION_LEASES_KIND, type MoveControl, type SessionOwnerInfo } from "./move-control";
import { leaseLockPath, offlineLeaseHeld, readOfflineLeases } from "./lease-store";

export type LeaseRequest =
	| { method: "claim"; params: { profile: string; key: string; session?: SessionOwnerInfo; lifetime?: string } }
	| { method: "resume"; params: { profile: string; key: string; lifetime: string } }
	| { method: "release"; params: { profile: string; key: string } }
	| { method: "updateOwner"; params: { profile: string; key: string; session: SessionOwnerInfo } }
	| { method: "probe"; params: { profile: string; ids: readonly string[] } };
/** A durable grant is reserved on disk until this client releases its lifetime lock. */
export interface DurableGrant {
	durable: true;
}
type LeaseResult = boolean | boolean[] | DurableGrant | null | undefined;
export type LeaseReply = { result: LeaseResult } | { error: string };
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
		for (const lease of heldKeys.values()) {
			if (lease.client === this && lease.lifetime) watchOffline(lease, this.endpoint);
		}
		this.#worker.terminate();
		// Do not invent a thaw on transport loss: the coordinator might already
		// have published paths this realm has not received.
	}

	/** This bridge can no longer issue RPCs; lifetime-backed grants can attach through a new bridge. */
	get lost(): boolean {
		return Atomics.load(this.#state, 1) !== 0;
	}

	assertConnected(): void {
		if (this.lost) throw new Error("Session lease daemon connection was lost");
	}

	request(request: LeaseRequest): LeaseResult {
		this.assertConnected();
		const seen = Atomics.load(this.#state, 0);
		Atomics.store(this.#state, 2, 0);
		this.#worker.postMessage({ type: "request", ...request } satisfies LeaseWorkerInput);
		if (Atomics.wait(this.#state, 0, seen, 10_000) === "timed-out") {
			const handoff = Atomics.load(this.#state, 2);
			if (!handoff || Atomics.wait(this.#state, 0, seen, handoff) === "timed-out") {
				// Closing drops connection-only grants. A caller that did not receive a durable grant releases its lock.
				this.close();
				throw new Error(`Session lease ${request.method} timed out`);
			}
		}
		const reply: LeaseReply | undefined = receiveMessageOnPort(this.#replies)?.message;
		if (!reply) throw new Error("Session lease daemon connection was lost");
		if ("error" in reply) throw new Error(reply.error);
		return reply.result;
	}
}

const bridges = new Map<string, LeaseBridge>();
function daemonTarget() {
	const tcp = process.env[DAEMON_TCP_ENV];
	const socket = daemonEndpoint();
	return { endpoint: tcp ? `${socket}\u0000${tcp}` : socket, socket, tcp };
}

function bridge({ endpoint, socket, tcp } = daemonTarget()): LeaseBridge | undefined {
	const existing = bridges.get(endpoint);
	if (existing) return existing;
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
	release(): void;
}
interface HeldLease {
	key: string;
	profile: string;
	session?: SessionOwnerInfo;
	client?: LeaseBridge;
	lifetime?: LeaseLifetime;
	managed?: boolean;
	share: boolean;
	refs: number;
	rawHolders: number;
	error?: Error;
}

interface LeaseLifetime {
	token: string;
	file: string;
	lock: FileLock;
}

function releaseLifetime({ file, lock }: LeaseLifetime): void {
	lock.release();
	fs.rmSync(file, { force: true });
}

function claimOn(lease: HeldLease, client: LeaseBridge): boolean | null {
	const { profile, key, session } = lease;
	if (lease.lifetime) {
		return client.request({ method: "resume", params: { profile, key, lifetime: lease.lifetime.token } }) === true
			? true
			: null;
	}
	let lifetime: LeaseLifetime | undefined;
	if (lease.managed || session) {
		const token = crypto.randomUUID();
		const file = leaseLockPath(moduleStateDir(SESSION_LEASES_KIND), token);
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		const lock = FileLock.tryAcquire(file);
		if (!lock.acquired) throw new Error("Could not take session lease lifetime lock");
		lifetime = { token, file, lock };
	}
	try {
		const result = client.request({ method: "claim", params: { profile, key, session, lifetime: lifetime?.token } });
		if (result && typeof result === "object" && "durable" in result) {
			lease.lifetime = lifetime;
			lifetime = undefined;
			return true;
		}
		return result === true || result === false ? result : null;
	} finally {
		if (lifetime) releaseLifetime(lifetime);
	}
}
const heldKeys = new Map<string, HeldLease>();
const offline = new Map<HeldLease, string>();
// A managed descriptor can outlive the session's initial offline registration.
// A refused enrollment must also stop that descriptor from writing unlocked.
const failedProfiles = new Map<string, Set<HeldLease>>();
let retry: Timer | undefined;

function stopEmptyRetry(): void {
	if (!offline.size && retry) {
		clearInterval(retry);
		retry = undefined;
	}
}

function failEnrollment(lease: HeldLease, error: unknown): void {
	lease.error = error instanceof Error ? error : new Error(String(error));
	let failed = failedProfiles.get(lease.profile);
	if (!failed) failedProfiles.set(lease.profile, (failed = new Set()));
	failed.add(lease);
	logger.error("Could not enroll an offline session lease", { error: lease.error.message });
}

function enrollOffline(client: LeaseBridge): void {
	for (const [lease, endpoint] of offline) {
		if (endpoint !== client.endpoint) continue;
		try {
			const granted = claimOn(lease, client);
			if (granted === null) return; // Endpoint present but still no running daemon.
			if (!granted) throw new Error(`Another writer holds ${lease.key}; cannot enroll an offline session`);
			lease.client = client;
		} catch (error) {
			if (lease.lifetime) continue; // An acknowledged, still-reserved grant must never become an offline lease.
			failEnrollment(lease, error);
		}
		offline.delete(lease);
	}
	stopEmptyRetry();
}

function watchOffline(lease: HeldLease, endpoint: string): void {
	offline.set(lease, endpoint);
	// A CLI can start its daemon lazily, after a draft has already opened.
	// Idle drafts have no later append on which to notice that transition.
	if (!retry)
		retry = setInterval(() => {
			const target = daemonTarget();
			try {
				const client = bridge(target);
				if (client) enrollOffline(client);
			} catch (error) {
				for (const [pending, address] of offline) {
					if (address !== target.endpoint || pending.lifetime) continue;
					failEnrollment(pending, error);
					offline.delete(pending);
				}
				stopEmptyRetry();
			}
		}, 500).unref();
}

function assertProfile(profile: string): void {
	const failed = failedProfiles.get(profile);
	if (failed) throw failed.values().next().value!.error;
}

function assertHeld(lease: HeldLease): void {
	assertProfile(lease.profile);
	const client = lease.client;
	if (!client?.lost) return;
	if (lease.lifetime) {
		client.close();
		const target = daemonTarget();
		if (target.endpoint === client.endpoint) {
			const successor = bridge(target);
			if (successor) enrollOffline(successor);
		}
	}
	lease.client?.assertConnected();
}

/** A held key can be shared by managers/writers in this realm, but never by a GC reservation. */
export function claimLease(
	profile: string,
	key: string,
	{ share, session, managed }: { share: boolean; session?: SessionOwnerInfo; managed?: boolean },
): LeaseHandle | null {
	assertProfile(profile);
	let held = heldKeys.get(key);
	if (held) {
		if (!share || !held.share || held.profile !== profile) return null;
		assertHeld(held);
		if (session && managed && held.refs === held.rawHolders) updateSessionOwner(profile, session);
		held.refs++;
		if (managed && !held.client && !offline.has(held)) watchOffline(held, daemonTarget().endpoint);
	} else {
		const target = daemonTarget();
		const client = bridge(target);
		if (client && offline.size) {
			enrollOffline(client);
			assertProfile(profile);
		}
		held = { key, profile, session, managed, refs: 1, rawHolders: 0, share };
		const granted = client ? claimOn(held, client) : null;
		if (granted === false) return null;
		if (granted === true) held.client = client;
		else if (canReadLeaseStore() && offlineLeaseHeld(moduleStateDir(SESSION_LEASES_KIND), key)) {
			return null;
		}
		heldKeys.set(key, held);
		if (!held.client && (key.startsWith("session:") || managed)) watchOffline(held, target.endpoint);
	}
	const raw = session !== undefined && !managed;
	if (raw) held.rawHolders++;
	const claim = held;
	let released = false;
	return {
		assertHeld: () => assertHeld(claim),
		release: () => {
			if (released) return;
			released = true;
			if (raw) claim.rawHolders--;
			if (--claim.refs !== 0) return;
			heldKeys.delete(key);
			if (offline.delete(claim)) stopEmptyRetry();
			if (claim.error) {
				const failed = failedProfiles.get(profile)!;
				failed.delete(claim);
				if (!failed.size) failedProfiles.delete(profile);
			}
			try {
				if (claim.client && !claim.client.lost)
					claim.client.request({ method: "release", params: { profile, key } });
			} finally {
				if (claim.lifetime) releaseLifetime(claim.lifetime);
			}
		},
	};
}

/** Update an existing writer's identity without dropping its ownership or acquiring another reference. */
export function updateSessionOwner(profile: string, session: SessionOwnerInfo): void {
	assertProfile(profile);
	const key = `session:${session.id}`;
	const held = heldKeys.get(key);
	if (!held?.session || held.profile !== profile) throw new Error(`No ownership claim on ${session.id}`);
	assertHeld(held);
	if (!held.client) {
		const client = bridge();
		if (client) {
			enrollOffline(client);
			assertProfile(profile);
		}
	}
	held.client?.request({ method: "updateOwner", params: { profile, key, session } });
	held.session = session;
}

/** This realm owns the session as a writer, not as a GC reservation. */
export function localLeaseHeld(profile: string, key: string): boolean {
	const lease = heldKeys.get(key);
	return lease?.profile === profile && lease.share;
}

export function tryAcquireSessionLease(sessionId: string, profile = getSessionsDir()): LeaseHandle | null {
	return claimLease(profile, `session:${sessionId}`, { share: false });
}

export interface SessionLeaseReport {
	held: string[];
	unknown: string[];
}

function canReadLeaseStore(): boolean {
	return !isBunTestRuntime() || process.env[DAEMON_DIR_ENV] !== undefined;
}

/** One non-acquiring broker probe for the whole batch. Local reservations count even offline. */
export function probeSessionLeases(ids: readonly string[], profile = getSessionsDir()): SessionLeaseReport {
	const report: SessionLeaseReport = { held: [], unknown: [] };
	if (!ids.length) return report;
	let remote: boolean[] | undefined;
	let failed = false;
	if (!ids.every(id => heldKeys.has(`session:${id}`))) {
		try {
			const client = bridge();
			if (client && offline.size) enrollOffline(client);
			const result = client?.request({ method: "probe", params: { profile, ids } });
			if (Array.isArray(result)) remote = result;
			else if (canReadLeaseStore()) {
				remote = readOfflineLeases(
					moduleStateDir(SESSION_LEASES_KIND),
					ids.map(id => `session:${id}`),
				);
			}
		} catch {
			failed = true;
		}
	}
	for (const [index, id] of ids.entries()) {
		if (heldKeys.has(`session:${id}`) || remote?.[index]) report.held.push(id);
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

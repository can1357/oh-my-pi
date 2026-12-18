import * as fs from "node:fs";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { SESSION_LEASE_WORKER_ARG } from "../cli/worker-selectors";
import { daemonDir, daemonEndpoint } from "../daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient } from "../daemon/protocol";
import type * as LiveProjectMove from "./live-project-move";
import { SESSION_LEASES_KIND, type MoveControl, type SessionOwnerInfo } from "./move-control";

export type LeaseRequest =
	| { method: "claim"; params: { profile: string; key: string; session?: SessionOwnerInfo } }
	| { method: "release"; params: { profile: string; key: string } }
	| { method: "updateOwner"; params: { profile: string; key: string; session: SessionOwnerInfo } }
	| { method: "probe"; params: { profile: string; ids: readonly string[] } };
export type LeaseReply = { result: boolean | boolean[] | null | undefined } | { error: string };
export type LeaseWorkerInput =
	| { type: "init"; replies: MessagePort; state: Int32Array; dir: string; tcp?: string }
	| ({ type: "request" } & LeaseRequest)
	| ({ type: "enroll" } & LeaseRequest)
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

	/**
	 * Shut the worker and its connection. The daemon keeps this process's claims for it a while
	 * (`SessionLeasesModule.disconnected`, or the next daemon image), so every lease held through
	 * this bridge goes back to the offline queue, keeps writing, and is claimed again through the
	 * next bridge.
	 */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		Atomics.store(this.#state, 1, 1);
		if (bridges.get(this.endpoint) === this) bridges.delete(this.endpoint);
		this.#replies.close();
		this.#worker.terminate();
		for (const lease of heldKeys.values()) {
			if (lease.client !== this) continue;
			lease.lost = true;
			lease.client = undefined;
			watchOffline(lease, this.endpoint);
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
		return this.#exchange({ type: "request", ...request }, request.method);
	}

	enroll(request: LeaseRequest): boolean | boolean[] | null | undefined {
		return this.#exchange({ type: "enroll", ...request }, request.method);
	}

	#exchange(message: LeaseWorkerInput, method: LeaseRequest["method"]): boolean | boolean[] | null | undefined {
		if (this.lost) throw new Error("Session lease daemon connection was lost");
		const seen = Atomics.load(this.#state, 0);
		Atomics.store(this.#state, 2, 0);
		this.#worker.postMessage(message);
		if (Atomics.wait(this.#state, 0, seen, 10_000) === "timed-out") {
			const handoff = Atomics.load(this.#state, 2);
			if (!handoff || Atomics.wait(this.#state, 0, seen, handoff) === "timed-out") {
				// A claim the daemon still grants on this connection stays this process's to take back.
				this.close();
				const delayMs = Math.min((stalls.get(this.endpoint)?.delayMs ?? STALL_MIN_MS / 2) * 2, STALL_MAX_MS);
				stalls.set(this.endpoint, { retryAt: Date.now() + delayMs, delayMs });
				if (method === "probe") throw new Error("Session lease probe timed out");
				logger.warn("Session lease request timed out; continuing without the daemon", {
					method,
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
	release(): void;
}
interface HeldLease {
	key: string;
	profile: string;
	session?: SessionOwnerInfo;
	client?: LeaseBridge;
	lost?: boolean;
	contested?: boolean;
	share: boolean;
	refs: number;
	rawHolders: number;
	fileValidation?: Set<string>;
	sessionFiles?: Set<string>;
	error?: Error;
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
			const granted = client.request({
				method: "claim",
				params: { profile: lease.profile, key: lease.key, session: lease.session },
			});
			if (granted === null) return; // Endpoint present but still no running daemon.
			if (!granted) {
				lease.contested = true;
				lease.client = undefined;
			} else {
				lease.client = client;
				lease.lost = false;
				lease.fileValidation = lease.session !== undefined ? new Set(lease.sessionFiles) : undefined;
			}
		} catch (error) {
			// The connection went away mid-pass: nothing was refused, so the next bridge retries.
			if (client.lost) return;
			failEnrollment(lease, error);
		}
		offline.delete(lease);
	}
	stopEmptyRetry();
}

function enrollLease(client: LeaseBridge, lease: HeldLease): void {
	try {
		const granted = client.enroll({
			method: "claim",
			params: { profile: lease.profile, key: lease.key, session: lease.session },
		});
		if (granted === null) return;
		if (!granted) {
			lease.contested = true;
			lease.client = undefined;
		} else {
			lease.client = client;
			lease.lost = false;
			lease.fileValidation = lease.session !== undefined ? new Set(lease.sessionFiles) : undefined;
		}
	} catch (error) {
		if (client.lost) return;
		failEnrollment(lease, error);
	}
	offline.delete(lease);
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

function watchOffline(lease: HeldLease, endpoint: string): void {
	offline.set(lease, endpoint);
	// A CLI can start its daemon lazily, after a draft has already opened.
	// Idle drafts have no later append on which to notice that transition.
	if (!retry)
		retry = setInterval(() => {
			const target = daemonTarget();
			try {
				enrolledBridge(target);
			} catch (error) {
				for (const [pending, address] of offline) {
					if (address !== target.endpoint) continue;
					failEnrollment(pending, error);
					offline.delete(pending);
				}
				stopEmptyRetry();
			}
		}, 500).unref();
}

/** Hand `lease` to the offline queue when its bridge lost the connection, before the host sees the worker's event. */
function recoverLost(lease: HeldLease): void {
	if (lease.client?.lost) lease.client.close();
}

function assertProfile(profile: string): void {
	const failed = failedProfiles.get(profile);
	if (failed) throw failed.values().next().value!.error;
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
		if (!share || !held.share || held.profile !== profile || held.contested) return null;
		if (session) {
			held.sessionFiles ??= new Set();
			held.sessionFiles.add(session.file);
			held.fileValidation?.add(session.file);
		}
		recoverLost(held);
		if (session && managed && held.refs === held.rawHolders) updateSessionOwner(profile, session);
		held.refs++;
		if (managed && !held.client && !held.lost && !offline.has(held)) watchOffline(held, daemonTarget().endpoint);
	} else {
		const target = daemonTarget();
		const client = enrolledBridge(target);
		assertProfile(profile);
		const granted = client?.request({ method: "claim", params: { profile, key, session } });
		if (granted === false) return null;
		held = {
			key,
			profile,
			session,
			client: granted === true ? client : undefined,
			refs: 1,
			rawHolders: 0,
			share,
			sessionFiles: session ? new Set([session.file]) : undefined,
		};
		heldKeys.set(key, held);
		if (!held.client && (key.startsWith("session:") || managed)) watchOffline(held, target.endpoint);
	}
	const raw = session !== undefined && !managed;
	if (raw) {
		held.rawHolders++;
		if (!held.client && !held.error && !held.contested && !offline.has(held)) {
			watchOffline(held, daemonTarget().endpoint);
		}
	}
	const claim = held;
	let released = false;
	return {
		assertHeld: () => {
			recoverLost(claim);
			assertProfile(profile);
			if (claim.contested) throw new Error(`Another writer holds ${key}`);
		},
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
			// A lost connection's claims expire in the daemon unless this process takes them back.
			if (claim.client && !claim.client.lost) claim.client.request({ method: "release", params: { profile, key } });
		},
	};
}

/** Update an existing writer's identity without dropping its ownership or acquiring another reference. */
export function updateSessionOwner(profile: string, session: SessionOwnerInfo): void {
	assertProfile(profile);
	const key = `session:${session.id}`;
	const held = heldKeys.get(key);
	if (!held?.session || held.profile !== profile) throw new Error(`No ownership claim on ${session.id}`);
	recoverLost(held);
	if (held.contested) throw new Error(`Another writer holds ${key}`);
	if (!held.client) {
		enrolledBridge();
		assertProfile(profile);
		if (held.contested) throw new Error(`Another writer holds ${key}`);
	}
	held.client?.request({ method: "updateOwner", params: { profile, key, session } });
	held.session = session;
	held.sessionFiles ??= new Set();
	held.sessionFiles.add(session.file);
	held.fileValidation?.add(session.file);
}

/** This realm holds the session key as a writer, even while its daemon connection is offline. */
export function localLeaseHeld(profile: string, key: string): boolean {
	const lease = heldKeys.get(key);
	return lease?.profile === profile && lease.share === true;
}

export function localLeaseBinding(profile: string, key: string): "live" | "enrolled" | "offline" | "lost" {
	const lease = heldKeys.get(key);
	if (!lease || lease.profile !== profile || !lease.share || lease.error || lease.contested) return "lost";
	recoverLost(lease);
	if (lease.client) return lease.fileValidation ? "enrolled" : "live";
	const client = bridge();
	if (!client) return "offline";
	if (lease.lost) enrollLease(client, lease);
	else if (offline.has(lease)) enrollOffline(client);
	if (lease.error || lease.contested) return "lost";
	if (lease.client) return "enrolled";
	return "offline";
}

/** A daemon-held claim whose reconnect is still unconfirmed; unlike an initially offline local claim, it cannot authorize relocation. */
export function localLeaseReconnecting(profile: string, key: string): boolean {
	const lease = heldKeys.get(key);
	return (
		lease?.profile === profile &&
		lease.lost === true &&
		lease.client === undefined &&
		!lease.error &&
		!lease.contested
	);
}

/** The journal at a re-enrolled session claim's path still belongs to that session. */
export function sessionLeaseFileVerified(profile: string, key: string, file: string): void {
	const lease = heldKeys.get(key);
	if (lease?.profile !== profile) return;
	lease.fileValidation?.delete(file);
	if (lease.fileValidation?.size === 0) lease.fileValidation = undefined;
}

export function tryAcquireSessionLease(sessionId: string, profile = getSessionsDir()): LeaseHandle | null {
	return claimLease(profile, `session:${sessionId}`, { share: false });
}

export interface SessionLeaseReport {
	held: string[];
	unknown: string[];
}

/** One non-acquiring broker probe for the whole batch. Local reservations count even offline. */
export function probeSessionLeases(ids: readonly string[], profile = getSessionsDir()): SessionLeaseReport {
	const report: SessionLeaseReport = { held: [], unknown: [] };
	if (!ids.length) return report;
	let remote: boolean[] | undefined;
	let failed = false;
	const reserved = (id: string) => {
		const lease = heldKeys.get(`session:${id}`);
		return lease?.profile === profile && !lease.error && !lease.contested;
	};
	// A daemon that just left a request unanswered may hold any of them.
	if (stalled(daemonTarget().endpoint)) failed = true;
	else if (!ids.every(id => reserved(id))) {
		try {
			const client = enrolledBridge();
			const result = client?.request({ method: "probe", params: { profile, ids } });
			if (Array.isArray(result)) remote = result;
			else if (client) failed = true;
		} catch {
			failed = true;
		}
	}
	for (const [index, id] of ids.entries()) {
		if (reserved(id) || remote?.[index]) report.held.push(id);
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

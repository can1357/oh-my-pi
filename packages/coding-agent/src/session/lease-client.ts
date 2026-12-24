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
/**
 * `seq` is the request's, so an answer that outlives its wait still finds what it answers. A probe answers
 * `undefined` when no usable daemon runs and `null` when its daemon refuses on the way out.
 */
export type LeaseReply = { seq: number } & ({ result: boolean | boolean[] | null | undefined } | { error: string });
export type LeaseWorkerInput =
	| { type: "init"; replies: MessagePort; state: Int32Array; dir: string; tcp?: string }
	| { type: "prewarm" }
	| ({ type: "request"; seq: number } & LeaseRequest)
	| { type: "ack"; id: string; error?: string };
export type LeaseWorkerEvent = { type: "control"; id: string; control: MoveControl } | { type: "lost"; error: string };

/**
 * How long the host waits synchronously for each method before it goes on without the daemon. A claim also
 * covers connecting and attaching the listener, so it gets the same again after each such step that finished.
 */
const BUDGET_MS: Record<LeaseRequest["method"], number> = {
	claim: 3_000,
	release: 3_000,
	probe: 1_000,
	updateOwner: 1_000,
};

// Storage is synchronous. Only this worker runs the asynchronous daemon client; its
// dedicated reply port and futex do not pump user code inside a storage mutation.
class LeaseBridge {
	readonly #worker: Worker;
	readonly #state = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT)); // [reply counter, connection lost, handoff wait ms, preamble steps done]
	readonly #replies: MessagePort;
	/** Claims whose wait timed out, by sequence number, until the daemon answers them. */
	readonly #unanswered = new Map<number, { profile: string; key: string; session?: SessionOwnerInfo }>();
	#seq = 0;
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
		port1.on("message", (reply: LeaseReply) => this.#late(reply));
		port1.unref();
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
		// Connect and attach the control listener now, whichever method the first request turns out to be.
		this.#worker.postMessage({ type: "prewarm" } satisfies LeaseWorkerInput);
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
			lease.client = undefined;
			// A fenced lease never writes again, so it is not claimed again.
			if (!lease.error) watchOffline(lease, this.endpoint);
		}
		// Do not invent a thaw on transport loss: the coordinator might already
		// have published paths this realm has not received.
	}

	/** The daemon connection is gone; its claims wait in the daemon for this process to take them back. */
	get lost(): boolean {
		return Atomics.load(this.#state, 1) !== 0;
	}

	/** Whether a claim of `key` is still waiting for the daemon's answer on this connection. */
	claiming(profile: string, key: string): boolean {
		for (const claim of this.#unanswered.values()) {
			if (claim.key === key && claim.profile === profile) return true;
		}
		return false;
	}

	/** Give up a claim. A stalled daemon is not waited for again; it reads the release once it gets to it. */
	release(profile: string, key: string): void {
		const request: LeaseRequest = { method: "release", params: { profile, key } };
		if (stalled(this.endpoint)) this.#post(request);
		else this.request(request);
	}

	#post(request: LeaseRequest): number {
		const seq = ++this.#seq;
		this.#worker.postMessage({ type: "request", seq, ...request } satisfies LeaseWorkerInput);
		return seq;
	}

	/** The reply to `seq` if it has arrived; earlier ones go to {@link #late}. */
	#take(seq: number): LeaseReply | undefined {
		for (;;) {
			const reply: LeaseReply | undefined = receiveMessageOnPort(this.#replies)?.message;
			if (!reply || reply.seq === seq) return reply;
			this.#late(reply);
		}
	}

	/** Block until the reply to `seq` arrives; undefined once `timeoutMs` passes first. */
	#wait(seq: number, timeoutMs: number): LeaseReply | undefined {
		const deadline = performance.now() + timeoutMs;
		for (;;) {
			// Read the counter before the port: a reply posted after the read moves it and ends the wait.
			const seen = Atomics.load(this.#state, 0);
			const reply = this.#take(seq);
			if (reply || !waitPast(this.#state, seen, deadline - performance.now())) return reply;
		}
	}

	/**
	 * An answer nobody waited for. Only a claim's matters: its lease has been writing offline since, so a
	 * refusal fences it and a grant enrolls it, or is handed back when nothing needs it any more.
	 */
	#late(reply: LeaseReply): void {
		const claim = this.#unanswered.get(reply.seq);
		if (!claim) return;
		this.#unanswered.delete(reply.seq);
		const held = heldKeys.get(claim.key);
		const waiting = held && held.profile === claim.profile && !held.client ? held : undefined;
		// As in `request`: a failure on a live connection is a refusal.
		if ("error" in reply ? !this.lost : reply.result === false) {
			if (!waiting) return;
			offline.delete(waiting);
			stopEmptyRetry();
			failEnrollment(
				waiting,
				"error" in reply ? reply.error : `Another writer holds ${claim.key}; cannot enroll an offline session`,
			);
		} else if ("result" in reply && reply.result === true) {
			if (!waiting) {
				this.#post({ method: "release", params: claim });
				return;
			}
			waiting.client = this;
			offline.delete(waiting);
			stopEmptyRetry();
			stalls.delete(this.endpoint);
			// The daemon recorded the owner the claim was sent with; it may have moved since.
			if (waiting.session && waiting.session !== claim.session) {
				this.#post({ method: "updateOwner", params: { ...claim, session: waiting.session } });
			}
		}
	}

	/**
	 * One synchronous request. A daemon that does not answer in time stalls the endpoint (see
	 * {@link stalled}) but keeps the bridge and the leases held through it: a probe throws (as does an owner
	 * update), anything else gets the offline answer, and a claim's late answer still counts (see
	 * {@link #late}). A connection lost before or during the request closes the bridge. A refusal on a live
	 * connection throws.
	 */
	request(request: LeaseRequest): boolean | boolean[] | null | undefined {
		if (this.lost) return this.#offline(request);
		let steps = Atomics.load(this.#state, 3);
		Atomics.store(this.#state, 2, 0);
		const seq = this.#post(request);
		const budget = BUDGET_MS[request.method];
		let reply = this.#wait(seq, budget);
		while (!reply && request.method === "claim" && Atomics.load(this.#state, 3) !== steps) {
			steps = Atomics.load(this.#state, 3);
			reply = this.#wait(seq, budget);
		}
		if (!reply) {
			const handoff = Atomics.load(this.#state, 2);
			if (handoff) reply = this.#wait(seq, handoff);
			if (!reply) {
				if (request.method === "claim") this.#unanswered.set(seq, request.params);
				const delayMs = Math.min((stalls.get(this.endpoint)?.delayMs ?? STALL_MIN_MS / 2) * 2, STALL_MAX_MS);
				stalls.set(this.endpoint, { retryAt: Date.now() + delayMs, delayMs });
				// An owner update the daemon may still apply cannot be answered for it either.
				if (request.method === "probe" || request.method === "updateOwner") {
					throw new LeaseTimeoutError(`Session lease ${request.method} timed out`);
				}
				logger.warn("Session lease request timed out; continuing without the daemon", {
					method: request.method,
					retryInMs: delayMs,
				});
				return null;
			}
		}
		stalls.delete(this.endpoint);
		if (!("error" in reply)) return reply.result;
		// The worker flags a lost connection before it replies, so a failure on a live one is a refusal.
		if (!this.lost) throw new Error(reply.error);
		return this.#offline(request);
	}

	/** Answer `request` without the daemon after its connection was lost; held claims go back to the offline queue. */
	#offline(request: LeaseRequest): null {
		this.close();
		if (request.method === "probe") throw new Error("Session lease daemon connection was lost");
		logger.warn("Session lease daemon connection was lost; continuing without the daemon", {
			method: request.method,
		});
		return null;
	}
}

class LeaseTimeoutError extends Error {}

/**
 * Wait until `state[0]` moves past `seen`; false once `timeoutMs` passes first. The worker counts a reply before it
 * notifies, so the previous request's notify can wake this wait before any reply to this one: "ok" alone does not
 * mean the word changed.
 */
function waitPast(state: Int32Array, seen: number, timeoutMs: number): boolean {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		if (Atomics.load(state, 0) !== seen) return true;
		const left = deadline - performance.now();
		if (left <= 0) return false;
		Atomics.wait(state, 0, seen, left);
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
	share: boolean;
	refs: number;
	rawHolders: number;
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
		// One claim per key: a slow daemon's answer to the last one is still due.
		if (endpoint !== client.endpoint || client.claiming(lease.profile, lease.key)) continue;
		try {
			const granted = client.request({
				method: "claim",
				params: { profile: lease.profile, key: lease.key, session: lease.session },
			});
			if (granted === null) return; // Endpoint present but still no running daemon.
			if (!granted) throw new Error(`Another writer holds ${lease.key}; cannot enroll an offline session`);
			lease.client = client;
		} catch (error) {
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
		if (!share || !held.share || held.profile !== profile) return null;
		recoverLost(held);
		if (session && managed && held.refs === held.rawHolders) updateSessionOwner(profile, session);
		held.refs++;
		if (managed && !held.client && !offline.has(held)) watchOffline(held, daemonTarget().endpoint);
	} else {
		const target = daemonTarget();
		const client = enrolledBridge(target);
		assertProfile(profile);
		const granted = client?.request({ method: "claim", params: { profile, key, session } });
		// A GC reservation fails closed while the daemon is not answering: the session may be held.
		if (granted === false || (!share && stalled(target.endpoint))) return null;
		held = { key, profile, session, client: granted === true ? client : undefined, refs: 1, rawHolders: 0, share };
		heldKeys.set(key, held);
		if (!held.client && (key.startsWith("session:") || managed)) watchOffline(held, target.endpoint);
	}
	const raw = session !== undefined && !managed;
	if (raw) held.rawHolders++;
	const claim = held;
	let released = false;
	return {
		assertHeld: () => {
			recoverLost(claim);
			assertProfile(profile);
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
			if (claim.client && !claim.client.lost) claim.client.release(profile, key);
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
	if (!held.client) {
		enrolledBridge();
		assertProfile(profile);
	}
	const client = held.client;
	try {
		client?.request({ method: "updateOwner", params: { profile, key, session } });
	} catch (error) {
		// Unanswered, not refused: the daemon may apply it although the caller now aborts the location
		// change, so this writer must not go on.
		if (error instanceof LeaseTimeoutError) {
			offline.delete(held);
			stopEmptyRetry();
			failEnrollment(held, error);
		}
		throw error;
	}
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

/** One non-acquiring broker probe for the whole batch. Local reservations count even offline. */
export function probeSessionLeases(ids: readonly string[], profile = getSessionsDir()): SessionLeaseReport {
	const report: SessionLeaseReport = { held: [], unknown: [] };
	if (!ids.length) return report;
	let remote: boolean[] | undefined;
	let failed = false;
	// A daemon that just left a request unanswered may hold any of them.
	if (stalled(daemonTarget().endpoint)) failed = true;
	else if (!ids.every(id => heldKeys.has(`session:${id}`))) {
		try {
			const client = enrolledBridge();
			const result = client?.request({ method: "probe", params: { profile, ids } });
			if (Array.isArray(result)) remote = result;
			else if (result === null) failed = true;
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

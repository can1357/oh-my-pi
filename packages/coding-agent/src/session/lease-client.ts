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
export const LEASE_INDETERMINATE = "indeterminate" as const;
export type LeaseReply =
	| { id: number; result: boolean | boolean[] | null | undefined | typeof LEASE_INDETERMINATE }
	| { id: number; error: string };
export type LeaseWorkerInput =
	| { type: "init"; replies: MessagePort; state: Int32Array; dir: string; tcp?: string }
	| { type: "prewarm" }
	| ({ type: "request"; id: number } & LeaseRequest)
	| { type: "cancel"; id: number }
	| { type: "ack"; id: string; error?: string };
export type LeaseWorkerEvent = { type: "control"; id: string; control: MoveControl } | { type: "lost"; error: string };

// Release gets 3s because it is the only thing dropping a daemon ref: a fast
// timeout returns undefined while the reply is abandoned and discarded, leaking
// the ref on the live connection. updateOwner gets 1s because owner info is an
// informational snapshot for the move coordinator and a later update supersedes it.
const SOFT_BUDGET_MS: Record<LeaseRequest["method"], number> = {
	claim: 3_000,
	release: 3_000,
	probe: 1_000,
	updateOwner: 1_000,
};

// Storage is synchronous. Only this worker runs the asynchronous daemon client; its
// dedicated reply port and futex do not pump user code inside a storage mutation.
class LeaseBridge {
	readonly #worker: Worker;
	readonly #state = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT)); // [reply counter, connection lost, handoff wait ms]
	readonly #replies: MessagePort;
	#controls: Promise<void> = Promise.resolve();
	#closed = false;
	#nextId = 0;
	// Requests that timed out (or were posted behind a timed-out request)
	// while the worker is still busy. Their late replies are discarded by id
	// before any new awaited request is posted, so replies never shift.
	readonly #abandoned = new Set<number>();
	// Full claim requests behind timed-out ids, so a late grant (result true)
	// can be released from main even when the worker's cancel raced the reply
	// and its own release never fired.
	readonly #abandonedClaims = new Map<number, LeaseRequest>();
	// Fire-and-forget releases posted for discarded grants; their replies are
	// discarded by id and must not block draining.
	readonly #orphanReplies = new Set<number>();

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
		// Warm the daemon connection/listener in the worker before the first
		// synchronous claim pays the whole preamble inside a storage write.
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

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		Atomics.store(this.#state, 1, 1);
		if (bridges.get(this.endpoint) === this) bridges.delete(this.endpoint);
		this.#replies.close();
		this.#worker.terminate();
		// Do not invent a thaw on transport loss: the coordinator might already
		// have published paths this realm has not received.
	}

	/** The daemon connection is gone; the daemon dropped every claim made through it. */
	get lost(): boolean {
		return Atomics.load(this.#state, 1) !== 0;
	}

	assertConnected(): void {
		if (this.lost) throw new Error("Session lease daemon connection was lost");
	}

	/** Release a grant main discarded: the worker may have missed the cancel. */
	#releaseDiscardedGrant(params: { profile: string; key: string }): void {
		if (this.#closed || this.lost) return;
		const rid = ++this.#nextId;
		this.#orphanReplies.add(rid);
		this.#worker.postMessage({
			type: "request",
			id: rid,
			method: "release",
			params,
		} satisfies LeaseWorkerInput);
	}

	/** Handle one discarded reply: release a late claim grant, drop orphan replies. Returns true if consumed below. */
	#discardReply(reply: LeaseReply): boolean {
		if (this.#orphanReplies.delete(reply.id)) return true;
		if (this.#abandoned.delete(reply.id)) {
			const claim = this.#abandonedClaims.get(reply.id);
			this.#abandonedClaims.delete(reply.id);
			if (claim && "result" in reply && reply.result === true && claim.method === "claim") {
				this.#releaseDiscardedGrant(claim.params);
			}
			return true;
		}
		return false;
	}

	/** Next queued reply for `id`, discarding stale replies from timed-out requests. */
	#takeReply(id: number): LeaseReply | undefined {
		for (;;) {
			const reply: LeaseReply | undefined = receiveMessageOnPort(this.#replies)?.message;
			if (!reply) return undefined;
			if (this.#discardReply(reply)) continue;
			if (reply.id === id) return reply;
		}
	}

	/** True once every abandoned request's late reply has been consumed and discarded. */
	#drainAbandoned(): boolean {
		while (this.#abandoned.size) {
			const reply: LeaseReply | undefined = receiveMessageOnPort(this.#replies)?.message;
			if (!reply) return false;
			this.#discardReply(reply);
		}
		return true;
	}

	#timeout(request: LeaseRequest): boolean | boolean[] | null | undefined | typeof LEASE_INDETERMINATE {
		// A claim that timed out on the main side was posted (or queued behind a
		// stuck posted claim) and abandoned: the daemon may have granted it.
		// That is indeterminate, unlike a worker null reply, which means no
		// daemon answered hello / the probe is backed off (determinate offline).
		if (request.method === "claim") return LEASE_INDETERMINATE;
		if (request.method === "probe") throw new Error(`Session lease ${request.method} timed out`);
		if (request.method === "updateOwner") throw new Error("Session lease updateOwner timed out");
		return undefined;
	}

	request(request: LeaseRequest): boolean | boolean[] | null | undefined | typeof LEASE_INDETERMINATE {
		this.assertConnected();
		if (!this.#drainAbandoned()) {
			// The worker is still busy with a timed-out request (e.g. stuck in the
			// cold preamble against a silent endpoint). Queueing claim/probe work
			// behind it only re-pays that wait, so those fail fast through the
			// existing offline / unknown / reconcile paths. A release/updateOwner
			// is not safe to drop, though: the daemon would retain the lease (or
			// the stale owner) on this live connection forever. Post it behind
			// the stuck request, mark its id abandoned, and return at once --
			// the synchronous contract (no wait in the stuck window) holds and
			// its late reply is discarded by id. updateOwner is the exception: it is
			// not queued behind the stuck request, so #timeout throws for it without
			// posting, preserving the caller's barrier (held.session is only
			// overwritten after the request returns).
			if (request.method === "release") {
				const id = ++this.#nextId;
				this.#abandoned.add(id);
				this.#worker.postMessage({ type: "request", id, ...request } satisfies LeaseWorkerInput);
			}
			return this.#timeout(request);
		}
		const id = ++this.#nextId;
		Atomics.store(this.#state, 2, 0);
		this.#worker.postMessage({ type: "request", id, ...request } satisfies LeaseWorkerInput);
		const softMs = SOFT_BUDGET_MS[request.method];
		const start = Date.now();
		const hardDeadline = start + 30_000;
		let deadline = start + softMs;
		let heartbeat = 0;
		let heartbeatSeenAt = 0;
		for (;;) {
			// Snapshot before checking the queue: a reply posted between the
			// queue check and a later load would move the counter past `seen`,
			// so Atomics.wait would sleep a full 500ms on an already-queued reply.
			const seen = Atomics.load(this.#state, 0);
			const reply = this.#takeReply(id);
			if (reply) {
				if ("error" in reply) throw new Error(reply.error);
				return reply.result;
			}
			if (this.lost) throw new Error("Session lease daemon connection was lost");
			const now = Date.now();
			const live = Atomics.load(this.#state, 2);
			if (live > 0 && live !== heartbeat) {
				heartbeat = live;
				heartbeatSeenAt = now;
			}
			if (now >= deadline) {
				// Only a claim may ride a live worker preamble/handoff past its soft
				// budget, and only while the heartbeat the worker stamped is fresh.
				if (request.method === "claim" && heartbeat > 0 && now < hardDeadline) {
					// The worker encodes progress >= 5_000_000 as a monotonic sequence
					// (fresh for 5s after last seen); smaller values are a legacy
					// wait-ms window used directly.
					const windowMs = heartbeat >= 5_000_000 ? 5_000 : heartbeat;
					const freshUntil = heartbeatSeenAt + windowMs;
					if (now < freshUntil) {
						deadline = Math.min(hardDeadline, freshUntil);
						continue;
					}
				}
				break;
			}
			Atomics.wait(this.#state, 0, seen, Math.min(500, deadline - now));
		}
		this.#abandoned.add(id);
		if (request.method === "claim") this.#abandonedClaims.set(id, request);
		if (request.method === "claim") {
			// Let the worker release a claim it grants after we gave up, instead of
			// leaking it on the live connection. The bridge stays open: closing it
			// would poison every held lease and repay the cold preamble forever.
			this.#worker.postMessage({ type: "cancel", id } satisfies LeaseWorkerInput);
		}
		return this.#timeout(request);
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
		if (endpoint !== client.endpoint) continue;
		try {
			const granted = client.request({
				method: "claim",
				params: { profile: lease.profile, key: lease.key, session: lease.session },
			});
			// Null (no daemon answered / backed off) and indeterminate (a claim
			// timed out main-side) both stay offline and retry on the next tick.
			if (granted === null || granted === LEASE_INDETERMINATE) return;
			if (!granted) throw new Error(`Another writer holds ${lease.key}; cannot enroll an offline session`);
			lease.client = client;
		} catch (error) {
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
					if (address !== target.endpoint) continue;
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
		held.client?.assertConnected();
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
		const granted = client?.request({ method: "claim", params: { profile, key, session } });
		// Determinate offline (null: no daemon answered hello, or probe backoff;
		// or no client at all) may proceed with a local-only lease. Indeterminate
		// (LEASE_INDETERMINATE: a claim was posted and abandoned main-side while
		// the daemon may have granted it) fails an exclusive GC reservation
		// closed; writers still fall back offline exactly as for null.
		if (granted === LEASE_INDETERMINATE && !share) return null;
		if (granted === false) return null;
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
			assertProfile(profile);
			claim.client?.assertConnected();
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
			// A lost connection already released the claim daemon-side.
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
	if (!held.client) {
		const client = bridge();
		if (client) {
			enrollOffline(client);
			assertProfile(profile);
		}
	}
	try {
		held.client?.request({ method: "updateOwner", params: { profile, key, session } });
	} catch (error) {
		// A posted updateOwner that timed out (or failed in flight) may still be
		// applied daemon-side after its late reply is discarded, while the caller
		// aborts the location change. Fence the lease via the existing
		// failEnrollment mechanism so assertHeld() fails instead of writing
		// against owner info this realm no longer matches. The not-posted timeout
		// path in request() never reaches the daemon; fencing there too is the
		// conservative choice and matches the caller's aborted change.
		if (held.client) failEnrollment(held, error);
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
	if (!ids.every(id => heldKeys.has(`session:${id}`))) {
		try {
			const client = bridge();
			if (client && offline.size) enrollOffline(client);
			const result = client?.request({ method: "probe", params: { profile, ids } });
			if (Array.isArray(result)) remote = result;
			else if (client) failed = true;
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

import { hasFsCode, isEacces } from "@oh-my-pi/pi-utils";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { daemonDir } from "../daemon/paths";
import type { DaemonClient } from "../daemon/protocol";
import {
	daemonTarget,
	type LeaseRequest,
	type LeaseTarget,
	type LeaseTransport,
	openLeaseTransport,
} from "./lease-transport";
import type * as LiveProjectMove from "./live-project-move";
import { SESSION_LEASES_KIND, type MoveControl, type SessionOwnerInfo } from "./move-control";

const bridges = new Map<string, LeaseTransport>();

async function applyControl(control: MoveControl): Promise<void> {
	if (control.phase === "freeze") {
		for (const id of control.ids) {
			if (heldKeys.get(`session:${id}`)?.rawHolders) {
				throw new Error(`Session ${id} has an uncooperative session holder`);
			}
		}
	}
	// Storage loads the move runtime only when a move arrives.
	const { applyMoveControl }: typeof LiveProjectMove = require("./live-project-move");
	await applyMoveControl(control);
}

function forgetBridge(client: LeaseTransport): void {
	if (bridges.get(client.endpoint) === client) bridges.delete(client.endpoint);
}

function bridge(target: LeaseTarget): LeaseTransport | undefined {
	const existing = bridges.get(target.endpoint);
	if (existing && !existing.lost) return existing;
	if (existing) retire(existing);
	const client = openLeaseTransport(target, applyControl, forgetBridge);
	if (client) bridges.set(target.endpoint, client);
	return client;
}

function retire(client: LeaseTransport): void {
	forgetBridge(client);
	client.close();
}

function assertConnected(client: LeaseTransport | undefined): void {
	if (client?.lost) throw new Error("Session lease daemon connection was lost");
}

class LostLeaseRequest extends Error {
	constructor(
		message: string,
		readonly claimSubmitted: boolean,
	) {
		super(message);
	}
}

function request(client: LeaseTransport, operation: LeaseRequest): boolean | boolean[] | null | undefined {
	if (client.lost) {
		retire(client);
		throw new LostLeaseRequest("Session lease daemon connection was lost", false);
	}
	const reply = client.request(operation);
	if (reply?.kind === "lost") {
		retire(client);
		throw new LostLeaseRequest(reply.error, reply.claimSubmitted);
	}
	if (reply?.kind === "rejected") throw new Error(reply.error);
	if (reply?.kind === "offline") return null;
	if (reply?.kind === "result") {
		const value = reply.value;
		if (operation.method === "claim" && typeof value === "boolean") return value;
		if (
			operation.method === "probe" &&
			Array.isArray(value) &&
			value.length === operation.params.ids.length &&
			value.every(v => typeof v === "boolean")
		)
			return value;
		if ((operation.method === "release" || operation.method === "updateOwner") && value === undefined) return;
	}
	retire(client);
	throw new Error(`Invalid daemon session lease ${operation.method} reply`);
}

export interface LeaseHandle {
	assertHeld(): void;
	release(): void;
}
interface HeldLease {
	key: string;
	profile: string;
	session?: SessionOwnerInfo;
	publishKey?: string;
	client?: LeaseTransport;
	pending?: PendingEndpoint;
	share: boolean;
	refs: number;
	rawHolders: number;
	error?: Error;
}
const heldKeys = new Map<string, HeldLease>();
// A rewrite can close the publish descriptor while the original session owner is still held.
const ownersByPublishKey = new Map<string, Set<HeldLease>>();

function setPublishKey(owner: HeldLease, key: string | undefined): void {
	if (owner.publishKey === key) return;
	if (owner.publishKey) {
		const owners = ownersByPublishKey.get(owner.publishKey)!;
		owners.delete(owner);
		if (!owners.size) ownersByPublishKey.delete(owner.publishKey);
	}
	owner.publishKey = key;
	if (key) {
		let owners = ownersByPublishKey.get(key);
		if (!owners) ownersByPublishKey.set(key, (owners = new Set()));
		owners.add(owner);
	}
}

// A managed descriptor can outlive the session's initial offline registration.
// A refused enrollment must also stop that descriptor from writing unlocked.
const failedProfiles = new Map<string, Set<HeldLease>>();
let retry: Timer | undefined;
const RETRY_INTERVAL_MS = 500;
interface PendingEndpoint {
	target: LeaseTarget;
	leases: Set<HeldLease>;
	delay: number;
	retryAt: number;
}
const pendingEndpoints = new Map<string, PendingEndpoint>();

function backOff(pending: PendingEndpoint): void {
	pending.delay = Math.min(pending.delay * 2 || RETRY_INTERVAL_MS, 60_000);
	pending.retryAt = performance.now() + pending.delay;
}

function stopWatching(lease: HeldLease): void {
	const pending = lease.pending;
	if (!pending) return;
	lease.pending = undefined;
	pending.leases.delete(lease);
	if (pending.leases.size) return;
	pendingEndpoints.delete(pending.target.endpoint);
	if (!pendingEndpoints.size && retry) {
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

function clearFailure(lease: HeldLease): void {
	if (!lease.error) return;
	lease.error = undefined;
	const failed = failedProfiles.get(lease.profile)!;
	failed.delete(lease);
	if (!failed.size) failedProfiles.delete(lease.profile);
}

function enrollOffline(pending: PendingEndpoint, current?: LeaseTransport): void {
	if (performance.now() < pending.retryAt) return;
	let client: LeaseTransport | undefined;
	try {
		client = current ?? bridge(pending.target);
	} catch (error) {
		if (isEacces(error) || hasFsCode(error, "EPERM")) {
			for (const lease of pending.leases) {
				failEnrollment(lease, error);
				stopWatching(lease);
			}
		} else backOff(pending);
		return;
	}
	if (!client) return;
	if (client.lost) {
		retire(client);
		return;
	}
	const granted: HeldLease[] = [];
	let answered = false;
	let lost: Error | undefined;
	for (const lease of pending.leases) {
		try {
			const reply = request(client, {
				method: "claim",
				params: { profile: lease.profile, key: lease.key, session: lease.session },
			});
			if (reply === null) break;
			if (reply !== true) throw new Error(`Another writer holds ${lease.key}; cannot enroll an offline session`);
			lease.client = client;
			clearFailure(lease);
			granted.push(lease);
		} catch (error) {
			if (error instanceof LostLeaseRequest) {
				if (error.claimSubmitted && !lease.error) failEnrollment(lease, error);
				lost = error;
				break;
			}
			failEnrollment(lease, error);
			stopWatching(lease);
		}
		answered = true;
		// Only a refusal outlives a connection that closed right after the reply.
		if (client.lost) {
			lost = new Error("Session lease daemon connection was lost");
			retire(client);
			break;
		}
	}
	if (!lost) {
		if (answered) {
			pending.delay = 0;
			pending.retryAt = 0;
		}
		for (const lease of granted) stopWatching(lease);
		return;
	}
	// The broker dropped this pass's grants with the connection, and another writer may now hold
	// them. No write has used them yet. Fence each one until the broker grants it again.
	for (const lease of granted) {
		lease.client = undefined;
		failEnrollment(lease, lost);
	}
	if (!pending.leases.size) return;
	backOff(pending);
	logger.warn("Lost the daemon connection while enrolling an offline session lease", {
		error: lost.message,
		retryInMs: pending.delay,
	});
}

function watchOffline(lease: HeldLease, target: LeaseTarget): void {
	let pending = pendingEndpoints.get(target.endpoint);
	if (!pending) {
		pending = { target, leases: new Set(), delay: 0, retryAt: 0 };
		pendingEndpoints.set(target.endpoint, pending);
	}
	lease.pending = pending;
	pending.leases.add(lease);
	if (!retry) {
		retry = setInterval(() => {
			for (const pending of pendingEndpoints.values()) enrollOffline(pending);
		}, RETRY_INTERVAL_MS).unref();
	}
}

function assertProfile(profile: string, key?: string): void {
	const failed = failedProfiles.get(profile);
	if (failed) throw failed.values().next().value!.error;
	const owners = key && ownersByPublishKey.get(key);
	if (owners) for (const owner of owners) if (owner.profile === profile) assertConnected(owner.client);
}

/** A held key can be shared by managers/writers in this realm, but never by a GC reservation. */
export function claimLease(
	profile: string,
	key: string,
	{
		share,
		session,
		managed,
		publishKey,
	}: { share: boolean; session?: SessionOwnerInfo; managed?: boolean; publishKey?: string },
): LeaseHandle | null {
	assertProfile(profile, key);
	let held = heldKeys.get(key);
	if (held) {
		if (!share || !held.share || held.profile !== profile) return null;
		assertConnected(held.client);
		if (session && managed && held.refs === held.rawHolders) updateSessionOwner(profile, session, publishKey);
		held.refs++;
		if (managed && !held.client && !held.pending) watchOffline(held, daemonTarget());
	} else {
		const target = daemonTarget();
		const client = bridge(target);
		const pending = pendingEndpoints.get(target.endpoint);
		if (client && pending) {
			enrollOffline(pending, client);
			assertProfile(profile, key);
		}
		const granted = client && request(client, { method: "claim", params: { profile, key, session } });
		if (granted === false) return null;
		held = { key, profile, session, client: granted === true ? client : undefined, refs: 1, rawHolders: 0, share };
		setPublishKey(held, publishKey);
		heldKeys.set(key, held);
		if (!held.client && (key.startsWith("session:") || managed)) watchOffline(held, target);
	}
	const raw = session !== undefined && !managed;
	if (raw) held.rawHolders++;
	const claim = held;
	let released = false;
	return {
		assertHeld: () => {
			assertProfile(profile, key);
			assertConnected(claim.client);
		},
		release: () => {
			if (released) return;
			released = true;
			if (raw) claim.rawHolders--;
			if (--claim.refs !== 0) return;
			heldKeys.delete(key);
			setPublishKey(claim, undefined);
			stopWatching(claim);
			clearFailure(claim);
			// A lost connection already released the claim daemon-side.
			if (claim.client && !claim.client.lost) request(claim.client, { method: "release", params: { profile, key } });
		},
	};
}

/** Update an existing writer's identity without dropping its ownership or acquiring another reference. */
export function updateSessionOwner(profile: string, session: SessionOwnerInfo, publishKey?: string): void {
	assertProfile(profile);
	const key = `session:${session.id}`;
	const held = heldKeys.get(key);
	if (!held?.session || held.profile !== profile) throw new Error(`No ownership claim on ${session.id}`);
	if (held.pending) {
		enrollOffline(held.pending);
		assertProfile(profile);
	}
	if (held.client) request(held.client, { method: "updateOwner", params: { profile, key, session } });
	held.session = session;
	setPublishKey(held, publishKey);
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
			const target = daemonTarget();
			const client = bridge(target);
			const pending = pendingEndpoints.get(target.endpoint);
			if (client && pending) enrollOffline(pending, client);
			const result = client && request(client, { method: "probe", params: { profile, ids } });
			if (Array.isArray(result)) remote = result;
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

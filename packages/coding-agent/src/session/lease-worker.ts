import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { DaemonRejectedError, DaemonTimeoutError, probeDaemon } from "../daemon/client";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient, type DaemonTunnel } from "../daemon/protocol";
import { JsonLineDecoder } from "../mcp/host/contract";
import {
	type LeaseReply,
	LEASE_INDETERMINATE,
	type LeaseRequest,
	type LeaseWorkerEvent,
	type LeaseWorkerInput,
} from "./lease-client";
import { type MoveControl, SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND } from "./move-control";

if (!parentPort) throw new Error("Session lease worker requires a parent port");
const host = parentPort;
let replies: MessagePort;
let state: Int32Array;
let daemon: DaemonClient | undefined;
let listener: DaemonTunnel | undefined;
let lost = false;
let nextProbeAt = 0;

// A dead control channel invalidates *all* claims from this connection. The
// host tests the shared flag before each managed append, even mid-event-loop.
function disconnect(error: unknown): void {
	if (lost) return;
	lost = true;
	Atomics.store(state, 1, 1);
	listener?.close();
	daemon?.close();
	host.postMessage({
		type: "lost",
		error: error instanceof Error ? error.message : String(error),
	} satisfies LeaseWorkerEvent);
}

const cancelled = new Set<number>();
// Monotonic progress heartbeat: values >= 5_000_000 are a sequence the client
// treats as fresh for 5s after it was last seen changing; smaller values are
// the legacy onHandoff wait-ms window stored directly below.
let progressSeq = 5_000_000;
function stampProgress(): void {
	Atomics.store(state, 2, ++progressSeq);
}
let ensuringClient: Promise<DaemonClient | undefined> | undefined;
let ensuringListener: Promise<DaemonClient | undefined> | undefined;

/** Probe and cache the daemon client once; shared by every request kind. */
function ensureClient(): Promise<DaemonClient | undefined> {
	if (daemon) return Promise.resolve(daemon);
	if (ensuringClient) return ensuringClient;
	ensuringClient = (async () => {
		if (performance.now() < nextProbeAt) return undefined;
		let client: DaemonClient | undefined;
		try {
			client = await probeDaemon({
				strict: true,
				capability: SESSION_LEASES_CAPABILITY,
				onHandoff: waitMs => Atomics.store(state, 2, waitMs),
			});
		} catch (error) {
			// No connection or claim exists yet (the probe closes its own
			// client), so a silent endpoint is no-daemon, not a lost connection:
			// back off like the graceful path instead of tearing the bridge down.
			// An established-connection request timeout still disconnects by
			// design (unknown grant state); pre-connection silence does not
			// tear down (see request()'s error handling).
			if (!(error instanceof DaemonTimeoutError) || daemon) throw error;
			nextProbeAt = performance.now() + 1_000;
			return undefined;
		}
		if (!client) {
			// A legacy daemon can stay up for hours; don't handshake on every append.
			nextProbeAt = performance.now() + 1_000;
			return undefined;
		}
		daemon = client;
		return daemon;
	})();
	return ensuringClient.finally(() => {
		ensuringClient = undefined;
	});
}

/** Ensure the client, then attach the control listener once; only claims need it. */
function ensureListener(): Promise<DaemonClient | undefined> {
	if (listener) return Promise.resolve(daemon);
	if (ensuringListener) return ensuringListener;
	ensuringListener = (async () => {
		const client = await ensureClient();
		if (!client) return undefined;
		if (listener) return client;
		const channel = await client.call<string>(SESSION_LEASES_KIND, "listen", {});
		stampProgress();
		const { unit } = await client.open({ kind: SESSION_LEASES_KIND, scope: { kind: "global" }, key: "room" });
		stampProgress();
		listener = await client.attach(unit.id, channel);
		const decoder = new JsonLineDecoder();
		listener.start(chunk => {
			try {
				for (const line of decoder.push(chunk)) {
					const { id, control } = JSON.parse(line) as { id: string; control: MoveControl };
					host.postMessage({ type: "control", id, control } satisfies LeaseWorkerEvent);
				}
			} catch (error) {
				disconnect(error);
			}
		}, disconnect);
		return client;
	})();
	return ensuringListener.finally(() => {
		ensuringListener = undefined;
	});
}

async function call(
	request: LeaseRequest,
	id?: number,
): Promise<boolean | boolean[] | null | undefined | typeof LEASE_INDETERMINATE> {
	if (lost) throw new Error("Session lease daemon connection was lost");
	// Stamp a live-preamble heartbeat so a claim can outlive its soft budget;
	// the main side only extends while this window is still fresh.
	stampProgress();
	const client = request.method === "claim" ? await ensureListener() : await ensureClient();
	stampProgress();
	if (!client) return null;
	if (id !== undefined && cancelled.has(id)) {
		// Cancelled before the daemon call was posted: no grant exists yet, so
		// the offline null is determinate (unlike the post-call paths below).
		cancelled.delete(id);
		if (request.method === "claim") return null;
	}
	const result = await client.call<unknown>(SESSION_LEASES_KIND, request.method, request.params);
	stampProgress();
	if (id !== undefined && cancelled.has(id)) {
		cancelled.delete(id);
		if (request.method === "claim" && result === true) {
			// Granted after main gave up: reclaim it here instead of leaking it
			// on the live connection. Report LEASE_INDETERMINATE, not the offline
			// null: the daemon may have held this grant between the call and the
			// compensating release, so GC must fail closed rather than proceed.
			try {
				await client.call(SESSION_LEASES_KIND, "release", request.params);
			} catch {
				// Best effort; a failed release surfaces on the next reply path.
			}
			return LEASE_INDETERMINATE;
		}
		// A cancelled claim the daemon answered false was determinately refused;
		// keep the refusal instead of converting it to the offline null.
		if (request.method === "claim" && result === false) return false;
		if (request.method === "claim") return null;
	}
	if (request.method === "release" || request.method === "updateOwner") return undefined;
	if (request.method === "claim" && typeof result === "boolean") return result;
	if (
		request.method === "probe" &&
		Array.isArray(result) &&
		result.length === request.params.ids.length &&
		result.every(v => typeof v === "boolean")
	)
		return result;
	throw new Error(`Invalid daemon session lease ${request.method} reply`);
}

async function request(message: { id: number } & LeaseRequest): Promise<void> {
	let reply: LeaseReply;
	try {
		let result = await call(message, message.id);
		// Final cancel check: a cancel landing after call()'s own checks but
		// before the reply is posted still drops a late grant. As in call(), a
		// grant held between the call and the compensating release is
		// indeterminate (LEASE_INDETERMINATE), so GC fails closed.
		if (message.method === "claim" && result === true && cancelled.has(message.id)) {
			cancelled.delete(message.id);
			try {
				await daemon!.call(SESSION_LEASES_KIND, "release", message.params);
			} catch {
				// Best effort; main also releases discarded grants it sees.
			}
			result = LEASE_INDETERMINATE;
		}
		reply = { id: message.id, result };
	} catch (error) {
		reply = { id: message.id, error: error instanceof Error ? error.message : String(error) };
		// A refused claim/probe grants nothing; a transport failure can leave
		// an unanswered claim live until the connection is closed.
		if (!(error instanceof DaemonRejectedError) || message.method === "release") disconnect(error);
	}
	cancelled.delete(message.id);
	replies.postMessage(reply);
	Atomics.add(state, 0, 1);
	Atomics.notify(state, 0);
}

function receive(data: unknown): void {
	const message = data as LeaseWorkerInput;
	switch (message.type) {
		case "init":
			replies = message.replies;
			state = message.state;
			process.env[DAEMON_DIR_ENV] = message.dir;
			if (message.tcp) process.env[DAEMON_TCP_ENV] = message.tcp;
			else delete process.env[DAEMON_TCP_ENV];
			return;
		case "prewarm":
			// Warm the connection/listener now so the first synchronous claim does
			// not pay the whole preamble inside a storage write. An absent or
			// refused daemon is not a loss: the claim path re-probes as before.
			stampProgress();
			void ensureListener()
				.then(() => stampProgress())
				.catch(error => {
					if (!(error instanceof DaemonRejectedError)) disconnect(error);
				});
			return;
		case "cancel":
			cancelled.add(message.id);
			return;
		case "request":
			void request(message);
			return;
		case "ack":
			if (!lost) {
				void daemon?.call(SESSION_LEASES_KIND, "ack", { id: message.id, error: message.error }).catch(error => {
					// A timed-out notification can still finish. Keep the listener for
					// the coordinator's subsequent thaw, even though its old ACK expired.
					if (!(error instanceof DaemonRejectedError)) disconnect(error);
				});
			}
	}
}
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(receive);
else host.on("message", receive);

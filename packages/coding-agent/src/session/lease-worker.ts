import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { DaemonRejectedError, DaemonTimeoutError, probeDaemon } from "../daemon/client";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient, type DaemonTunnel } from "../daemon/protocol";
import { JsonLineDecoder } from "../mcp/host/contract";
import type { LeaseReply, LeaseRequest, LeaseWorkerEvent, LeaseWorkerInput } from "./lease-client";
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
let ensuring: Promise<DaemonClient | undefined> | undefined;

/** Connect to the daemon and attach the control listener once; shared by prewarm and the first claim. */
async function ensureDaemon(): Promise<DaemonClient | undefined> {
	if (daemon && listener) return daemon;
	if (ensuring) return ensuring;
	ensuring = (async () => {
		if (!daemon) {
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
		}
		if (listener) return daemon;
		const channel = await daemon.call<string>(SESSION_LEASES_KIND, "listen", {});
		const { unit } = await daemon.open({ kind: SESSION_LEASES_KIND, scope: { kind: "global" }, key: "room" });
		listener = await daemon.attach(unit.id, channel);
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
		return daemon;
	})();
	try {
		return await ensuring;
	} finally {
		ensuring = undefined;
	}
}

async function call(
	request: LeaseRequest,
	id?: number,
): Promise<boolean | boolean[] | null | undefined> {
	if (lost) throw new Error("Session lease daemon connection was lost");
	// Stamp a live-preamble heartbeat so a claim can outlive its soft budget;
	// the main side only extends while this window is still fresh.
	Atomics.store(state, 2, 5_000);
	const client = await ensureDaemon();
	if (!client) return null;
	if (id !== undefined && cancelled.has(id)) {
		cancelled.delete(id);
		if (request.method === "claim") return null;
	}
	daemon = client;
	if (request.method === "claim" && !listener) {
		throw new Error("Session lease daemon listener was not established");
	}
	const result = await daemon.call<unknown>(SESSION_LEASES_KIND, request.method, request.params);
	if (id !== undefined && cancelled.has(id)) {
		cancelled.delete(id);
		if (request.method === "claim" && result === true) {
			// Granted after main gave up: reclaim it here instead of leaking it
			// on the live connection, and report the offline null result.
			try {
				await daemon.call(SESSION_LEASES_KIND, "release", request.params);
			} catch {
				// Best effort; a failed release surfaces on the next reply path.
			}
			return null;
		}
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
		reply = { id: message.id, result: await call(message, message.id) };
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
			Atomics.store(state, 2, 5_000);
			void ensureDaemon().catch(error => {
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

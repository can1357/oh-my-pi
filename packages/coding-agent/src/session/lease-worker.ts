import { parentPort } from "node:worker_threads";
import { hasFsCode, isEacces } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { DaemonRejectedError, DaemonRestartingError, probeDaemon } from "../daemon/client";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient, type DaemonTunnel } from "../daemon/protocol";
import { JsonLineDecoder } from "../mcp/host/contract";
import type { LeaseReply, LeaseRequest, LeaseWorkerEvent, LeaseWorkerInput } from "./lease-transport";
import { type MoveControl, SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND } from "./move-control";

/** How long a probe that found no usable daemon holds back the next one. */
const PROBE_RETRY_MS = 1_000;

if (!parentPort) throw new Error("Session lease worker requires a parent port");
const host = parentPort;
let replies: MessagePort;
let state: Int32Array;
let daemon: DaemonClient | undefined;
let listener: DaemonTunnel | undefined;
let lost = false;
let nextProbeAt = 0;

class InvalidLeaseReply extends Error {}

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

async function call(request: LeaseRequest): Promise<LeaseReply> {
	if (lost) throw new Error("Session lease daemon connection was lost");
	if (!daemon) {
		if (performance.now() < nextProbeAt) return { kind: "offline" };
		daemon = await probeDaemon({
			strict: true,
			capability: SESSION_LEASES_CAPABILITY,
			onHandoff: waitMs => Atomics.store(state, 2, waitMs),
			// Waiting out a restart outlasts the host's synchronous wait, and the successor would
			// not know this connection's listener anyway.
			awaitRestart: false,
		});
		// The host closed the bridge while this connected.
		if (lost) {
			daemon?.close();
			throw new Error("Session lease daemon connection was lost");
		}
		if (!daemon) {
			// A legacy daemon can stay up for hours; don't handshake on every append.
			nextProbeAt = performance.now() + 1_000;
			return { kind: "offline" };
		}
	}
	if (request.method === "claim" && !listener) {
		const channel = await daemon.call<unknown>(SESSION_LEASES_KIND, "listen", {});
		if (typeof channel !== "string" || !channel)
			throw new InvalidLeaseReply("Invalid daemon session lease listen reply");
		const opened = await daemon.open({ kind: SESSION_LEASES_KIND, scope: { kind: "global" }, key: "room" });
		if (!opened?.unit?.id) throw new InvalidLeaseReply("Invalid daemon session lease open reply");
		listener = await daemon.attach(opened.unit.id, channel);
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
	}
	if (lost || (request.method === "claim" && Atomics.compareExchange(state, 3, 0, 1) !== 0)) {
		throw new Error("Session lease daemon connection was lost");
	}
	return { kind: "result", value: await daemon.call<unknown>(SESSION_LEASES_KIND, request.method, request.params) };
}

async function answer(message: LeaseRequest): Promise<LeaseReply> {
	try {
<<<<<<< HEAD
		return { result: await call(message) };
	} catch (error) {
		if (error instanceof DaemonRestartingError) {
			// The daemon refused this request on its way out (re-exec or shutdown) and granted nothing:
			// answer as if no daemon ran. Claims need a listener; its transport closing reports them
			// lost. A connection without one holds none: drop it and probe the successor later.
			if (!listener) {
				daemon?.close();
				daemon = undefined;
				nextProbeAt = performance.now() + PROBE_RETRY_MS;
			}
			return { result: null };
		}
		// A refused claim/probe grants nothing; a transport failure can leave
		// an unanswered claim live until the connection is closed.
		if (!(error instanceof DaemonRejectedError) || message.method === "release") disconnect(error);
		return { error: error instanceof Error ? error.message : String(error) };
=======
		reply = await call(message);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		const rejected =
			error instanceof DaemonRejectedError ||
			error instanceof InvalidLeaseReply ||
			error instanceof SyntaxError ||
			error instanceof TypeError ||
			isEacces(error) ||
			hasFsCode(error, "EPERM");
		reply = rejected
			? { kind: "rejected", error: detail }
			: { kind: "lost", error: detail, claimSubmitted: Atomics.load(state, 3) === 1 };
		if (!(error instanceof DaemonRejectedError) || message.method === "release") disconnect(error);
>>>>>>> 6266b8bba5 (fix(coding-agent): restore the typed-reply lease rework after the main rebase)
	}
}

// One request at a time: they share the connection and listener the first of them sets up, and
// the host matches replies to requests by order.
let queue: Promise<void> = Promise.resolve();
async function serve(message: Extract<LeaseWorkerInput, { type: "request" }>): Promise<void> {
	Atomics.store(state, 2, 0);
	replies.postMessage(await answer(message));
	Atomics.add(state, 0, 1);
	Atomics.notify(state, 0);
	if (message.posted) host.postMessage({ type: "replied" } satisfies LeaseWorkerEvent);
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
		case "request":
			queue = queue.then(() => serve(message));
			return;
		case "close":
			disconnect(new Error("Session lease bridge closed"));
			// A request still connecting closes its own socket before it settles.
			void queue.then(() => host.postMessage({ type: "closed" } satisfies LeaseWorkerEvent));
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

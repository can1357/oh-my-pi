import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { DaemonRejectedError, DaemonRestartingError, probeDaemon } from "../daemon/client";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient, type DaemonTunnel } from "../daemon/protocol";
import { JsonLineDecoder } from "../mcp/host/contract";
import type { LeaseReply, LeaseRequest, LeaseWorkerEvent, LeaseWorkerInput } from "./lease-client";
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

// A dead control channel ends *all* claims from this connection; the daemon keeps
// them for this process a while. The host tests the shared flag before each managed
// append, even mid-event-loop, and claims them again through a new bridge.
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

/** Tell the host one preamble step finished, so a waiting claim is given more time. */
function stepDone(): void {
	Atomics.add(state, 3, 1);
}

// The prewarm and the first requests arrive together; each preamble step runs once for all of them.
let connecting: Promise<DaemonClient | undefined> | undefined;
let listening: Promise<DaemonClient | undefined> | undefined;

/** The daemon client, probing for one if none is cached; undefined while no usable daemon runs. */
function connect(): Promise<DaemonClient | undefined> {
	if (daemon) return Promise.resolve(daemon);
	connecting ??= (async () => {
		if (performance.now() < nextProbeAt) return undefined;
		const client = await probeDaemon({
			strict: true,
			capability: SESSION_LEASES_CAPABILITY,
			onHandoff: waitMs => Atomics.store(state, 2, waitMs),
			// Waiting out a restart outlasts the host's synchronous wait, and the successor would
			// not know this connection's listener anyway.
			awaitRestart: false,
		});
		if (!client) {
			// A legacy daemon can stay up for hours; don't handshake on every append.
			nextProbeAt = performance.now() + PROBE_RETRY_MS;
			return undefined;
		}
		daemon = client;
		stepDone();
		return client;
	})().finally(() => {
		connecting = undefined;
	});
	return connecting;
}

/** {@link connect}, then attach the control listener once; only claims (and the prewarm) need it. */
function listen(): Promise<DaemonClient | undefined> {
	if (listener) return Promise.resolve(daemon);
	listening ??= (async () => {
		const client = await connect();
		if (!client) return undefined;
		const channel = await client.call<string>(SESSION_LEASES_KIND, "listen", {});
		stepDone();
		const { unit } = await client.open({ kind: SESSION_LEASES_KIND, scope: { kind: "global" }, key: "room" });
		stepDone();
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
	})().finally(() => {
		listening = undefined;
	});
	return listening;
}

async function call(request: LeaseRequest): Promise<boolean | boolean[] | null | undefined> {
	if (lost) throw new Error("Session lease daemon connection was lost");
	const client = request.method === "claim" ? await listen() : await connect();
	// No usable daemon holds nothing, so a probe has no answer to report; `null` would read as unknown.
	// Claims keep `null`: they stay offline until a daemon takes them.
	if (!client) return request.method === "probe" ? undefined : null;
	const result = await client.call<unknown>(SESSION_LEASES_KIND, request.method, request.params);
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

async function request(message: LeaseRequest & { seq: number }): Promise<void> {
	const { seq } = message;
	let reply: LeaseReply;
	try {
		reply = { seq, result: await call(message) };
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
			reply = { seq, result: null };
		} else {
			reply = { seq, error: error instanceof Error ? error.message : String(error) };
			// A refused claim/probe grants nothing; a transport failure can leave
			// an unanswered claim live until the connection is closed.
			if (!(error instanceof DaemonRejectedError) || message.method === "release") disconnect(error);
		}
	}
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
			// No claim rides on this; a request that needs the failed step shares or repeats it and reports it.
			void listen().catch(() => {});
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

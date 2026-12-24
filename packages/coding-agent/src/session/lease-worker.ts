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

/** One daemon connection, serving one host bridge. The host sends another `init` once it is lost. */
class LeaseLink {
	readonly #id: number;
	readonly #replies: MessagePort;
	readonly #state: Int32Array;
	#daemon: DaemonClient | undefined;
	#listener: DaemonTunnel | undefined;
	#lost = false;
	#nextProbeAt = 0;

	constructor({ link, replies, state }: Extract<LeaseWorkerInput, { type: "init" }>) {
		this.#id = link;
		this.#replies = replies;
		this.#state = state;
	}

	// A dead control channel ends *all* claims from this connection; the daemon keeps
	// them for this process a while. The host tests the shared flag before each managed
	// append, even mid-event-loop, and claims them again through a new bridge.
	readonly #disconnect = (error: unknown): void => {
		if (this.#lost) return;
		this.#lost = true;
		this.#listener?.close();
		this.#daemon?.close();
		Atomics.store(this.#state, 1, 1);
		host.postMessage({
			type: "lost",
			link: this.#id,
			error: error instanceof Error ? error.message : String(error),
		} satisfies LeaseWorkerEvent);
	};

	async #call(request: LeaseRequest): Promise<boolean | boolean[] | null | undefined> {
		if (this.#lost) throw new Error("Session lease daemon connection was lost");
		if (!this.#daemon) {
			if (performance.now() < this.#nextProbeAt) return null;
			this.#daemon = await probeDaemon({
				strict: true,
				capability: SESSION_LEASES_CAPABILITY,
				onHandoff: waitMs => Atomics.store(this.#state, 2, waitMs),
				// Waiting out a restart outlasts the host's synchronous wait, and the successor would
				// not know this connection's listener anyway.
				awaitRestart: false,
			});
			if (!this.#daemon) {
				// A legacy daemon can stay up for hours; don't handshake on every append.
				this.#nextProbeAt = performance.now() + PROBE_RETRY_MS;
				return null;
			}
		}
		const daemon = this.#daemon;
		if (request.method === "claim" && !this.#listener) {
			const channel = await daemon.call<string>(SESSION_LEASES_KIND, "listen", {});
			const { unit } = await daemon.open({ kind: SESSION_LEASES_KIND, scope: { kind: "global" }, key: "room" });
			this.#listener = await daemon.attach(unit.id, channel);
			const decoder = new JsonLineDecoder();
			this.#listener.start(chunk => {
				try {
					for (const line of decoder.push(chunk)) {
						const { id, control } = JSON.parse(line) as { id: string; control: MoveControl };
						host.postMessage({ type: "control", link: this.#id, id, control } satisfies LeaseWorkerEvent);
					}
				} catch (error) {
					this.#disconnect(error);
				}
			}, this.#disconnect);
		}
		const result = await daemon.call<unknown>(SESSION_LEASES_KIND, request.method, request.params);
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

	async request(message: LeaseRequest): Promise<void> {
		let reply: LeaseReply;
		try {
			reply = { result: await this.#call(message) };
		} catch (error) {
			if (error instanceof DaemonRestartingError) {
				// The daemon refused this request on its way out (re-exec or shutdown) and granted nothing:
				// answer as if no daemon ran. Claims need a listener; its transport closing reports them
				// lost. A connection without one holds none: drop it and probe the successor later.
				if (!this.#listener) {
					this.#daemon?.close();
					this.#daemon = undefined;
					this.#nextProbeAt = performance.now() + PROBE_RETRY_MS;
				}
				reply = { result: null };
			} else {
				reply = { error: error instanceof Error ? error.message : String(error) };
				// A refused claim/probe grants nothing; a transport failure can leave
				// an unanswered claim live until the connection is closed.
				if (!(error instanceof DaemonRejectedError) || message.method === "release") this.#disconnect(error);
			}
		}
		this.#replies.postMessage(reply);
		Atomics.add(this.#state, 0, 1);
		Atomics.notify(this.#state, 0);
	}

	acknowledge(id: string, error: string | undefined): void {
		if (this.#lost) return;
		void this.#daemon?.call(SESSION_LEASES_KIND, "ack", { id, error }).catch(error => {
			// A timed-out notification can still finish. Keep the listener for
			// the coordinator's subsequent thaw, even though its old ACK expired.
			if (!(error instanceof DaemonRejectedError)) this.#disconnect(error);
		});
	}
}

let link: LeaseLink | undefined;

function receive(data: unknown): void {
	const message = data as LeaseWorkerInput;
	switch (message.type) {
		case "init":
			process.env[DAEMON_DIR_ENV] = message.dir;
			if (message.tcp) process.env[DAEMON_TCP_ENV] = message.tcp;
			else delete process.env[DAEMON_TCP_ENV];
			link = new LeaseLink(message);
			return;
		case "request":
			void link?.request(message);
			return;
		case "ack":
			link?.acknowledge(message.id, message.error);
	}
}
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(receive);
else host.on("message", receive);

import * as fs from "node:fs";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { SESSION_LEASE_WORKER_ARG } from "../cli/worker-selectors";
import { daemonDir, daemonEndpoint } from "../daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV } from "../daemon/protocol";
import type { MoveControl, SessionOwnerInfo } from "./move-control";

export type LeaseRequest =
	| { method: "claim"; params: { profile: string; key: string; session?: SessionOwnerInfo } }
	| { method: "release"; params: { profile: string; key: string } }
	| { method: "updateOwner"; params: { profile: string; key: string; session: SessionOwnerInfo } }
	| { method: "probe"; params: { profile: string; ids: readonly string[] } };
export type LeaseReply =
	| { kind: "offline" }
	| { kind: "result"; value: unknown }
	| { kind: "rejected"; error: string }
	| { kind: "lost"; error: string; claimSubmitted: boolean };
export type LeaseWorkerInput =
	| { type: "init"; replies: MessagePort; state: Int32Array; dir: string; tcp?: string }
	| ({ type: "request" } & LeaseRequest)
	| { type: "ack"; id: string; error?: string };
export type LeaseWorkerEvent = { type: "control"; id: string; control: MoveControl } | { type: "lost"; error: string };

export interface LeaseTransport {
	readonly endpoint: string;
	readonly lost: boolean;
	request(request: LeaseRequest): LeaseReply;
	close(): void;
}

export interface LeaseTarget {
	endpoint: string;
	socket: string;
	dir: string;
	tcp?: string;
	enabled: boolean;
}

export function daemonTarget(): LeaseTarget {
	const tcp = process.env[DAEMON_TCP_ENV];
	const socket = daemonEndpoint();
	const enabled = !!tcp || !isBunTestRuntime() || !!process.env[DAEMON_DIR_ENV];
	return { endpoint: tcp ? `${socket}\u0000${tcp}` : socket, socket, dir: daemonDir(), tcp, enabled };
}

type ControlHandler = (control: MoveControl) => Promise<void>;
type CloseHandler = (client: LeaseTransport) => void;

export function openLeaseTransport(
	target: LeaseTarget,
	onControl: ControlHandler,
	onClose: CloseHandler,
): LeaseTransport | undefined {
	if (!target.enabled) return undefined;
	// An offline Unix process can skip worker startup when the socket is absent.
	if (!target.tcp && process.platform !== "win32" && !fs.lstatSync(target.socket, { throwIfNoEntry: false })) {
		return undefined;
	}
	return new LeaseBridge(target.endpoint, target.dir, target.tcp, onControl, onClose);
}

// The dedicated reply port and futex keep user callbacks out of synchronous storage mutations.
class LeaseBridge implements LeaseTransport {
	readonly #worker: Worker;
	// Reply counter, connection lost, handoff wait ms, claim gate (0 ready, 1 submitted, -1 canceled).
	readonly #state = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
	readonly #replies: MessagePort;
	#controls: Promise<void> = Promise.resolve();
	#closed = false;

	constructor(
		readonly endpoint: string,
		dir: string,
		tcp: string | undefined,
		private readonly onControl: ControlHandler,
		private readonly onClose: CloseHandler,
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
			await this.onControl(control);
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
		this.onClose(this);
		this.#replies.close();
		this.#worker.terminate();
		// Leave move freezes intact. The coordinator may already have published new paths.
	}

	get lost(): boolean {
		return Atomics.load(this.#state, 1) !== 0;
	}

	#missedReply(error: string): LeaseReply {
		// If the worker has not submitted the claim, keep it from doing so after our timeout.
		const claimSubmitted = Atomics.exchange(this.#state, 3, -1) === 1;
		this.close();
		return { kind: "lost", error, claimSubmitted };
	}

	request(request: LeaseRequest): LeaseReply {
		const seen = Atomics.load(this.#state, 0);
		Atomics.store(this.#state, 2, 0);
		Atomics.store(this.#state, 3, 0);
		try {
			this.#worker.postMessage({ type: "request", ...request } satisfies LeaseWorkerInput);
		} catch (error) {
			return this.#missedReply(error instanceof Error ? error.message : String(error));
		}
		if (!waitPast(this.#state, seen, 10_000)) {
			const handoff = Atomics.load(this.#state, 2);
			if (!handoff || !waitPast(this.#state, seen, handoff)) {
				return this.#missedReply(`Session lease ${request.method} timed out`);
			}
		}
		const message = receiveMessageOnPort(this.#replies);
		return message ? message.message : this.#missedReply("Session lease daemon connection was lost");
	}
}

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

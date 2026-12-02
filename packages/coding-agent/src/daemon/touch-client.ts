import * as fs from "node:fs/promises";
import { IpcConnection, reportTouch } from "@oh-my-pi/pi-natives";
import { errorMessage, logger, postmortem } from "@oh-my-pi/pi-utils";
import { daemonClient } from "./client";
import { daemonTokenPath, daemonTouchEndpoint } from "./paths";
import type { DaemonClient } from "./protocol";
import {
	isTouchEvent,
	isTouchId,
	isTouchSequence,
	parseTouchFrame,
	TOUCH_IPC_OPTIONS,
	TOUCH_MAX_DELIVERIES_PER_OWNER,
	TOUCH_MAX_ROUTES_PER_OWNER,
	TOUCH_MAX_STEP_LENGTH,
	type TouchEvent,
} from "./touch-protocol";

const REQUEST_MS = 2000;

export interface DaemonTouchRoute {
	sock: string;
	id: string;
	close(): void;
}

interface PendingOpen {
	resolve(route: DaemonTouchRoute): void;
	reject(error: Error): void;
	timer: NodeJS.Timeout;
}

class TouchOwner {
	readonly #ready = Promise.withResolvers<void>();
	readonly #opens = new Map<number, PendingOpen>();
	readonly #routes = new Map<string, Map<string, Promise<void>> | undefined>();
	#nextRequest = 0;
	#deliveries = 0;
	#authenticated = false;
	#closed = false;
	#startup: DaemonClient | undefined;

	private constructor(
		readonly sock: string,
		readonly connection: IpcConnection,
		startup: DaemonClient,
	) {
		this.#startup = startup;
	}

	static async connect(sock: string): Promise<TouchOwner> {
		const tokenPath = daemonTokenPath();
		const startup = await daemonClient("startup-only");
		let owner: TouchOwner | undefined;
		try {
			const token = (await fs.readFile(tokenPath, "utf8")).trim();
			const connection = await IpcConnection.connect(sock, { ...TOUCH_IPC_OPTIONS, timeoutMs: REQUEST_MS });
			owner = new TouchOwner(sock, connection, startup);
			await owner.#authenticate(token);
			return owner;
		} catch (error) {
			owner?.close();
			startup.close();
			throw error;
		}
	}

	get closed(): boolean {
		return this.#closed || this.connection.closed;
	}

	async #authenticate(token: string): Promise<void> {
		const timer = setTimeout(() => this.close(new Error("Touch owner hello timed out")), REQUEST_MS);
		try {
			this.connection.start(
				line => this.#onLine(line),
				reason => this.close(new Error(reason ?? "Touch owner disconnected")),
			);
			this.connection.send(JSON.stringify({ owner: token }));
			await this.#ready.promise;
			this.connection.unref();
		} finally {
			clearTimeout(timer);
		}
	}

	async open(step: string): Promise<DaemonTouchRoute> {
		try {
			if (this.closed) throw new Error("Touch owner is closed");
			if (!step || step.length > TOUCH_MAX_STEP_LENGTH) throw new Error("Invalid touch step ID");
			if (this.#opens.size + this.#routes.size >= TOUCH_MAX_ROUTES_PER_OWNER) {
				throw new Error("Too many concurrent touch routes");
			}
			const number = ++this.#nextRequest;
			const { promise, resolve, reject } = Promise.withResolvers<DaemonTouchRoute>();
			const timer = setTimeout(() => {
				this.#opens.delete(number);
				reject(new Error("Touch route open timed out"));
			}, REQUEST_MS);
			// An immediate reply and any deliveries in its batch must both see their handlers.
			this.#opens.set(number, { resolve, reject, timer });
			this.connection.send(JSON.stringify({ request: number, open: step }));
			return await promise;
		} finally {
			// Keep the initial control connection only until the first route can keep the daemon live.
			this.#releaseStartup();
		}
	}

	#onLine(line: string): void {
		if (this.#closed) return;
		const frame = parseTouchFrame(line);
		if (!this.#authenticated) {
			if (!frame || !isTouchSequence(frame.connection)) {
				this.close(new Error("Invalid touch owner hello"));
				return;
			}
			this.#authenticated = true;
			this.#ready.resolve();
			return;
		}
		if (frame && isTouchSequence(frame.request)) {
			const pending = this.#opens.get(frame.request);
			const id = isTouchId(frame.id) ? frame.id : undefined;
			if (!pending) {
				// The open timed out before its reply arrived: don't leave an unheld route live.
				if (id) this.connection.send(JSON.stringify({ close: id }));
				return;
			}
			this.#opens.delete(frame.request);
			clearTimeout(pending.timer);
			if (!id) {
				pending.reject(new Error("Touch broker refused route"));
				return;
			}
			this.#routes.set(id, undefined);
			pending.resolve({
				sock: this.sock,
				id,
				close: () => {
					if (this.#routes.delete(id)) this.connection.send(JSON.stringify({ close: id }));
				},
			});
			return;
		}
		if (frame && isTouchSequence(frame.delivery)) {
			if (
				this.#deliveries >= TOUCH_MAX_DELIVERIES_PER_OWNER ||
				!isTouchEvent(frame) ||
				!this.#routes.has(frame.id)
			) {
				this.#ack(frame.delivery, false);
				return;
			}
			// Same-path reports must reach the native collector in wire order, even when other
			// paths are being snapshotted independently. Especially important for supplied preimages.
			const delivery = frame.delivery;
			let paths = this.#routes.get(frame.id);
			if (!paths) {
				paths = new Map();
				this.#routes.set(frame.id, paths);
			}
			const previous = paths.get(frame.path);
			this.#deliveries++;
			const pending = this.#snapshot(delivery, frame, previous);
			paths.set(frame.path, pending);
			void pending.then(() => {
				this.#deliveries--;
				if (paths.get(frame.path) === pending) paths.delete(frame.path);
			});
			return;
		}
		this.close(new Error("Invalid touch owner frame"));
	}

	async #snapshot(
		delivery: number,
		{ id, path, before }: TouchEvent,
		previous: Promise<void> | undefined,
	): Promise<void> {
		if (previous) await previous;
		if (!this.#routes.has(id)) return;
		let ok = false;
		try {
			const preimage =
				before === undefined ? undefined : before === null ? {} : { content: Buffer.from(before, "base64") };
			ok = await reportTouch(id, path, preimage);
		} catch (error) {
			logger.debug("Daemon touch snapshot failed", { error: errorMessage(error) });
		}
		this.#ack(delivery, ok);
	}

	#ack(delivery: number, ok: boolean): void {
		if (!this.closed) this.connection.send(JSON.stringify({ delivery, ok }));
	}

	#releaseStartup(): void {
		this.#startup?.close();
		this.#startup = undefined;
	}

	close(error = new Error("Touch owner closed")): void {
		if (this.#closed) return;
		this.#closed = true;
		this.connection.destroy();
		this.#releaseStartup();
		this.#ready.reject(error);
		for (const pending of this.#opens.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.#opens.clear();
		this.#routes.clear();
	}
}

interface OwnerLink {
	sock: string;
	pending: Promise<TouchOwner>;
	owner?: TouchOwner;
}

let shared: OwnerLink | undefined;
let exitCleanup = false;

async function getOwner(sock: string): Promise<TouchOwner> {
	if (shared?.sock === sock && !shared.owner?.closed) return shared.pending;
	shared?.owner?.close();
	const link: OwnerLink = { sock, pending: TouchOwner.connect(sock) };
	shared = link;
	if (!exitCleanup) {
		exitCleanup = true;
		postmortem.register("daemon-touch-owner", () => {
			shared?.owner?.close();
			shared = undefined;
		});
	}
	try {
		const owner = await link.pending;
		if (shared !== link) {
			owner.close();
			throw new Error("Touch owner endpoint changed");
		}
		link.owner = owner;
		return owner;
	} catch (error) {
		if (shared === link) shared = undefined;
		throw error;
	}
}

/** Open a route for one tool step; missing touch tracking must not fail the tool. */
export async function openDaemonTouch(step: string): Promise<DaemonTouchRoute | undefined> {
	try {
		return await (await getOwner(daemonTouchEndpoint())).open(step);
	} catch (error) {
		logger.debug("Daemon touch route unavailable", { error: errorMessage(error) });
		return undefined;
	}
}

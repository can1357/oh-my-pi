import { createHmac, randomBytes } from "node:crypto";
import { type IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import {
	isTouchEvent,
	isTouchId,
	isTouchSequence,
	parseTouchFrame,
	TOUCH_IPC_OPTIONS,
	TOUCH_MAX_DELIVERIES_PER_OWNER,
	TOUCH_MAX_ROUTES_PER_OWNER,
	TOUCH_MAX_STEP_LENGTH,
} from "./touch-protocol";

const MAX_PEERS = 256;
const MAX_NEW_PEERS = 16;
const MAX_ROUTES = 4096;
const MAX_DELIVERIES = 256;
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
const FIRST_FRAME_MS = 2000;
// Writers only wait two seconds; leave time for them to receive a refusal.
const DELIVERY_MS = 1500;
const ACK = [Uint8Array.of(0), Uint8Array.of(1)] as const;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface Peer {
	connection: IpcConnection;
	timer?: NodeJS.Timeout;
	owner?: Owner;
	writer?: Writer;
}

interface Owner {
	peer: Peer;
	number: number;
	routes: Set<string>;
	deliveries: Set<Delivery>;
	blockedFrames: number;
}

interface Writer {
	peer: Peer;
	pending?: Delivery;
	partial?: Uint8Array;
	length: number;
}

interface Delivery {
	number: number;
	id: string;
	owner: Owner;
	writer: Writer;
	timer: NodeJS.Timeout;
}

/** The daemon owns the local endpoint, not the writer or the process taking snapshots. */
export class DaemonTouchBroker {
	readonly #epoch = randomBytes(32);
	readonly #token: string;
	readonly #peers = new Set<Peer>();
	readonly #routes = new Map<string, Owner>();
	readonly #deliveries = new Map<number, Delivery>();
	#nextOwner = 0;
	#nextRoute = 0;
	#nextDelivery = 0;
	#newPeers = 0;
	#bufferedBytes = 0;
	#server: IpcServer | undefined;
	#closed = false;

	private constructor(
		token: string,
		readonly acceptingRoutes: () => boolean,
		readonly onLivenessChange: () => void,
	) {
		this.#token = token;
	}

	static async listen(
		endpoint: string,
		token: string,
		acceptingRoutes: () => boolean,
		onLivenessChange: () => void,
	): Promise<DaemonTouchBroker> {
		const broker = new DaemonTouchBroker(token, acceptingRoutes, onLivenessChange);
		broker.#server = await IpcServer.listen(endpoint, TOUCH_IPC_OPTIONS, connection => broker.#accept(connection));
		return broker;
	}

	get active(): boolean {
		return this.#routes.size !== 0;
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const peer of this.#peers) this.#disconnect(peer);
		await this.#server?.close();
		this.#server = undefined;
	}

	#accept(connection: IpcConnection): void {
		if (this.#closed || this.#peers.size >= MAX_PEERS || this.#newPeers >= MAX_NEW_PEERS) {
			connection.destroy();
			return;
		}
		const peer: Peer = { connection };
		this.#peers.add(peer);
		this.#newPeers++;
		peer.timer = setTimeout(() => this.#disconnect(peer), FIRST_FRAME_MS);
		connection.start(
			line => this.#onLine(peer, line),
			() => this.#removePeer(peer),
		);
	}

	#onLine(peer: Peer, line: string): void {
		if (!this.#peers.has(peer)) return;
		const frame = parseTouchFrame(line);
		if (peer.owner) {
			this.#onOwnerFrame(peer.owner, frame);
			return;
		}
		clearTimeout(peer.timer);
		peer.timer = undefined;
		if (frame && "owner" in frame) {
			if (frame.owner !== this.#token || !this.acceptingRoutes()) {
				this.#disconnect(peer);
				return;
			}
			const owner: Owner = {
				peer,
				number: ++this.#nextOwner,
				routes: new Set(),
				deliveries: new Set(),
				blockedFrames: 0,
			};
			peer.owner = owner;
			this.#newPeers--;
			peer.connection.send(JSON.stringify({ connection: owner.number }));
			return;
		}
		// Switch outbound to raw bytes. Persistent writers still send NDJSON after the first frame.
		const writer: Writer = { peer, length: 0 };
		peer.writer = writer;
		this.#newPeers--;
		peer.connection.upgradeRaw(chunk => this.#onWriterChunk(writer, chunk));
		this.#onWriterFrame(writer, frame);
	}

	#onOwnerFrame(owner: Owner, frame: Record<string, unknown> | undefined): void {
		if (frame && isTouchSequence(frame.request) && typeof frame.open === "string") {
			let id: string | undefined;
			if (
				this.acceptingRoutes() &&
				this.#routes.size < MAX_ROUTES &&
				owner.routes.size < TOUCH_MAX_ROUTES_PER_OWNER &&
				frame.open.length > 0 &&
				frame.open.length <= TOUCH_MAX_STEP_LENGTH
			) {
				// Same step labels, even on the same connection, never share a bearer capability.
				id = createHmac("sha256", this.#epoch)
					.update(JSON.stringify([owner.number, frame.open, ++this.#nextRoute]))
					.digest("base64url");
				const wasActive = this.active;
				this.#routes.set(id, owner);
				owner.routes.add(id);
				if (!wasActive) this.onLivenessChange();
			}
			this.#sendOwner(owner, { request: frame.request, id });
			return;
		}
		if (frame && isTouchId(frame.close)) {
			if (owner.routes.has(frame.close)) this.#revoke(owner, frame.close);
			return;
		}
		if (frame && isTouchSequence(frame.delivery) && typeof frame.ok === "boolean") {
			const delivery = this.#deliveries.get(frame.delivery);
			if (delivery?.owner === owner) this.#finish(delivery, frame.ok);
			return;
		}
		this.#disconnect(owner.peer);
	}

	#onWriterChunk(writer: Writer, chunk: Uint8Array): void {
		if (!this.#peers.has(writer.peer)) return;
		for (let offset = 0; offset < chunk.length;) {
			// The writer must read its byte before sending its next request.
			if (writer.pending) {
				this.#disconnect(writer.peer);
				return;
			}
			const end = chunk.indexOf(10, offset);
			const bytes = chunk.subarray(offset, end === -1 ? chunk.length : end);
			if (writer.length + bytes.length > TOUCH_IPC_OPTIONS.maxFrameBytes) {
				this.#disconnect(writer.peer);
				return;
			}
			if ((end === -1 || writer.partial) && !this.#append(writer, bytes)) return;
			if (end === -1) return;
			const line = writer.partial?.subarray(0, writer.length) ?? bytes;
			this.#clearPartial(writer);
			if (line.length !== 0) {
				let frame: Record<string, unknown> | undefined;
				try {
					frame = parseTouchFrame(utf8.decode(line));
				} catch {
					// Invalid UTF-8 is a rejected report, not a path to snapshot.
				}
				this.#onWriterFrame(writer, frame);
				if (writer.peer.connection.closed) return;
			}
			offset = end + 1;
		}
	}

	#append(writer: Writer, bytes: Uint8Array): boolean {
		const size = writer.length + bytes.length;
		const capacity = writer.partial?.length ?? 0;
		if (size > capacity) {
			const next = Math.min(TOUCH_IPC_OPTIONS.maxFrameBytes, Math.max(size, capacity * 2, 4096));
			if (this.#bufferedBytes + next - capacity > MAX_BUFFERED_BYTES) {
				this.#disconnect(writer.peer);
				return false;
			}
			const partial = Buffer.allocUnsafe(next);
			if (writer.partial) partial.set(writer.partial.subarray(0, writer.length));
			else writer.peer.timer = setTimeout(() => this.#disconnect(writer.peer), FIRST_FRAME_MS);
			this.#bufferedBytes += next - capacity;
			writer.partial = partial;
		}
		writer.partial?.set(bytes, writer.length);
		writer.length = size;
		return true;
	}

	#clearPartial(writer: Writer): void {
		if (!writer.partial) return;
		clearTimeout(writer.peer.timer);
		writer.peer.timer = undefined;
		this.#bufferedBytes -= writer.partial.length;
		writer.partial = undefined;
		writer.length = 0;
	}

	#onWriterFrame(writer: Writer, frame: Record<string, unknown> | undefined): void {
		const owner = frame && typeof frame.id === "string" ? this.#routes.get(frame.id) : undefined;
		if (
			!owner ||
			owner.blockedFrames > 0 ||
			this.#deliveries.size >= MAX_DELIVERIES ||
			owner.deliveries.size >= TOUCH_MAX_DELIVERIES_PER_OWNER ||
			!frame ||
			!isTouchEvent(frame)
		) {
			this.#ack(writer, false);
			return;
		}
		const number = ++this.#nextDelivery;
		const delivery: Delivery = {
			number,
			id: frame.id,
			owner,
			writer,
			timer: setTimeout(() => this.#finish(delivery, false), DELIVERY_MS),
		};
		writer.pending = delivery;
		owner.deliveries.add(delivery);
		this.#deliveries.set(number, delivery);
		this.#sendOwner(owner, { delivery: number, id: frame.id, path: frame.path, before: frame.before });
	}

	#sendOwner(owner: Owner, frame: object): void {
		const { connection } = owner.peer;
		if (connection.send(JSON.stringify(frame))) return;
		// Reports pause at the IPC high-water mark; still allow bounded open replies through.
		if (++owner.blockedFrames === 1) {
			void connection.drained().then(() => {
				owner.blockedFrames = 0;
			});
		} else if (owner.blockedFrames > TOUCH_MAX_ROUTES_PER_OWNER) {
			this.#disconnect(owner.peer);
		}
	}

	#ack(writer: Writer, ok: boolean): void {
		const { peer } = writer;
		if (!peer.connection.closed && !peer.connection.send(ACK[ok ? 1 : 0])) this.#disconnect(peer);
	}

	#finish(delivery: Delivery, ok: boolean): void {
		if (!this.#deliveries.delete(delivery.number)) return;
		clearTimeout(delivery.timer);
		delivery.owner.deliveries.delete(delivery);
		delivery.writer.pending = undefined;
		if (this.#peers.has(delivery.writer.peer)) this.#ack(delivery.writer, ok);
	}

	#revoke(owner: Owner, id: string): void {
		owner.routes.delete(id);
		this.#routes.delete(id);
		for (const delivery of owner.deliveries) {
			if (delivery.id === id) this.#finish(delivery, false);
		}
		if (!this.active) this.onLivenessChange();
	}

	#removePeer(peer: Peer): void {
		if (!this.#peers.delete(peer)) return;
		clearTimeout(peer.timer);
		if (peer.owner) {
			for (const id of peer.owner.routes) this.#revoke(peer.owner, id);
		}
		if (peer.writer) {
			if (peer.writer.pending) this.#finish(peer.writer.pending, false);
			this.#clearPartial(peer.writer);
		} else if (!peer.owner) {
			this.#newPeers--;
		}
	}

	#disconnect(peer: Peer): void {
		this.#removePeer(peer);
		peer.connection.destroy();
	}
}

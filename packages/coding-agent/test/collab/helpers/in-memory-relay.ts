/**
 * In-memory collab transport shared by the collab test suites.
 *
 * `FakeWebSocket` + `InMemoryRelay` replace the real Bun.serve relay and
 * loopback WebSocket. They mirror the production relay's forwarding contract
 * exactly (4-byte peerId envelope routing, peer-joined/peer-left control
 * frames) but deliver every frame on a microtask with zero network or timer
 * latency. Real `CollabSocket` / `CollabHost` / `CollabGuestLink` run
 * unchanged on top, so sealing, enveloping, the hello→welcome handshake, and
 * permission enforcement are all exercised.
 *
 * Usage: `installInMemoryRelay()` in `beforeAll`/`beforeEach`,
 * `uninstallInMemoryRelay()` in the matching `afterAll`/`afterEach`.
 */
import { type Mock, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { rewriteEnvelopePeer, unpackEnvelope } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { refreshDirsFromEnv, TempDir } from "@oh-my-pi/pi-utils";

/** Active relay the fake transport routes through; set between install/uninstall. */
let activeRelay: InMemoryRelay | null = null;

/** Pristine constructor and home directory captured before any test swaps them. */
const RealWebSocket = globalThis.WebSocket;
const RealHomedir = os.homedir();

let relayHomeDir: TempDir | null = null;
let relayHomedirSpy: Mock<typeof os.homedir> | null = null;
/** Ambient dir env saved while the relay home redirects XDG resolution. */
let relaySavedDirEnv: Map<string, string | undefined> | null = null;

/**
 * Dir env keys pinned into the relay home so run-state/logs resolution
 * (`getRunDir()`, `getLogsDir()`) stays inside the temp home instead of the
 * ambient environment (e.g. `XDG_RUNTIME_DIR=/run/user/$UID` on Linux, which
 * would otherwise share collab discovery across suites and leak outside the
 * isolated home).
 */
const RELAY_DIR_ENV_KEYS = [
	"XDG_CONFIG_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"XDG_RUNTIME_DIR",
	"OMP_LOGS_DIR",
	"OMP_RUN_DIR",
] as const;

export class FakeWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	binaryType = "blob";
	/** Always 0 unless a test drives it; CollabSocket reads it as its high-water mark. */
	bufferedAmount = 0;
	readyState: number = FakeWebSocket.CONNECTING;
	readonly role: "host" | "guest";
	peerId = 0;
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	readonly #relay: InMemoryRelay;
	readonly #pongListeners: Array<() => void> = [];

	constructor(url: string) {
		const relay = activeRelay;
		if (!relay) throw new Error("FakeWebSocket: no active in-memory relay");
		this.#relay = relay;
		this.role = new URL(url).searchParams.get("role") === "host" ? "host" : "guest";
		queueMicrotask(() => {
			if (this.readyState !== FakeWebSocket.CONNECTING) return;
			this.readyState = FakeWebSocket.OPEN;
			relay.connect(this);
			this.onopen?.();
		});
	}

	send(data: Uint8Array): void {
		if (this.readyState !== FakeWebSocket.OPEN) return;
		// Snapshot: the relay rewrites the peerId in place, and the sender may
		// reuse the buffer once send() returns. Routing happens now, against the
		// room as it is at send time, so a frame written just before close() still
		// reaches peers the close will retire; delivery itself stays asynchronous.
		const bytes = new Uint8Array(data);
		this.#relay.forward(this, bytes);
	}

	addEventListener(type: string, listener: () => void): void {
		if (type === "pong") this.#pongListeners.push(listener);
	}

	/** The relay answers every ping, as a live one does. */
	ping(): void {
		if (this.readyState !== FakeWebSocket.OPEN) return;
		queueMicrotask(() => {
			for (const listener of this.#pongListeners) listener();
		});
	}

	terminate(): void {
		this.close();
	}

	close(_code?: number): void {
		if (this.readyState === FakeWebSocket.CLOSED) return;
		this.readyState = FakeWebSocket.CLOSED;
		this.#relay.disconnect(this);
		queueMicrotask(() => this.onclose?.({ code: 1000, reason: "closed" }));
	}

	/** Relay-initiated close with a fatal code, as when the room disappears. */
	closeFatal(): void {
		if (this.readyState === FakeWebSocket.CLOSED) return;
		this.readyState = FakeWebSocket.CLOSED;
		queueMicrotask(() => this.onclose?.({ code: 4001, reason: "room closed" }));
	}

	/** Relay → this socket: a binary frame, delivered as ArrayBuffer (binaryType "arraybuffer"). */
	deliver(bytes: Uint8Array): void {
		if (this.readyState !== FakeWebSocket.OPEN) return;
		const copy = new Uint8Array(bytes);
		queueMicrotask(() => this.onmessage?.({ data: copy.buffer }));
	}

	/** Relay → this socket: a JSON control message. */
	deliverControl(json: string): void {
		if (this.readyState !== FakeWebSocket.OPEN) return;
		queueMicrotask(() => this.onmessage?.({ data: json }));
	}
}

/** Single-room in-memory relay mirroring the production forwarding contract. */
export class InMemoryRelay {
	#host: FakeWebSocket | null = null;
	readonly #guests = new Map<number, FakeWebSocket>();
	#nextPeerId = 1;

	connect(ws: FakeWebSocket): void {
		if (ws.role === "host") {
			this.#host = ws;
			return;
		}
		ws.peerId = this.#nextPeerId++;
		this.#guests.set(ws.peerId, ws);
		this.#host?.deliverControl(JSON.stringify({ t: "peer-joined", peer: ws.peerId }));
	}

	forward(from: FakeWebSocket, bytes: Uint8Array): void {
		if (from.role === "host") {
			const envelope = unpackEnvelope(bytes);
			if (!envelope) return;
			if (envelope.peerId === 0) {
				for (const guest of this.#guests.values()) guest.deliver(bytes);
			} else {
				this.#guests.get(envelope.peerId)?.deliver(bytes);
			}
			return;
		}
		rewriteEnvelopePeer(bytes, from.peerId);
		this.#host?.deliver(bytes);
	}

	disconnect(ws: FakeWebSocket): void {
		if (ws.role === "host") {
			if (this.#host !== ws) return;
			this.#host = null;
			// Mirrors local-relay.ts: losing the host destroys the room. Every guest
			// is closed with the fatal 4001, and a reconnecting host gets a fresh
			// room that issues peer ids from 1 again.
			for (const guest of this.#guests.values()) guest.closeFatal();
			this.#guests.clear();
			this.#nextPeerId = 1;
			return;
		}
		this.#guests.delete(ws.peerId);
		this.#host?.deliverControl(JSON.stringify({ t: "peer-left", peer: ws.peerId }));
	}
}

/**
 * Redirect an unmocked `os.homedir()` / `getConfigRootDir()` into a temporary
 * directory. Suites that stand up a real `Bun.serve` relay instead of
 * {@link installInMemoryRelay} call this directly and pair it with
 * {@link uninstallTestCollabHome}.
 */
export function installTestCollabHome(): void {
	if (os.homedir() === RealHomedir) {
		relayHomeDir ??= TempDir.createSync("@omp-relay-home-");
		relayHomedirSpy ??= spyOn(os, "homedir").mockReturnValue(relayHomeDir.path());
		if (!relaySavedDirEnv) {
			relaySavedDirEnv = new Map(RELAY_DIR_ENV_KEYS.map(key => [key, process.env[key]]));
			const home = relayHomeDir.path();
			process.env.XDG_CONFIG_HOME = path.join(home, ".config");
			process.env.XDG_STATE_HOME = path.join(home, ".local/state");
			process.env.XDG_CACHE_HOME = path.join(home, ".cache");
			process.env.XDG_RUNTIME_DIR = path.join(home, "run");
			delete process.env.OMP_LOGS_DIR;
			delete process.env.OMP_RUN_DIR;
		}
		refreshDirsFromEnv();
	}
}

/**
 * Restore `os.homedir()` and remove any temporary home directory created by
 * {@link installTestCollabHome} or {@link installInMemoryRelay}.
 */
export function uninstallTestCollabHome(): void {
	const homeDir = relayHomeDir;
	const homedirSpy = relayHomedirSpy;
	const savedDirEnv = relaySavedDirEnv;
	relayHomeDir = null;
	relayHomedirSpy = null;
	relaySavedDirEnv = null;
	if (homedirSpy) {
		homedirSpy.mockRestore();
	}
	if (savedDirEnv) {
		for (const [key, value] of savedDirEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
	if (homedirSpy || savedDirEnv) {
		refreshDirsFromEnv();
	}
	homeDir?.removeSync();
}

/**
 * Create a fresh relay, isolate `os.homedir()` / `getConfigRootDir()` into a
 * temporary directory unless the caller already redirected `os.homedir()`, and
 * route `new WebSocket(...)` through the relay.
 * Pair with {@link uninstallInMemoryRelay} in the matching after-hook.
 */
export function installInMemoryRelay(): InMemoryRelay {
	installTestCollabHome();
	activeRelay = new InMemoryRelay();
	globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
	return activeRelay;
}

/**
 * Restore the real WebSocket constructor, drop the active relay, and remove
 * any temporary home directory installed by {@link installInMemoryRelay}.
 * Stop active `CollabHost` / `CollabGuestLink` instances before calling so IPC
 * sockets and replica files close before the temporary home is deleted.
 */
export function uninstallInMemoryRelay(): void {
	globalThis.WebSocket = RealWebSocket;
	activeRelay = null;
	uninstallTestCollabHome();
}

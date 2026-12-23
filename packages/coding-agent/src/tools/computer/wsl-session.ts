import * as fsp from "node:fs/promises";

import type {
	DesktopCapabilities,
	DesktopControlState,
	DesktopScreenState,
	DesktopSession,
} from "@oh-my-pi/pi-natives";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";

import { resolveWslHelper, windowsPathToWslPath } from "./wsl-helper";

/** The helper's handshake must finish within this long before the child is killed. */
const HANDSHAKE_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 5_000;
/** How long `close()` waits for the helper to acknowledge `sessionClose` before killing it. */
const CLOSE_TIMEOUT_MS = 1_500;
const PROTOCOL_VERSION = 1;

/** A physical-Escape stop the helper observed. */
export interface WslEscapeStop {
	key: string;
	count: number;
	epoch: number;
}

export interface WslDesktopSessionOptions {
	display?: string;
	escapeStopKey?: string;
	agentId?: string;
	agentCursor?: boolean;
	/** Tests may shorten the heartbeat interval. */
	heartbeatIntervalMs?: number;
	/** Called synchronously from the helper's escape-stop notification. */
	onEscapeStop?: (stop: WslEscapeStop) => void;
	/** Pre-resolved helper, mainly for tests; resolved from the WSL environment when omitted. */
	helper?: { path: string; version: string };
}

/** Desktop session backed by the Windows helper process over newline-delimited JSON. */
export type WslDesktopSession = DesktopSession;

/** The helper process is gone, so every request still pending can never complete. */
export class HelperGone extends Error {
	constructor(message: string) {
		super(message);
		this.name = "HelperGone";
	}
}

interface PendingRequest {
	resolve(value: unknown): void;
	reject(error: unknown): void;
}

interface HelperMessage {
	v?: number;
	op?: string;
	id?: number;
	ok?: boolean;
	payload?: unknown;
	error?: { code?: string; message?: string };
	kind?: string;
	seq?: number;
	helperVersion?: string;
	protocol?: number;
}

interface SessionCreateReply {
	sessionId: number;
	capabilities: DesktopCapabilities;
	screenState: DesktopScreenState;
	controlState: DesktopControlState;
	escapeStops: number;
}

class WslSession {
	readonly #options: WslDesktopSessionOptions;
	readonly #helper: { path: string; version: string };
	readonly #proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	readonly #hello = Promise.withResolvers<void>();
	readonly #pending = new Map<number, PendingRequest>();
	#sessionId: number | undefined;
	#nextId = 1;
	#lastRequestId = 0;
	#exited = false;
	#exitError: HelperGone | undefined;
	#stderr = "";
	#capabilities: DesktopCapabilities | undefined;
	#screenState: DesktopScreenState = { screenLocked: false, displayAsleep: false };
	#controlState: DesktopControlState = { active: false };
	#escapeStops = 0;
	#escapeEpoch = -1;
	readonly #lastSeq = new Map<string, number>();
	#closing: Promise<void> | undefined;
	readonly #proxy: WslDesktopSession;
	readonly #heartbeatIntervalMs: number;
	#heartbeat: NodeJS.Timeout | undefined;
	#heartbeatSeq = 0;

	constructor(options: WslDesktopSessionOptions, helper: { path: string; version: string }) {
		this.#options = options;
		this.#helper = helper;
		this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
		this.#proc = Bun.spawn([helper.path], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		this.#proxy = new Proxy(this, {
			get: (target, property) => {
				const value = Reflect.get(target, property, target);
				if (value !== undefined) return typeof value === "function" ? value.bind(target) : value;
				if (typeof property !== "string" || property === "then") return undefined;
				return (...args: unknown[]) => target.#rpc(property, args);
			},
		}) as unknown as WslDesktopSession;
	}

	get session(): WslDesktopSession {
		return this.#proxy;
	}

	get capabilities(): DesktopCapabilities {
		return this.#capabilities as DesktopCapabilities;
	}

	get desktopPlatform(): NodeJS.Platform {
		return "win32";
	}

	get screenState(): DesktopScreenState {
		return this.#screenState;
	}

	get escapeStops(): number {
		return this.#escapeStops;
	}

	controlState(): DesktopControlState {
		return this.#controlState;
	}

	cancel(): void {
		this.#control("cancel", { epoch: this.#lastRequestId }, true);
	}

	retire(): void {
		this.#fire("retire", []);
	}

	setRunDeadline(remainingMs: number): void {
		this.#control("setDeadline", { remainingMs }, true);
	}

	releaseControl(): void {
		this.#fire("releaseControl", []);
	}

	holdDisplayUntilReleased(): void {
		this.#fire("holdDisplayUntilReleased", []);
	}

	releaseDisplayAwake(): void {
		this.#fire("releaseDisplayAwake", []);
	}

	async open(): Promise<void> {
		void this.#pumpStdout();
		void this.#pumpStderr();
		void this.#proc.exited.then(
			code => this.#onExit(code),
			error => this.#onExit(undefined, error),
		);
		const timer = setTimeout(() => {
			this.#hello.reject(new Error("Timed out waiting for the desktop helper handshake"));
			this.#rejectPending(new HelperGone("Desktop helper handshake timed out"));
			try {
				this.#proc.kill("SIGKILL");
			} catch {
				// Already gone.
			}
		}, HANDSHAKE_TIMEOUT_MS);
		try {
			await this.#hello.promise;
			this.#startHeartbeat();
			const created = (await this.#request("sessionCreate", [
				{
					display: this.#options.display,
					escapeStopKey: this.#options.escapeStopKey,
					agentId: this.#options.agentId,
					agentCursor: this.#options.agentCursor,
				},
			])) as SessionCreateReply;
			this.#sessionId = created.sessionId;
			this.#capabilities = created.capabilities;
			this.#screenState = created.screenState;
			this.#controlState = created.controlState;
			this.#escapeStops = created.escapeStops;
		} catch (error) {
			this.#stopHeartbeat();
			try {
				this.#proc.kill("SIGKILL");
			} catch {
				// Already gone.
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	async close(): Promise<undefined> {
		this.#closing ??= (async () => {
			if (!this.#exited) {
				let timer: NodeJS.Timeout | undefined;
				const timeout = Promise.withResolvers<void>();
				try {
					timer = setTimeout(timeout.resolve, CLOSE_TIMEOUT_MS);
					await Promise.race([this.#request("sessionClose", []), timeout.promise]);
				} catch {
					// The helper may already be gone; the kill below still bounds the close.
				} finally {
					clearTimeout(timer);
				}
			}
			try {
				this.#proc.stdin.end();
			} catch {
				// Already closed.
			}
			try {
				this.#proc.kill("SIGKILL");
			} catch {
				// Already gone.
			}
			this.#stopHeartbeat();
		})();
		await this.#closing;
		return undefined;
	}

	async #rpc(method: string, args: unknown[]): Promise<unknown> {
		return await this.#materialize(method, await this.#request(method, args));
	}

	#request(method: string, payload: unknown[]): Promise<unknown> {
		if (this.#exited) return Promise.reject(this.#exitError ?? new HelperGone("Desktop helper is gone"));
		const id = this.#nextId++;
		this.#lastRequestId = id;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.#pending.set(id, { resolve, reject });
		this.#send({
			op: "request",
			id,
			method,
			payload,
			...(this.#sessionId !== undefined ? { session: this.#sessionId } : {}),
		});
		return promise;
	}

	/** Sends a request whose reply is deliberately ignored. */
	#fire(method: string, payload: unknown[]): void {
		if (this.#exited) return;
		const id = this.#nextId++;
		this.#lastRequestId = id;
		this.#send({
			op: "request",
			id,
			method,
			payload,
			...(this.#sessionId !== undefined ? { session: this.#sessionId } : {}),
		});
	}

	#control(kind: string, payload: unknown, withSession: boolean): void {
		if (this.#exited) return;
		this.#send({
			op: "control",
			kind,
			payload,
			...(withSession && this.#sessionId !== undefined ? { session: this.#sessionId } : {}),
		});
	}

	#startHeartbeat(): void {
		this.#stopHeartbeat();
		if (this.#exited) return;
		this.#heartbeat = setInterval(() => {
			if (this.#exited) {
				this.#stopHeartbeat();
				return;
			}
			this.#send({
				op: "control",
				kind: "heartbeat",
				payload: { seq: ++this.#heartbeatSeq },
			});
		}, this.#heartbeatIntervalMs);
		this.#heartbeat.unref?.();
	}

	#stopHeartbeat(): void {
		if (this.#heartbeat !== undefined) clearInterval(this.#heartbeat);
		this.#heartbeat = undefined;
	}

	#send(message: Record<string, unknown>): void {
		if (this.#exited) return;
		try {
			this.#proc.stdin.write(`${JSON.stringify({ v: PROTOCOL_VERSION, ...message })}\n`);
			void Promise.resolve(this.#proc.stdin.flush()).catch(() => undefined);
		} catch {
			// The exit handler reports the helper's death to pending requests.
		}
	}

	async #pumpStdout(): Promise<void> {
		const reader = this.#proc.stdout.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let newline = buffer.indexOf("\n");
				while (newline >= 0) {
					const line = buffer.slice(0, newline);
					buffer = buffer.slice(newline + 1);
					if (line.trim()) this.#handleLine(line);
					newline = buffer.indexOf("\n");
				}
			}
			buffer += decoder.decode();
			if (buffer.trim()) this.#handleLine(buffer);
		} catch {
			// The child closing its pipe is reported through exited.
		}
	}

	async #pumpStderr(): Promise<void> {
		const decoder = new TextDecoder();
		try {
			for await (const chunk of this.#proc.stderr) {
				this.#stderr = `${this.#stderr}${decoder.decode(chunk as Uint8Array, { stream: true })}`.slice(-4_000);
			}
		} catch {
			// Diagnostics only.
		}
	}

	#handleLine(line: string): void {
		let message: HelperMessage;
		try {
			message = JSON.parse(line) as HelperMessage;
		} catch {
			return;
		}
		if (message.op === "hello") {
			if (message.protocol !== PROTOCOL_VERSION) {
				this.#hello.reject(
					new Error(`Desktop helper speaks protocol ${message.protocol ?? "none"}, expected ${PROTOCOL_VERSION}`),
				);
				return;
			}
			if (message.helperVersion !== this.#helper.version) {
				this.#hello.reject(
					new Error(
						`Desktop helper version ${message.helperVersion ?? "unknown"} does not match ${this.#helper.version}`,
					),
				);
				return;
			}
			this.#hello.resolve();
			return;
		}
		if (message.op === "response") {
			if (typeof message.id !== "number") return;
			const pending = this.#pending.get(message.id);
			if (!pending) return;
			this.#pending.delete(message.id);
			if (message.ok) pending.resolve(message.payload);
			else {
				const error = new Error(message.error?.message ?? "Desktop helper request failed");
				if (message.error?.code) error.name = message.error.code;
				pending.reject(error);
			}
			return;
		}
		if (message.op === "notify") this.#handleNotification(message);
	}

	#handleNotification(message: HelperMessage): void {
		const kind = message.kind;
		if (!kind) return;
		const seq = typeof message.seq === "number" ? message.seq : undefined;
		const last = this.#lastSeq.get(kind) ?? -1;
		if (seq !== undefined && seq <= last) return;
		const payload = isRecord(message.payload) ? message.payload : {};
		if (kind === "escapeStop") {
			const epoch = typeof payload.epoch === "number" ? payload.epoch : 0;
			if (epoch < this.#escapeEpoch) return;
			if (seq !== undefined) this.#lastSeq.set(kind, seq);
			this.#escapeEpoch = epoch;
			this.#escapeStops = typeof payload.count === "number" ? payload.count : this.#escapeStops;
			const stop: WslEscapeStop = {
				key: typeof payload.key === "string" ? payload.key : (this.#options.escapeStopKey ?? ""),
				count: this.#escapeStops,
				epoch,
			};
			try {
				this.#options.onEscapeStop?.(stop);
			} catch {
				// A host callback must not break the helper's message pump.
			}
			return;
		}
		if (seq !== undefined) this.#lastSeq.set(kind, seq);
		if (kind === "screenState") {
			this.#screenState = {
				screenLocked: payload.screenLocked === true,
				displayAsleep: payload.displayAsleep === true,
			};
		} else if (kind === "controlState") {
			this.#controlState = { active: payload.active === true };
		} else if (kind === "capabilities") {
			this.#capabilities = payload as unknown as DesktopCapabilities;
		}
	}

	async #materialize(method: string, payload: unknown): Promise<unknown> {
		if (method === "capture" || method === "captureRegion") return await this.#materializeCapture(payload);
		if (method === "observe" && isRecord(payload) && isRecord(payload.capture)) {
			return { ...payload, capture: await this.#materializeCapture(payload.capture) };
		}
		return payload;
	}

	async #materializeCapture(capture: unknown): Promise<unknown> {
		if (!isRecord(capture) || typeof capture.dataPath !== "string") return capture;
		const { dataPath, ...rest } = capture;
		const linuxPath = windowsPathToWslPath(dataPath);
		if (!linuxPath) throw new Error(`Cannot map the helper's data path ${dataPath} to a WSL mount`);
		const data = await fsp.readFile(linuxPath);
		await fsp.rm(linuxPath, { force: true });
		return { ...rest, data };
	}

	#rejectPending(error: unknown): void {
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
	}

	#onExit(code: number | undefined, cause?: unknown): void {
		if (this.#exited) return;
		this.#stopHeartbeat();
		this.#exited = true;
		const diagnostics = this.#stderr.trim();
		const error = new HelperGone(
			`Desktop helper exited${code !== undefined ? ` with code ${code}` : ""}${cause instanceof Error ? `: ${cause.message}` : ""}${diagnostics ? `: ${diagnostics}` : ""}`,
		);
		this.#exitError = error;
		this.#hello.reject(error);
		this.#rejectPending(error);
	}
}

/**
 * Opens a desktop session backed by the Windows helper. Resolution failures are
 * `WindowsUnavailable`, which the worker may fall back from in `auto` mode.
 */
export async function createWslDesktopSession(options: WslDesktopSessionOptions = {}): Promise<WslDesktopSession> {
	const helper = options.helper ?? (await resolveWslHelper());
	const session = new WslSession(options, helper);
	await session.open();
	return session.session;
}

/**
 * Chrome native messaging host behind the omp extension (`omp browser-relay native-host`): its chats and its relay.
 *
 * Chrome starts one host per `chrome.runtime.connectNative` port and talks to it over stdio: every message is a
 * uint32 little-endian byte length followed by that many bytes of UTF-8 JSON. stdout carries only those frames; logs
 * go to stderr. The first extension message picks the port's job:
 * - `open{cwd}`: a chat. The host starts `omp --mode rpc` there and relays rpc JSON lines both ways until either side
 *   goes away. It negotiates rpc protocol v2 itself, ahead of any extension command, and reassembles its `rpc_chunk`
 *   frames, so the extension always sees whole logical lines and large responses (a transcript full of screenshots,
 *   the model list) arrive intact.
 * - `link{extensionId}`: the browser relay, for as long as the extension's service worker lives (`native-relay.ts`).
 *
 * Chrome caps host→extension messages at 1 MiB, so long lines go out as `chunk` frames.
 */
import * as fs from "node:fs/promises";
import { errorMessage, isRecord, logger, readLines } from "@oh-my-pi/pi-utils";
import { RpcFrameDecoder } from "../../../modes/rpc/rpc-frame";
import { resolveCliEntryCmd } from "../../../subprocess/worker-client";
import type { RelaySocket } from "./bridge";
import { type RelayServer, startRelayServer } from "./server";
import { serveRelayLink } from "./native-relay";
import { resolveSessionCwd } from "./panel-sessions";
import type { FromNativeHost, ToNativeHost } from "./protocol";

/** Largest encoded frame the host writes; under Chrome's 1 MiB host→extension cap with headroom. */
export const NATIVE_FRAME_LIMIT = 900 * 1024;
/** Characters per `chunk` piece before shrinking to fit {@link NATIVE_FRAME_LIMIT}. */
const CHUNK_CHARS = 256 * 1024;
/** Bytes of child stderr kept for the `exit` frame. */
const STDERR_TAIL_BYTES = 8 * 1024;
/** Grace between SIGTERM and SIGKILL when the extension disconnects. */
const KILL_GRACE_MS = 3_000;
/** How long the extension may stay silent before the host assumes it died and stops the rpc child. The extension pings
 * every minute; Chrome drops the port when a service worker dies, but a survived port (worker
 * killed without a clean disconnect) would otherwise leave an orphaned `omp --mode rpc` running forever. */
const HEARTBEAT_TIMEOUT_MS = 5 * 60_000;
/** How often the watchdog rechecks the extension's last heartbeat. */
const WATCHDOG_TICK_MS = 30_000;
/** Request id of the host's own protocol negotiation; its response is not forwarded. */
const NEGOTIATE_ID = "omp-native-host:negotiate";
/** The number of a chat port's one link: its relay links once, so it is the port's first (see `serveRelayLink`). */
const CHAT_LINK = 1;
const frameDecoder = new TextDecoder();

/** A spawned `omp --mode rpc` as the host drives it. */
export interface RpcChild {
	pid: number;
	stdout: ReadableStream<Uint8Array>;
	stderr: ReadableStream<Uint8Array>;
	/** Writes raw bytes to the child's stdin. */
	write(data: string): void;
	/** Exit code, or null when killed by a signal. */
	exited: Promise<number | null>;
	kill(signal: NodeJS.Signals): void;
}

/** Process boundary of the host; tests swap the child command and stdio. */
export interface NativeHostIo {
	/** Chrome's side of the port: length-prefixed JSON frames, ends when the extension disconnects. */
	input: ReadableStream<Uint8Array>;
	/** Writes one complete length-prefixed frame to Chrome. */
	write(bytes: Uint8Array): void;
	/** Starts the rpc child in `cwd`, continuing the session file `resume` when given. */
	spawn(cwd: string, relayUrl: string, resume: string | undefined): RpcChild;
	/** Port a link port serves (or joins) the relay on. */
	relayPort: number;
	/** Watchdog timeout override for tests; defaults to {@link HEARTBEAT_TIMEOUT_MS}. Set 0 to disable the watchdog. */
	heartbeatTimeoutMs?: number;
	/** Diagnostics; never stdout. */
	log(message: string): void;
}

/** Entry for `omp browser-relay native-host`: serves Chrome on this process's stdio. */
export async function runNativeHost(relayPort = 0): Promise<void> {
	const command = [...resolveCliEntryCmd(), "--mode", "rpc"];
	let flushed = Promise.resolve();
	await serveNativeHost({
		input: Bun.stdin.stream(),
		write: bytes => {
			const { promise, resolve } = Promise.withResolvers<void>();
			process.stdout.write(bytes, () => resolve());
			flushed = promise;
		},
		spawn: (cwd, relayUrl, resume) =>
			spawnRpcChild(resume === undefined ? command : [...command, "--resume", resume], cwd, relayUrl),
		relayPort,
		log: message => {
			process.stderr.write(`omp native host: ${message}\n`);
		},
	});
	// Deliver the final `exit` frame, then leave: nothing else may keep the host alive once Chrome is gone.
	await flushed;
	process.exit(0);
}

/**
 * Starts `command` in `cwd` with an environment for a headless panel session: the browser tool drives the user's
 * Chrome through the relay and nothing else (`PI_BROWSER_RELAY=only`), whatever the configured default: the user
 * watching the panel sees every tab the session opens. `PI_SESSION_ORIGIN=chrome` marks its sessions as the panel's,
 * which keeps them out of the terminal's resume picker and `--continue`.
 */
export function spawnRpcChild(command: readonly string[], cwd: string, relayUrl: string): RpcChild {
	const child = Bun.spawn([...command], {
		cwd,
		env: { ...process.env, PI_BROWSER_RELAY: "only", PI_PANEL_RELAY_URL: relayUrl, PI_SESSION_ORIGIN: "chrome" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		pid: child.pid,
		stdout: child.stdout,
		stderr: child.stderr,
		write: data => {
			child.stdin.write(data);
			child.stdin.flush();
		},
		exited: child.exited.then(code => (child.signalCode ? null : code)),
		kill: signal => child.kill(signal),
	};
}

/** Encodes one host→extension message as a native messaging frame. */
export function encodeNativeFrame(message: FromNativeHost | ToNativeHost): Uint8Array {
	const body = Buffer.from(JSON.stringify(message), "utf8");
	const frame = new Uint8Array(4 + body.byteLength);
	new DataView(frame.buffer).setUint32(0, body.byteLength, true);
	frame.set(body, 4);
	return frame;
}

/** Incremental decoder for length-prefixed native messaging frames. */
export class NativeFrameReader {
	#buffer = Buffer.alloc(0);

	/** Appends bytes and returns every message they complete. */
	push(bytes: Uint8Array): unknown[] {
		const joined = Buffer.concat([this.#buffer, bytes]);
		const messages: unknown[] = [];
		let offset = 0;
		while (joined.byteLength - offset >= 4) {
			const length = joined.readUInt32LE(offset);
			if (joined.byteLength - offset - 4 < length) break;
			messages.push(JSON.parse(frameDecoder.decode(joined.subarray(offset + 4, offset + 4 + length))));
			offset += 4 + length;
		}
		this.#buffer = offset === 0 ? joined : Buffer.from(joined.subarray(offset));
		return messages;
	}
}

/**
 * Splits one rpc or relay line into the native frames that carry it: a single `t` frame when it fits under
 * {@link NATIVE_FRAME_LIMIT}, else `chunk` frames the extension concatenates in `index` order.
 */
function lineFrames(t: "rpc" | "relay", line: string, chunkId: number): FromNativeHost[] {
	const whole: FromNativeHost = { t, line };
	if (Buffer.byteLength(JSON.stringify(whole), "utf8") <= NATIVE_FRAME_LIMIT) return [whole];
	const frames: FromNativeHost[] = [];
	let start = 0;
	while (start < line.length) {
		let end = Math.min(line.length, start + CHUNK_CHARS);
		for (;;) {
			// Never split a surrogate pair (high surrogate D800–DBFF last) across chunks.
			const last = line.charCodeAt(end - 1);
			if (end < line.length && last >= 0xd800 && last <= 0xdbff) end--;
			const frame: FromNativeHost = {
				t: "chunk",
				...(t === "relay" ? { relay: true } : {}),
				id: chunkId,
				index: frames.length,
				last: end === line.length,
				data: line.slice(start, end),
			};
			if (Buffer.byteLength(JSON.stringify(frame), "utf8") <= NATIVE_FRAME_LIMIT) {
				frames.push(frame);
				break;
			}
			end = start + Math.max(1, Math.floor((end - start) / 2));
		}
		start = end;
	}
	return frames;
}

type NativeRequest = ToNativeHost | { t: "open"; cwd: string; extensionId?: undefined };

function isToNativeHost(value: unknown): value is NativeRequest {
	if (!isRecord(value)) return false;
	switch (value.t) {
		case "open":
			return (
				typeof value.cwd === "string" &&
				(value.extensionId === undefined || typeof value.extensionId === "string") &&
				(value.resume === undefined || typeof value.resume === "string")
			);
		case "link":
			return typeof value.extensionId === "string";
		case "rpc":
			return typeof value.line === "string";
		case "relay":
			// A link number, when present, is one a host's `linked` gave: a positive integer.
			return (
				typeof value.line === "string" &&
				(value.link === undefined ||
					(typeof value.link === "number" && Number.isInteger(value.link) && value.link > 0))
			);
		case "ping":
			return true;
		default:
			return false;
	}
}

/**
 * Runs one host session over `io`; resolves once the chat's child exited, the extension disconnected, or a relay this
 * host leads accepted a restart.
 */
export async function serveNativeHost(io: NativeHostIo): Promise<void> {
	let disconnected = false;
	const send = (message: FromNativeHost) => {
		if (!disconnected) io.write(encodeNativeFrame(message));
	};
	const fail = (stderr: string) => send({ t: "exit", code: null, stderr });
	let chunkSeq = 0;
	const sendLine = (t: "rpc" | "relay", line: string) => {
		for (const frame of lineFrames(t, line, ++chunkSeq)) send(frame);
	};
	const reader = io.input.getReader();
	const frames = new NativeFrameReader();
	const queued: NativeRequest[] = [];

	/** Next extension message, or null once the port closed. */
	const next = async (): Promise<NativeRequest | null> => {
		for (;;) {
			const message = queued.shift();
			if (message) return message;
			const { done, value } = await reader.read();
			if (done) {
				disconnected = true;
				return null;
			}
			for (const decoded of frames.push(value)) {
				if (isToNativeHost(decoded)) queued.push(decoded);
				else io.log(`ignoring malformed message ${JSON.stringify(decoded).slice(0, 200)}`);
			}
		}
	};

	const open = await next();
	if (open === null) return;
	if (open.t === "link") {
		return serveRelayLink({
			port: io.relayPort,
			extensionId: open.extensionId,
			next: async () => {
				for (;;) {
					const message = await next();
					if (message?.t !== "open" || message.extensionId !== undefined) return message;
				}
			},
			send,
			relayLine: line => sendLine("relay", line),
			log: io.log,
		});
	}
	if (open.t !== "open") return fail("the first message must be open{cwd} or link{extensionId}");
	if (open.extensionId === undefined) {
		return fail(
			"Chrome is running an older omp extension worker. Reload omp at chrome://extensions, then reopen the side panel.",
		);
	}
	const cwd = resolveSessionCwd(open.cwd);
	const stat = await fs.stat(cwd).catch(() => null);
	if (!stat?.isDirectory()) return fail(`directory not found: ${cwd}`);

	let child: RpcChild;
	let relay: RelayServer | undefined;
	const socket: RelaySocket = {
		send: line => sendLine("relay", line),
		close: () => queueMicrotask(() => relay?.bridge.extClosed(socket)),
		// The port's one link: its host never opens another.
		relinks: false,
	};
	try {
		relay = startRelayServer({
			port: 0,
			chatOnly: true,
			group: false,
			log: (message, data) => logger.debug(`browser relay: ${message}`, data),
		});
		relay.bridge.extConnected(socket, open.extensionId);
		child = io.spawn(cwd, `http://127.0.0.1:${relay.port}`, open.resume);
	} catch (error) {
		relay?.stop();
		return fail(`failed to start omp: ${errorMessage(error)}`);
	}
	send({ t: "linked", link: CHAT_LINK });
	send({ t: "ready", pid: child.pid });
	// First on stdin, so the child answers every extension command under v2's limits: a command queued behind the
	// negotiation would get v1's 1 MiB ceiling and fail (an early `get_available_models` does).
	child.write(`${JSON.stringify({ id: NEGOTIATE_ID, type: "negotiate_protocol", protocolVersion: 2 })}\n`);

	let stderrTail = "";
	const stderrDone = (async () => {
		const decoder = new TextDecoder();
		for await (const bytes of child.stderr) {
			stderrTail = (stderrTail + decoder.decode(bytes, { stream: true })).slice(-STDERR_TAIL_BYTES);
		}
	})().catch(() => {});

	const stdoutDone = (async () => {
		const decoder = new TextDecoder();
		let rpcFrames = new RpcFrameDecoder();
		let negotiating = true;
		for await (const bytes of readLines(child.stdout)) {
			const line = decoder.decode(bytes);
			if (line.length === 0) continue;
			if (line.startsWith('{"type":"rpc_chunk"')) {
				let frame: object | undefined;
				try {
					frame = rpcFrames.push(JSON.parse(line));
				} catch (error) {
					io.log(`dropping a broken rpc chunk sequence: ${errorMessage(error)}`);
					rpcFrames = new RpcFrameDecoder();
					continue;
				}
				if (frame) sendLine("rpc", JSON.stringify(frame));
			} else if (negotiating && line.includes(`"id":"${NEGOTIATE_ID}"`)) {
				negotiating = false;
			} else {
				sendLine("rpc", line);
			}
		}
	})().catch(error => io.log(`rpc output failed: ${errorMessage(error)}`));

	let exited = false;
	const exit = child.exited.then(async code => {
		exited = true;
		await Promise.all([stdoutDone, stderrDone]);
		send({ t: "exit", code, stderr: stderrTail });
	});

	// Heartbeat watchdog: the extension pings this port; a service worker killed without a clean disconnect leaves the
	// port (and thus stdin) open, and without this the child would outlive its session forever. The first ping arms
	// it, so a worker from before pings existed keeps its session. Silence counts ticks, not wall time: after a
	// suspend the tick and the worker's overdue ping fire in either order, and one tick of slack lets the ping win.
	const heartbeatTimeoutMs = io.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
	const watchdogTickMs = Math.min(WATCHDOG_TICK_MS, heartbeatTimeoutMs);
	const silentTickLimit = Math.ceil(heartbeatTimeoutMs / watchdogTickMs);
	let pinging = false;
	let silentTicks = 0;
	const watchdog =
		heartbeatTimeoutMs > 0
			? setInterval(() => {
					if (exited || !pinging || ++silentTicks <= silentTickLimit) return;
					io.log(`extension silent for ${Math.round(heartbeatTimeoutMs / 1000)}s; stopping the rpc child`);
					child.kill("SIGTERM");
					setTimeout(() => {
						if (!exited) child.kill("SIGKILL");
					}, KILL_GRACE_MS);
				}, watchdogTickMs)
			: undefined;

	const inbound = (async () => {
		for (let message = await next(); message !== null; message = await next()) {
			silentTicks = 0;
			if (message.t === "ping") pinging = true;
			if (exited || message.t === "ping") continue;
			if (message.t === "relay") {
				// A frame numbered for another link is no frame of this port's one link.
				if (message.link !== undefined && message.link !== CHAT_LINK) continue;
				relay.bridge.extMessage(socket, message.line);
			} else if (message.t !== "rpc") io.log("ignoring a second open");
			else {
				try {
					child.write(`${message.line}\n`);
				} catch (error) {
					io.log(`rpc input failed: ${errorMessage(error)}`);
				}
			}
		}
	})();

	await Promise.race([exit, inbound]);
	relay.bridge.extClosed(socket);
	relay.stop();
	if (watchdog) clearInterval(watchdog);
	if (exited) {
		await exit;
		await reader.cancel().catch(() => {});
		await inbound.catch(() => {});
		return;
	}
	// The extension disconnected: stop the session it owned.
	child.kill("SIGTERM");
	const timer = setTimeout(() => {
		if (!exited) child.kill("SIGKILL");
	}, KILL_GRACE_MS);
	await exit;
	clearTimeout(timer);
}

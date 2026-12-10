/**
 * The relay half of the native host (`link` ports). Every browser with the extension runs one: the first to bind the
 * relay port leads (serves `server.ts`, links its browser in-process), the rest forward to the leader's `/ext`, and
 * they elect again when the leader goes. The extension hears `linked` per relay, with the link's number (then says
 * hello and tags its frames with that number), and `unlinked`.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import type { RelaySocket } from "./bridge";
import { publishRelayEndpoint } from "./discovery";
import { type FromNativeHost, isOlderOmpVersion, type ToNativeHost } from "./protocol";
import { type RelayServer, startRelayServer } from "./server";

/** First pause before electing again when neither leading nor following worked. */
const RELINK_MIN_MS = 250;
/** Longest pause between elections while something that is not a relay holds the port. */
const RELINK_MAX_MS = 5_000;
/** Time the 202 of an accepted restart gets to reach the asking omp before the server stops. */
const RESTART_GRACE_MS = 100;

/** What {@link serveRelayLink} needs from the host's port. */
export interface RelayLinkPort {
	/** Port the relay serves on. */
	port: number;
	extensionId: string;
	/** Next extension message; null once the port closed. */
	next(): Promise<ToNativeHost | null>;
	/** Send a control frame (`linked`, `unlinked`). */
	send(message: FromNativeHost): void;
	/** Send one relay → extension message, chunked as needed. */
	relayLine(line: string): void;
	/** Diagnostics; never stdout. */
	log(message: string): void;
}

/** One link from this browser to a relay; `ended` settles with the reason it ended. */
interface Upstream {
	send(line: string): void;
	close(): void;
	ended: Promise<string>;
}

/** Keep this browser linked until the extension leaves or this leader accepts a restart; the caller then exits. */
export async function serveRelayLink(port: RelayLinkPort): Promise<void> {
	const left = Promise.withResolvers<void>();
	let server: RelayServer | undefined;
	let upstream: Upstream | undefined;
	/** The newest link's number on this port, from 1: `linked` carries it, and the extension tags its frames with it. */
	let linkNumber = 0;
	let gone = false;
	let restarting = false;

	/** A newer omp asks this leader to make way; it stops shortly after accepting, and the loop ends. */
	const restart = (request: { version: string; idleOnly: boolean }): boolean => {
		// Only an older relay gives way, or two omp versions would keep replacing each other's.
		if (restarting || !isOlderOmpVersion(VERSION, request.version)) return false;
		if (request.idleOnly && (server?.bridge.cdpClientCount ?? 0) > 0) return false;
		restarting = true;
		setTimeout(() => upstream?.close(), RESTART_GRACE_MS);
		return true;
	};

	/** Link in-process, leading if not already; null when another process holds the port. */
	const lead = (): Upstream | null => {
		try {
			server ??= startRelayServer({
				port: port.port,
				log: (message, data) => logger.debug(`browser relay: ${message}`, data),
				onRestart: restart,
			});
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EADDRINUSE"))
				port.log(`cannot serve the relay: ${error instanceof Error ? error.message : String(error)}`);
			return null;
		}
		const { bridge } = server;
		const ended = Promise.withResolvers<string>();
		const socket: RelaySocket = {
			send: line => port.relayLine(line),
			// The bridge retires this browser's link (it told it to reload, or it linked again); like a websocket close,
			// the bridge hears of it after the call returns.
			close: () => {
				queueMicrotask(() => bridge.extClosed(socket));
				ended.resolve("the relay dropped this browser");
			},
		};
		bridge.extConnected(socket, port.extensionId);
		return {
			send: line => bridge.extMessage(socket, line),
			close: () => {
				bridge.extClosed(socket);
				ended.resolve("the extension left");
			},
			ended: ended.promise,
		};
	};

	/** Forward to the leader's `/ext`; null when nothing accepts the connection. */
	const follow = async (): Promise<Upstream | null> => {
		const ws = new WebSocket(`ws://127.0.0.1:${port.port}/ext`, {
			headers: { Origin: `chrome-extension://${port.extensionId}` },
		});
		const opened = Promise.withResolvers<boolean>();
		const ended = Promise.withResolvers<string>();
		ws.onopen = () => opened.resolve(true);
		ws.onmessage = event => {
			if (typeof event.data === "string") port.relayLine(event.data);
		};
		ws.onclose = event => {
			opened.resolve(false);
			ended.resolve(event.reason || "the relay went away");
		};
		if (!(await opened.promise)) return null;
		return { send: line => ws.send(line), close: () => ws.close(), ended: ended.promise };
	};

	// Extension → relay until the port closes. Messages between links are dropped: the extension says hello again on
	// the next `linked`. So is a frame numbered for an earlier link: the extension posted it before it read
	// `unlinked`, and the current link's relay would take it, a hello among them, for one of its own. An unnumbered
	// frame comes from an older extension and goes to the current link, as before.
	void (async () => {
		for (let message = await port.next(); message !== null; message = await port.next()) {
			if (message.t !== "relay") port.log(`ignoring ${message.t} on a relay link`);
			else if (message.link === undefined || message.link === linkNumber) upstream?.send(message.line);
		}
		gone = true;
		upstream?.close();
		left.resolve();
	})();

	let pause = RELINK_MIN_MS;
	while (!gone && !restarting) {
		const link = lead() ?? (port.port === 0 ? null : await follow());
		if (link === null) {
			await Promise.race([Bun.sleep(pause), left.promise]);
			pause = Math.min(pause * 2, RELINK_MAX_MS);
			continue;
		}
		// The extension may have left while the link was forming.
		if (gone) {
			link.close();
			break;
		}
		pause = RELINK_MIN_MS;
		upstream = link;
		linkNumber++;
		const unpublish =
			port.port === 0 && server
				? await publishRelayEndpoint(server.port).catch(error => {
						port.log(`cannot publish relay endpoint: ${String(error)}`);
						return undefined;
					})
				: undefined;
		port.send({ t: "linked", link: linkNumber });
		const reason = await link.ended;
		await unpublish?.();
		upstream = undefined;
		if (gone || restarting) break;
		port.send({ t: "unlinked", reason });
	}
	server?.stop();
}

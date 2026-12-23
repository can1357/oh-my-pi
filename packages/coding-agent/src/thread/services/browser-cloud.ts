/**
 * Cloud browser sessions (`browser.provider`) of worker-hosted subagents, created and released on the main thread.
 *
 * A vendor bills a session until it is released. Main terminates a worker without waiting for it (idle stop, crash,
 * omp exit), so a session known only to the worker would be lost with it. Main therefore holds every session: it
 * releases a worker's when that worker is gone, and retries failed releases at omp exit like those of its own.
 */
import {
	type CloudSessionOpener,
	openCloudBrowserSession,
	setCloudSessionOpener,
} from "../../tools/browser/cloud/index";
import { CloudApiError } from "../../tools/browser/cloud/common";
import { ToolAbortError, ToolError } from "../../tools/tool-errors";
import { registerRpcError } from "../rpc";
import type { ThreadService, WorkerPeer } from "../services";
import { ignoreSettle, PeerCleanups } from "./support";

const SERVICE_NAME = "browser-cloud";

/** Boot globals of {@link browserCloudThreadService}. */
interface BrowserCloudGlobals {
	readonly open: CloudSessionOpener;
}

let cleanups: PeerCleanups | undefined;

function isBrowserCloudGlobals(value: unknown): value is BrowserCloudGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "open") === "function";
}

export const browserCloudThreadService: ThreadService = {
	name: SERVICE_NAME,

	globals(peer: WorkerPeer): BrowserCloudGlobals {
		const sessions = (cleanups ??= new PeerCleanups(SERVICE_NAME));
		return {
			async open(provider, profile, credential, signal) {
				// The link aborts `signal` when it closes, so a worker that went away starts no session either.
				const session = await openCloudBrowserSession(provider, profile, { credential, signal });
				// The worker went away while the vendor created the session: nobody else will release it.
				if (peer.link.closed) await session.release();
				// Releasing is idempotent, so one the worker already released costs nothing here.
				else sessions.track(peer.threadId, () => ignoreSettle(session.release()));
				return session;
			},
		};
	},

	onWorkerExit(peer: WorkerPeer): void {
		cleanups?.release(peer.threadId);
	},

	installWorker(): void {
		registerRpcError("ToolError", message => new ToolError(message));
		registerRpcError("ToolAbortError", message => new ToolAbortError(message));
		// The real status follows as an own field.
		registerRpcError("CloudApiError", message => new CloudApiError(message, 0));
	},

	boot(globals: unknown): void {
		if (!isBrowserCloudGlobals(globals)) throw new Error("browser-cloud service: boot globals lack the opener");
		setCloudSessionOpener(globals.open);
	},
};

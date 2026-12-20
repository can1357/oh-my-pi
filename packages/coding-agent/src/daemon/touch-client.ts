import * as os from "node:os";
import * as path from "node:path";
import { ipcEndpoint, TouchBroker, TouchOwner } from "@oh-my-pi/pi-natives";
import { errorMessage, logger, postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { DAEMON_DIR_ENV } from "./protocol";

/** The writer capability for one tool step; close it when the step ends. */
export interface DaemonTouchRoute {
	sock: string;
	id: string;
	close(): void;
}

interface OwnerLink {
	sock: string;
	owner: TouchOwner;
	close(): Promise<void>;
}

// Keep the endpoint stable for long-lived eval kernels. Both ends of the relay run
// on native threads in the tool host, so neither a busy JS thread nor a daemon
// upgrade can interrupt a writer waiting for its pre-mutation snapshot.
let shared: Promise<OwnerLink> | undefined;

async function connect(): Promise<OwnerLink> {
	if (process.platform === "win32") return connectAt("omp-touch-");
	for (const root of new Set([os.tmpdir(), process.env[DAEMON_DIR_ENV]])) {
		if (!root || root === "/tmp") continue;
		try {
			return await connectAt(path.resolve(root, "omp-touch-"));
		} catch (error) {
			logger.debug("Cannot host touch socket in configured directory", { root, error: errorMessage(error) });
		}
	}
	return connectAt("/tmp/omp-touch-");
}

async function connectAt(prefix: string): Promise<OwnerLink> {
	const dir = await TempDir.create(prefix);
	let broker: TouchBroker | undefined;
	let owner: TouchOwner | undefined;
	let unregister: (() => void) | undefined;

	async function close(reason?: postmortem.Reason): Promise<void> {
		unregister?.();
		owner?.close();
		if (reason === postmortem.Reason.EXIT) {
			// The exit event cannot await native shutdown.
			dir.removeSync();
			return;
		}
		try {
			await broker?.close();
		} finally {
			await dir.remove();
		}
	}

	try {
		const sock = ipcEndpoint(dir.path(), "touch");
		// A relocated Unix socket would leave its bind lock outside our cleanup scope.
		if (process.platform !== "win32" && path.dirname(sock) !== dir.path()) {
			throw new Error("Private touch socket path too long");
		}
		const token = crypto.randomUUID();
		broker = await TouchBroker.listen(sock, token, () => {});
		owner = await TouchOwner.connect(sock, token);
		// /restart runs cleanup before exec, which skips the process exit event.
		// A continuing host opens a fresh broker on its next tool step.
		unregister = postmortem.register("touch-broker", reason => {
			shared = undefined;
			return close(reason);
		});
		return { sock, owner, close };
	} catch (error) {
		await close();
		throw error;
	}
}

function getLink(): Promise<OwnerLink> {
	return (shared ??= connect().catch(error => {
		shared = undefined;
		throw error;
	}));
}

/** Open a route for one tool step; missing touch tracking must not fail the tool. */
export async function openDaemonTouch(step: string): Promise<DaemonTouchRoute | undefined> {
	try {
		const pending = getLink();
		let link = await pending;
		if (link.owner.closed) {
			if (shared === pending) {
				shared = undefined;
				await link.close();
			}
			link = await getLink();
		}
		const { sock, owner } = link;
		const id = await owner.open(step);
		return { sock, id, close: () => owner.revoke(id) };
	} catch (error) {
		logger.debug("Touch route unavailable", { error: errorMessage(error) });
		return undefined;
	}
}

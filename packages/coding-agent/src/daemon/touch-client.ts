import { TouchOwner } from "@oh-my-pi/pi-natives";
import { errorMessage, isBunTestRuntime, logger, postmortem } from "@oh-my-pi/pi-utils";
import { daemonClient } from "./client";
import { daemonTokenPath, daemonTouchEndpoint } from "./paths";
import { DAEMON_DIR_ENV, type DaemonClient } from "./protocol";

/** The writer capability for one tool step; close it when the step ends. */
export interface DaemonTouchRoute {
	sock: string;
	id: string;
	close(): void;
}

interface OwnerLink {
	sock: string;
	pending: Promise<TouchOwner>;
	owner?: TouchOwner;
	startup?: DaemonClient;
}

let shared: OwnerLink | undefined;
let exitCleanup = false;

function releaseStartup(link: OwnerLink): void {
	link.startup?.close();
	link.startup = undefined;
}

function disconnect(): void {
	if (!shared) return;
	shared.owner?.close();
	releaseStartup(shared);
	shared = undefined;
}

function getLink(sock: string): OwnerLink {
	if (shared?.sock === sock && !shared.owner?.closed) return shared;
	disconnect();
	const tokenPath = daemonTokenPath();
	const link: OwnerLink = { sock, pending: connect() };
	shared = link;
	if (!exitCleanup) {
		postmortem.register("daemon-touch-owner", disconnect);
		exitCleanup = true;
	}
	return link;

	async function connect(): Promise<TouchOwner> {
		const startup = await daemonClient("startup-only");
		try {
			if (shared !== link) throw new Error("Touch endpoint changed during startup");
			link.startup = startup;
			const token = (await Bun.file(tokenPath).text()).trim();
			const owner = await TouchOwner.connect(sock, token);
			if (shared !== link) {
				owner.close();
				throw new Error("Touch endpoint changed during authentication");
			}
			link.owner = owner;
			return owner;
		} catch (error) {
			startup.close();
			link.startup = undefined;
			throw error;
		}
	}
}

/** Open a route for one tool step; missing touch tracking must not fail the tool. */
export async function openDaemonTouch(step: string): Promise<DaemonTouchRoute | undefined> {
	// The test runner must never reach the user's daemon, only one a test isolated via the env.
	if (isBunTestRuntime() && !process.env[DAEMON_DIR_ENV]) return undefined;
	let link: OwnerLink | undefined;
	try {
		link = getLink(daemonTouchEndpoint());
		const owner = await link.pending;
		const id = await owner.open(step);
		return { sock: link.sock, id, close: () => owner.revoke(id) };
	} catch (error) {
		if (link && shared === link && (!link.owner || link.owner.closed)) disconnect();
		logger.debug("Daemon touch route unavailable", { error: errorMessage(error) });
		return undefined;
	} finally {
		// Once open has returned, the route itself keeps the daemon alive.
		if (link) releaseStartup(link);
	}
}

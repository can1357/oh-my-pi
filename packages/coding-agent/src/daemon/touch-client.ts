import { ipcEndpoint, TouchBroker, TouchOwner } from "@oh-my-pi/pi-natives";
import { errorMessage, logger, postmortem, TempDir } from "@oh-my-pi/pi-utils";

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
	// Keep the Unix path short so ipcEndpoint never relocates the socket and
	// its bind lock outside the private directory we remove on exit.
	const dir = await TempDir.create(process.platform === "win32" ? "omp-touch-" : "/tmp/omp-touch-");
	let broker: TouchBroker | undefined;
	let owner: TouchOwner | undefined;

	async function close(reason?: postmortem.Reason): Promise<void> {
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
		const token = crypto.randomUUID();
		broker = await TouchBroker.listen(sock, token, () => {});
		owner = await TouchOwner.connect(sock, token);
		const unregister = postmortem.register("touch-broker", close, { exitOnly: true });
		return {
			sock,
			owner,
			close() {
				unregister();
				return close();
			},
		};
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

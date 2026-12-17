// Integration test: the coordination room in a real daemon keeps its claims when the daemon
// re-execs itself in place for a newer build. The newer client speaks the wire protocol directly
// with a chosen build string, as in test/daemon/reexec.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import { CoordLink } from "../../src/coord/link";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import { daemonEndpoint, daemonTokenPath } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonHello } from "../../src/daemon/protocol";
import { resolveCliEntryCmd } from "../../src/subprocess/worker-client";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

let harness: IsolatedDaemon;
let link: CoordLink | undefined;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	link?.stop();
	link = undefined;
	await harness.dispose();
}, 30_000);

/** Ask the daemon to re-exec into build `build`, as a newer install's client does. */
async function upgradeTo(build: string): Promise<void> {
	const token = (await fs.readFile(daemonTokenPath(), "utf8")).trim();
	const conn = await IpcConnection.connect(daemonEndpoint(), { framing: "lines", timeoutMs: 2_000 });
	const welcomed = Promise.withResolvers<void>();
	const answered = Promise.withResolvers<{ ok?: boolean; result?: unknown; error?: string }>();
	const closed = Promise.withResolvers<void>();
	let lines = 0;
	conn.start(
		line => {
			if (lines++ === 0) welcomed.resolve();
			else answered.resolve(JSON.parse(line));
		},
		() => {
			welcomed.reject(new Error("closed during hello"));
			answered.reject(new Error("closed before the answer"));
			closed.resolve();
		},
	);
	const hello: DaemonHello = {
		v: DAEMON_PROTOCOL_VERSION,
		token,
		client: { pid: process.pid, build, exe: resolveCliEntryCmd() },
	};
	try {
		conn.send(JSON.stringify(hello));
		await welcomed.promise;
		conn.send(JSON.stringify({ id: "upgrade", op: "upgrade" }));
		expect((await answered.promise).result).toEqual({ reexec: true });
		await closed.promise;
	} finally {
		conn.destroy();
	}
}

describe.skipIf(process.platform === "win32")("coordination room across a daemon re-exec", () => {
	it("gives a session back what it held and waited for once it attaches to the new daemon", async () => {
		const before = await daemonClient();
		harness.track(before.welcome.daemon.pid);
		link = new CoordLink();
		link.announce({ title: "deploy run", voter: true });
		const held = await link.acquire("build-host", "Main", "full rebuild");
		await link.acquire("build-host", "Worker");
		await link.acquire("server-reboot", "Main", "kernel update", true);

		// The shared client must not race the re-exec gap by spawning a second daemon.
		await closeDaemonClient();
		await upgradeTo("999.0.0+1");
		const after = await waitFor(() => probeDaemon(), "the re-exec'd daemon to answer");
		// Same process, new image: nothing the old one held in memory is left.
		expect(after.welcome.daemon.pid).toBe(before.welcome.daemon.pid);
		expect(after.welcome.daemon.startedAt).toBeGreaterThan(before.welcome.daemon.startedAt);

		// The link lost its tunnel with the old image and comes back on its own.
		const state = await waitFor(() => link?.state, "the link to attach to the new daemon");
		expect(state.mutexes).toMatchObject([
			{
				name: "build-host",
				holder: { pid: process.pid, agent: "Main", reason: "full rebuild", since: held.holder.since },
				waiters: [{ pid: process.pid, agent: "Worker" }],
			},
			// Nobody else answers motions here, so its motion carried before the re-exec.
			{ name: "server-reboot", holder: { agent: "Main", consent: "given" } },
		]);
		expect(state.instances).toMatchObject([{ pid: process.pid, title: "deploy run", voter: true }]);
	}, 60_000);
});

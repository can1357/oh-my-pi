/**
 * Which services count as ending with this process, against a real daemon: a stale answer either
 * keeps a terminal host awake for nothing or lets it put a running service to sleep.
 */
import { describe, expect, it } from "bun:test";
import { daemonClient, probeDaemon } from "../../src/daemon/client";
import type { DaemonClient, OpenResult } from "../../src/daemon/protocol";
import { LeasedServices } from "../../src/launch/leased-services";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { shProc } from "../fixtures/daemon-proc-harness";

describe.skipIf(process.platform === "win32")("leased services", () => {
	async function openLeased(client: DaemonClient, daemon: IsolatedDaemon, key: string): Promise<OpenResult> {
		const opened = await client.request({
			op: "open",
			kind: "proc",
			scope: { kind: "project", dir: daemon.dir },
			key,
			proc: shProc("exec sleep 60", daemon.dir),
			policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
			awaitReady: false,
		});
		daemon.track(...opened.unit.pids);
		return opened;
	}

	it("notices a service that ended before anyone followed", async () => {
		await using daemon = await IsolatedDaemon.create();
		const client = await daemonClient();
		const services = new LeasedServices();
		const { unit } = await openLeased(client, daemon, "early");
		services.hold(client, unit);
		await client.request({ op: "stop", unit: unit.id, timeoutMs: 5_000 });

		const unfollow = services.follow(() => {});
		await waitFor(() => services.running().length === 0, "the ended service to drop out");
		unfollow();
	}, 60_000);

	it("drops a service another process made persistent and lists it again once it is session-held, or restarted", async () => {
		await using daemon = await IsolatedDaemon.create();
		const client = await daemonClient();
		const services = new LeasedServices();
		let changes = 0;
		const unfollow = services.follow(() => changes++);
		const { unit } = await openLeased(client, daemon, "watch");
		services.hold(client, unit);
		expect(services.running().map(({ key }) => key)).toEqual(["watch"]);

		const other = await probeDaemon();
		if (!other) throw new Error("no daemon to probe");
		try {
			await other.request({ op: "mode", unit: unit.id, mode: "persist" });
			await waitFor(() => services.running().length === 0, "the persistent service to drop out");
			await other.request({ op: "mode", unit: unit.id, mode: "session" });
			await waitFor(() => services.running().length === 1, "the session-held service");

			const seen = changes;
			const restarted = await other.request({ op: "restart", unit: unit.id });
			daemon.track(...restarted.unit.pids);
			await waitFor(
				() => services.running().some(({ startedAt }) => startedAt === restarted.unit.startedAt),
				"the restarted service",
			);
			expect(changes).toBeGreaterThan(seen);
		} finally {
			other.close();
			unfollow();
		}
	}, 60_000);
});

import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isFileLockHeld, readLines, withTimeout } from "@oh-my-pi/pi-utils";
import { daemonClient } from "../../src/daemon/client";
import { daemonMeshWaiterPath, daemonTokenPath } from "../../src/daemon/paths";
import { AGENT_MESH_KIND } from "../../src/irc/mesh-protocol";
import { daemonLockHeld, IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { joinMesh } from "../fixtures/mesh-peer";

for (const exit of ["stop", "watch error"] as const) {
	it(`leaves a lone host daemon-free and releases its watcher and lock on ${exit}`, async () => {
		await using harness = await IsolatedDaemon.create();
		using watch = spyOn(fs, "watch");
		const mesh = joinMesh();
		try {
			const waiter = daemonMeshWaiterPath();
			await waitFor(() => isFileLockHeld(waiter) || daemonLockHeld(), "mesh startup");
			expect(await Bun.file(daemonTokenPath()).exists()).toBe(false);
			const index = watch.mock.calls.findIndex(([dir]) => dir === harness.dir);
			const watcher = watch.mock.results[index].value as fs.FSWatcher;
			const closed = Promise.withResolvers<void>();
			watcher.once("close", closed.resolve);
			if (exit === "stop") mesh.stop();
			else watcher.emit("error", new Error("watch unavailable"));
			await withTimeout(closed.promise, 2_000, "mesh watcher close");
			await waitFor(() => !isFileLockHeld(waiter), "mesh departure");
			if (exit === "stop") {
				expect(await Bun.file(daemonTokenPath()).exists()).toBe(false);
			} else {
				await waitFor(daemonLockHeld, "eager daemon startup");
				harness.track((await daemonClient()).welcome.daemon.pid);
			}
		} finally {
			mesh.stop();
		}
	}, 20_000);
}

for (const start of ["concurrent", "late", "running daemon"] as const) {
	it(`delivers a cross-process message through one daemon (${start})`, async () => {
		await using harness = await IsolatedDaemon.create();
		const existing = start === "running daemon" ? await daemonClient() : undefined;
		const existingPid = existing?.welcome.daemon.pid;
		if (existingPid) harness.track(existingPid);
		const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../fixtures/mesh-peer.ts")], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
			// Include the runtime dir set by the harness after this process started.
			env: { ...process.env },
		});
		const lines = readLines(child.stdout);
		const decoder = new TextDecoder();
		try {
			const first = await withTimeout(lines.next(), 5_000, "mesh peer startup");
			expect(decoder.decode(first.value)).toBe("ready");
			const mesh = joinMesh();
			try {
				if (start === "late") {
					await waitFor(() => isFileLockHeld(daemonMeshWaiterPath()), "first mesh host");
					expect(daemonLockHeld()).toBe(false);
				} else if (existing) {
					await waitFor(
						async () => (await existing.request({ op: "list", kind: AGENT_MESH_KIND })).units.length,
						"mesh room",
					);
				}
				child.stdin.write("join\n");
				await child.stdin.flush();
				await waitFor(() => mesh.peer(child.pid), "remote mesh host", 10_000);
				expect(isFileLockHeld(daemonMeshWaiterPath())).toBe(false);
				const daemon = (await daemonClient()).welcome.daemon.pid;
				harness.track(daemon);
				if (existingPid) expect(daemon).toBe(existingPid);
				const receipt = await mesh.send({ pid: child.pid, id: "Remote" }, "Main", "hello");
				expect(receipt.outcome).toBe("injected");
				const delivery = await withTimeout(lines.next(), 2_000, "remote message");
				expect(decoder.decode(delivery.value)).toBe("hello");
			} finally {
				mesh.stop();
			}
		} finally {
			child.kill("SIGKILL");
			await child.exited;
			await lines.return(undefined);
		}
	}, 25_000);
}

/**
 * A bash-started service's processes against the leftover scan, through a real daemon: what the service's
 * program starts stays the service's while it runs, even after leaving its process tree (#22980).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { BASH_SESSION_ENV, listLeftoverProcesses } from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { listRegisteredServices, stopService } from "@oh-my-pi/pi-coding-agent/launch/services";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { listProcessesWithEnvPrefix } from "@oh-my-pi/pi-natives";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-service-leftovers-")));
});

afterEach(async () => {
	releaseShellSessions(cwd);
	await fs.rm(cwd, { recursive: true, force: true });
});

// Linux only: `setsid -f` is util-linux, and macOS hides the env of Apple-signed binaries such as `/bin/sleep`.
describe.skipIf(process.platform !== "linux")("leftover scan of a bash-started service", () => {
	it("leaves a helper that left the service's tree alone until the service stops", async () => {
		const daemon = await IsolatedDaemon.create();
		const sessionId = `svc-leftovers-${process.pid}`;
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionId: () => sessionId,
			backgroundLifecycle: "interactive",
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "launch.enabled": true, "bashInterceptor.enabled": false }),
		};
		// A duration no other process uses names the helper.
		const marker = `sleep ${600_000 + (process.pid % 100_000)}`;
		// Chrome's crashpad shape: the helper's parent exits at once, in a session the helper does not lead,
		// so neither the service's process tree nor its process group holds it.
		await Bun.write(path.join(cwd, "svc.sh"), `setsid -f /bin/sh -c '(${marker} &)'\nexec sleep 601\n`);
		const helperPid = () =>
			listProcessesWithEnvPrefix(BASH_SESSION_ENV, `${sessionId}@`).find(proc => proc.command.endsWith(marker))?.pid;
		const leftovers = async () =>
			listLeftoverProcesses(sessionId, [], await listRegisteredServices(AbortSignal.timeout(5_000)), () => []).map(
				proc => proc.pid,
			);
		try {
			const started = await new BashTool(session).execute("svc", {
				name: "svc",
				command: `/bin/sh ${path.join(cwd, "svc.sh")}`,
				pty: false,
			});
			const servicePid = started.details?.service?.pid;
			if (servicePid !== undefined) daemon.track(servicePid);
			const helper = await waitFor(helperPid, "the service's helper");
			daemon.track(helper);

			expect(await leftovers()).not.toContain(helper);

			await stopService(session, "svc");
			expect(await leftovers()).toContain(helper);
		} finally {
			await daemon.dispose();
		}
	}, 30_000);
});

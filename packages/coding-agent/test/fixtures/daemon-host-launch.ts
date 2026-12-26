/**
 * Stand-in CLI host for the daemon launch tests. Declares itself the worker host
 * entry (as `cli.ts` does), so the client spawns the daemon by re-entering this
 * file the way a compiled binary or source CLI would. In daemon mode it records
 * its cwd and `OMP_DAEMON_LAUNCH_PROBE` in the runtime dir before serving; in
 * client mode it connects (spawning the daemon), records the daemons it launched
 * for the harness, and prints the daemon pid and its own `OMP_DAEMON_LAUNCH_PROBE`
 * as JSON.
 */
import * as path from "node:path";
import { declareWorkerHostEntry } from "@oh-my-pi/pi-utils";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { daemonDir } from "../../src/daemon/paths";
import { DAEMON_WORKER_ARG } from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";
import { recordLaunchedDaemons } from "./daemon-harness";

declareWorkerHostEntry();
if (process.argv.includes(DAEMON_WORKER_ARG)) {
	await Bun.write(
		path.join(daemonDir(), "daemon-launch.json"),
		JSON.stringify({ cwd: process.cwd(), probe: process.env.OMP_DAEMON_LAUNCH_PROBE ?? null }),
	);
	await startDaemonFromEnvironment();
	process.exit(0);
}
let answer: { pid: number; probe: string | null } | { error: string };
try {
	answer = { pid: (await daemonClient()).welcome.daemon.pid, probe: process.env.OMP_DAEMON_LAUNCH_PROBE ?? null };
} catch (error) {
	answer = { error: error instanceof Error ? error.message : String(error) };
}
try {
	await recordLaunchedDaemons();
	process.stdout.write(`${JSON.stringify(answer)}\n`);
} finally {
	await closeDaemonClient();
}
process.exit(0);

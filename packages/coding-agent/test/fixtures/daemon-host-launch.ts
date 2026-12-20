/**
 * Stand-in CLI host for the daemon launch tests. Declares itself the worker host
 * entry (as `cli.ts` does), so the client spawns the daemon by re-entering this
 * file the way a compiled binary or source CLI would. In daemon mode it records
 * its cwd and `OMP_DAEMON_LAUNCH_PROBE` in the runtime dir before serving; in
 * client mode it connects (spawning the daemon) and prints the daemon pid and
 * its own `OMP_DAEMON_LAUNCH_PROBE` as JSON.
 */
import * as path from "node:path";
import { declareWorkerHostEntry } from "@oh-my-pi/pi-utils";
import { DAEMON_GENERATION_ARG } from "../../src/cli/worker-selectors";
import { runDaemonGeneration } from "../../src/daemon/generation-worker";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { daemonDir } from "../../src/daemon/paths";
import { DAEMON_WORKER_ARG } from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";

declareWorkerHostEntry();
if (process.argv.includes(DAEMON_GENERATION_ARG)) {
	await runDaemonGeneration();
	process.exit(0);
}
if (process.argv.includes(DAEMON_WORKER_ARG)) {
	await Bun.write(
		path.join(daemonDir(), "daemon-launch.json"),
		JSON.stringify({ cwd: process.cwd(), probe: process.env.OMP_DAEMON_LAUNCH_PROBE ?? null }),
	);
	await startDaemonFromEnvironment();
	process.exit(0);
}
try {
	const client = await daemonClient();
	process.stdout.write(
		`${JSON.stringify({ pid: client.welcome.daemon.pid, probe: process.env.OMP_DAEMON_LAUNCH_PROBE ?? null })}\n`,
	);
} catch (error) {
	process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
} finally {
	await closeDaemonClient();
}
process.exit(0);

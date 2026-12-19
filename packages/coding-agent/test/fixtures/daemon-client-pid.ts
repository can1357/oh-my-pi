/**
 * Child process for the daemon start-race test: prints `ready`, waits for one
 * stdin line (the parent's start barrier), connects with the process-shared
 * client (spawning the daemon if none answers), records the daemons it
 * launched for the harness, and prints the welcomed daemon pid as JSON.
 */
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { recordLaunchedDaemons } from "./daemon-harness";

process.stdout.write("ready\n");
for await (const _line of console) break;
let answer: { pid: number } | { error: string };
try {
	answer = { pid: (await daemonClient()).welcome.daemon.pid };
} catch (error) {
	answer = { error: error instanceof Error ? error.message : String(error) };
}
try {
	// Before the answer: the test may kill this process as soon as it has read it.
	await recordLaunchedDaemons();
	process.stdout.write(`${JSON.stringify(answer)}\n`);
} finally {
	await closeDaemonClient();
}
process.exit(0);

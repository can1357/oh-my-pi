import type * as WorkerThreads from "node:worker_threads";
import { interceptUnhandledRejections } from "@oh-my-pi/pi-utils/postmortem.js";
import { declareWorkerHostEntry, installWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { PARENT_WATCHDOG_WORKER_ARG } from "../../cli/worker-selectors";
import { runIpcSubprocessWorker } from "../../subprocess/ipc-worker-host";
import { startJsEvalProcess } from "./process-entry";
import type { WorkerInbound, WorkerOutbound } from "./worker-protocol";

// Clear BUN_BE_BUN after Bun enters normal runtime mode so child processes
// spawned by user eval cells do not inherit it.
delete process.env.BUN_BE_BUN;

if (process.argv[2] === PARENT_WATCHDOG_WORKER_ARG) {
	const { parentPort } = require("node:worker_threads") as typeof WorkerThreads;
	if (parentPort) installWorkerInbox(parentPort);
	await import("../../subprocess/parent-watchdog-worker");
} else if (process.argv[2] === undefined) {
	declareWorkerHostEntry();
	await runIpcSubprocessWorker<WorkerInbound, WorkerOutbound>(
		transport => startJsEvalProcess(transport, interceptUnhandledRejections),
		{ rethrowConnectedSendErrors: true },
	);
} else {
	throw new Error(`Unsupported worker selector in standalone JS eval host: ${process.argv[2]}`);
}

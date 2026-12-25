/** Worker entry (`__omp_worker_session_append`): performs the appends of `./session-append-queue`, one per request. */
import { type MessagePort, parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { appendToTarget } from "./session-append";
import { AppendCell, type AppendReply, type AppendRequest, AppendState } from "./session-append-queue";

if (!parentPort) throw new Error("session append worker: missing parent port");

let running: Int32Array | undefined;
// Runs on this thread however it ends, so no write is under way. The owner may be blocked, unable to see the end.
process.on("exit", () => {
	if (!running) return;
	Atomics.compareExchange(running, 0, AppendState.Running, AppendState.Lost);
	Atomics.notify(running, 0);
});

function serve(port: MessagePort): void {
	port.on("message", ({ id, cell: buffer, target, line }: AppendRequest) => {
		const cell = new AppendCell(buffer);
		const { state } = cell;
		if (Atomics.compareExchange(state, 0, AppendState.Queued, AppendState.Running) !== AppendState.Queued) return;
		running = state;
		let reply: AppendReply;
		try {
			reply = { id, appended: appendToTarget(target, line, size => cell.announceWrite(target.fd, size)), target };
		} catch (caught) {
			const error = caught as NodeJS.ErrnoException;
			reply = {
				id,
				appended: false,
				target,
				error: { message: String(error?.message ?? caught), code: error?.code },
			};
		}
		// Reply first: a blocked sender reads it as soon as the state changes.
		port.postMessage(reply);
		Atomics.store(state, 0, AppendState.Done);
		Atomics.notify(state, 0);
	});
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(data => serve(data as MessagePort));
else parentPort.once("message", serve);

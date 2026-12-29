import * as fs from "node:fs";
import { withTimeout } from "../../src/async";
import { setDefaultProcessName, setProcessName } from "../../src/process-name";

export interface WorkerNameReport {
	comm: string;
	title: string;
	thread: string;
}

if (Bun.isMainThread) {
	setProcessName("omp daemon");
	const worker = new Worker(import.meta.path);
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	worker.addEventListener("message", (event: MessageEvent<string>) => resolve(event.data));
	worker.addEventListener("error", event => reject(new Error(event.message)));
	try {
		const thread = await withTimeout(promise, 9_000, "the worker thread reported no name in 9 s");
		const report: WorkerNameReport = {
			comm: (await Bun.file("/proc/self/comm").text()).trimEnd(),
			title: process.title,
			thread,
		};
		process.stdout.write(JSON.stringify(report));
	} finally {
		worker.terminate();
	}
} else {
	setProcessName("omp worker");
	setDefaultProcessName("omp");
	// Read synchronously so `/proc/thread-self` refers to this worker.
	postMessage(fs.readFileSync("/proc/thread-self/comm", "utf8").trimEnd());
}

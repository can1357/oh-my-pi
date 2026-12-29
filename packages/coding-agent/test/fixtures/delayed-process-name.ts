import * as fs from "node:fs";
import { setDefaultProcessName as applyDefaultName } from "../../../utils/src/process-name";

export interface GenericWrite {
	waited: "named" | "timeout";
	name: string;
	thread: string;
}

const helperName = process.env.PI_TEST_HELPER_NAME;
const marker = process.env.PI_TEST_GENERIC_NAME_MARKER;
const waitMs = Number(process.env.PI_TEST_HELPER_NAME_WAIT_MS);
if (!helperName || !marker || !Number.isFinite(waitMs) || waitMs <= 0) {
	throw new Error(
		"Expected PI_TEST_HELPER_NAME, PI_TEST_GENERIC_NAME_MARKER and a positive PI_TEST_HELPER_NAME_WAIT_MS",
	);
}

// An intermediate name beginning with `omp ` must not release the dispatcher.
const deadline = Date.now() + waitMs;
let waited: GenericWrite["waited"] = "named";
while ((await Bun.file("/proc/self/comm").text()).trimEnd() !== helperName) {
	if (Date.now() >= deadline) {
		waited = "timeout";
		break;
	}
	await Bun.sleep(10);
}

export const setDefaultProcessName = (name: string): void => {
	applyDefaultName(name);
	// Readers can sample the process only after the real setter has returned.
	const thread = fs.readFileSync("/proc/thread-self/comm", "utf8").trimEnd();
	const report: GenericWrite = { waited, name, thread };
	fs.writeFileSync(`${marker}.tmp`, JSON.stringify(report));
	fs.renameSync(`${marker}.tmp`, marker);
};

/** `<dir> <session file>`: queues three entries behind a held write, reports, and then ends as told. */
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { holdSessionWrites } from "../helpers/held-session-write";

postmortem.installProcessHandlers();
const [dir, sessionFile] = process.argv.slice(-2);
const manager = await SessionManager.open(sessionFile!, undefined, undefined, { suppressBreadcrumb: true });
holdSessionWrites(dir!);
for (const name of ["first", "second", "third"]) manager.appendCustomEntry("probe", name);
process.on("message", command => {
	if (command === "throw") {
		setTimeout(() => {
			throw new Error("uncaught in the child");
		});
	} else if (command === "hang") {
		process.send!("hanging");
		for (;;);
	} else if (command === "quit") void postmortem.quit(0);
	else if (command === "hard-exit") postmortem.exitProcess(3);
	else if (command === "append-on-exit") {
		process.on("exit", () => {
			manager.appendCustomEntry("probe", "on exit");
			// What an end of the process at this point leaves. A line still queued counts as lost: the worker may or may not get to it.
			if (!manager.pendingSaves()) fs.copyFileSync(sessionFile!, path.join(dir!, "at-exit.jsonl"));
		});
		process.exit(0);
	}
});
process.send!("queued");

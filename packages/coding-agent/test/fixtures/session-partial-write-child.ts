/** `<session file>`: queues an entry larger than the file size limit it runs under, and prints the reported error. */
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setBackgroundSessionWrites } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const manager = await SessionManager.open(process.argv.at(-1)!, undefined, undefined, { suppressBreadcrumb: true });
manager.onPersistenceError(error => fs.writeSync(1, error.message));
setBackgroundSessionWrites(true);
manager.appendCustomEntry("probe", "x".repeat(200_000));
await manager.pendingSaves();
process.kill(process.pid, "SIGKILL");

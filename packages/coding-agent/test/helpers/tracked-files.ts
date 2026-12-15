import * as os from "node:os";
import * as path from "node:path";

/** A disposable workspace prefix outside system temp, where automatic change tracking is enabled. */
export function trackedFilesPrefix(name: string): string {
	return path.join(os.homedir(), `.${name}`);
}

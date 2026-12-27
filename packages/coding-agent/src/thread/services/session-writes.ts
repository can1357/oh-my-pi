/**
 * Session lines queued on the main thread (`setBackgroundSessionWrites`), across subagent worker links: a worker
 * that loads a session file, or reads one for an archive view, first waits until main's queued lines for it are written.
 */
import { backgroundSessionWritesSettled, setMainThreadSessionWrites } from "../../session/session-storage";
import type { ThreadService } from "../services";

interface SessionWritesGlobals {
	settled(file: string): Promise<void>;
}

function isSessionWritesGlobals(value: unknown): value is SessionWritesGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "settled") === "function";
}

export const sessionWritesThreadService: ThreadService = {
	name: "session-writes",

	globals(): SessionWritesGlobals {
		return { settled: backgroundSessionWritesSettled };
	},

	boot(globals: unknown): void {
		if (!isSessionWritesGlobals(globals)) throw new Error("session writes service: malformed boot globals");
		setMainThreadSessionWrites(globals.settled);
	},
};

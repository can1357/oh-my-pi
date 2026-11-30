/**
 * JavaScriptCore jitdump, kept to the omp process.
 *
 * With `BUN_JSC_useJITDump=1` and `BUN_JSC_jitDumpDirectory=<dir>`, JSC writes
 * `jit-<id>-<pid>.dump`: one record per compiled function, thunk and inline
 * cache, name and machine code included, which native profilers (`sample`,
 * perf) need to name JIT frames. Bun reads the options once, at startup. Left
 * in the environment they reach every Bun process omp spawns (a single
 * `bun test` run dumps ~200 MB), and Rust spawners copy libc's environ rather
 * than `process.env`.
 *
 * {@link adoptJitDump} confines the dump to this process and clears dumps left
 * by exited ones. The dev launcher sets both variables under `OMP_JITDUMP=1`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { unsetEnv } from "./unset-env";

/** The JSC options (as Bun reads them from the environment) that turn the dump on. */
const DUMP_VARS = ["BUN_JSC_useJITDump", "BUN_JSC_jitDumpDirectory"] as const;
/** JSC's dump file name; the last number is the writer's pid. */
const DUMP_FILE = /^jit-\d+-(\d+)\.dump$/;

/**
 * Keep a startup-enabled JSC jitdump to this process: unset its variables in
 * `process.env` and libc's environ, so nothing spawned from now on dumps, and
 * delete the dumps of exited processes in the dump directory. For the CLI
 * process entry, before it spawns anything.
 *
 * Never throws: an unreadable directory or a failed unlink leaves those files.
 */
export function adoptJitDump(): void {
	const enabled = process.env.BUN_JSC_useJITDump;
	if (enabled === undefined) return;
	const dir = process.env.BUN_JSC_jitDumpDirectory;
	unsetEnv(DUMP_VARS);
	if (dir && enabled !== "0" && enabled !== "false") pruneExitedDumps(dir);
}

function pruneExitedDumps(dir: string): void {
	let entries: string[];
	try {
		entries = fs.readdirSync(dir);
	} catch {
		return;
	}
	for (const entry of entries) {
		const pid = Number(DUMP_FILE.exec(entry)?.[1]);
		if (!pid || pid === process.pid || isAlive(pid)) continue;
		try {
			fs.unlinkSync(path.join(dir, entry));
		} catch {}
	}
}

/** Whether `pid` names a live process; `EPERM` means it exists under another user. */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

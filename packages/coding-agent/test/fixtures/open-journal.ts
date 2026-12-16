import { spyOn } from "bun:test";
import * as fs from "node:fs";
import type { SessionManager } from "../../src/session/session-manager";

/** Materialize a manager's journal with one flushed user turn. */
export async function openJournal(manager: SessionManager, content = "before") {
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session journal");
	const id = manager.getSessionId();
	const entryId = manager.appendMessage({ role: "user", content, timestamp: 1 });
	manager.flushSync();
	const original = await Bun.file(file).text();
	return { file, id, entryId, original };
}

export function skewPathIdentity(file: string) {
	const skew = (stat: typeof fs.statSync) =>
		((p: fs.PathLike, options?: fs.StatSyncOptions) => {
			const result = stat(p, options);
			if (p === file && result && typeof result.dev === "bigint") result.dev += 1n;
			return result;
		}) as typeof fs.statSync;
	const statImpl = skew(fs.statSync.bind(fs));
	const lstatImpl = skew(fs.lstatSync.bind(fs));
	const stat = spyOn(fs, "statSync").mockImplementation(statImpl);
	const lstat = spyOn(fs, "lstatSync").mockImplementation(lstatImpl);
	return {
		[Symbol.dispose]() {
			lstat.mockRestore();
			stat.mockRestore();
		},
	};
}

import { expect, it } from "bun:test";
import * as path from "node:path";
import { hasFileAsPathComponent, loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { TempDir } from "@oh-my-pi/pi-utils";

// Windows reports ENOENT (not ENOTDIR) when a path component is a regular file; loadSessionFile must
// keep the POSIX ENOTDIR rejection so a malformed session path is not masked as a missing session.
it("rejects a session path with a regular-file component as ENOTDIR", async () => {
	await using dir = await TempDir.create("@omp-session-enotdir-");
	const file = path.join(dir.path(), "plain-file.txt");
	await Bun.write(file, "not a directory");
	const sessionPath = path.join(file, "sub", "session.jsonl");
	expect(await hasFileAsPathComponent(sessionPath)).toBe(true);
	// The file named as a directory (trailing separator) is a non-directory leaf too.
	expect(await hasFileAsPathComponent(`${file}${path.sep}`)).toBe(true);
	expect(await hasFileAsPathComponent(path.join(dir.path(), "missing", "session.jsonl"))).toBe(false);
	await expect(loadSessionFile(sessionPath)).rejects.toMatchObject({ code: "ENOTDIR" });
	await expect(loadSessionFile(sessionPath, undefined, { throwIfMissing: true })).rejects.toMatchObject({
		code: "ENOTDIR",
	});
});

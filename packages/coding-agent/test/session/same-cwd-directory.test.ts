/**
 * A symlink spelling of the same directory (e.g. `/tmp/x` vs `/private/tmp/x`
 * on macOS) must count as the same cwd: `sameCwdDirectory` compares through the
 * filesystem, and `SessionManager.setSessionFile` keeps the runtime spelling
 * instead of adopting the header's, so a second ACP `session/load` /
 * `session/resume` with the realpath'd cwd still matches `getCwd()` (#23311).
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionManager, sameCwdDirectory } from "@oh-my-pi/pi-coding-agent/session/session-manager";

let root: string;

afterAll(() => {
	if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe("sameCwdDirectory", () => {
	it("treats a symlink spelling as the same directory", async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-same-cwd-")));
		const real = path.join(root, "real");
		const link = path.join(root, "link");
		const other = path.join(root, "other");
		fs.mkdirSync(real);
		fs.mkdirSync(other);
		fs.symlinkSync(real, link);
		expect(await sameCwdDirectory(real, link)).toBe(true);
		expect(await sameCwdDirectory(link, real)).toBe(true);
		expect(await sameCwdDirectory(real, other)).toBe(false);
		// Missing paths fall back to a lexical resolve, still spelling-equivalent.
		expect(await sameCwdDirectory(path.join(real, "missing"), path.join(link, "missing"))).toBe(true);
	});
});

describe("setSessionFile with a symlinked cwd", () => {
	it("keeps the runtime cwd spelling for a same-directory session", async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-same-cwd-")));
		const real = path.join(root, "real");
		const link = path.join(root, "link");
		fs.mkdirSync(real);
		fs.symlinkSync(real, link);
		const storage = new FileSessionStorage();
		// Record the session under the link spelling: the header's cwd resolves there.
		const sessionFile = SessionManager.createEmptySessionFile(link, storage);
		const runtime = SessionManager.create(real, path.join(real, ".pi-sessions"), storage);
		await runtime.setSessionFile(sessionFile);
		expect(runtime.getCwd()).toBe(real);
	});
});

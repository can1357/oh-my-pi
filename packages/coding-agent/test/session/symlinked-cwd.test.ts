import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

let root: string | undefined;

afterEach(() => {
	if (root) fs.rmSync(root, { recursive: true, force: true });
	root = undefined;
});

// #23311: a session recorded under a symlink spelling of the runtime cwd (`/tmp/x` vs
// `/private/tmp/x`) is the same directory; adopting the recorded spelling made a later
// ACP `session/load` with the runtime spelling fail its cwd check.
it("keeps the runtime cwd spelling when a session was recorded under a symlink of it", async () => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-symlinked-cwd-")));
	const real = path.join(root, "real");
	const link = path.join(root, "link");
	fs.mkdirSync(real);
	// A junction needs no privilege on Windows; the type is ignored elsewhere.
	fs.symlinkSync(real, link, "junction");
	const storage = new FileSessionStorage();
	const sessionFile = SessionManager.createEmptySessionFile(link, storage);
	const runtime = SessionManager.create(real, path.join(real, ".sessions"), storage);
	await runtime.setSessionFile(sessionFile);
	expect(runtime.getCwd()).toBe(real);
});

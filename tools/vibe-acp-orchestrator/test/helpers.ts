import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/** A workspace with `notes.txt` and an `escape` symlink to a sibling directory holding `secret.txt`. */
export interface Workspace {
	base: string;
	root: string;
	outside: string;
	cleanup(): Promise<void>;
}

/** Creates a fresh workspace under the OS temp directory (honors TMPDIR). */
export async function makeWorkspace(): Promise<Workspace> {
	const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vibe-acp-orchestrator-")));
	const root = path.join(base, "root");
	const outside = path.join(base, "outside");
	await fs.mkdir(root);
	await fs.mkdir(outside);
	await fs.writeFile(path.join(root, "notes.txt"), "line1\nline2\nline3");
	await fs.writeFile(path.join(outside, "secret.txt"), "secret");
	await fs.symlink(outside, path.join(root, "escape"));
	return { base, root, outside, cleanup: () => fs.rm(base, { recursive: true, force: true }) };
}

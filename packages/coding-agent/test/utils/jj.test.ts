import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import { git } from "../helpers/ucodingagen14";

const dirs: TempDir[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await dir.remove();
});
function tempDir(): string {
	const dir = TempDir.createSync("@omp-jj-");
	dirs.push(dir);
	return dir.path();
}
/** Marks `dir` as the root of a jj workspace with its own repo store. */
const jjWorkspace = (dir: string) => fs.mkdir(path.join(dir, ".jj", "repo", "store"), { recursive: true });
async function gitCheckout(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
}

describe("jj workspace detection", () => {
	it("finds JJ workspace metadata from a nested cwd", async () => {
		const dir = tempDir();
		const nested = path.join(dir, "packages", "coding-agent");
		await jjWorkspace(dir);
		await fs.mkdir(nested, { recursive: true });
		expect(vcs.jj(nested)?.root()).toBe(dir);
	});

	it("does not treat a bare .jj directory as a workspace", async () => {
		const dir = tempDir();
		await fs.mkdir(path.join(dir, ".jj"));
		expect(vcs.jj(dir)).toBeNull();
	});

	it("detects a non-default workspace whose .jj/repo is a file", async () => {
		const dir = tempDir();
		const secondary = path.join(dir, "ws2");
		await jjWorkspace(dir);
		await fs.mkdir(path.join(secondary, ".jj", "working_copy"), { recursive: true });
		await Bun.write(path.join(secondary, ".jj", "repo"), path.join("..", "..", ".jj", "repo"));
		expect(vcs.jj(secondary)?.root()).toBe(secondary);
	});
});

describe("isPureJjRepo", () => {
	it.each([
		["a jj workspace with no colocated git", [jjWorkspace], ".", true],
		["a colocated jj-git workspace", [jjWorkspace, gitCheckout], ".", false],
		["a plain git checkout", [gitCheckout], ".", false],
		["a dir with neither jj nor git metadata", [], ".", false],
		[
			"a jj workspace nested inside an unrelated git checkout",
			[gitCheckout, (dir: string) => jjWorkspace(path.join(dir, "nested"))],
			"nested",
			true,
		],
		[
			"a git checkout nested under an outer jj workspace",
			[jjWorkspace, (dir: string) => gitCheckout(path.join(dir, "vendor"))],
			"vendor",
			false,
		],
	])("judges %s (pure: %p)", async (_name, setup, cwd, pure) => {
		const dir = tempDir();
		for (const step of setup) await step(dir);
		expect(vcs.isPureJj(path.join(dir, cwd))).toBe(pure);
	});
});

const jjBinary = $which("jj");

describe.skipIf(!jjBinary)("native JJ workspace queries", () => {
	it("returns the working-copy bookmark selected by JJ", async () => {
		const dir = tempDir();
		for (const args of [
			["git", "init", "--colocate", "."],
			["bookmark", "create", "feature"],
		]) {
			const proc = Bun.spawn([jjBinary!, ...args], { cwd: dir, stdout: "ignore", stderr: "pipe" });
			if ((await proc.exited) !== 0) throw new Error(await new Response(proc.stderr).text());
		}
		expect(await vcs.jj(dir)?.workingCopyLabel()).toBe("feature");
	});
});

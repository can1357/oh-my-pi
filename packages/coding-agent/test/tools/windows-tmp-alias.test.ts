import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// Windows reads `TMP` before `TEMP` for the temp dir while Node reads `TEMP` first,
// so distinct values show whether `bash` and the file tools agree on what `/tmp` names.
// The probe runs in its own process: the shell config and persistent shells cache the
// environment process-wide, so setting `TMP`/`TEMP` here would leak into later tests.
const bashExecutor = path.join(import.meta.dir, "../../src/exec/bash-executor.ts");
const pathUtils = path.join(import.meta.dir, "../../src/tools/path-utils.ts");
const probe = `
import { executeBash } from ${JSON.stringify(bashExecutor)};
import { resolveToCwd } from ${JSON.stringify(pathUtils)};
const cwd = process.cwd();
const { exitCode } = await executeBash("printf 'from bash' > /tmp/probe.txt", { cwd, timeout: 10_000 });
const resolved = resolveToCwd("/tmp/probe.txt", cwd);
console.log(JSON.stringify({ exitCode, resolved, text: await Bun.file(resolved).text() }));
process.exit(0);
`;

let root: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tmp-alias-"));
	await fs.mkdir(path.join(root, "tmp-var"));
	await fs.mkdir(path.join(root, "temp-var"));
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

it.skipIf(process.platform !== "win32")("file tools open the file bash wrote to /tmp", async () => {
	const child = Bun.spawn([process.execPath, "-e", probe], {
		cwd: root,
		env: { ...process.env, TMP: path.join(root, "tmp-var"), TEMP: path.join(root, "temp-var") },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(code, stderr).toBe(0);
	const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");

	expect(result.exitCode).toBe(0);
	expect(result.resolved).toBe(path.join(root, "tmp-var", "probe.txt"));
	expect(result.text).toBe("from bash");
});

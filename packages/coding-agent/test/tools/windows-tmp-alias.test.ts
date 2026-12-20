import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { resolveToCwd } from "@oh-my-pi/pi-coding-agent/tools/path-utils";

// Windows reads `TMP` before `TEMP` for the temp dir while Node reads `TEMP` first,
// so distinct values show whether `bash` and the file tools agree on what `/tmp` names.
let root: string;
let saved: { TMP?: string; TEMP?: string };

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tmp-alias-"));
	await fs.mkdir(path.join(root, "tmp-var"));
	await fs.mkdir(path.join(root, "temp-var"));
	saved = { TMP: process.env.TMP, TEMP: process.env.TEMP };
	process.env.TMP = path.join(root, "tmp-var");
	process.env.TEMP = path.join(root, "temp-var");
});

afterEach(async () => {
	for (const key of ["TMP", "TEMP"] as const) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
	await fs.rm(root, { recursive: true, force: true });
});

it.skipIf(process.platform !== "win32")("file tools open the file bash wrote to /tmp", async () => {
	const result = await executeBash("printf 'from bash' > /tmp/probe.txt", { cwd: root, timeout: 10_000 });
	expect(result.exitCode).toBe(0);

	const resolved = resolveToCwd("/tmp/probe.txt", root);
	expect(resolved).toBe(path.join(root, "tmp-var", "probe.txt"));
	expect(await Bun.file(resolved).text()).toBe("from bash");
});

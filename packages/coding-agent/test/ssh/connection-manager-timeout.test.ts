import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { _sshHelpersForTests } from "../../src/ssh/connection-manager";

let binDir: string;
let originalPath: string | undefined;

beforeAll(async () => {
	binDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ssh-timeout-"));
	// Fake `ssh` that traps SIGTERM and sleeps far past any test bound.
	// Simulates a wedged control-master / unreachable host.
	const fake = path.join(binDir, "ssh");
	await fs.writeFile(fake, "#!/usr/bin/env bash\ntrap '' TERM\nsleep 300\n", { mode: 0o755 });
	originalPath = process.env.PATH;
	process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
});

afterAll(async () => {
	if (originalPath === undefined) delete process.env.PATH;
	else process.env.PATH = originalPath;
	await fs.rm(binDir, { recursive: true, force: true });
});

describe("SSH pre-command helpers bound their own runtime (#4232)", () => {
	it.each(["runSshSync", "runSshCaptureSync"] as const)(
		"%s returns a failure within the timeout",
		async name => {
			const started = Date.now();
			const result = await _sshHelpersForTests[name](["-o", "BatchMode=yes", "unreachable", "true"], 200);
			expect(Date.now() - started).toBeLessThan(5_000);
			expect(result.exitCode).not.toBe(0);
			if ("stdout" in result) expect(result.stdout).toBe("");
		},
		10_000,
	);
});

import { expect, test } from "bun:test";
import * as path from "node:path";
import { runBun } from "./helpers/Ucodingagen30";

test.each([["raw-sse"], ["tool-output"]])("%s windows release oversized backing strings", async mode => {
	const probe = path.join(import.meta.dir, "fixtures", "truncated-string-retention-probe.ts");
	const { exitCode, stdout, stderr } = await runBun(["--smol", probe, mode], path.resolve(import.meta.dir, "../.."));
	expect(exitCode, stderr).toBe(0);
	const [bytes, chars] = stdout.trim().split("\n").map(Number);
	expect(chars, stdout).toBeGreaterThan(0);
	expect(bytes, stdout).toBeLessThan(32 * 1024 * 1024);
});

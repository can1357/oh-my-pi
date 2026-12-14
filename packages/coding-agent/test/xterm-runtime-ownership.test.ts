import { expect, test } from "bun:test";
import * as path from "node:path";
import { runBun } from "./helpers/Ucodingagen30";

test.each([
	["positive-control", true],
	["main-probe", false],
	["wait-probe", false],
	["daemon-probe", true],
])("loads vterm only in the owning runtime: %s", async (probe, loaded) => {
	const script = path.join(import.meta.dir, "fixtures", `xterm-cache-${probe}.ts`);
	const { exitCode, stdout, stderr } = await runBun([script], path.resolve(import.meta.dir, "../.."));
	expect(exitCode, stderr).toBe(0);
	const { modules, bytes } = JSON.parse(stdout) as { modules: number; bytes: number };
	if (loaded) {
		expect(modules, stdout).toBeGreaterThan(0);
		expect(bytes, stdout).toBeGreaterThan(0);
	} else {
		expect(modules, stdout).toBe(0);
	}
});

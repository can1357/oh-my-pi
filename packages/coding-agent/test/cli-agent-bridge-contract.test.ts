import { expect, it } from "bun:test";
import { $ } from "bun";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

it("prints the agent bridge capabilities as one JSON object on stdout", async () => {
	using dir = TempDir.createSync("@omp-agent-bridge-contract-");
	const cli = path.resolve(import.meta.dir, "../src/cli.ts");
	const result = await $`${process.execPath} ${cli} --agent-bridge-contract`.cwd(dir.path()).quiet().nothrow();

	expect(result.exitCode).toBe(0);
	expect(result.stderr.toString()).toBe("");
	expect(result.text().trimEnd().split("\n")).toHaveLength(1);
	expect(JSON.parse(result.text())).toMatchObject({
		version: 1,
		restrictTools: true,
		perCallModel: true,
		perCallTimeout: true,
		servedModel: true,
		servedFamily: true,
	});
});

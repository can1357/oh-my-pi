import { expect, it } from "bun:test";
import * as path from "node:path";
import { runBun } from "./helpers/Ucodingagen30";

const probe = path.join(import.meta.dir, "fixtures", "bash-autobg-exit-probe.ts");

it("does not keep the event loop alive after a fast bash command completes (#7235)", async () => {
	const start = performance.now();
	const { exitCode, stdout, stderr } = await runBun([probe], path.resolve(import.meta.dir, "../../.."));
	expect(exitCode, stderr).toBe(0);
	expect(JSON.parse(stdout)).toEqual({ done: true, output: "hi" });
	// A leaked auto-background timer keeps the process alive for 30 seconds.
	expect(performance.now() - start).toBeLessThan(15_000);
}, 32_000);

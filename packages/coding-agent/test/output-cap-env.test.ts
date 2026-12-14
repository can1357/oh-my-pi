import { expect, it } from "bun:test";
import * as path from "node:path";
import { OUTPUT_MAX_COLUMNS_ENV } from "@oh-my-pi/pi-coding-agent/utils/output-cap-env";

it("drops an output cap inherited from a parent omp, so programs started from this process's env never read it", async () => {
	const capModule = Bun.resolveSync("@oh-my-pi/pi-coding-agent/utils/output-cap-env", import.meta.dir);
	// The native shell reads libc's environ, which `delete process.env[…]` alone leaves in place.
	const script = `
			import { dropInheritedOutputCap } from ${JSON.stringify(capModule)};
			import { executeShell } from "@oh-my-pi/pi-natives";
			dropInheritedOutputCap();
			let shellOut = "";
			const shell = await executeShell({ command: "printenv ${OUTPUT_MAX_COLUMNS_ENV}" }, (err, chunk) => {
				if (!err) shellOut += chunk;
			});
			console.log(JSON.stringify({ env: process.env.${OUTPUT_MAX_COLUMNS_ENV} ?? null, exitCode: shell.exitCode, out: shellOut }));
			process.exit(0);
		`;
	const child = Bun.spawn([process.execPath, "-e", script], {
		cwd: path.join(import.meta.dir, ".."),
		env: { ...Bun.env, [OUTPUT_MAX_COLUMNS_ENV]: "5" },
		stdout: "pipe",
		stderr: "inherit",
	});
	const stdout = await new Response(child.stdout).text();
	expect(await child.exited).toBe(0);
	expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({ env: null, exitCode: 1, out: "" });
}, 30_000);

import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Shell } from "../native/index.js";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

// `PATH`'s `timeout` execs its operand and cannot run a shell function or
// one of the shell's own builtins. `timeout`'s operand is a shell command
// line, so a backgrounded `timeout` must stay the shell's tool, as a
// foregrounded one does (`timeout 30 pidwait -p "$pid"`).
describe.skipIf(process.platform === "win32")("backgrounded timeout", () => {
	it("runs its operand as a shell command, not PATH's timeout", async () => {
		const dir = tempDir("omp-background-timeout-");
		const external = path.join(dir, "timeout");
		await Bun.write(external, "#!/bin/sh\nprintf 'external\\n'\n");
		await fs.chmod(external, 0o755);

		const shell = new Shell();
		let output = "";
		const result = await shell.run(
			{
				command: `f(){ printf 'function\\n'; }\nPATH='${dir}' timeout 5 f & p=$!\nwait "$p"; printf 'status=%s\\n' "$?"`,
				timeoutMs: 15_000,
			},
			(error, chunk) => {
				if (error) throw error;
				output += chunk;
			},
		);
		expect(result.exitCode).toBe(0);
		expect(output).toBe("function\nstatus=0\n");
	});
});

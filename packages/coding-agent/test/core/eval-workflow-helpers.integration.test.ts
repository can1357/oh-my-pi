/**
 * End-to-end exercise of the Python eval workflow helpers: log/phase status
 * events and local:// file helpers.
 *
 * Gated by `PI_PYTHON_INTEGRATION=1` so CI without a real Python interpreter
 * (or sandboxes where subprocess spawning is restricted) does not fail.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { disposeAllKernelSessions, executePythonWithKernel } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { PythonKernel } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Runs `lines` in a fresh kernel whose `local://` root is `<tmp>/local`; returns the result and that root. */
async function runPython(tempDir: TempDir, lines: string[]) {
	const kernel = await PythonKernel.start({ cwd: tempDir.path() });
	try {
		const root = path.join(tempDir.path(), "local");
		const result = await executePythonWithKernel(kernel, lines.join("\n"), { localRoots: { local: root } });
		expect(result.exitCode).toBe(0);
		return { result, root };
	} finally {
		await kernel.shutdown();
	}
}

describe.skipIf(Bun.env.PI_PYTHON_INTEGRATION !== "1")("python eval workflow helpers", () => {
	afterEach(() => disposeAllKernelSessions());

	it("log and phase emit status events", async () => {
		using tempDir = TempDir.createSync("@eval-workflow-status-");
		const { result } = await runPython(tempDir, ["log('hello'); phase('Scan')"]);
		const events = result.displayOutputs.flatMap(output => (output.type === "status" ? [output.event] : []));
		expect(events.find(e => e.op === "log")?.message).toBe("hello");
		expect(events.find(e => e.op === "phase")?.title).toBe("Scan");
	});

	it("local:// helpers resolve under the injected root", async () => {
		using tempDir = TempDir.createSync("@eval-workflow-local-roots-");
		const { result, root } = await runPython(tempDir, [
			"p = write('local://notes/merge-map.md', 'hello')",
			"print('WROTE', str(p))",
			"append('local://notes/merge-map.md', ' world')",
			"print('READ', read('local://notes/merge-map.md'))",
		]);
		const file = path.join(root, "notes", "merge-map.md");
		expect(result.output).toContain(`WROTE ${file}`);
		expect(result.output).toContain("READ hello world");
		// Lands under the injected root — not a literal `local:` directory under cwd.
		expect(await Bun.file(file).text()).toBe("hello world");
		expect(await Bun.file(path.join(tempDir.path(), "local:")).exists()).toBe(false);
	});

	it("read() returns a spill's full text from the local:// root", async () => {
		using tempDir = TempDir.createSync("@eval-workflow-spill-");
		await Bun.write(path.join(tempDir.path(), "local", "12.log"), `${"v".repeat(14_430)}\nsecond\nthird\n`);
		const { result } = await runPython(tempDir, [
			"print('LEN', len(read('local://12.log')))",
			"print('LINE', read('local://12.log', offset=2, limit=1).strip())",
		]);
		expect(result.output).toContain("LEN 14444");
		expect(result.output).toContain("LINE second");
	});
});

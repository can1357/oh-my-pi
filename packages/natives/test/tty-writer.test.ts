import { expect, it } from "bun:test";
import * as path from "node:path";
import { PtySession } from "@oh-my-pi/pi-natives";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

it.skipIf(process.platform === "win32")(
	"delivers Unicode writes in order and wakes the renderer when a real PTY drains",
	async () => {
		const fragments = [
			`${"a".repeat(16 * 1024 - 1)}🚀`,
			"界".repeat(128 * 1024),
			"\ud800",
			"\udc00",
			"",
			"tail\ud800",
		];
		const script = path.join(tempDir("tty-writer-"), "writer.ts");
		await Bun.write(
			script,
			`
import { TtyWriter } from ${JSON.stringify(path.join(import.meta.dir, "../native/index.js"))};
const drained = Promise.withResolvers();
const writer = new TtyWriter(1, 256 * 1024, () => drained.resolve());
process.stdin.resume();
try {
	for (const fragment of ${JSON.stringify(fragments)}) writer.write(fragment);
	await drained.promise;
	if (writer.dead) throw new Error("terminal disconnected");
	if (!writer.flushSync(5000)) throw new Error("terminal failed to drain");
} finally {
	writer.stop(0);
	process.stdin.pause();
}
`,
		);
		let output = "";
		const result = await new PtySession().startArgv(
			{ application: process.execPath, args: [script], cwd: import.meta.dir, timeoutMs: 10_000, cols: 80, rows: 24 },
			(error, chunk) => {
				if (error) throw error;
				output += chunk;
			},
		);
		expect(result).toMatchObject({ timedOut: false, exitCode: 0 });
		// Each write is a separate JS string: lone surrogates cannot pair across writes.
		const expected = fragments.map(fragment => Buffer.from(fragment).toString()).join("");
		expect(output.slice(0, expected.length)).toBe(expected);
		// Nothing but line-discipline whitespace follows the child's output.
		expect(output.slice(expected.length).trim()).toBe("");
	},
	15_000,
);

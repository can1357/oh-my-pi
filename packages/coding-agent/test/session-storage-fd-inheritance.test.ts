/**
 * Session transcripts and the rotating log must not reach bash tool children (#13224: Bun's `fs.open*`
 * omitted `O_CLOEXEC` before 1.4.3). `sh -c` is required — a bare `ls` is an in-process builtin. The
 * spawned bun gets an inheritable control fd 3, which must reach the child so the check is not vacuous.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";

const sessionStorageUrl = pathToFileURL(path.join(import.meta.dir, "../src/session/session-storage.ts")).href;

test.skipIf(process.platform !== "linux")("bash tool children never inherit session or log descriptors", async () => {
	await using root = TempDir.createSync("@omp-session-fd-");
	const transcript = root.join("session.jsonl");
	const logsDir = root.join("logs");
	const control = root.join("control.jsonl");

	const script = `import { Shell } from "@oh-my-pi/pi-natives";
import { RotatingFileSink } from "@oh-my-pi/pi-utils/logger/rotating-file";
import * as fsp from "node:fs/promises";
import { FileSessionStorage } from ${JSON.stringify(sessionStorageUrl)};

const writer = new FileSessionStorage().openWriter(${JSON.stringify(transcript)});
await writer.append('{"type":"session_start"}\\n');
await fsp.mkdir(${JSON.stringify(logsDir)}, { recursive: true });
const logSink = new RotatingFileSink({
	directory: ${JSON.stringify(logsDir)},
	filenamePrefix: "omp",
	filenameSuffix: String(process.pid),
	maxBytes: 1 << 20,
	maxFiles: 2,
});
logSink.write("entry");

let output = "";
try {
	await new Shell().run({ command: "/bin/sh -c 'ls -l /proc/$$/fd'", cwd: ${JSON.stringify(root.path())} }, (_err, chunk) => {
		output += chunk;
	});
} finally {
	logSink.close();
	await writer.close();
}
process.stdout.write(output);
`;

	const controlFd = fs.openSync(control, "a");
	let stdout: string;
	let stderr: string;
	let exitCode: number;
	try {
		const proc = Bun.spawn({
			cmd: [process.execPath, "--eval", script],
			cwd: path.join(import.meta.dir, ".."),
			stdio: ["ignore", "pipe", "pipe", controlFd],
			timeout: 30_000,
		});
		[stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
	} finally {
		fs.closeSync(controlFd);
	}

	expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
	const inherited = stdout
		.split("\n")
		.filter(line => line.includes(root.path()))
		.join("\n");
	expect(inherited, `control: an inheritable descriptor must reach the child\n${stdout}`).toContain(control);
	expect(inherited).not.toContain(transcript);
	expect(inherited).not.toMatch(/omp\.[\d-]+\.\d+\.log/);
});

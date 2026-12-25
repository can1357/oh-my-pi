import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Shell, type ShellRunOptions } from "../native/index.js";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

async function capture(shell: Shell, options: ShellRunOptions, onStdout?: () => void) {
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	const result = await shell.runStreams(
		options,
		(error, chunk) => {
			if (error) throw error;
			stdout.push(chunk);
			onStdout?.();
		},
		(error, chunk) => {
			if (error) throw error;
			stderr.push(chunk);
		},
	);
	return { result, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

describe("Shell.runStreams", () => {
	it("keeps each descriptor in order and returns the command's failure", async () => {
		const { result, stdout, stderr } = await capture(new Shell(), {
			command: "printf A; printf B >&2; printf C; printf D >&2; { printf E >&2; } 2>&1; false",
		});
		expect(result.exitCode).toBe(1);
		expect(stdout.toString()).toBe("ACE");
		expect(stderr.toString()).toBe("BD");
	});

	it("delivers raw bytes before a multibyte character is complete", async () => {
		const cwd = tempDir();
		const bytes = Buffer.from([0xe2, 0x82, 0xac, 0, 0xff]);
		await Bun.write(path.join(cwd, "prefix"), bytes.subarray(0, 1));
		await Bun.write(path.join(cwd, "suffix"), bytes.subarray(1));
		// The producer cannot finish the character until JS has received its first byte.
		const received = Promise.withResolvers<void>();
		const { stdout, stderr, result } = await capture(
			new Shell(),
			{
				cwd,
				command: "cat prefix; await_prefix; cat suffix",
				timeoutMs: 5000,
				commands: {
					names: ["await_prefix"],
					handler: async () => {
						await received.promise;
						return { stdout: "", stderr: "", exitCode: 0 };
					},
				},
			},
			received.resolve,
		);
		expect(result.exitCode).toBe(0);
		expect(stdout).toEqual(bytes);
		expect(stderr.byteLength).toBe(0);
	});

	it("drains a long unterminated line even when the consumer stalls", async () => {
		const cwd = tempDir();
		const data = Buffer.alloc(8 * 1024 * 1024, 0x61);
		await Bun.write(path.join(cwd, "line"), data);
		let first = true;
		const { stdout, stderr, result } = await capture(
			new Shell(),
			{ command: "cat line; printf done >&2", cwd },
			() => {
				if (first) {
					first = false;
					Bun.sleepSync(50);
				}
			},
		);
		expect(result.exitCode).toBe(0);
		expect(stdout.equals(data)).toBeTrue();
		expect(stderr.toString()).toBe("done");
	});

	it("reports a failed consumer without breaking the writer or losing stderr", async () => {
		const cwd = tempDir();
		await Bun.write(path.join(cwd, "payload"), Buffer.alloc(8 * 1024 * 1024, 0x61));
		let diagnostic = "";
		const result = await new Shell().runStreams(
			{ command: "cat payload && printf finished >&2 && exit 7", cwd, timeoutMs: 5000 },
			() => {
				throw new Error("consumer stopped");
			},
			(error, bytes) => {
				if (error) throw error;
				diagnostic += bytes.toString();
			},
		);
		expect(result).toMatchObject({ outputIncomplete: true, exitCode: 7 });
		expect(diagnostic).toBe("finished");
	});

	it("shares state with merged runs and carries fork changes back on adoption", async () => {
		const shell = new Shell();
		await shell.run({ command: "export base=before" });
		const fork = shell.fork();
		const { stdout, stderr } = await capture(fork, { command: 'printf "%s" "$base" >&2; base=after' });
		expect(stdout.byteLength).toBe(0);
		expect(stderr.toString()).toBe("before");
		expect(shell.adopt(fork)).toBeTrue();
		let merged = "";
		await shell.run({ command: 'printf "%s" "$base"; printf err >&2' }, (error, chunk) => {
			if (error) throw error;
			merged += chunk;
		});
		expect(merged).toBe("aftererr");
	});

	it("distinguishes a silent timeout from a live abort and serves the next run", async () => {
		const shell = new Shell();
		const silent = await capture(shell, { command: "sleep 30", timeoutMs: 100 });
		expect(silent.result.timedOut).toBeTrue();
		expect(silent.stdout.byteLength + silent.stderr.byteLength).toBe(0);

		const controller = new AbortController();
		const aborted = await capture(
			shell,
			{ command: "printf ready; sleep 30", signal: controller.signal, timeoutMs: 5000 },
			() => controller.abort(),
		);
		expect(aborted.result).toMatchObject({ cancelled: true, timedOut: false });
		expect(aborted.stdout.toString()).toBe("ready");
		const next = await capture(shell, { command: "printf next >&2" });
		expect(next.stdout.byteLength).toBe(0);
		expect(next.stderr.toString()).toBe("next");
	}, 15000);

	it("returns while a background job still holds the output pipes", async () => {
		const shell = new Shell();
		const { stdout, result } = await capture(shell, { command: "sleep 30 & printf ready", timeoutMs: 5000 });
		const stop = await shell.run({ command: "kill %1", timeoutMs: 5000 });
		expect(result.exitCode).toBe(0);
		expect(stdout.toString()).toBe("ready");
		expect(result.outputIncomplete).toBeTrue();
		expect(stop.exitCode).toBe(0);
	}, 15000);
});

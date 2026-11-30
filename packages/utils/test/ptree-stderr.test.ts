import { describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import { exec, NonZeroExitError, spawn } from "@oh-my-pi/pi-utils/ptree";

const STDERR_LIMIT = NonZeroExitError.MAX_TRACE;
const LARGE_STDERR_SIZE = 4 * 1024 * 1024;
const STDERR_HEAD = "stderr-head\n";
const STDERR_TAIL = "\nstderr-tail";

/** A child writing `stdout`, then `size` bytes of stderr framed by HEAD/TAIL, then exiting with `exitCode`. */
function stderrFixture(size: number, exitCode = 0, stdout = ""): string[] {
	const fill = `"x".repeat(${size - STDERR_HEAD.length - STDERR_TAIL.length})`;
	const script = [
		// Writing "" to a piped stdout throws EINVAL on Windows Bun; skip the write.
		stdout ? `await Bun.stdout.write(${JSON.stringify(stdout)});` : "",
		`await Bun.stderr.write(${JSON.stringify(STDERR_HEAD)} + ${fill} + ${JSON.stringify(STDERR_TAIL)});`,
		`process.exitCode = ${exitCode};`,
	];
	return [process.execPath, "-e", script.join("\n")];
}

/** `stderr` is the bounded tail: only the last MAX_TRACE characters, head dropped. */
function expectBoundedTail(stderr: string): void {
	expect(stderr.length).toBe(STDERR_LIMIT);
	expect(stderr).not.toContain(STDERR_HEAD);
	expect(stderr).toEndWith(STDERR_TAIL);
}

function expectComplete(stderr: string, size: number): void {
	expect(stderr.length).toBe(size);
	expect(stderr).toStartWith(STDERR_HEAD);
	expect(stderr).toEndWith(STDERR_TAIL);
}

describe("ptree stderr capture", () => {
	it("requires full stderr capture to be selected before spawning", async () => {
		using child = spawn(stderrFixture(LARGE_STDERR_SIZE));
		await child.exited;
		await expect(child.wait({ stderr: "full" })).rejects.toThrow(
			"Full stderr capture must be requested when spawning the process",
		);
		const result = await child.wait();
		expectBoundedTail(result.stderr);
		expect(child.peekStderr()).toBe(result.stderr);
	});

	it("preserves complete stderr for explicit exec capture", async () => {
		const result = await exec(stderrFixture(LARGE_STDERR_SIZE, 0, "stdout-ok"), { stderr: "full" });
		expect(result.stdout).toBe("stdout-ok");
		expectComplete(result.stderr, LARGE_STDERR_SIZE);
	});

	it("preserves the live stream and retained stderr for explicit spawn capture", async () => {
		const size = STDERR_LIMIT * 4;
		using child = spawn(stderrFixture(size, 0, "spawn-ok"), { stderr: "full" });
		const [result, streamed] = await Promise.all([
			child.wait({ stderr: "full" }),
			new Response(child.stderr!).text(),
		]);
		expect(result.stdout).toBe("spawn-ok");
		expectComplete(result.stderr, size);
		expect(streamed).toBe(result.stderr);
	});

	it("keeps peek and nonzero errors on the bounded stderr tail", async () => {
		using child = spawn(stderrFixture(STDERR_LIMIT * 4, 7));
		const error = await child.exitedCleanly.then(
			() => undefined,
			(caught: unknown) => caught,
		);
		if (!(error instanceof NonZeroExitError)) throw new Error("Expected NonZeroExitError");
		expectBoundedTail(error.stderr);
		expect(error.message).toContain(STDERR_TAIL);
		expect(child.peekStderr()).toBe(error.stderr);
	});

	it("does not retain drained stderr chunks while the process handle is alive", async () => {
		Bun.gc(true);
		const before = heapStats().heapSize;
		using child = spawn(stderrFixture(32 * 1024 * 1024));
		const result = await child.wait();
		Bun.gc(true);
		expect(result.stderr).toEndWith(STDERR_TAIL);
		expect(heapStats().heapSize - before).toBeLessThan(8 * 1024 * 1024);
	});
});

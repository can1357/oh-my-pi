import { describe, expect, it } from "bun:test";
import { pythonPath, type RunnerFrame, spawnRunner, stdoutOf } from "../../helpers/codingagen-18";

/** Quote for the shell `!cmd` runs through: cmd.exe on Windows (shell=True), a POSIX shell elsewhere. */
function shellQuote(value: string): string {
	if (process.platform === "win32") return `"${value.replaceAll('"', '""')}"`;
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Runs each cell on one runner in turn; the runner must then exit cleanly. */
async function runCells(...codes: string[]): Promise<RunnerFrame[][]> {
	await using runner = spawnRunner();
	const results: RunnerFrame[][] = [];
	for (const [index, code] of codes.entries()) results.push(await runner.cell(`r${index + 1}`, code));
	const exitCode = await runner.exit();
	if (exitCode !== 0) throw new Error(`Python runner exited ${exitCode}: ${await runner.stderr}`);
	return results;
}

/** Runs `!python -c <child>` and then `report`, returning the cell's stdout chunks. */
async function shellCell(child: string[], report: string): Promise<string[]> {
	const [frames] = await runCells(
		`result = !${shellQuote(pythonPath)} -c ${shellQuote(child.join(";"))}\nprint(${report})`,
	);
	return frames.filter(frame => frame.type === "stdout").map(frame => frame.data ?? "");
}

const streamingChild = (sep: string) => [
	"import sys,time",
	`sys.stdout.write('first${sep}')`,
	"sys.stdout.flush()",
	"time.sleep(0.2)",
	`sys.stdout.write('second${sep}')`,
	"sys.stdout.flush()",
];
const listing = "'return=' + str(result.returncode) + ' lines=' + repr(list(result))";

describe("Python runner shell output streaming", () => {
	it("streams !cmd output chunks before the child process exits", async () => {
		const stdout = await shellCell(streamingChild("\\n"), listing);
		expect(stdout[0]).toBe("first\n");
		expect(stdout.join("")).toContain("second\n");
		expect(stdout.join("")).toContain("return=0 lines=['first', 'second']");
	});

	it.each([
		["line count", "sys.stdout.write(('x' + chr(10)) * 3100)", "len(result)", "captured=3000", "captured=3100"],
		[
			"bytes when newline-free",
			"sys.stdout.write('z' * (1024 * 1024 + 17))",
			"len(result.n)",
			"captured=1048576",
			"captured=1048593",
		],
	])(
		"caps !cmd output and captured result by %s with a truncation notice",
		async (_name, write, size, kept, dropped) => {
			const stdout = (
				await shellCell(
					["import sys", write, "sys.stdout.flush()"],
					`'captured=' + str(${size}) + ' return=' + str(result.returncode)`,
				)
			).join("");
			expect(stdout).toContain("[shell output truncated:");
			expect(stdout).toContain(`${kept} return=0`);
			expect(stdout).not.toContain(dropped);
		},
	);

	it("isolates !cmd children from the runner's stdin control channel", async () => {
		// The runner's stdin carries the host's NDJSON frames; with stdin=DEVNULL a stdin-reading child sees EOF.
		const stdout = (
			await shellCell(["import sys", "data = sys.stdin.read()", "print('read=' + repr(data))"], listing)
		).join("");
		expect(stdout).toContain("read=''");
		expect(stdout).toContain("return=0");
	});

	it("gives processes started by plain user code EOF on stdin instead of the control channel", async () => {
		// An inherited fd 0 must not be the host's control pipe: a stdin-reading child (e.g. `omp -p`) would
		// block until the timeout below, or steal frames meant for the runner.
		const child = "import sys; print('read=' + repr(sys.stdin.read()))";
		const [first, second] = await runCells(
			[
				"import subprocess, sys",
				`proc = subprocess.run([sys.executable, "-c", ${JSON.stringify(child)}], capture_output=True, text=True, timeout=10)`,
				"print(proc.stdout, end='')",
			].join("\n"),
			"print('second request served')",
		);
		expect(stdoutOf(first)).toBe("read=''\n");
		expect(first.at(-1)?.status).toBe("ok");
		expect(stdoutOf(second)).toBe("second request served\n");
		expect(second.at(-1)?.status).toBe("ok");
	}, 30_000);

	it("streams newline-free %%bash output without waiting for EOF", async () => {
		const [frames] = await runCells(
			`%%bash\n${shellQuote(pythonPath)} -c ${shellQuote(streamingChild("").join(";"))}`,
		);
		expect(frames.find(frame => frame.type === "stdout")?.data).toBe("first");
		// The cell has no value of its own: nothing follows the command's output.
		expect(stdoutOf(frames)).toBe("firstsecond");
	});

	it("reports a failing %%bash cell's exit status", async () => {
		const [frames] = await runCells("%%bash\nexit 3");
		expect(stdoutOf(frames)).toBe("");
		expect(frames.filter(frame => frame.type === "stderr").map(frame => frame.data)).toEqual([
			"%%bash: exit status 3\n",
		]);
	});
});

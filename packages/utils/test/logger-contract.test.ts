import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const fixtureDir = path.join(import.meta.dir, "fixtures");
const probePath = path.join(fixtureDir, "logger-contract-probe.ts");
const fatalProbePath = path.join(fixtureDir, "logger-fatal-flush-probe.ts");
const preloadPath = path.join(fixtureDir, "logger-fixed-date-preload.ts");
const fixedNow = "2026-01-02T03:04:05.006Z";
const fixedTimestamp = "2026-01-01T22:04:05.006-05:00";
const roots: string[] = [];

interface ScenarioResult {
	readonly pid: number;
	/** The exact bytes the logger writes for one record of this child. */
	readonly line: (
		level: "error" | "warn" | "info" | "debug",
		message: string,
		context?: Record<string, unknown>,
	) => string;
	readonly root: string;
	readonly primaryDir: string;
	readonly secondaryDir: string;
	readonly resultPath: string;
	readonly stdout: string;
	readonly stderr: string;
}

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function runScenario(
	scenario: string,
	options: { logLevel?: string; probe?: string; exitCode?: number; testRuntime?: boolean; stdout?: boolean } = {},
): Promise<ScenarioResult> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-logger-contract-"));
	roots.push(root);
	const primaryDir = path.join(root, "primary");
	const secondaryDir = path.join(root, "secondary");
	const resultPath = path.join(root, "result.json");
	const stdoutPath = path.join(root, "stdout.log");
	const tmpDir = path.join(root, "tmp");
	await Promise.all([fs.mkdir(primaryDir), fs.mkdir(secondaryDir), fs.mkdir(tmpDir)]);
	const proc = Bun.spawn(
		[
			process.execPath,
			"--preload",
			preloadPath,
			options.probe ?? probePath,
			scenario,
			primaryDir,
			secondaryDir,
			resultPath,
		],
		{
			cwd: path.resolve(import.meta.dir, "../../.."),
			env: {
				...process.env,
				HOME: primaryDir,
				// os.homedir() on Windows reads USERPROFILE, not HOME: without
				// this the default-file scenario logs into the real profile.
				USERPROFILE: primaryDir,
				PI_CONFIG_DIR: ".omp",
				OMP_PROFILE: "",
				PI_PROFILE: "",
				XDG_DATA_HOME: "",
				XDG_STATE_HOME: "",
				XDG_CACHE_HOME: "",
				// Empty XDG_CACHE_HOME makes Bun's transpiler cache path relative,
				// spewing bun/@t@/*.pile into the repo root (the child's cwd) — disable it.
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
				// os.tmpdir() reads TMPDIR on POSIX and TMP/TEMP on Windows.
				TMPDIR: tmpDir,
				TMP: tmpDir,
				TEMP: tmpDir,
				PI_TEST_RUNTIME: options.testRuntime ? "1" : "",
				OMP_LOGGER_TEST_NOW: fixedNow,
				OMP_LOG_LEVEL: options.logLevel ?? "",
				TZ: "Etc/GMT+5",
			},
			stdout: Bun.file(stdoutPath),
			stderr: "pipe",
		},
	);
	const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	expect(exitCode, stderr).toBe(options.exitCode ?? 0);
	const stdout = await fs.readFile(stdoutPath, "utf8");
	// Unless a scenario logs to the console on purpose, the logger never touches stdout or stderr.
	if (!options.stdout) expect(stdout).toBe("");
	if (options.exitCode === undefined) expect(stderr).toBe("");
	const line = (level: string, message: string, context: Record<string, unknown> = {}) =>
		expectedLine(proc.pid, level, message, context);
	return { pid: proc.pid, line, root, primaryDir, secondaryDir, resultPath, stdout, stderr };
}

async function logFileNames(directory: string): Promise<string[]> {
	return (await fs.readdir(directory))
		.filter(name => /^omp\.\d{4}-\d{2}-\d{2}\.\d+\.log(?:\.\d+)?$/.test(name))
		.sort();
}

async function readSingleLog(directory: string): Promise<{ name: string; text: string }> {
	const names = await logFileNames(directory);
	expect(names).toHaveLength(1);
	return { name: names[0]!, text: await fs.readFile(path.join(directory, names[0]!), "utf8") };
}

/** The JSON the probe wrote to its result file. */
async function readResult(result: ScenarioResult): Promise<Record<string, unknown>> {
	return JSON.parse(await fs.readFile(result.resultPath, "utf8"));
}

interface LogEntry {
	readonly level: string;
	readonly message: string;
}

function parseLogLines(text: string): LogEntry[] {
	return text
		.split(os.EOL)
		.filter(line => line.length > 0)
		.map(line => JSON.parse(line) as LogEntry);
}

async function readLogEntries(directory: string): Promise<LogEntry[]> {
	return parseLogLines((await readSingleLog(directory)).text);
}

function expectedLine(
	pid: number,
	level: string,
	message: string,
	context: Record<string, unknown> = {},
	timestamp = fixedTimestamp,
): string {
	return `${JSON.stringify({ timestamp, level, pid, message, ...context })}${os.EOL}`;
}

describe("central logger byte contract", () => {
	test("pins levels, metadata normalization, key order, timestamp, errors, pid, and EOL", async () => {
		const result = await runScenario("matrix");
		const log = await readSingleLog(result.primaryDir);
		expect(log.name).toBe(`omp.2026-01-01.${result.pid}.log`);
		const expected = [
			result.line("error", "level-error", { ordinal: 1 }),
			result.line("warn", "level-warn", { ordinal: 2 }),
			result.line("info", "level-info", { ordinal: 3 }),
			result.line("debug", "level-debug", { ordinal: 4 }),
			result.line("info", "context-matrix", {
				stringValue: "text",
				numberValue: 7,
				booleanValue: false,
				nullValue: null,
				nested: { alpha: "a", values: [1, null, null, null] },
				infinity: null,
				nan: null,
			}),
			result.line("warn", "reserved-primary metadata-message", { before: "first", after: "last" }),
			result.line("debug", "reserved-falsy", { after: true }),
			result.line("error", "error-matrix", {
				error: {
					name: "CustomError",
					message: "upstream",
					stack: "OUTER_STACK",
					code: "E_FIXTURE",
					detail: { retry: false },
					cause: { name: "Error", message: "downstream", stack: "CAUSE_STACK" },
				},
			}),
			result.line("error", "tojson-error", {
				wrapped: { err: { name: "Error", message: "wrapped", stack: "WRAPPED_STACK" } },
			}),
		].join("");
		expect(log.text).toBe(expected);
		expect(log.text.endsWith(os.EOL)).toBe(true);
		expect((await fs.readdir(result.primaryDir)).filter(name => name.endsWith("-audit.json"))).toEqual([]);
	});

	test("treats Winston format tokens as a splat branch and omits context", async () => {
		const result = await runScenario("format-tokens");
		const expected = [
			...["s", "c", "d", "j", "i", "f", "o", "O", "%"].map(token => result.line("info", `token-%${token}`)),
			result.line("info", "non-token-%q", { value: 7 }),
			result.line("info", "circular-%s"),
			result.line("info", "bigint-%d"),
		].join("");
		expect((await readSingleLog(result.primaryDir)).text).toBe(expected);
	});

	test("stamps each record with its own async context, read live, which call fields override", async () => {
		const result = await runScenario("context");
		const expected = [
			result.line("info", "parent-start", { sessionId: "parent" }),
			result.line("info", "outside"),
			result.line("info", "parent-after-timer", { sessionId: "parent-rekeyed" }),
			result.line("info", "explicit-wins", { sessionId: "explicit" }),
			result.line("info", "shared-service"),
			result.line("info", "child-nested", { sessionId: "grandchild", ordinal: 1 }),
			result.line("info", "reserved-kept", { sessionId: "reserved" }),
			result.line("info", "to-sink", { sessionId: "sink", turn: 2 }),
			result.line("info", "to-sink-outside"),
		].join("");
		expect((await readSingleLog(result.primaryDir)).text).toBe(expected);
		// The throwing getter drops that record from the file; its sink still gets the call's own fields.
		expect((await readResult(result)).sinkContexts).toEqual([{ sessionId: "sink", turn: 2 }, null, { kept: true }]);
	});

	test("drops native JSON failures locally but sends original contexts to sinks", async () => {
		const result = await runScenario("serialization-failures");
		// Nothing serialized, so the lazily created file never appears.
		expect(await logFileNames(result.primaryDir)).toEqual([]);
		expect((await readResult(result)).events).toEqual([
			{ level: "info", message: "circular-drop", sameContext: true, timestamp: fixedNow },
			{ level: "error", message: "bigint-drop", sameContext: true, timestamp: fixedNow },
		]);
	});
});

describe("central logger file level and batching", () => {
	test("persists debug records by default", async () => {
		const result = await runScenario("debug-only");
		expect((await readSingleLog(result.primaryDir)).text).toBe(
			result.line("debug", "debug-only-first", { ordinal: 1 }) +
				result.line("debug", "debug-only-second", { ordinal: 2 }),
		);
	});

	test("OMP_LOG_LEVEL=warn gates info and debug while warn and error stay on disk", async () => {
		const result = await runScenario("matrix", { logLevel: "WARN" });
		expect((await readLogEntries(result.primaryDir)).map(entry => entry.message)).toEqual([
			"level-error",
			"level-warn",
			"reserved-primary metadata-message",
			"error-matrix",
			"tojson-error",
		]);
	});

	// The fatal record lands after the buffered records that preceded it; a hard exitProcess writes them too.
	test.each([
		["uncaught", 1, ["info:before-crash-info", "debug:before-crash-debug", "error:Uncaught exception"]],
		["exit-process", 3, ["info:before-exit-info", "debug:before-exit-debug"]],
	])("%s flushes the buffered records on exit", async (scenario, exitCode, expected) => {
		const result = await runScenario(scenario, { probe: fatalProbePath, exitCode });
		expect((await readLogEntries(result.primaryDir)).map(entry => `${entry.level}:${entry.message}`)).toEqual(
			expected,
		);
	});
});

describe("central logger transport lifecycle", () => {
	test("defaults to file-only without touching stdout or stderr", async () => {
		const result = await runScenario("default-file");
		const defaultLogsDir = path.join(result.primaryDir, ".omp", "logs");
		const log = await readSingleLog(defaultLogsDir);
		expect(log.text).toBe(result.line("info", "mode-default", { mode: "default" }));
	});

	test("a test process writes its default-file records under the temp dir, never the real logs dir", async () => {
		const result = await runScenario("default-file", { testRuntime: true });
		// The child's HOME stays empty: no ~/.omp/logs was created.
		expect(await fs.readdir(result.primaryDir)).toEqual([]);
		// Named per user, so users of a shared /tmp never share it.
		const uid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().username;
		const testLogsDir = path.join(result.root, "tmp", `omp-test-logs-${uid}`);
		const log = await readSingleLog(testLogsDir);
		expect(log.text).toBe(result.line("info", "mode-default", { mode: "default" }));
		// Log readers (report bundles, the stderr guard) resolve the same file.
		expect(await readResult(result)).toMatchObject({ logPath: path.join(testLogsDir, log.name) });
	});

	test.each([
		["file-only", "file", true, false],
		["console-only", "console", false, true],
		["both", "both", true, true],
	])("emits %s mode exactly once", async (scenario, mode, toFile, toConsole) => {
		const result = await runScenario(scenario, { stdout: toConsole });
		const line = result.line("info", `mode-${mode}`, { mode });
		expect(result.stdout).toBe(toConsole ? line : "");
		if (toFile) expect((await readSingleLog(result.primaryDir)).text).toBe(line);
		else expect(await logFileNames(result.primaryDir)).toEqual([]);
	});

	test.each([
		{ logLevel: "info", messages: ["console-warn", "console-info"] },
		{ logLevel: "", messages: ["console-warn", "console-info", "console-debug"] },
	])("OMP_LOG_LEVEL=$logLevel gates the console transport", async ({ logLevel, messages }) => {
		const result = await runScenario("console-levels", { logLevel, stdout: true });
		expect(parseLogLines(result.stdout).map(entry => entry.message)).toEqual([...messages]);
	});

	test("keeps disabled mode silent, sends sinks, preserves void returns, and re-enables", async () => {
		const result = await runScenario("disabled-reenable");
		expect((await readSingleLog(result.primaryDir)).text).toBe(
			result.line("warn", "mode-reenabled", { mode: "file" }),
		);
		expect(await readResult(result)).toEqual({ disabledSinkSameContext: true, sinkCount: 2, returnsUndefined: true });
	});

	test("closes A before reconfiguring to B and never cross-writes", async () => {
		const result = await runScenario("reconfigure");
		expect((await readSingleLog(result.primaryDir)).text).toBe(
			result.line("info", "directory-a", { destination: "a" }),
		);
		expect((await readSingleLog(result.secondaryDir)).text).toBe(
			result.line("info", "directory-b", { destination: "b" }),
		);
	});

	test("invalidates closed transports when warm replacement construction fails", async () => {
		const result = await runScenario("reconfigure-failure");
		expect((await readSingleLog(result.primaryDir)).text).toBe(result.line("info", "before-failed-reconfigure"));
		expect(await logFileNames(result.secondaryDir)).toEqual([]);
		expect(await readResult(result)).toEqual({ reconfigureThrew: true, sinkCount: 1, sinkSameContext: true });
	});

	// Two sequential probe children writing 1000 records each measure ~4.4 s
	// on an unloaded runner — bun's 5 s default test timeout SIGTERMed the
	// probe (exit 143) whenever CI runners shared cores. The contract is
	// order + drain, not latency; give it an explicit budget.
	test("preserves burst order and drains on close and natural child exit", async () => {
		for (const scenario of ["burst-close", "burst-natural"] as const) {
			const result = await runScenario(scenario);
			const text = (await readSingleLog(result.primaryDir)).text;
			expect(text.endsWith(os.EOL)).toBe(true);
			const lines = text.split(os.EOL);
			expect(lines.pop()).toBe("");
			expect(lines).toHaveLength(1_000);
			for (const [index, line] of lines.entries()) {
				const entry = JSON.parse(line) as { message: string; index: number };
				expect(entry).toMatchObject({ message: scenario, index });
			}
		}
	}, 30_000);

	test("runs local console output before sinks and isolates throwing or disposed sinks", async () => {
		const result = await runScenario("sink-order", { stdout: true });
		const first = result.line("info", "sink-first", { identity: "same" });
		const second = result.line("info", "sink-disposed");
		expect(result.stdout).toBe(`${first}SINK:true\n${second}`);
	});
});

describe("DailyRotateFile option and retention contract", () => {
	test("uses local-day names and retains exactly five rotations without an audit file", async () => {
		const result = await runScenario("date-retention");
		const expectedNames = [2, 3, 4, 5, 6].map(day => `omp.2026-01-0${day}.${result.pid}.log`);
		expect(await logFileNames(result.primaryDir)).toEqual(expectedNames);
		for (const [offset, name] of expectedNames.entries()) {
			const day = offset + 2;
			const timestamp = `2026-01-0${day}T22:04:05.006-05:00`;
			expect(await fs.readFile(path.join(result.primaryDir, name), "utf8")).toBe(
				expectedLine(result.pid, "info", `date-${day}`, {}, timestamp),
			);
		}
		expect((await fs.readdir(result.primaryDir)).sort()).toEqual(expectedNames);
	});

	test("crosses 10 MiB before rolling the following record to suffix .1", async () => {
		const result = await runScenario("size-rotation");
		const baseName = `omp.2026-01-01.${result.pid}.log`;
		const rotatedName = `${baseName}.1`;
		expect(await logFileNames(result.primaryDir)).toEqual([baseName, rotatedName]);
		const basePath = path.join(result.primaryDir, baseName);
		const baseStat = await fs.stat(basePath);
		const recordSize = (message: string, payloadSize: number): number =>
			`{"timestamp":"${fixedTimestamp}","level":"info","pid":${result.pid},"message":"${message}","payload":"`
				.length +
			payloadSize +
			`"}${os.EOL}`.length;
		const expectedBytes =
			recordSize("size-nine-mib", 9 * 1024 * 1024) +
			recordSize("size-half-mib", 512 * 1024) +
			recordSize("size-crosses-ten-mib", 1024 * 1024);
		expect(baseStat.size).toBe(expectedBytes);
		expect(baseStat.size).toBeGreaterThan(10 * 1024 * 1024);
		expect(await fs.readFile(path.join(result.primaryDir, rotatedName), "utf8")).toBe(
			result.line("info", "rotation-trigger"),
		);
		expect((await fs.readdir(result.primaryDir)).sort()).toEqual([baseName, rotatedName]);
	});
});

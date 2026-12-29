import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";
import { PARENT_WATCHDOG_WORKER_ARG } from "../src/cli/worker-selectors";
import { TestDaemon, until } from "./fixtures/daemon-proc-harness";
import type { GenericWrite } from "./fixtures/delayed-process-name";

const HELPER_NAME = "omp daemon";
const HELPER_NAME_WAIT_MS = 15_000;
const MARKER_WAIT_MS = HELPER_NAME_WAIT_MS + 5_000;
const WATCHDOG_PROBE_TIMEOUT_MS = MARKER_WAIT_MS + 5_000;
const PRELOAD = "./test/fixtures/delay-generic-process-name.ts";

async function procfsSkipReason(): Promise<string | undefined> {
	if (process.platform !== "linux") return "requires Linux";
	for (const file of ["/proc/self/comm", "/proc/thread-self/comm"]) {
		try {
			await Bun.file(file).text();
		} catch {
			return `cannot read ${file}`;
		}
	}
}

function markerEnv(marker: string): Record<string, string> {
	return {
		PI_TEST_HELPER_NAME: HELPER_NAME,
		PI_TEST_HELPER_NAME_WAIT_MS: String(HELPER_NAME_WAIT_MS),
		PI_TEST_GENERIC_NAME_MARKER: marker,
	};
}

async function readMarker(marker: string): Promise<GenericWrite> {
	return until(
		async () => {
			try {
				return (await Bun.file(marker).json()) as GenericWrite;
			} catch (err) {
				if (!isEnoent(err)) throw err;
				return undefined;
			}
		},
		"the worker dispatcher to apply the generic name",
		MARKER_WAIT_MS,
	);
}

async function daemonNames(marker?: string): Promise<{ generic?: GenericWrite; atReady: string; later: string }> {
	const env = marker ? { BUN_OPTIONS: `--preload=${PRELOAD}`, ...markerEnv(marker) } : { BUN_OPTIONS: "" };
	const { daemon } = await TestDaemon.start({ env });
	try {
		const generic = marker ? await readMarker(marker) : undefined;
		const comm = Bun.file(`/proc/${daemon.pid}/comm`);
		const atReady = (await comm.text()).trimEnd();
		// The daemon is already serving. Check that its name also survives late startup work.
		await Bun.sleep(1_500);
		return { generic, atReady, later: (await comm.text()).trimEnd() };
	} finally {
		await daemon.dispose();
	}
}

interface WatchdogReport {
	generic: GenericWrite;
	comm: string;
	title: string;
}

async function watchdogNames(): Promise<WatchdogReport> {
	using tempDir = TempDir.createSync("omp-watchdog-name-");
	const marker = path.join(tempDir.path(), "generic-name-written");
	const cli = path.join(import.meta.dir, "..", "src", "cli.ts");
	const names = path.join(import.meta.dir, "..", "..", "utils", "src", "process-name.ts");
	const preload = path.join(import.meta.dir, "fixtures", "delay-generic-process-name.ts");
	const probe = [
		`import { setProcessName } from ${JSON.stringify(names)};`,
		`import * as fs from "node:fs";`,
		`setProcessName(${JSON.stringify(HELPER_NAME)});`,
		`const w = new Worker(${JSON.stringify(cli)}, { type: "module", argv: [${JSON.stringify(PARENT_WATCHDOG_WORKER_ARG)}], preload: [${JSON.stringify(preload)}] });`,
		`w.addEventListener("error", event => { process.stderr.write(String(event.message)); process.exit(3); });`,
		`try {`,
		`\tconst marker = process.env.PI_TEST_GENERIC_NAME_MARKER;`,
		`\tconst deadline = Date.now() + ${MARKER_WAIT_MS};`,
		`\twhile (!fs.existsSync(marker)) {`,
		`\t\tif (Date.now() >= deadline) throw new Error("the watchdog dispatcher wrote no generic name");`,
		`\t\tawait Bun.sleep(20);`,
		`\t}`,
		`\tconst generic = JSON.parse(fs.readFileSync(marker, "utf8"));`,
		`\tconst comm = fs.readFileSync("/proc/self/comm", "utf8").trimEnd();`,
		`\tprocess.stdout.write(JSON.stringify({ generic, comm, title: process.title }));`,
		`} finally {`,
		`\tw.terminate();`,
		`}`,
	].join("\n");
	const env = { ...process.env, BUN_OPTIONS: "", PI_CODING_AGENT_DIR: tempDir.path(), ...markerEnv(marker) };
	const child = Bun.spawn([process.execPath, "-e", probe], {
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: WATCHDOG_PROBE_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (child.signalCode === "SIGKILL")
		throw new Error(`The watchdog probe timed out after ${WATCHDOG_PROBE_TIMEOUT_MS} ms`);
	if (exitCode !== 0) throw new Error(stderr);
	return JSON.parse(stdout) as WatchdogReport;
}

const skipReason = await procfsSkipReason();
const suiteName = `a worker helper's process name${skipReason ? ` (${skipReason})` : ""}`;
const needsResolver = Bun.semver.order(Bun.version, "1.5.0") < 0;
const resolverSkip = needsResolver ? " (the package import hook requires Bun 1.5.0)" : "";
const itWithResolver = it.skipIf(needsResolver);

describe.skipIf(Boolean(skipReason))(suiteName, () => {
	itWithResolver(
		`keeps the daemon name when the dispatcher applies the generic name later${resolverSkip}`,
		async () => {
			using tempDir = TempDir.createSync("omp-daemon-name-");
			const { generic, atReady, later } = await daemonNames(path.join(tempDir.path(), "generic-name-written"));
			expect(generic).toMatchObject({ waited: "named", name: "omp" });
			expect({ atReady, later, writingThread: generic?.thread }).toEqual({
				atReady: HELPER_NAME,
				later: HELPER_NAME,
				writingThread: HELPER_NAME,
			});
		},
		60_000,
	);

	it("keeps the daemon name after ordinary startup from source", async () => {
		const { atReady, later } = await daemonNames();
		expect({ atReady, later }).toEqual({ atReady: HELPER_NAME, later: HELPER_NAME });
	}, 60_000);

	itWithResolver(
		`names the parent-watchdog thread and preserves the host's name${resolverSkip}`,
		async () => {
			const { generic, comm, title } = await watchdogNames();
			expect(generic).toMatchObject({ waited: "named", name: "omp", thread: "omp" });
			expect({ comm, title }).toEqual({ comm: HELPER_NAME, title: HELPER_NAME });
		},
		30_000,
	);
});

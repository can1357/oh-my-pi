// `omp ps daemon stop|restart` against a real daemon in a private runtime dir: stop shuts it down over the protocol
// and never starts one; restart replaces it with a daemon of this build.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type PsCommandArgs, runPsCommand } from "../../src/cli/ps-cli";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import type { DaemonClient } from "../../src/daemon/protocol";
import { daemonLockHeld, IsolatedDaemon, isAlive } from "../fixtures/daemon-harness";

interface DaemonActionResult {
	stopped: { pid: number; build: string } | null;
	started: { pid: number; build: string } | null;
}

let harness: IsolatedDaemon;
let holder: DaemonClient | undefined;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	vi.restoreAllMocks();
	holder?.close();
	holder = undefined;
	await harness.dispose();
}, 30_000);

async function psDaemon(verb: string): Promise<DaemonActionResult> {
	const printed: string[] = [];
	const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});
	const cmd: PsCommandArgs = {
		action: "daemon",
		name: verb,
		flags: { all: false, json: true, plain: false, follow: false, head: false },
	};
	try {
		await runPsCommand(cmd);
	} finally {
		log.mockRestore();
	}
	return JSON.parse(printed.join("\n")) as DaemonActionResult;
}

/** Start a daemon and leave it as the CLI finds it: no shared client, one plain connection keeping it from idling out. */
async function startDaemon(): Promise<number> {
	const pid = (await daemonClient()).welcome.daemon.pid;
	harness.track(pid);
	holder = await probeDaemon();
	await closeDaemonClient();
	return pid;
}

describe("omp ps daemon", () => {
	it("stop shuts the running daemon down, waits for it to exit, and never starts one", async () => {
		const pid = await startDaemon();

		const first = await psDaemon("stop");
		expect(first).toMatchObject({ stopped: { pid, build: daemonBuildId() }, started: null });
		expect(isAlive(pid)).toBe(false);
		expect(daemonLockHeld()).toBe(false);

		expect(await psDaemon("stop")).toEqual({ stopped: null, started: null });
		expect(await probeDaemon()).toBeUndefined();
		expect(daemonLockHeld()).toBe(false);
	}, 60_000);

	it("restart replaces the running daemon with one of this build", async () => {
		const pid = await startDaemon();

		const result = await psDaemon("restart");
		expect(result.stopped).toMatchObject({ pid, build: daemonBuildId() });
		expect(isAlive(pid)).toBe(false);
		expect(result.started?.build).toBe(daemonBuildId());
		expect(result.started?.pid).not.toBe(pid);
		harness.track(result.started?.pid ?? pid);

		const probe = await probeDaemon();
		try {
			expect(probe?.welcome.daemon.pid).toBe(result.started?.pid);
		} finally {
			probe?.close();
		}
	}, 60_000);

	it("rejects a verb other than stop or restart without touching the daemon", async () => {
		const pid = await startDaemon();
		vi.spyOn(console, "error").mockImplementation(() => {});
		const previousExitCode = process.exitCode;
		try {
			await runPsCommand({
				action: "daemon",
				name: "upgrade",
				flags: { all: false, json: true, plain: false, follow: false, head: false },
			});
			expect(process.exitCode).toBe(1);
		} finally {
			// Bun keeps a nonzero exit code assigned `undefined`; 0 is the unset value.
			process.exitCode = previousExitCode ?? 0;
		}
		expect(isAlive(pid)).toBe(true);
	}, 60_000);
});

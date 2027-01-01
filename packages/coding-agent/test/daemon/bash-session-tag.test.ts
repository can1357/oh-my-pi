/**
 * A bash call's omp commands start daemon units, and sometimes the daemon itself. Those processes belong
 * to the daemon: were they to carry the call's session tag, that session would report them as its own
 * leftovers and kill them at its end, under every other session using them.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as path from "node:path";
import { listProcessesWithEnvPrefix } from "@oh-my-pi/pi-natives";
import { daemonClient } from "../../src/daemon/client";
import { GLOBAL_SCOPE, type OpenRequest } from "../../src/daemon/protocol";
import { BASH_SESSION_ENV } from "../../src/exec/session-processes";
import { IsolatedDaemon, isAlive } from "../fixtures/daemon-harness";

const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
const callerTag = process.env[BASH_SESSION_ENV];
let daemon: IsolatedDaemon;
let session: string;

beforeEach(async () => {
	daemon = await IsolatedDaemon.create();
	session = crypto.randomUUID();
	process.env[BASH_SESSION_ENV] = `${session}@${process.pid}`;
});

afterEach(async () => {
	if (callerTag === undefined) delete process.env[BASH_SESSION_ENV];
	else process.env[BASH_SESSION_ENV] = callerTag;
	await daemon.dispose();
});

it.skipIf(process.platform === "win32")(
	"neither a daemon nor any kind of unit started from a bash call belongs to its session",
	async () => {
		const client = await daemonClient();
		daemon.track(client.welcome.daemon.pid);
		const env = { ...process.env } as Record<string, string>;
		// bun, not a system binary: macOS hides the environment of those from the scan.
		const proc = { application: process.execPath, args: ["-e", "await Bun.sleep(300_000)"], env, cwd: FIXTURES };
		const units: Omit<OpenRequest, "scope">[] = [
			{ kind: "proc", key: "pipe", proc: { ...proc, pty: false } },
			{ kind: "proc", key: "pty", proc: { ...proc, pty: true } },
			{
				kind: "proc",
				key: "detached",
				proc: { ...proc, pty: false },
				policy: { hold: "detached", survive: "detached" },
			},
			{
				kind: "speech",
				key: "tts",
				params: { command: [process.execPath, path.join(FIXTURES, "fake-frame-worker.ts")], cwd: FIXTURES, env },
			},
		];
		const pids = [client.welcome.daemon.pid];
		for (const unit of units) {
			const opened = await client.open({ scope: GLOBAL_SCOPE, ...unit });
			daemon.track(...opened.unit.pids);
			expect(opened.unit.pids, unit.key).not.toBeEmpty();
			pids.push(...opened.unit.pids);
		}
		expect(pids.filter(isAlive)).toEqual(pids);
		const tagged = new Set(listProcessesWithEnvPrefix(BASH_SESSION_ENV, `${session}@`).map(found => found.pid));
		expect(pids.filter(pid => tagged.has(pid))).toEqual([]);
	},
	30_000,
);

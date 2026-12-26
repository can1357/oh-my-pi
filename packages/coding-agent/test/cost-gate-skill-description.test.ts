import { afterAll, beforeAll, expect, it } from "bun:test";
import * as path from "node:path";
import { $ } from "bun";
import { IsolatedDaemon } from "./fixtures/daemon-harness";

const fixture = path.join(import.meta.dir, "fixtures/cost-gate-skill-description.ts");

// The fixture is not a test runner, so its skill compression takes the routing-hint lock on a daemon: one this file
// owns and shuts down.
let daemon: IsolatedDaemon | undefined;
beforeAll(async () => {
	daemon = await IsolatedDaemon.create();
});
// dispose() waits up to 10 s for the daemon to exit; without --timeout, Bun gives a hook only 5 s.
afterAll(async () => {
	await daemon?.dispose();
}, 15_000);

async function run(mode: "supplied" | "root" | "metered" | "queued"): Promise<{ calls: number; spent: number }> {
	// Without a daemon dir of its own, the child would reach the user's daemon.
	if (!daemon) throw new Error("The isolated daemon was not created");
	// The fixture must run outside the test runtime, which CI and the test preload mark via PI_TEST_RUNTIME for this
	// process and every child that copies its environment.
	const result = await $`${process.execPath} ${fixture} ${mode}`
		.env({ ...process.env, PI_TEST_RUNTIME: undefined, OMP_DAEMON_DIR: daemon.dir })
		.quiet()
		.nothrow();
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return JSON.parse(result.stdout.toString());
}

it.each([
	["supplied", 0, 1],
	["root", 0, 1],
	["metered", 1, 1.25],
	["queued", 1, 1],
] as const)(
	"applies the session-tree budget to startup skill compression: %s",
	async (mode, calls, spent) => {
		expect(await run(mode)).toEqual({ calls, spent });
	},
	15_000,
);

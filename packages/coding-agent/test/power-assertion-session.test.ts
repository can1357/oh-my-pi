import { expect, test } from "bun:test";
import * as path from "node:path";

const fixture = path.join(import.meta.dir, "fixtures/power-assertion-session.ts");

/** Runs a fixture scenario in a child process: AgentSession's real assertion path, which bun test itself disables. */
async function trace(scenario: "pause" | "user-wait"): Promise<unknown> {
	const child = Bun.spawn([process.execPath, fixture, scenario], {
		env: { ...process.env, BUN_ENV: "production", NODE_ENV: "production", PI_TEST_RUNTIME: "0" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout);
	} finally {
		child.kill();
		await child.exited;
	}
}

test("keeps sleep prevention released through a paused setting change, then holds the new mode for resumed work", async () => {
	expect(await trace("pause")).toEqual([
		["acquire", "idle"],
		["request-pause", "idle"],
		["release", "idle"],
		["parked", null],
		["changed-setting", null],
		["acquire", "display"],
		["tool", "display"],
		["release", "display"],
		["settled", null],
	]);
}, 15_000);

test("releases sleep prevention while a turn only waits for the user, but not while other work runs beside the dialog", async () => {
	expect(await trace("user-wait")).toEqual([
		["acquire", "idle"],
		// The dialog is all the turn does: the machine may sleep until the user answers.
		["release", "idle"],
		["dialog", null],
		["acquire", "idle"],
		["answered", "idle"],
		// A running call beside the dialog keeps the hold until it ends.
		["work", "idle"],
		["dialog", "idle"],
		["release", "idle"],
		["work-ended", null],
		["acquire", "idle"],
		["answered", "idle"],
		["release", "idle"],
		["settled", null],
	]);
}, 15_000);

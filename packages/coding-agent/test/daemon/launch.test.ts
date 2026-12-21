import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { processStartTime } from "../../src/daemon/children";
import { claimDaemonLaunch, liveHandover, noteLaunchedDaemon } from "../../src/daemon/launch";
import { daemonHandoverPath, daemonLaunchClaimPath } from "../../src/daemon/paths";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

let harness: IsolatedDaemon;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	await harness.dispose();
}, IsolatedDaemon.DISPOSE_TIMEOUT_MS);

describe("claimDaemonLaunch", () => {
	it("admits one of many concurrent launchers", async () => {
		const results = await Promise.all(Array.from({ length: 8 }, () => claimDaemonLaunch(60_000)));
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await claimDaemonLaunch(60_000)).toBe(false);
	});

	it("lets the next launcher take over a stale claim", async () => {
		expect(await claimDaemonLaunch(1_000)).toBe(true);
		const past = new Date(Date.now() - 5_000);
		await fs.utimes(daemonLaunchClaimPath(), past, past);
		expect(await claimDaemonLaunch(1_000)).toBe(true);
		expect(await claimDaemonLaunch(1_000)).toBe(false);
	});

	it("admits one of many launchers taking over the same stale claim, and keeps that claim in force", async () => {
		expect(await claimDaemonLaunch(60_000)).toBe(true);
		const past = new Date(Date.now() - 120_000);
		await fs.utimes(daemonLaunchClaimPath(), past, past);
		const results = await Promise.all(Array.from({ length: 8 }, () => claimDaemonLaunch(60_000)));
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await claimDaemonLaunch(60_000)).toBe(false);
	});

	it("holds a stale claim for every launcher until the daemon it names exits", async () => {
		const daemon = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
		harness.track(daemon.pid);
		expect(await claimDaemonLaunch(1_000)).toBe(true);
		await noteLaunchedDaemon(daemon.pid);
		const past = new Date(Date.now() - 3_600_000);
		await fs.utimes(daemonLaunchClaimPath(), past, past);
		const whileStarting = await Promise.all(Array.from({ length: 8 }, () => claimDaemonLaunch(1_000)));
		expect(whileStarting).not.toContain(true);

		daemon.stdin.end();
		await daemon.exited;
		const afterExit = await Promise.all(Array.from({ length: 8 }, () => claimDaemonLaunch(1_000)));
		expect(afterExit.filter(Boolean)).toHaveLength(1);
	});
});

describe("liveHandover", () => {
	async function writeHandover(pid: number, startedAt: number | undefined, at: number): Promise<void> {
		await Bun.write(daemonHandoverPath(), JSON.stringify({ pid, startedAt, at }));
	}

	it("reports a fresh record naming a live process", async () => {
		await writeHandover(process.pid, processStartTime(process.pid), Date.now());
		expect((await liveHandover())?.pid).toBe(process.pid);
	});

	it("ignores a missing, stale or dead record", async () => {
		expect(await liveHandover()).toBeUndefined();
		await writeHandover(process.pid, processStartTime(process.pid), Date.now() - 120_000);
		expect(await liveHandover()).toBeUndefined();
		const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
		const startedAt = processStartTime(child.pid);
		await child.exited;
		await writeHandover(child.pid, startedAt, Date.now());
		expect(await liveHandover()).toBeUndefined();
	});
});

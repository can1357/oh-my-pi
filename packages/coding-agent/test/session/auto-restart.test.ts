import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { binaryOutputPaths } from "../../scripts/build-binary";
import { ExecutableUpdateMonitor } from "../../src/session/auto-restart";

describe("binary output names", () => {
	it.each([
		[undefined, "win32", "omp.tmp.exe", "omp.exe"],
		["windows-x64", "linux", "omp-windows-x64.tmp.exe", "omp-windows-x64.exe"],
		["win32-arm64", "darwin", "omp-win32-arm64.tmp.exe", "omp-win32-arm64.exe"],
		["linux-x64", "win32", "omp-linux-x64.tmp", "omp-linux-x64"],
	] as const)("stages and publishes %s on %s with the target suffix", (target, host, stage, output) => {
		const paths = binaryOutputPaths(target, host);
		expect(path.basename(paths.stagePath)).toBe(stage);
		expect(path.basename(paths.outputPath)).toBe(output);
	});
});

describe("ExecutableUpdateMonitor", () => {
	it.skipIf(process.platform === "win32")("follows a repointed launcher after its old target is pruned", async () => {
		using dir = TempDir.createSync("omp-launcher-");
		const launcher = dir.join("omp");
		const old = dir.join("v1");
		const next = dir.join("v2");
		await Bun.write(old, "#!/bin/sh\nexit 0\n");
		await fs.chmod(old, 0o755);
		await fs.symlink(old, launcher);
		let wakeups = 0;
		const monitor = new ExecutableUpdateMonitor({
			command: [launcher],
			watchPath: old,
			isEnabled: () => true,
			canRestart: () => true,
			onUpdate: () => {
				wakeups++;
			},
		});
		await monitor.prime();
		await Bun.write(next, "#!/bin/sh\nexit 1\n");
		await fs.chmod(next, 0o644);
		await fs.symlink(next, dir.join("new"));
		await fs.rename(dir.join("new"), launcher);
		await fs.unlink(old);
		await monitor.poll();
		await monitor.poll();
		expect(wakeups).toBe(0);
		await fs.chmod(next, 0o755);
		await monitor.poll();
		await monitor.poll();
		expect(wakeups).toBe(1);
		expect(await monitor.revalidate()).toBe(true);
		await fs.unlink(next);
		expect(await monitor.revalidate()).toBe(false);
	});

	it("restarts only after an executable change stays stable", async () => {
		const snapshots = ["old", "new", "new"];
		let index = 0;
		let restarts = 0;
		const monitor = new ExecutableUpdateMonitor({
			command: [process.execPath],
			canRestart: () => true,
			isEnabled: () => true,
			snapshot: async () => snapshots[Math.min(index++, snapshots.length - 1)],
			onUpdate: () => {
				restarts++;
			},
		});

		await monitor.prime();
		await monitor.poll();
		expect(restarts).toBe(0);
		await monitor.poll();

		expect(restarts).toBe(1);
		expect(monitor.updatePending).toBe(true);
	});

	it("drops a transient fingerprint instead of restarting", async () => {
		const snapshots = ["old", "building", "old"];
		let index = 0;
		let restarts = 0;
		const monitor = new ExecutableUpdateMonitor({
			command: [process.execPath],
			canRestart: () => true,
			isEnabled: () => true,
			snapshot: async () => snapshots[Math.min(index++, snapshots.length - 1)],
			onUpdate: () => {
				restarts++;
			},
		});

		await monitor.prime();
		await monitor.poll();
		await monitor.poll();

		expect(restarts).toBe(0);
		expect(monitor.updatePending).toBe(false);
	});

	it("waits through a missing executable until its replacement lands", async () => {
		const snapshots = ["old", undefined, undefined, "new", "new"];
		let index = 0;
		let restarts = 0;
		const monitor = new ExecutableUpdateMonitor({
			command: [process.execPath],
			canRestart: () => true,
			isEnabled: () => true,
			snapshot: async () => snapshots[Math.min(index++, snapshots.length - 1)],
			onUpdate: () => {
				restarts++;
			},
		});

		await monitor.prime();
		await monitor.poll();
		await monitor.poll();
		expect(restarts).toBe(0);
		expect(monitor.updatePending).toBe(false);

		await monitor.poll();
		expect(restarts).toBe(0);
		await monitor.poll();
		expect(restarts).toBe(1);
		expect(monitor.updatePending).toBe(true);
	});

	it("waits for the setting to be enabled before establishing its baseline", async () => {
		let enabled = false;
		const snapshots = ["old", "new", "new"];
		let index = 0;
		let restarts = 0;
		const monitor = new ExecutableUpdateMonitor({
			command: [process.execPath],
			canRestart: () => true,
			isEnabled: () => enabled,
			snapshot: async () => snapshots[Math.min(index++, snapshots.length - 1)],
			onUpdate: () => {
				restarts++;
			},
		});

		await monitor.prime();
		enabled = true;
		await monitor.poll();
		await monitor.poll();
		await monitor.poll();

		expect(restarts).toBe(1);
	});
});

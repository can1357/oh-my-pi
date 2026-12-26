import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { VERSION } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { compareDaemonBuilds, parseDaemonBuild } from "../../src/daemon/protocol";

describe("daemon build identity", () => {
	it.each([
		// Semver before the stamp: a newer release wins over a freshly rebuilt older one.
		["1.10.0+1", "1.9.0+999999999", 1],
		["1.9.0+999999999", "1.10.0+1", -1],
		// A prerelease is older than its release whatever the stamps say.
		["2.0.0-beta.1+900", "2.0.0+100", -1],
		["3.1.0+2000", "3.1.0+1000", 1],
		["3.1.0+1000", "3.1.0+2000", -1],
		["3.1.0+1000", "3.1.0+1000", 0],
		// A malformed stamp reads as 0: it loses to a real one and never makes two strings look newer.
		["3.1.0+abc", "3.1.0+1", -1],
		["3.1.0", "3.1.0+garbage", 0],
	])("compares %s to %s as %d", (a, b, expected) => {
		expect(compareDaemonBuilds(a, b)).toBe(expected);
	});

	it.each(["3.1.0", "3.1.0+", "3.1.0+abc", "3.1.0+-5", "3.1.0+1.5", "3.1.0+99999999999999999999"])(
		"reads the stamp of %s as 0",
		build => {
			expect(parseDaemonBuild(build)).toEqual({ version: "3.1.0", stamp: 0 });
		},
	);

	it("gives every process of one install the same build id, so client and daemon never ping-pong upgrades", async () => {
		const own = daemonBuildId();
		expect(parseDaemonBuild(own).version).toBe(VERSION);
		expect(parseDaemonBuild(own).stamp).toBeGreaterThan(0);

		const buildModule = path.join(import.meta.dir, "..", "..", "src", "daemon", "build.ts");
		const script = `const { daemonBuildId } = await import(${JSON.stringify(buildModule)}); process.stdout.write(daemonBuildId());`;
		const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (exitCode !== 0) throw new Error(`build id probe failed (${exitCode}): ${stderr}`);
		expect(compareDaemonBuilds(stdout, own)).toBe(0);
	}, 30_000);
});

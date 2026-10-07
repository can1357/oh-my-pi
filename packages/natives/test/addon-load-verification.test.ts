/**
 * `scripts/bazel-natives.ts` installed whatever the backend produced without checking that the host loader
 * accepts it, so an unloadable addon (macOS 26 → 27: `mis-aligned LINKEDIT string pool`) surfaced far away as
 * a bare `Failed to load pi_natives native addon`. `verifyHostAddonLoads` fails the build instead.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	ADDON_LOAD_FAILURE_EXPLANATION,
	type HostInfo,
	hostProbeFilename,
	resolveTargetMembers,
	targetToolchainArgs,
	verifyHostAddonLoads,
} from "../../../scripts/bazel-natives";
import { resolveLocalHostAddon } from "../../../scripts/host-detect";
import { hasVersionStampSlot, stampNativeVersion } from "../../../scripts/stamp-native-version";
import { failureOf, useTempDirs } from "./helpers/tnatives1";

// The name comes from the build's own resolver.
const hostAddon = path.join(
	import.meta.dir,
	"../native",
	resolveLocalHostAddon({ platform: process.platform, arch: process.arch }).filename,
);
const tempDir = useTempDirs();
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

describe("verifyHostAddonLoads", () => {
	test("rejects an installed addon the host loader refuses, naming the file and the loader message", async () => {
		const addon = path.join(tempDir("omp-addon-load-"), `pi_natives.${process.platform}-${process.arch}.node`);
		await Bun.write(addon, "this is not a shared library\n");

		const failure = await failureOf(verifyHostAddonLoads(addon));

		expect(failure).toBeInstanceOf(Error);
		const message = messageOf(failure);
		expect(message).toContain(path.basename(addon));
		expect(message).toContain(`${process.platform}-${process.arch}`);
		// Besides the header and closing sentence, the message is the loader's own output.
		const loaderOutput = message.split("\n").slice(1).join("\n").replace(ADDON_LOAD_FAILURE_EXPLANATION, "");
		expect(loaderOutput.trim()).not.toBe("");
	});

	test.skipIf(!existsSync(hostAddon))("accepts the addon this checkout actually loads", async () => {
		expect(await failureOf(verifyHostAddonLoads(hostAddon))).toBeUndefined();
	});

	// Skipped while the checkout only has a prebuilt addon from before the stamp slot existed.
	test.skipIf(!existsSync(hostAddon) || !hasVersionStampSlot(readFileSync(hostAddon)))(
		"requires the loaded addon to report the version stamped into it",
		async () => {
			const addon = path.join(tempDir("omp-addon-load-"), path.basename(hostAddon));
			await fs.copyFile(hostAddon, addon);
			await stampNativeVersion(addon, "0.0.0-probe");

			expect(await failureOf(verifyHostAddonLoads(addon, undefined, "0.0.0-probe"))).toBeUndefined();
			expect(messageOf(await failureOf(verifyHostAddonLoads(addon, undefined, "9.9.9")))).toContain(
				'addon reports build version "0.0.0-probe", expected "9.9.9"',
			);
		},
	);

	// A FIFO with no writer blocks the loader's open() forever, like an addon whose init hangs.
	test.skipIf(process.platform === "win32")(
		"fails a load that never finishes instead of hanging the build",
		async () => {
			const addon = path.join(tempDir("omp-addon-load-"), "pi_natives.hang.node");
			expect(Bun.spawnSync(["mkfifo", addon]).exitCode).toBe(0);
			const failure = await failureOf(verifyHostAddonLoads(addon, 500));
			expect(failure).toBeInstanceOf(Error);
			expect(messageOf(failure)).toContain("did not finish within 0.5s");
		},
	);
});

describe("hostProbeFilename", () => {
	const host = (platform: string, arch: string, musl = false): HostInfo => ({ platform, arch, musl });
	const glibcArm64 = host("linux", "arm64");
	const glibcX64 = host("linux", "x64");
	const muslArm64 = host("linux", "arm64", true);
	const windowsArm64 = host("win32", "arm64");

	test.each([
		// The release matrix installs musl targets on a glibc runner under the host target's own filename;
		// dlopening a musl image on glibc fails and would fail a valid release.
		["a musl addon on a glibc host", ["linux-musl-arm64"], glibcArm64, null],
		["a musl x64 addon on a glibc host", ["linux-musl-x64"], glibcX64, null],
		["the musl addon on a musl host", ["linux-musl-arm64"], muslArm64, "pi_natives.linux-arm64.node"],
		["the gnu addon on a musl host", ["linux-arm64"], muslArm64, null],
		["win32-arm64 on a Windows ARM64 host", ["win32-arm64"], windowsArm64, "pi_natives.win32-arm64.node"],
		["win32-x64 on a Windows ARM64 host", ["win32-x64"], windowsArm64, null],
		["the host's own target", ["linux-arm64"], glibcArm64, "pi_natives.linux-arm64.node"],
		["the host target requested as `host`", ["host"], glibcArm64, "pi_natives.linux-arm64.node"],
		["the host's own x64 target", ["linux-x64"], glibcX64, "pi_natives.linux-x64.node"],
		["cross-compiled targets", ["win32-x64", "darwin-arm64"], glibcArm64, null],
	])("%s probes %p", (_label, targets, info, expected) => {
		expect(hostProbeFilename(targets, info)).toBe(expected);
	});

	test("resolves `host` to the addon the host's Bun can load", () => {
		// A musl Bun cannot load a gnu addon.
		expect(resolveTargetMembers(["host"], host("linux", "x64", true))).toEqual(["linux-musl-x64"]);
		expect(resolveTargetMembers(["host"], muslArm64)).toEqual(["linux-musl-arm64"]);
		expect(resolveTargetMembers(["host"], windowsArm64)).toEqual(["win32-arm64"]);
	});

	test("a Termux ARM64 host resolves and probes only the Android addon", () => {
		const termuxArm64 = host("android", "arm64");
		expect(resolveTargetMembers(["host"], termuxArm64)).toEqual(["android-arm64"]);
		expect(hostProbeFilename(["host"], termuxArm64)).toBe("pi_natives.android-arm64.node");
		expect(hostProbeFilename(["android-arm64"], termuxArm64)).toBe("pi_natives.android-arm64.node");
		// An Android artifact is foreign on Linux even when the CPU architecture matches.
		expect(hostProbeFilename(["android-arm64"], glibcArm64)).toBeNull();
	});
});

describe("targetToolchainArgs", () => {
	const linuxX64: HostInfo = { platform: "linux", arch: "x64", avx2: false, musl: false };
	const termuxArm64: HostInfo = { platform: "android", arch: "arm64", avx2: false, musl: false };
	const ndkToolchainArg = "--extra_toolchains=@androidndk//:all";

	test("adds the NDK toolchain argument only for Android targets", () => {
		expect(targetToolchainArgs(["android-arm64"], linuxX64)).toEqual([ndkToolchainArg]);
		expect(targetToolchainArgs(["host"], termuxArm64)).toEqual([ndkToolchainArg]);
		expect(targetToolchainArgs(["linux-x64-baseline"], linuxX64)).toEqual([]);
		expect(targetToolchainArgs(["all"], linuxX64)).toEqual([]);
	});
});

/**
 * A workspace tree that pulled a release newer than its last `bun run build:native` keeps loading the old
 * addon (tolerated by design), so newer symbols are absent. On that stale path only, missing exports become
 * stubs naming the addon; on a current addon an absent export stays `undefined`, a capability probe callers rely on.
 */
import { describe, expect, it } from "bun:test";
// Side-effect import: loads the real addon, so `nativeAddonStatus()` reflects this tree's build.
import "../native";
import {
	missingNativeClass,
	missingNativeExport,
	missingNativeExportMessage,
	type NativeAddonStatus,
	nativeAddonStatus,
} from "../native/loader-state.js";

const addonPath = "/w/packages/natives/native/pi_natives.linux-x64-modern.node";
const stale: NativeAddonStatus = { path: addonPath, version: "18.1.18", packageVersion: "18.2.6", stale: true };
const current: NativeAddonStatus = { ...stale, version: "18.2.6", stale: false };
const diagnostic = [addonPath, "18.1.18", "18.2.6", "bun run build:native"];

describe("native exports missing from a stale addon", () => {
	it("throws a stub naming the symbol, the addon, both releases, and the rebuild", () => {
		const stub = missingNativeExport("hashlineIsReadTruncationNotice", stale);
		expect(typeof stub).toBe("function");
		for (const expected of ["hashlineIsReadTruncationNotice", ...diagnostic])
			expect(() => stub?.()).toThrow(expected);
	});

	// A bare `undefined` class reaches `new RunTrace(cmd)` as `undefined is not a constructor`, naming nothing.
	it("throws from the constructor naming the class, the addon, both releases, and the rebuild", () => {
		const Stub = missingNativeClass("RunTrace", stale);
		expect(typeof Stub).toBe("function");
		for (const expected of ["RunTrace", ...diagnostic]) expect(() => new Stub!("echo hi")).toThrow(expected);
		expect(() => new Stub!("echo hi")).not.toThrow("is not a constructor");
	});

	// `FileLock.tryAcquire`, `IpcServer.listen` and `Process.fromPid` enter through a static, never a constructor.
	it("answers a static entrypoint with the same diagnostic as the constructor", () => {
		const Stub = missingNativeClass("FileLock", stale) as unknown as { tryAcquire: () => void };
		expect(() => Stub.tryAcquire()).toThrow("FileLock.tryAcquire");
		expect(() => Stub.tryAcquire()).toThrow("bun run build:native");
	});

	it("reports an unidentified addon without inventing a version", () => {
		const message = missingNativeExportMessage("search", { ...stale, version: null });
		expect(message).toContain("an addon without a release stamp");
		expect(message).toContain("bun run build:native");
	});

	it("keeps function and class absences a plain undefined on a current addon", () => {
		expect(missingNativeExport("macOSSpellCheckerAvailable", current)).toBeUndefined();
		expect(missingNativeExportMessage("macOSSpellCheckerAvailable", current)).toContain(addonPath);
		expect(missingNativeClass("MacOSFrontApp", current)).toBeUndefined();
	});

	it("reports the addon it actually loaded, with the stale flag its release implies", () => {
		const loaded = nativeAddonStatus();
		expect(loaded?.path).toEndWith(".node");
		expect(loaded?.stale).toBe(loaded?.version !== loaded?.packageVersion);
	});
});

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { validateLoadedBindings } from "../native/loader-state.js";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

const stamped = (version: string) => `PI_NATIVES_VERSION_STAMP:${version}`.padEnd(64, "\0");
const reporting = (version: string | null) => ({ __piNativesBuildVersion: () => version, grep: () => {} });
const ctxFor = (packageVersion: string) => ({ isWorkspaceLoad: false, packageVersion });

class LegacyDesktopSession {
	capture() {}
	execute() {}
	close() {}
}
const legacyCore = { countTokens() {}, executeShell() {}, visibleWidth() {} };
const legacy = { ...legacyCore, DesktopSession: LegacyDesktopSession };

/** Validates `bindings` against a candidate file holding `contents`, returning what it throws, if anything. */
async function validate(
	version: string,
	bindings: Record<string, unknown>,
	contents: string,
): Promise<string | undefined> {
	const candidate = path.join(tempDir("pi-natives-legacy-desktop-"), "pi_natives.node");
	await Bun.write(candidate, contents);
	try {
		validateLoadedBindings(ctxFor(version), bindings, candidate);
		return undefined;
	} catch (error) {
		return String(error);
	}
}

describe("legacy native addon loading", () => {
	it("accepts a compatible pre-sentinel addon from disk", async () => {
		expect(await validate("17.2.8", legacy, "legacy native addon")).toBeUndefined();
	});

	it.each([
		["a pre-sentinel addon without the compatible core ABI", { DesktopSession: LegacyDesktopSession }, "legacy"],
		["a pre-sentinel core without the legacy desktop ABI", legacyCore, "legacy"],
		["a stamped core-ABI addon as pre-sentinel", { __piNativesBuildVersion: () => null, ...legacy }, "unstamped"],
	])("rejects %s", async (_label, bindings, contents) => {
		expect(await validate("17.2.8", bindings, contents)).toContain("reinstall to re-sync");
	});

	it("keeps resident old addons restart-only", async () => {
		const bindings = { __piNativesV17_2_7: () => {}, ...legacy };
		expect(await validate("17.2.8", bindings, stamped("17.2.8"))).toContain("restart omp");
	});
});

describe("loaded addon release validation", () => {
	it("accepts bindings that report the expected version, and anything in workspace dev", () => {
		const unused =
			"/home/u/.bun/install/global/node_modules/@oh-my-pi/pi-natives-linux-x64/pi_natives.linux-x64.node";
		expect(() => validateLoadedBindings(ctxFor("16.3.11"), reporting("16.3.11"), unused)).not.toThrow();
		const workspace = { ...ctxFor("16.3.11"), isWorkspaceLoad: true };
		expect(() => validateLoadedBindings(workspace, { grep: () => {} }, unused)).not.toThrow();
	});

	it("reports a mid-session upgrade (restart) only when disk has the expected stamp", async () => {
		for (const resident of [reporting("16.3.10"), { __piNativesV16_3_10: () => {}, grep: () => {} }]) {
			const message = await validate("16.3.11", resident, stamped("16.3.11"));
			for (const part of ["16.3.10", "restart omp", "Disk is already consistent"]) expect(message).toContain(part);
			expect(message).not.toContain("reinstall to re-sync");
		}
	});

	it("reports disk-stale (reinstall) when the file carries a prior stamp", async () => {
		const message = await validate("16.3.11", reporting("16.3.10"), stamped("16.3.10"));
		expect(message).toContain("from a different release than this loader");
		expect(message).toContain("reinstall to re-sync");
		expect(message).not.toContain("restart omp");
	});

	it("does not treat a longer version with the expected prefix as the expected stamp", async () => {
		expect(await validate("16.3.11", reporting("16.3.110"), stamped("16.3.110"))).toContain("reinstall to re-sync");
	});

	it("rejects an unstamped build as disk-stale", async () => {
		const unstamped = `PI_NATIVES_VERSION_STAMP:${"\0".repeat(39)}`;
		expect(await validate("16.3.11", reporting(null), unstamped)).toContain("reports no release version");
	});
});

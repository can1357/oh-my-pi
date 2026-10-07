import { afterEach, describe, expect, it, vi } from "bun:test";
import { adaptDesktopSession } from "../native/desktop-adapter.js";
import { desktopEscapeStops, forgetDesktopEscapeStops } from "../native/desktop.js";
import * as loaderState from "../native/loader-state.js";

/** A native session class shape whose prototype has exactly `methods`. */
const abi = (...methods: string[]) => ({ prototype: Object.fromEntries(methods.map(name => [name, () => { }])) });

describe("desktop native ABI requirements", () => {
	// Importing the shared native module must stay safe for non-desktop tools, so rejection waits for use.
	it("leaves an absent desktop export unavailable", () => {
		expect(adaptDesktopSession(undefined)).toBeUndefined();
	});

	it("rejects a present class with an incomplete ABI when constructing a desktop session", () => {
		class NativeSession {
			click() {}
		}
		const DesktopSession = adaptDesktopSession(NativeSession);
		expect(() => new DesktopSession({ display: "active" })).toThrow(
			/^Unsupported: desktop native addon is outdated \(missing capture,/,
		);
	});
	});

	it.each([
		["null desktop export", null, /^Unsupported:/],
		["legacy execute ABI", abi("execute"), /^Unsupported:/],
		["pre-zoom ABI", abi("click", "cancel"), /^Unsupported:/],
		["uncancellable ABI", abi("click", "captureRegion"), /^Unsupported:/],
		["pre-display-hold ABI", abi(), /holdDisplayUntilReleased, releaseDisplayAwake/],
	])("defers rejection of a %s until desktop use", (_label, NativeSession, message) => {
		const DesktopSession = adaptDesktopSession(NativeSession);
		expect(() => new DesktopSession({ display: "active" })).toThrow(message);
	});

	it("rejects an addon built before the Escape stop count", () => {
		// Every method present, so only the getter decides; without it the worker reads each run as stopped.
		const prototype = (escapeStops: boolean) =>
			new Proxy({}, { get: () => () => { }, has: (_target, key) => escapeStops || key !== "escapeStops" });
		const Current = { prototype: prototype(true) };
		expect<unknown>(adaptDesktopSession(Current)).toBe(Current);
		const Stale = adaptDesktopSession({ prototype: prototype(false) });
		expect(() => new Stale({ display: "active" })).toThrow(/^Unsupported: .*\(missing escapeStops\)/);
	});
});

describe("lazy desktop exports", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("report a stale addon's missing Escape exports with the stale-addon stub", () => {
		const missingNativeExport = loaderState.missingNativeExport;
		const stale = {
			path: "/w/packages/natives/native/pi_natives.darwin-arm64.node",
			version: "18.8.7",
			packageVersion: "18.12.1",
			stale: true,
		};
		vi.spyOn(loaderState, "loadNative").mockReturnValue({});
		vi.spyOn(loaderState, "missingNativeExport").mockImplementation(name => missingNativeExport(name, stale));
		for (const [name, call] of [
			["desktopEscapeStops", () => desktopEscapeStops("k")],
			["forgetDesktopEscapeStops", () => forgetDesktopEscapeStops("k")],
		] as const) {
			expect(call).toThrow(`\`${name}\` is missing`);
			expect(call).toThrow("bun run build:native");
		}
	});
});

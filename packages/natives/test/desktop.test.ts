import { describe, expect, it } from "bun:test";
import { DesktopSession, visibleWidth } from "@oh-my-pi/pi-natives";
import { createDesktopSession } from "@oh-my-pi/pi-natives/desktop";

const PERMISSION_STATES = ["granted", "denied", "unknown", "unavailable", "prompt-or-granted"];
const BACKENDS = ["quartz", "x11", "wayland", "win32", "unavailable"];

/** Native rejections carry a `CODE: ` prefix; `operation` must reject with one of `codes`. */
async function expectRejectionCode(operation: () => Promise<unknown>, codes: readonly string[]): Promise<void> {
	await expect(operation()).rejects.toThrow(new RegExp(`^(${codes.join("|")}): `));
}

describe("DesktopSession", () => {
	it.skipIf(process.platform !== "android")("imports safely and rejects the unsupported factory on Android", () => {
		expect(DesktopSession).toBeUndefined();
		expect(visibleWidth("native", 3)).toBe(6);
		expect(() => createDesktopSession({ display: "all" })).toThrow(
			"Unsupported: desktop sessions are not supported on this platform.",
		);
	});

	it.skipIf(process.platform === "android")("constructs through the factory and reports the complete capability shape", async () => {
		const session = createDesktopSession({ display: "all" });
		try {
			expect(session).toBeInstanceOf(DesktopSession);
			const capabilities = session.capabilities;
			expect(BACKENDS).toContain(capabilities.backend);
			// napi omits `displayServer` when the backend reports none (headless CI).
			expect(["string", "undefined"]).toContain(typeof capabilities.displayServer);
			for (const flag of ["capture", "input", "ax", "backgroundWindowInput", "takeover"] as const) {
				expect(typeof capabilities[flag]).toBe("boolean");
			}
			for (const permission of ["capturePermission", "inputPermission", "axPermission"] as const) {
				expect(PERMISSION_STATES).toContain(capabilities[permission]);
			}
			// Wayland learns its monitor from the first capture; every other
			// backend counts its displays from the start.
			if (capabilities.backend === "wayland") {
				expect("displayCount" in capabilities).toBe(false);
			} else {
				expect(typeof capabilities.displayCount).toBe("number");
			}
		} finally {
			await session.close();
		}
	});

	it.skipIf(process.platform === "android")("rejects a nonexistent capture target with documented codes", async () => {
		const session = new DesktopSession({ display: "all" });
		try {
			await expectRejectionCode(
				() => session.capture("no-such-window-id-999999"),
				["WindowNotFound", "InvalidTarget", "CaptureFailed", "PermissionDenied"],
			);
		} finally {
			await session.close();
		}
	});

	it.skipIf(process.platform === "android")("rejects coordinate input before capture", async () => {
		const session = new DesktopSession({ display: "all" });
		try {
			await expectRejectionCode(
				() => session.click("desktop", 1, 1),
				["InvalidCoordinateFrame", "PermissionDenied"],
			);
		} finally {
			await session.close();
		}
	});

	it.skipIf(process.platform === "android")("closes idempotently", async () => {
		const session = new DesktopSession({ display: "all" });
		await session.close();
		await session.close();
	});
		const session = new DesktopSession({ display: "all" });
		await session.close();
		await session.close();
	});

	it.skipIf(process.platform === "android")("rejects calls after close with Closed", async () => {
		const session = new DesktopSession({ display: "all" });
		await session.close();

		await expectRejectionCode(() => session.capture("desktop"), ["Closed"]);
		await expectRejectionCode(() => session.listWindows(), ["Closed"]);
		await expectRejectionCode(() => session.click("desktop", 1, 1), ["Closed"]);
	});
});

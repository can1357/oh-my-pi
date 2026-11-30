import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	buildDesktopNotifyCommand,
	type DesktopNotifier,
	hasLinuxDesktopSession,
	resetDesktopNotifierCache,
	resolveDesktopNotifier,
	sendDesktopNotification,
	shouldDeliverDesktopNotification,
} from "../../src/driver/desktop-notify";
import * as utils from "@oh-my-pi/pi-utils";

const LINUX_ENV = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" };

describe("hasLinuxDesktopSession", () => {
	it("requires linux + a session bus address", () => {
		expect(hasLinuxDesktopSession("linux", LINUX_ENV)).toBe(true);
		expect(hasLinuxDesktopSession("linux", {})).toBe(false);
		expect(hasLinuxDesktopSession("darwin", LINUX_ENV)).toBe(false);
		expect(hasLinuxDesktopSession("win32", LINUX_ENV)).toBe(false);
	});

	it("accepts the systemd user bus socket when the address is not exported", () => {
		const env = { XDG_RUNTIME_DIR: "/run/user/1000" };
		const fileExists = (path: string) => path === "/run/user/1000/bus";

		expect(hasLinuxDesktopSession("linux", env, fileExists)).toBe(true);
		expect(hasLinuxDesktopSession("linux", env, () => false)).toBe(false);
	});
});

it("delivers only in a Linux desktop session without opt-out", () => {
	expect(shouldDeliverDesktopNotification(LINUX_ENV, "linux")).toBe(true);
	expect(shouldDeliverDesktopNotification({ ...LINUX_ENV, PI_NO_DESKTOP_NOTIFY: "1" }, "linux")).toBe(false);
	expect(shouldDeliverDesktopNotification(LINUX_ENV, "darwin")).toBe(false);
	expect(shouldDeliverDesktopNotification({}, "linux")).toBe(false);
});

beforeEach(resetDesktopNotifierCache);
afterEach(() => {
	vi.restoreAllMocks();
	resetDesktopNotifierCache();
});

describe("resolveDesktopNotifier", () => {
	it("prefers notify-send when libnotify is on PATH", () => {
		vi.spyOn(utils, "$which").mockImplementation(name =>
			name === "notify-send" ? "/usr/bin/notify-send" : "/usr/bin/gdbus",
		);
		expect(resolveDesktopNotifier()).toEqual({ kind: "notify-send", path: "/usr/bin/notify-send" });
	});

	it("falls back to gdbus when notify-send is missing", () => {
		vi.spyOn(utils, "$which").mockImplementation(name => (name === "gdbus" ? "/usr/bin/gdbus" : null));
		expect(resolveDesktopNotifier()).toEqual({ kind: "gdbus", path: "/usr/bin/gdbus" });
	});

	it("returns null when neither binary is installed", () => {
		vi.spyOn(utils, "$which").mockReturnValue(null);
		expect(resolveDesktopNotifier()).toBeNull();
	});

	it("caches the resolution so repeat calls do not re-probe PATH", () => {
		const spy = vi.spyOn(utils, "$which").mockReturnValue("/usr/bin/notify-send");
		resolveDesktopNotifier();
		resolveDesktopNotifier();
		resolveDesktopNotifier();
		// One call per probed binary on the first invocation, zero on cache hits.
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

describe("buildDesktopNotifyCommand", () => {
	const notifySend: DesktopNotifier = { kind: "notify-send", path: "/usr/bin/notify-send" };
	const gdbus: DesktopNotifier = { kind: "gdbus", path: "/usr/bin/gdbus" };

	it.each([
		["plain", "ping", "normal", "omp", "ping"],
		[
			"structured",
			{ title: "Session 12", body: "Complete", urgency: "critical" },
			"critical",
			"Session 12",
			"Complete",
		],
		["blank title", { title: "   ", body: "Waiting" }, "normal", "omp", "Waiting"],
	] as const)("encodes %s messages for notify-send", (_kind, input, urgency, title, body) => {
		expect(buildDesktopNotifyCommand(notifySend, input)).toEqual([
			"/usr/bin/notify-send",
			"--app-name",
			"omp",
			`--urgency=${urgency}`,
			"--expire-time=5000",
			title,
			body,
		]);
	});

	it("produces a freedesktop Notify call for gdbus including the urgency hint byte", () => {
		expect(buildDesktopNotifyCommand(gdbus, { title: "omp", body: "ping", urgency: "low" })).toEqual([
			"/usr/bin/gdbus",
			"call",
			"--session",
			"--dest",
			"org.freedesktop.Notifications",
			"--object-path",
			"/org/freedesktop/Notifications",
			"--method",
			"org.freedesktop.Notifications.Notify",
			"omp",
			"0",
			"",
			"omp",
			"ping",
			"[]",
			'{"urgency": <byte 0>}',
			"5000",
		]);
	});
});

describe("sendDesktopNotification", () => {
	it("fires Bun.spawn with the resolved notify-send argv and unref's the child so it never blocks process exit", () => {
		vi.spyOn(utils, "$which").mockImplementation(name => (name === "notify-send" ? "/usr/bin/notify-send" : null));
		const unref = vi.fn();
		const spawn = vi.spyOn(Bun, "spawn").mockImplementation((..._args: unknown[]) => ({ unref }) as never);

		sendDesktopNotification({ title: "Session", body: "Complete" });

		expect(spawn).toHaveBeenCalledTimes(1);
		expect(spawn.mock.calls[0]?.[0]).toMatchObject({
			cmd: [
				"/usr/bin/notify-send",
				"--app-name",
				"omp",
				"--urgency=normal",
				"--expire-time=5000",
				"Session",
				"Complete",
			],
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		expect(unref).toHaveBeenCalledTimes(1);
	});

	it("is a silent no-op when no notifier binary is installed", () => {
		vi.spyOn(utils, "$which").mockReturnValue(null);
		const spawn = vi.spyOn(Bun, "spawn").mockImplementation((..._args: unknown[]) => ({ unref: vi.fn() }) as never);

		sendDesktopNotification("ping");

		expect(spawn).not.toHaveBeenCalled();
	});
});

import { describe, expect, it, vi } from "bun:test";
import {
	copyToClipboard,
	isClipboardTerminalLocal,
	readImageFromClipboard,
	readMacFileUrlsFromClipboard,
	readTextFromClipboard,
} from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import * as native from "@oh-my-pi/pi-natives/clipboard";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { Subprocess } from "bun";
import { fakeProcess, type SpawnOutput, spySpawn, usePlatformEnv } from "../helpers/ucodingagen14";

const setPlatform = usePlatformEnv(["WSL_DISTRO_NAME", "WSL_INTEROP", "DISPLAY", "WAYLAND_DISPLAY", "TERMUX_VERSION"]);

/** Fakes the platform and environment of one test. */
function on(platform: NodeJS.Platform, env: Record<string, string> = {}): void {
	setPlatform(platform);
	Object.assign(process.env, env);
}

/** Children answering in order with `outputs` and `exitCodes`. */
const sequence = (outputs: SpawnOutput[], exitCodes: number[] = []) =>
	spySpawn((_call, index) => fakeProcess(outputs[index] ?? "", exitCodes[index] ?? 0));

// 1x1 red PNG; round-tripped through PowerShell as base64 in the real flow.
const RED_1X1_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe("copyToClipboard on Termux", () => {
	it("does not invoke the native fallback when the Termux helper fails", async () => {
		on("android", { TERMUX_VERSION: "0.118" });
		vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const spawn = sequence([""], [1]);
		const nativeSpy = vi.spyOn(native, "copyToClipboard");

		await copyToClipboard("hello");

		expect(spawn.calls).toHaveLength(1);
		expect(spawn.calls[0]!.cmd).toEqual(["termux-clipboard-set"]);
		expect(nativeSpy).not.toHaveBeenCalled();
	});
	it("uses the Termux helper on Android when available", async () => {
		setPlatform("android");
		process.env.TERMUX_VERSION = "0.118";
		const calls: SpawnCall[] = [];
		spySpawn(calls, "");
		const nativeSpy = vi.spyOn(native, "copyToClipboard");

		await copyToClipboard("hello");

		expect(calls).toHaveLength(1);
		expect(calls[0]?.cmd).toEqual(["termux-clipboard-set"]);
		expect(calls[0]?.options.stdin).toEqual(Buffer.from("hello"));
		expect(nativeSpy).not.toHaveBeenCalled();
	});

	it("does not use native clipboard or desktop tools on Android without Termux", async () => {
		setPlatform("android");
		const spawnSpy = vi.spyOn(Bun, "spawn");
		const nativeSpy = vi.spyOn(native, "copyToClipboard");

		await copyToClipboard("hello");

		expect(spawnSpy).not.toHaveBeenCalled();
		expect(nativeSpy).not.toHaveBeenCalled();
	});
});

describe("readImageFromClipboard", () => {
	it.each([
		[
			"on WSL, without touching the native bridge",
			"linux",
			{ WSL_DISTRO_NAME: "Ubuntu-24.04", WAYLAND_DISPLAY: "wayland-0" },
			"-NoProfile",
		],
		["on Windows when native image conversion fails", "win32", {}, "-Sta"],
	] as const)("decodes the PowerShell base64 payload %s", async (_name, platform, env, flag) => {
		on(platform, env);
		const spawn = sequence([RED_1X1_PNG_BASE64]);
		const nativeSpy = vi
			.spyOn(native, "readImageFromClipboard")
			.mockRejectedValue(new Error("The clipboard image could not be converted to the appropriate format."));

		const image = await readImageFromClipboard();

		expect(spawn.calls).toHaveLength(1);
		expect(spawn.calls[0]!.cmd[0]).toBe("powershell.exe");
		expect(spawn.calls[0]!.cmd).toContain(flag);
		expect(image?.mimeType).toBe("image/png");
		expect(Array.from(image!.data.subarray(0, 8))).toEqual(PNG_MAGIC);
		if (platform === "linux") expect(nativeSpy).not.toHaveBeenCalled();
	});

	it.each([
		["WSL PowerShell returns no payload", { WSL_INTEROP: "/run/WSL/1_interop", WAYLAND_DISPLAY: "wayland-0" }, 0],
		["WSL PowerShell exits non-zero", { WSL_DISTRO_NAME: "Ubuntu", DISPLAY: ":0" }, 1],
	])("falls back to the native bridge with a display when %s", async (_name, env, exitCode) => {
		on("linux", env);
		sequence([exitCode ? "noise" : ""], [exitCode]);
		const nativeSpy = vi.spyOn(native, "readImageFromClipboard").mockResolvedValue(null);
		expect(await readImageFromClipboard()).toBeNull();
		expect(nativeSpy).toHaveBeenCalledTimes(1);
	});

	it.each([
		// arboard would reject without a display, so the read short-circuits.
		["headless WSL after PowerShell yields nothing", { WSL_DISTRO_NAME: "Ubuntu" }, 1],
		["linux without a display server", {}, 0],
		["Termux", { TERMUX_VERSION: "0.118", WSL_DISTRO_NAME: "Ubuntu" }, 0],
	])("returns null on %s without the native bridge", async (_name, env, spawns) => {
		on("linux", env);
		const spawn = sequence([""]);
		const nativeSpy = vi.spyOn(native, "readImageFromClipboard");
		expect(await readImageFromClipboard()).toBeNull();
		expect(spawn.calls).toHaveLength(spawns);
		expect(nativeSpy).not.toHaveBeenCalled();
	});

	it.each([
		// A text-only clipboard used to wait ~1s on a cold powershell.exe GetImage().
		["trusts the native no-image answer on Windows", "win32", {}, false],
		["delegates straight to the native bridge on non-WSL linux with a display", "linux", { DISPLAY: ":0" }, false],
		// An xclip-written text selection makes arboard throw; smart paste depends on a null return.
		["treats a throwing native image read as no image on linux with a display", "linux", { DISPLAY: ":0" }, true],
	] as const)("%s without spawning", async (_name, platform, env, throws) => {
		on(platform, env);
		const spawn = spySpawn();
		const nativeSpy = vi.spyOn(native, "readImageFromClipboard");
		if (throws) nativeSpy.mockRejectedValue(new Error("Unknown error: incorrect type received from clipboard"));
		else nativeSpy.mockResolvedValue(null);
		expect(await readImageFromClipboard()).toBeNull();
		expect(spawn.spy).not.toHaveBeenCalled();
		expect(nativeSpy).toHaveBeenCalledTimes(1);
	});

	it.each(["image/png", "image/jpeg", "image/gif", "image/webp"])(
		"reads %s bytes through wl-paste before the native bridge on Wayland-only Linux",
		async mimeType => {
			on("linux", { WAYLAND_DISPLAY: "wayland-0" });
			const data = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
			const spawn = sequence([`text/plain\n${mimeType}\n`, data]);
			const nativeSpy = vi.spyOn(native, "readImageFromClipboard");

			expect(await readImageFromClipboard()).toEqual({ data, mimeType });
			expect(spawn.cmds()).toEqual([
				["wl-paste", "--list-types"],
				["wl-paste", "--type", mimeType],
			]);
			expect(nativeSpy).not.toHaveBeenCalled();
		},
	);

	it("returns no image on Android without invoking native or desktop clipboard paths", async () => {
		setPlatform("android");
		process.env.WSL_INTEROP = "/run/WSL/1_interop";
		process.env.WSL_DISTRO_NAME = "Ubuntu";
		process.env.DISPLAY = ":0";
		process.env.WAYLAND_DISPLAY = "wayland-0";
		const spawnSpy = vi.spyOn(Bun, "spawn");
		const nativeSpy = vi.spyOn(native, "readImageFromClipboard");

		expect(await readImageFromClipboard()).toBeNull();
		expect(spawnSpy).not.toHaveBeenCalled();
		expect(nativeSpy).not.toHaveBeenCalled();
	});
	it("returns null on Termux without spawning anything", async () => {
		on("linux", { TERMUX_VERSION: "0.118", WSL_DISTRO_NAME: "Ubuntu" });
		const spawnSpy = vi.spyOn(Bun, "spawn");
		const nativeSpy = vi.spyOn(native, "readImageFromClipboard");

		expect(await readImageFromClipboard()).toBeNull();
		expect(spawnSpy).not.toHaveBeenCalled();
		expect(nativeSpy).not.toHaveBeenCalled();
	});
});

describe("readMacFileUrlsFromClipboard", () => {
	it("returns an empty list on non-darwin platforms without spawning osascript", async () => {
		on("linux");
		const spawn = spySpawn();
		expect(await readMacFileUrlsFromClipboard()).toEqual([]);
		expect(spawn.spy).not.toHaveBeenCalled();
	});

	it("splits osascript output into one path per non-empty line on darwin, piping the script as stdin", async () => {
		on("darwin");
		const spawn = sequence(["/Users/me/Pictures/photo.png\n/Users/me/Pictures/clip.jpg\n\n"]);
		expect(await readMacFileUrlsFromClipboard()).toEqual([
			"/Users/me/Pictures/photo.png",
			"/Users/me/Pictures/clip.jpg",
		]);
		expect(spawn.cmds()).toEqual([["osascript", "-"]]);
		expect(Buffer.isBuffer(spawn.calls[0]!.options.stdin)).toBe(true);
		expect(spawn.calls[0]!.stdin).toContain("«class furl»");
	});

	it("returns an empty list when osascript exits non-zero (e.g. binary missing)", async () => {
		on("darwin");
		sequence([""], [127]);
		expect(await readMacFileUrlsFromClipboard()).toEqual([]);
	});
});

describe("readTextFromClipboard", () => {
	const WL_PASTE = ["wl-paste", "--type", "text", "--no-newline"];
	const XCLIP = ["xclip", "-selection", "clipboard", "-o"];
	const XSEL = ["xsel", "--clipboard", "--output"];

	it("returns no text on Android without Termux or desktop/native clipboard access", async () => {
		setPlatform("android");
		process.env.WSL_INTEROP = "/run/WSL/1_interop";
		process.env.WSL_DISTRO_NAME = "Ubuntu";
		process.env.DISPLAY = ":0";
		process.env.WAYLAND_DISPLAY = "wayland-0";
		const spawnSpy = vi.spyOn(Bun, "spawn");
		const nativeSpy = vi.spyOn(native, "readTextFromClipboard");

		expect(await readTextFromClipboard()).toBe("");
		expect(spawnSpy).not.toHaveBeenCalled();
		expect(nativeSpy).not.toHaveBeenCalled();
	});

	it("reads Android text through termux-clipboard-get", async () => {
		setPlatform("android");
		process.env.TERMUX_VERSION = "0.118";
		const calls: SpawnCall[] = [];
		spySpawn(calls, "from Termux");
		const nativeSpy = vi.spyOn(native, "readTextFromClipboard");

		expect(await readTextFromClipboard()).toBe("from Termux");
		expect(calls.map(call => call.cmd)).toEqual([["termux-clipboard-get"]]);
		expect(nativeSpy).not.toHaveBeenCalled();
	});

	it.each([
		["xsel when xclip is unavailable on X11", { DISPLAY: ":0" }, [XCLIP, XSEL]],
		[
			"xsel when wl-paste fails in a mixed Wayland/X11 session",
			{ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
			[WL_PASTE, XCLIP, XSEL],
		],
	])("falls back to %s", async (_name, env, cmds) => {
		on("linux", env);
		const failures = cmds.slice(1).map(() => 1);
		const spawn = sequence([...failures.map(() => ""), "from xsel"], [...failures, 0]);
		expect(await readTextFromClipboard()).toBe("from xsel");
		expect(spawn.cmds()).toEqual(cmds);
	});

	it("does not warn when wl-paste reports no text and the X11 tools fail too, but reads X11 text if any", async () => {
		on("linux", { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" });
		const noText = 'Clipboard content is not available as requested type "text"\n';
		vi.spyOn(Bun, "spawn").mockImplementation(() => fakeProcess("", 1, noText));
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		expect(await readTextFromClipboard()).toBe("");
		expect(warn).not.toHaveBeenCalled();

		vi.spyOn(Bun, "spawn")
			.mockImplementationOnce(() => fakeProcess("", 1, "Nothing is copied\n"))
			.mockImplementation(() => fakeProcess("from xclip"));
		expect(await readTextFromClipboard()).toBe("from xclip");
	});

	it("requests UTF-8-capable text instead of the first Wayland MIME offer", async () => {
		on("linux", { WAYLAND_DISPLAY: "wayland-0" });
		const spawn = spySpawn(call =>
			fakeProcess(call.cmd.includes("text") ? "已提交75个样本" : "<strong>formatted text</strong>"),
		);
		expect(await readTextFromClipboard()).toBe("已提交75个样本");
		expect(spawn.cmds()).toEqual([WL_PASTE]);
	});

	it.each([
		[0, "hello from pbpaste"],
		[1, ""],
	])("returns pbpaste stdout on darwin only for exit code %p", async (exitCode, text) => {
		on("darwin");
		const spawn = sequence(["hello from pbpaste"], [exitCode]);
		expect(await readTextFromClipboard()).toBe(text);
		expect(spawn.cmds()).toEqual([["pbpaste"]]);
	});

	it("keeps the event loop responsive while the clipboard tool runs (#4235)", async () => {
		on("darwin");
		// A slow pbpaste whose stdout emits after a real sleep: a blocking read would starve the interval.
		const slowProc = {
			pid: 1,
			stdout: new ReadableStream<Uint8Array>({
				async start(controller) {
					await Bun.sleep(80);
					controller.enqueue(new TextEncoder().encode("payload"));
					controller.close();
				},
			}),
			stderr: new Response("").body,
			exitCode: 0,
			exited: Bun.sleep(80).then(() => 0),
			kill: () => true,
		} as unknown as Subprocess;
		vi.spyOn(Bun, "spawn").mockReturnValue(slowProc);

		let ticks = 0;
		const timer = setInterval(() => ticks++, 10);
		try {
			expect(await readTextFromClipboard()).toBe("payload");
		} finally {
			clearInterval(timer);
		}
		// Wall-clock counts are unreliable under load; one fired tick proves the loop turned.
		expect(ticks).toBeGreaterThanOrEqual(1);
	});

	it.each([
		["line one\r\nline two", "line one\nline two"],
		[null, ""],
	])("reads Windows text %p natively with LF newlines and no PowerShell spawn", async (clipboard, text) => {
		on("win32");
		const spawn = spySpawn();
		vi.spyOn(native, "readTextFromClipboard").mockResolvedValue(clipboard);
		expect(await readTextFromClipboard()).toBe(text);
		expect(spawn.spy).not.toHaveBeenCalled();
	});

	it("falls back to PowerShell when the native Windows text read fails", async () => {
		on("win32");
		const spawn = sequence(["from powershell\r\n"]);
		vi.spyOn(native, "readTextFromClipboard").mockRejectedValue(new Error("Failed to access clipboard"));
		expect(await readTextFromClipboard()).toBe("from powershell\n");
		expect(spawn.calls).toHaveLength(1);
		expect(spawn.calls[0]!.cmd[0]).toBe("powershell.exe");
	});
});

describe("isClipboardTerminalLocal", () => {
	it("never trusts the system clipboard over SSH, even with a forwarded-looking display", () => {
		const ssh = { SSH_CONNECTION: "10.0.0.2 50000 10.0.0.1 22" };
		// A tmux session can keep a stale forward whose port a later SSH session now owns.
		expect(isClipboardTerminalLocal({ ...ssh, DISPLAY: "localhost:10.0" })).toBe(false);
		expect(isClipboardTerminalLocal({ ...ssh, DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" })).toBe(false);
		expect(isClipboardTerminalLocal({ DISPLAY: ":0" })).toBe(true);
	});
});

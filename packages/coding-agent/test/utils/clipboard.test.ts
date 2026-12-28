import { describe, expect, it, vi } from "bun:test";
import {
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
		// A native read without a display would fail.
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
		// Smart paste needs a null result even when a selection owner rejects the image request.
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
		"can still read %s through wl-paste when a compositor denies native data-control",
		async mimeType => {
			on("linux", { WAYLAND_DISPLAY: "wayland-0" });
			const data = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
			const spawn = sequence([`text/plain\n${mimeType}\n`, data]);
			vi.spyOn(native, "readImageFromClipboard").mockRejectedValue(new Error("data-control unavailable"));

			expect(await readImageFromClipboard()).toEqual({ data, mimeType });
			expect(spawn.cmds()).toEqual([
				["wl-paste", "--list-types"],
				["wl-paste", "--type", mimeType],
			]);
		},
	);

	it("keeps a copied Wayland animation without launching a clipboard utility", async () => {
		on("linux", { WAYLAND_DISPLAY: "wayland-0" });
		const spawn = spySpawn();
		const data = new TextEncoder().encode("GIF89a");
		vi.spyOn(native, "readImageFromClipboard").mockImplementation(async options =>
			options?.preserveEncoding ? { data, mimeType: "image/gif" } : null,
		);
		expect(await readImageFromClipboard()).toEqual({ data, mimeType: "image/gif" });
		expect(spawn.spy).not.toHaveBeenCalled();
	});
});

describe("readMacFileUrlsFromClipboard", () => {
	it("does not probe Finder outside macOS", async () => {
		on("linux");
		const read = vi.spyOn(native, "readMacFileUrlsFromClipboard");
		expect(await readMacFileUrlsFromClipboard()).toEqual([]);
		expect(read).not.toHaveBeenCalled();
	});

	it("keeps whitespace and newlines inside selected filenames", async () => {
		on("darwin");
		const spawn = spySpawn();
		vi.spyOn(native, "readMacFileUrlsFromClipboard").mockResolvedValue(["/tmp/a\nb.png", "/tmp/file.jpg "]);
		expect(await readMacFileUrlsFromClipboard()).toEqual(["/tmp/a\nb.png", "/tmp/file.jpg "]);
		expect(spawn.spy).not.toHaveBeenCalled();
	});

	it("still allows a bitmap or text paste when Finder access fails", async () => {
		on("darwin");
		vi.spyOn(native, "readMacFileUrlsFromClipboard").mockRejectedValue(new Error("pasteboard unavailable"));
		expect(await readMacFileUrlsFromClipboard()).toEqual([]);
	});
});

describe("readTextFromClipboard", () => {
	const WL_PASTE = ["wl-paste", "--type", "text", "--no-newline"];
	const XCLIP = ["xclip", "-selection", "clipboard", "-o"];
	const XSEL = ["xsel", "--clipboard", "--output"];

	it.each([
		["xsel when xclip is unavailable on X11", { DISPLAY: ":0" }, [XCLIP, XSEL]],
		[
			"xsel when wl-paste fails in a mixed Wayland/X11 session",
			{ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
			[WL_PASTE, XCLIP, XSEL],
		],
	])("falls back to %s", async (_name, env, cmds) => {
		on("linux", env);
		vi.spyOn(native, "readTextFromClipboard").mockRejectedValue(new Error("selection unavailable"));
		const failures = cmds.slice(1).map(() => 1);
		const spawn = sequence([...failures.map(() => ""), "from xsel"], [...failures, 0]);
		expect(await readTextFromClipboard()).toBe("from xsel");
		expect(spawn.cmds()).toEqual(cmds);
	});

	it("does not warn when wl-paste reports no text and the X11 tools fail too, but reads X11 text if any", async () => {
		on("linux", { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" });
		vi.spyOn(native, "readTextFromClipboard").mockRejectedValue(new Error("selection unavailable"));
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
		vi.spyOn(native, "readTextFromClipboard").mockRejectedValue(new Error("selection unavailable"));
		const spawn = spySpawn(call =>
			fakeProcess(call.cmd.includes("text") ? "已提交75个样本" : "<strong>formatted text</strong>"),
		);
		expect(await readTextFromClipboard()).toBe("已提交75个样本");
		expect(spawn.cmds()).toEqual([WL_PASTE]);
	});

	it.each([
		["darwin", {}],
		["linux", { DISPLAY: ":0" }],
		["linux", { WAYLAND_DISPLAY: "wayland-0" }],
	] as const)("reads native text on %s without spawning tools", async (platform, env) => {
		on(platform, env);
		const spawn = spySpawn();
		vi.spyOn(native, "readTextFromClipboard").mockResolvedValue("café\n");
		expect(await readTextFromClipboard()).toBe("café\n");
		expect(spawn.spy).not.toHaveBeenCalled();
	});

	it("keeps the event loop responsive while the Termux clipboard tool runs (#4235)", async () => {
		on("linux", { TERMUX_VERSION: "0.118" });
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

import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { openPath } from "@oh-my-pi/pi-coding-agent/utils/open";
import * as piUtils from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";
import { spySpawn, usePlatformEnv } from "../helpers/ucodingagen14";

const existingLinuxPath = "/mnt/c/Users/example/Downloads/session.html";
const windowsPath = "C:\\Users\\example\\Downloads\\session.html";

const setPlatform = usePlatformEnv(["WSL_DISTRO_NAME", "WSL_INTEROP", "SystemRoot", "SYSTEMROOT"]);

/** The PowerShell script carried in the call's `-EncodedCommand` payload. */
const decodedCommand = (cmd: string[]) => Buffer.from(String(cmd.at(-1)), "base64").toString("utf16le");

describe("openPath", () => {
	it("opens existing WSL mount files through wslview with a Windows path", async () => {
		setPlatform("linux");
		process.env.WSL_DISTRO_NAME = "Ubuntu";
		// A Windows dev host's path.resolve would rewrite /mnt/c/… against the drive root.
		const realResolve = path.resolve;
		vi.spyOn(path, "resolve").mockImplementation((...segments: string[]) =>
			segments.length === 1 && segments[0] === existingLinuxPath ? existingLinuxPath : realResolve(...segments),
		);
		vi.spyOn(piUtils, "$which").mockImplementation(command => (command === "wslview" ? "/usr/bin/wslview" : null));
		vi.spyOn(fs, "existsSync").mockImplementation(candidate => candidate === existingLinuxPath);
		const spawnSync = vi.spyOn(Bun, "spawnSync");
		const { promise: opened, resolve: markOpened } = Promise.withResolvers<void>();
		// The wslpath probe resolves its Windows path from the child's stdout, so
		// the fake answers a wslpath spawn with the converted path. Resolving
		// `opened` off the wslview spawn lets the test wait on the real signal the
		// code emits instead of a guessed wall-clock delay.
		const spawn = spySpawn(call => {
			if (call.cmd[0] === "wslview") markOpened();
			return {
				pid: 1,
				exited: Promise.resolve(0),
				exitCode: 0,
				killed: false,
				kill: () => true,
				stdout: new Response(call.cmd[0] === "wslpath" ? windowsPath : "").body,
				stderr: new Response("").body,
			} as unknown as Subprocess;
		});

		openPath(existingLinuxPath);
		await opened;

		// Issue #8402: no code path may go back to a blocking spawn.
		expect(spawnSync).not.toHaveBeenCalled();
		expect(spawn.cmds()).toEqual([
			["wslpath", "-w", existingLinuxPath],
			["wslview", windowsPath],
		]);
	});

	it.each([
		[
			"keeps WSL URL opening on xdg-open",
			{ WSL_INTEROP: "/run/WSL/1_interop" },
			"/usr/bin/wslview",
			"https://example.com",
		],
		["falls back to xdg-open when wslview is unavailable", { WSL_DISTRO_NAME: "Ubuntu" }, null, existingLinuxPath],
	])("%s without path conversion", (_name, env, wslview, target) => {
		setPlatform("linux");
		Object.assign(process.env, env);
		vi.spyOn(piUtils, "$which").mockReturnValue(wslview);
		const spawnSync = vi.spyOn(Bun, "spawnSync");
		const spawn = spySpawn();

		openPath(target);
		expect(spawnSync).not.toHaveBeenCalled();
		expect(spawn.cmds()).toEqual([["xdg-open", target]]);
	});

	it("keeps a non-local file URL on xdg-open instead of throwing", () => {
		setPlatform("linux");
		process.env.WSL_DISTRO_NAME = "Ubuntu";
		vi.spyOn(piUtils, "$which").mockReturnValue("/usr/bin/wslview");
		const spawnSync = vi.spyOn(Bun, "spawnSync");
		const spawn = spySpawn();

		// `file://server/share` has no local path: the URL parse rejects it, so the
		// best-effort opener falls back to xdg-open instead of throwing.
		expect(() => openPath("file://server/share")).not.toThrow();
		// Issue #8402: no code path may go back to a blocking spawn.
		expect(spawnSync).not.toHaveBeenCalled();
		expect(spawn.cmds()).toEqual([["xdg-open", "file://server/share"]]);
	});

	it("resolves PowerShell through %SystemRoot% so a broken machine PATH cannot silence the opener", () => {
		setPlatform("win32");
		process.env.SystemRoot = "D:\\CustomWindows";
		const powershellPath = "D:\\CustomWindows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
		vi.spyOn(fs, "existsSync").mockImplementation(candidate => candidate === powershellPath);
		const spawn = spySpawn();
		const url = "https://mcp.linear.app/authorize?state=xyz&code_challenge_method=S256";

		openPath(url);

		expect(spawn.calls).toHaveLength(1);
		const { cmd, options } = spawn.calls[0]!;
		expect(cmd[0]).toBe(powershellPath);
		expect(cmd.slice(1, -1)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
		expect(options.windowsHide).toBe(true);
		// The UTF-16LE payload keeps `&` away from any shell parser; `Stop` makes Start-Process failures exit 1.
		expect(decodedCommand(cmd)).toBe(`$ErrorActionPreference='Stop';Start-Process '${url}'`);
	});

	it("doubles embedded single quotes so the target stays one PowerShell literal", () => {
		setPlatform("win32");
		vi.spyOn(fs, "existsSync").mockReturnValue(true);
		const spawn = spySpawn();
		openPath("C:\\Users\\o'brien\\report.html");
		expect(decodedCommand(spawn.calls[0]!.cmd)).toBe(
			"$ErrorActionPreference='Stop';Start-Process 'C:\\Users\\o''brien\\report.html'",
		);
		// PowerShell closes a single-quoted literal on U+2018–U+201B as well.
		openPath("https://example.com/\u2019;calc;\u2018\u201A\u201B");
		expect(decodedCommand(spawn.calls[1]!.cmd)).toBe(
			"$ErrorActionPreference='Stop';Start-Process 'https://example.com/\u2019\u2019;calc;\u2018\u2018\u201A\u201A\u201B\u201B'",
		);
	});

	it("falls back to C:\\Windows for PowerShell when SystemRoot is unset, and to the bare name when absent", () => {
		setPlatform("win32");
		const defaultPath = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
		const existsSpy = vi.spyOn(fs, "existsSync").mockImplementation(candidate => candidate === defaultPath);
		const spawn = spySpawn();

		openPath("https://example.com");
		existsSpy.mockReturnValue(false);
		openPath("https://example.com");
		expect(spawn.calls.map(call => call.cmd[0])).toEqual([defaultPath, "powershell.exe"]);
	});

	it("logs the non-zero exit and verification URL without its device code or fragment", async () => {
		setPlatform("win32");
		vi.spyOn(fs, "existsSync").mockReturnValue(true);
		const warnSpy = vi.spyOn(piUtils.logger, "warn").mockImplementation((() => {}) as never);
		const failing = { pid: 1, exited: Promise.resolve(1), kill: () => true } as unknown as Subprocess;
		vi.spyOn(Bun, "spawn").mockImplementation(() => failing);

		openPath("https://auth.x.ai/activate?user_code=ABCD-EFGH#t=workspace-secret");
		await failing.exited;
		await Promise.resolve();

		expect(warnSpy).toHaveBeenCalledWith(
			"External opener exited with non-zero status",
			expect.objectContaining({ exitCode: 1, target: "https://auth.x.ai/activate" }),
		);
	});

	it("keeps URL secrets out of the log when the opener cannot spawn, but logs local paths verbatim", () => {
		setPlatform("win32");
		vi.spyOn(fs, "existsSync").mockReturnValue(true);
		const warnSpy = vi.spyOn(piUtils.logger, "warn").mockImplementation((() => {}) as never);
		vi.spyOn(Bun, "spawn").mockImplementation(() => {
			throw Object.assign(new Error("spawn failed: mailto:me@example.com?token=argv-secret"), { code: "ENOENT" });
		});

		openPath("mailto:me@example.com?token=argv-secret");
		openPath("C:\\notes\\a#b.html");

		const logged = JSON.stringify(warnSpy.mock.calls);
		expect(logged).not.toContain("argv-secret");
		expect(logged).not.toContain("me@example.com");
		expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({ code: "ENOENT", target: "mailto:" });
		expect(warnSpy.mock.calls[1]?.[1]).toMatchObject({ target: "C:\\notes\\a#b.html" });
	});
});

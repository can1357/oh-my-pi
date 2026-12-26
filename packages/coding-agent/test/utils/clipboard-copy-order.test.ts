/**
 * On darwin the in-process AppKit write logs `-[NSPasteboard _setData:...] returns false` to the
 * user's terminal whenever it loses pasteboard ownership, so the copy goes through `pbcopy`
 * (mirroring the read path's `pbpaste`). Platform and child are faked: a real `pbcopy` would
 * overwrite the developer's pasteboard.
 */
import { describe, expect, it, vi } from "bun:test";
import { copyToClipboard } from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import * as natives from "@oh-my-pi/pi-natives/clipboard";
import type { Subprocess } from "bun";
import { fakeProcess, type SpawnCall, spySpawn, usePlatformEnv } from "../helpers/ucodingagen14";

const setPlatform = usePlatformEnv(["TERMUX_VERSION"]);

/** Darwin with a stubbed native write; `pbcopy` children come from `onPbcopy`. */
function darwin(onPbcopy: (call: SpawnCall) => Subprocess = () => fakeProcess()) {
	setPlatform("darwin");
	const nativeCopy = vi.spyOn(natives, "copyToClipboard").mockImplementation(() => {});
	const spawn = spySpawn(call => {
		if (call.cmd[0] === "pbcopy") return onPbcopy(call);
		throw new Error(`unexpected spawn: ${call.cmd.join(" ")}`);
	});
	return { nativeCopy, spawn };
}

describe("copyToClipboard local backend order", () => {
	it("writes through pbcopy with a UTF-8 locale, never the AppKit path", async () => {
		const { nativeCopy, spawn } = darwin();
		await copyToClipboard("привет — non-ASCII");
		expect(spawn.cmds()).toEqual([["pbcopy"]]);
		// Non-ASCII text survives LANG=C.
		expect(spawn.calls[0]!.stdin).toBe("привет — non-ASCII");
		expect(spawn.calls[0]!.options.env).toMatchObject({ LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" });
		expect(nativeCopy).not.toHaveBeenCalled();
	});

	it.each([
		["pbcopy", "newer", 0],
		["native header", String.raw`{\rtf1 latest}`, 0],
		["pbcopy after native fallback", "newer", 1],
	] as const)("keeps the latest %s copy after a slower earlier write", async (_backend, latest, firstExitCode) => {
		let clipboard = "";
		const firstFinished = Promise.withResolvers<void>();
		const { nativeCopy } = darwin(({ stdin }) => {
			const exitCode = stdin === "older" ? firstExitCode : 0;
			const ready = stdin === "older" ? firstFinished.promise : Promise.resolve();
			return {
				...fakeProcess("", exitCode),
				exited: ready.then(() => {
					if (exitCode === 0) clipboard = stdin;
					return exitCode;
				}),
			} as unknown as Subprocess;
		});
		nativeCopy.mockImplementation(text => {
			clipboard = text;
		});

		const writes = [copyToClipboard("older"), copyToClipboard(latest)];
		// Let an unqueued second write finish before releasing the older child.
		await Bun.sleep(0);
		firstFinished.resolve();
		await Promise.all(writes);
		expect(clipboard).toBe(latest);
	});

	it.each([
		// pbcopy would type these as a document / rich text.
		["PDF-header text", "%PDF-1.7\nnot really a pdf"],
		["literal RTF source", String.raw`{\rtf1\ansi Literal \b bold\b0 text}`],
	])("keeps %s off pbcopy", async (_name, text) => {
		const { nativeCopy, spawn } = darwin();
		await copyToClipboard(text);
		expect(spawn.calls).toEqual([]);
		expect(nativeCopy).toHaveBeenCalledWith(text);
	});

	it.each([
		[
			"is unavailable",
			() => {
				throw new Error("spawn pbcopy ENOENT");
			},
		],
		["exits non-zero", () => fakeProcess("", 1)],
	])("still reaches the native write when pbcopy %s", async (_name, onPbcopy) => {
		const { nativeCopy, spawn } = darwin(onPbcopy);
		await copyToClipboard("fallback probe");
		expect(spawn.cmds()).toEqual([["pbcopy"]]);
		expect(nativeCopy).toHaveBeenCalledWith("fallback probe");
	});

	it("returns control without falling through to native when termux-clipboard-set fails or times out", async () => {
		setPlatform("linux");
		process.env.TERMUX_VERSION = "0.118";
		const nativeCopy = vi.spyOn(natives, "copyToClipboard").mockImplementation(() => {
			throw new Error("native clipboard must not be called on Termux");
		});
		const spawn = spySpawn(call => {
			if (call.cmd[0] === "termux-clipboard-set") return fakeProcess("", 1, "timed out");
			throw new Error(`unexpected spawn: ${call.cmd.join(" ")}`);
		});
		await expect(copyToClipboard("termux timeout probe")).resolves.toBeUndefined();
		expect(spawn.cmds()).toEqual([["termux-clipboard-set"]]);
		expect(nativeCopy).not.toHaveBeenCalled();
	});
});

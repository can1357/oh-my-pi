import { describe, expect, it, vi } from "bun:test";
import { copyToClipboard } from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import * as natives from "@oh-my-pi/pi-natives/clipboard";
import { spySpawn, usePlatformEnv } from "../helpers/ucodingagen14";

const setPlatform = usePlatformEnv(["TERMUX_VERSION"]);

describe("copyToClipboard on macOS", () => {
	it("copies Unicode and document headers in order without a locale-sensitive child process", async () => {
		setPlatform("darwin");
		const spawn = spySpawn();
		const copied: string[] = [];
		vi.spyOn(natives, "copyToClipboard").mockImplementation(text => {
			copied.push(text);
		});
		const values = ["привет — café", "%PDF-1.7\nnot a pdf", String.raw`{\rtf1 Literal \b bold\b0 text}`];
		await Promise.all(values.map(text => copyToClipboard(text)));
		expect(copied).toEqual(values);
		expect(spawn.spy).not.toHaveBeenCalled();
	});

	it("a lost clipboard claim does not block the next copy", async () => {
		setPlatform("darwin");
		let clipboard = "";
		vi.spyOn(natives, "copyToClipboard").mockImplementation(text => {
			if (text === "old") throw new Error("pasteboard ownership lost");
			clipboard = text;
		});
		await copyToClipboard("old");
		await copyToClipboard("new");
		expect(clipboard).toBe("new");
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

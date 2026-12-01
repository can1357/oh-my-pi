import { describe, expect, it } from "bun:test";
import { bgSgr, builtinThemes, createTheme, depthOf, fgSgr } from "@oh-my-pi/pi-tui/theme/index";

describe("color depth", () => {
	it("follows the driver's capabilities", () => {
		expect(depthOf({ truecolor: true, colors: 16_777_216 })).toBe("truecolor");
		expect(depthOf({ truecolor: false, colors: 256 })).toBe("256");
		expect(depthOf({ truecolor: false, colors: 16 })).toBe("16");
	});

	it.each([
		["#f5e0ac", "truecolor", "38;2;245;224;172", "48;2;245;224;172"],
		["#f5e0ac", "256", "38;5;223", "48;5;223"],
		["#ff0000", "16", "91", "101"],
		["#89d281", "16", "92", "102"],
		["#febc38", "16", "93", "103"],
		[244, "256", "38;5;244", "48;5;244"],
		[244, "truecolor", "38;5;244", "48;5;244"],
		[4, "16", "34", "44"],
		[196, "16", "91", "101"],
	] as const)("encodes %s in %s at the foreground and background", (color, depth, fg, bg) => {
		expect(fgSgr(color, depth)).toBe(`\x1b[${fg}m`);
		expect(bgSgr(color, depth)).toBe(`\x1b[${bg}m`);
	});

	it("uses the terminal default for empty colors", () => {
		expect(fgSgr("", "truecolor")).toBe("\x1b[39m");
		expect(bgSgr("", "16")).toBe("\x1b[49m");
	});

	it("resolves a whole theme at the requested depth", () => {
		const builtin = builtinThemes().dark!;
		const dark = { ...builtin, colors: { ...builtin.colors, muted: "#777d88" } };
		expect(createTheme(dark, { depth: "truecolor" }).fg("muted", "x")).toBe("\x1b[38;2;119;125;136mx\x1b[39m");
		expect(createTheme(dark, { depth: "256" }).fg("muted", "x")).toBe("\x1b[38;5;244mx\x1b[39m");
		expect(createTheme(dark, { depth: "16" }).fg("muted", "x")).toMatch(/^\x1b\[(?:3[0-7]|9[0-7])mx\x1b\[39m$/);
	});
});

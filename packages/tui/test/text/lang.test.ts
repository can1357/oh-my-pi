import { describe, expect, it } from "bun:test";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";

describe("languageFromPath", () => {
	it.each([
		["DOCKERFILE.dev", "dockerfile"],
		[".env.local", "env"],
		["CMakeLists.txt", "cmake"],
		["config.test.TS", "typescript"],
		["C:\\Users\\dev\\app\\main.rs", "rust"],
		["/a.ts/README", undefined],
		["/src/CompactPIO.bsv", "bsv"],
		["file.unknownext", undefined],
	] as const)("infers the language of %s", (file, expected) => {
		expect(languageFromPath(file)).toBe(expected);
	});
});

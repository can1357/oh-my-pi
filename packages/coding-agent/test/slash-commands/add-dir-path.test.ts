import { describe, expect, test } from "bun:test";
import { shellPathArg } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-lifecycle";

describe("/add-dir path argument", () => {
	test.skipIf(process.platform === "win32")("takes a path copied from Finder with shell escapes", () => {
		expect(shellPathArg("/Users/me/Library/Mobile\\ Documents/iCloud\\~md\\~obsidian/Documents/notes")).toBe(
			"/Users/me/Library/Mobile Documents/iCloud~md~obsidian/Documents/notes",
		);
	});

	test("takes a quoted path as written", () => {
		expect(shellPathArg(" '/tmp/a\\b c' ")).toBe("/tmp/a\\b c");
		expect(shellPathArg('"/tmp/x y"')).toBe("/tmp/x y");
	});
});

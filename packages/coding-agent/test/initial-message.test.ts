import { expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { buildInitialMessage } from "@oh-my-pi/pi-coding-agent/cli/initial-message";

it("prepends stdin and file content and consumes exactly the first CLI message", () => {
	const parsed = parseArgs(["first", "second"]);
	const images: ImageContent[] = [{ type: "image", data: "abc123", mimeType: "image/png" }];
	const result = buildInitialMessage({ parsed, stdinContent: "stdin", fileText: "file-", fileImages: images });
	expect(result).toMatchObject({ initialMessage: "stdin\nfile-first", initialImages: images });
	expect(parsed.messages).toEqual(["second"]);
});

it("consumes no arguments when there is no file or stdin input", () => {
	const parsed = parseArgs(["first", "second"]);
	const { initialMessage, initialImages } = buildInitialMessage({ parsed });
	expect(initialMessage).toBeUndefined();
	expect(initialImages).toBeUndefined();
	expect(parsed.messages).toEqual(["first", "second"]);
});

it.each([
	["stdin beside a prompt", { args: ["fix it"], stdinContent: "a log" }, "fix it"],
	["stdin alone", { args: [], stdinContent: "fix it" }, true],
	["an @file beside a prompt", { args: ["fix it"], fileText: "a file" }, "fix it"],
	["an @file alone", { args: [], fileText: "a file" }, ""],
	["stdin beside an @file", { args: [], stdinContent: "a log", fileText: "a file" }, ""],
] as const)("says what of the first message the user typed: %s", (_name, { args, ...input }, typedRequest) => {
	expect(buildInitialMessage({ parsed: parseArgs([...args]), ...input }).typedRequest).toBe(typedRequest);
});

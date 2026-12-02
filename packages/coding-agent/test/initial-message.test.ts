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

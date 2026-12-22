import { expect, test } from "bun:test";
import { truncateUtf8Bytes } from "@oh-my-pi/pi-utils";

test("clips a UTF-8 view without reading past either edge or splitting its middle code point", () => {
	const view = new TextEncoder().encode("[界\u{1F680}ab]").subarray(1, -1);
	expect(truncateUtf8Bytes(view, 6, "head")).toEqual({ text: "界", bytes: 3 });
	expect(truncateUtf8Bytes(view, 5, "tail")).toEqual({ text: "ab", bytes: 2 });
});

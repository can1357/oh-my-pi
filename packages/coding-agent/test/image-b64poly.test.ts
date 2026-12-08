import { expect, it } from "bun:test";
import "@oh-my-pi/pi-coding-agent/utils/image-resize";

it("encodes a buffer as base64", () => {
	expect(Buffer.from("Hello, world!").toBase64()).toBe("SGVsbG8sIHdvcmxkIQ==");
});

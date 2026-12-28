import { expect, it } from "bun:test";
import "@oh-my-pi/pi-coding-agent/utils/image-resize";

// Runtimes that protect built-ins (Bun 1.5 `bun compile`) reject prototype writes at import time (#23507).
it("leaves Buffer.prototype.toBase64 to the runtime", () => {
	expect(Object.hasOwn(Buffer.prototype, "toBase64")).toBe(false);
	expect(Buffer.from("Hello, world!").toBase64()).toBe("SGVsbG8sIHdvcmxkIQ==");
});

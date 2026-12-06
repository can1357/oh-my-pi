import { expect, it } from "bun:test";
import { truncateToWidth } from "@oh-my-pi/pi-coding-agent/utils/text-width";
import { hyperlinkOpen } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

it("closes a hyperlink the cut landed inside", () => {
	const text = `\x1b]8;;https://example.com/a/long/target\x07abcdefghijklmnop`;
	const truncated = truncateToWidth(text, 8);
	// A dangling opener leaves the ellipsis, the padding and the next column opening the link.
	expect(hyperlinkOpen(truncated)).toBe(false);
	expect(visibleWidth(truncated)).toBe(8);
	expect(truncated.endsWith("\x1b]8;;\x07")).toBe(true);
	expect(truncated.startsWith("\x1b]8;;https://example.com/a/long/target\x07")).toBe(true);
});

it.each([
	["mixed-width text", "🎉 Celebration! 世界 🚀 Launch"],
	["reported crash", '✔ script to run › dev $ concurrently "vite" "node --import tsx ./server.ts"'],
])("adds an ellipsis while fitting %s into one fewer column", (_case, text) => {
	const width = visibleWidth(text);
	expect(truncateToWidth(text, width)).toBe(text);
	const truncated = truncateToWidth(text, width - 1);
	expect(truncated).toContain("…");
	expect(visibleWidth(truncated)).toBeLessThanOrEqual(width - 1);
});

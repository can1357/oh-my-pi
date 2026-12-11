import { expect, it } from "bun:test";
import { truncateToWidth } from "@oh-my-pi/pi-coding-agent/utils/text-width";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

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

import { afterEach, expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { argsSummaryCells, argsSummaryChars, formatArgValue } from "../../../src/ui/tools/args";
import { defaultPresenter } from "../../../src/ui/tools/default";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const originalBindings = getKeybindings();
afterEach(() => setKeybindings(originalBindings));

test("generic card rows use the preset's branch and advertise the rebound expand key", () => {
	setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": "f9" }));
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({
		id: "custom-1",
		name: "custom",
		presenter: defaultPresenter,
		args: { query: "weather" },
	});
	expect(plainToolRows(call, env)).toContain(`  '- query="weather"`);
	call.setExecutionStarted();
	call.updateResult({ content: [{ type: "text", text: "Light rain" }] }, false);
	expect(plainToolRows(call, env)).toContain(" [F9: Expand]");
});

test("formatArgValue matches full-escape truncation across ASCII, ANSI, Unicode, and boundary widths", () => {
	const samples = [
		"ab\nc\tdef".repeat(20),
		"ab1\uFE0F\u20E3",
		`ab\n\u0301${"c".repeat(100)}`,
		`\x1b[41m${"a".repeat(200)}\x1b[0m`,
		`\x1b]8;;https://example.com/${"x".repeat(200)}\x07link text\x1b]8;;\x07`,
		"\x1b]66;s=2;ab\x07rest",
		"\x1bPtmux;\x1b\x1b[31mhello\nworld\x1b\\\x1b\\after",
		`\x1b[31m${"\n\t你好世界".repeat(60)}\x1b[0m`,
	];
	for (const sample of samples) {
		const escaped = sample.replace(/\n/g, "\\n").replace(/\t/g, "\\t");
		for (const width of [0, 1, 3, 4, 24]) {
			expect(formatArgValue(sample, width)).toBe(`"${truncate(escaped, width)}"`);
		}
	}
});

test("argument summaries skip hidden keys and stop once the next key cannot fit", () => {
	const args = {
		i: "hidden",
		__partialJson: true,
		a: "1234567890",
		get overflow() {
			throw new Error("read past the preview");
		},
	};
	expect(argsSummaryChars(args, 22)).toBe('a="1234567890", …');
	const manyKeys: Record<string, unknown> = {};
	for (let i = 0; i < 60; i++) manyKeys[`k${i}`] = `value_${i}`;
	expect(argsSummaryCells(manyKeys, 40)).toBe('k0="…"');
	expect(argsSummaryCells({ i: "only-hidden" }, 40)).toBe("");
	expect(argsSummaryCells({ a: "hello", b: "world" }, 1)).toBe("…");
	expect(argsSummaryCells({ a: "hello", b: "world" }, 40)).toBe('a="hello", b="world"');
});

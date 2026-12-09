/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

const ERASE_SCROLLBACK = "\x1b[3J";

describe("fullscreen screen mode", () => {
	let term: ModeTerminal;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		term = createModeTerminal({ columns: 60, rows: 16 });
		term.frame.screen.set("fullscreen");
		await term.start();
		for (let i = 0; i < 40; i++) term.frame.shell.transcript.append(() => <rows lines={[`line ${i}`]} />);
		await term.waitFor(rows => rows.some(row => row.includes("line 39")));
	});

	afterEach(async () => {
		await term.frame.shell.stop();
		term.dispose();
		resetSettingsForTest();
	});

	it("scrolls the transcript above a pinned, editable composer and follows again on Enter", async () => {
		expect(term.engine.isMainScreen).toBe(false);
		const bottom = term.screen().at(-1);
		term.press("pageup");
		await term.waitFor(rows => !rows.some(row => row.includes("line 39")));
		expect(term.screen().at(-1)).toBe(bottom);
		term.type("draft");
		await term.waitFor(() => term.frame.composer.text() === "draft");
		expect(!term.screen().some(row => row.includes("line 39"))).toBe(true);
		term.press("enter");
		await term.waitFor(rows => rows.some(row => row.includes("line 39")));
		expect(term.screen().some(row => row.includes("lines below"))).toBe(false);
	});

	it("finds older transcript text without editing or submitting the draft", async () => {
		term.type("unsent");
		term.feed("\x1b/");
		term.type("line 12");
		await term.waitFor(rows => rows.some(row => row.includes("line 12")) && rows.some(row => row.includes("1/1")));
		expect(term.frame.composer.text()).toBe("unsent");
		term.press("escape");
		await term.waitFor(rows => rows.some(row => row.includes("line 39")));
		term.type("!");
		expect(term.frame.composer.text()).toBe("unsent!");
	});

	it("jumps between user prompts, skipping intervening output", async () => {
		for (let i = 0; i < 3; i++) {
			term.frame.shell.transcript.append(() => <text>{`prompt ${i}`}</text>, { prompt: true });
			term.frame.shell.transcript.append(() => (
				<rows lines={Array.from({ length: 20 }, (_, j) => `reply ${i}:${j}`)} />
			));
		}
		await term.waitFor(rows => rows.some(row => row.includes("reply 2:19")));
		for (const [key, prompt] of [
			["alt+pageup", "prompt 2"],
			["alt+pageup", "prompt 1"],
			["alt+pagedown", "prompt 2"],
		]) {
			term.press(key);
			await term.waitFor(rows => rows.slice(0, 2).some(row => row.includes(prompt)));
		}
	});

	it("reports the wheel and scrolls with it", async () => {
		term.mouse({ x: 2, y: 2, button: "wheel-up" });
		await term.waitFor(rows => !rows.some(row => row.includes("line 39")));
		term.mouse({ x: 2, y: 2, button: "wheel-down" });
		await term.waitFor(rows => rows.some(row => row.includes("line 39")));
	});

	it("puts the composer caret where a click lands on the draft; a click on its chrome changes nothing", async () => {
		term.type("alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima");
		await term.waitFor(rows => rows.some(row => row.includes("lima")));
		const rows = term.screen();
		const y = rows.findIndex(row => row.includes("india"));
		const click = (x: number) => {
			term.mouse({ x, y, button: "left" });
			term.mouse({ x, y, button: "left", action: "release" });
		};
		// "india" sits on the draft's wrapped second row.
		expect(rows[y]).not.toContain("alpha");
		click(rows[y]!.indexOf("india"));
		term.type("X");
		await term.waitFor(() => term.frame.composer.text().includes("Xindia"));
		click(0);
		term.type("Y");
		await term.waitFor(() => term.frame.composer.text().includes("XYindia"));
		expect(term.screen().some(row => row.includes("line 39"))).toBe(true);
	});

	it.each([
		["band", 0],
		["band", 1],
		["band", 2],
		["box", 0],
		["box", 1],
		["box", 2],
		["claude", 0],
		["claude", 1],
		["claude", 2],
		["pi", 0],
		["pi", 1],
		["pi", 2],
		["borderless", 0],
		["borderless", 1],
		["borderless", 2],
		["rule", 0],
		["rule", 1],
		["rule", 2],
		["field", 0],
		["field", 1],
		["field", 2],
		["rail", 0],
		["rail", 1],
		["rail", 2],
	] as const)(
		"on the %s shape with padding %d a click lands on the text as drawn; its frame stays inert",
		async (shape, padding) => {
			term.frame.composer.setShape(shape, padding);
			term.type("abc");
			await term.waitFor(rows => rows.some(row => row.includes("abc")));
			const rows = term.screen();
			const y = rows.findLastIndex(row => row.includes("abc"));
			const row = rows[y]!;
			const click = (x: number) => {
				term.mouse({ x, y, button: "left" });
				term.mouse({ x, y, button: "left", action: "release" });
			};
			click(row.indexOf("abc"));
			term.type("X");
			await term.waitFor(() => term.frame.composer.text() === "Xabc");
			// The cell left of the text, and the bottom border's corner run on the right.
			const left = row.indexOf("abc") - 1;
			for (const x of row.endsWith("╯") ? [left, row.length - 2, row.length - 1] : [left]) if (x >= 0) click(x);
			term.type("Y");
			await term.waitFor(() => term.frame.composer.text() === "XYabc");
		},
	);

	it("on the band shape a draft equal to the gutter text still clicks onto the text, not the gutter", async () => {
		term.frame.composer.setShape("band", 0);
		term.type("╰");
		await term.waitFor(rows => rows.some(row => row.includes("╰─ ╰")));
		const rows = term.screen();
		const y = rows.findLastIndex(row => row.includes("╰─ ╰"));
		const row = rows[y]!;
		term.mouse({ x: row.lastIndexOf("╰"), y, button: "left" });
		term.mouse({ x: row.lastIndexOf("╰"), y, button: "left", action: "release" });
		term.type("X");
		await term.waitFor(() => term.frame.composer.text() === "X╰");
	});

	it("scrolls a draft taller than the composer with the wheel and follows the caret again on the next key", async () => {
		const composerRow = () => term.screen().findLastIndex(row => row.includes("row"));
		// Over a draft that fits, the wheel scrolls the transcript.
		term.type("row 1");
		await term.waitFor(rows => rows.some(row => row.includes("row 1")));
		term.mouse({ x: 4, y: composerRow(), button: "wheel-up" });
		await term.waitFor(rows => !rows.some(row => row.includes("line 39")));
		term.press("ctrl+end");
		await term.waitFor(rows => rows.some(row => row.includes("line 39")));
		term.frame.composer.setMaxLines(3);
		for (let i = 2; i <= 6; i++) {
			term.press("alt+enter");
			term.type(`row ${i}`);
		}
		await term.waitFor(rows => rows.some(row => row.includes("row 6")) && !rows.some(row => row.includes("row 3")));
		const caret = term.frame.composer.cursor();
		term.mouse({ x: 4, y: composerRow(), button: "wheel-up" });
		term.mouse({ x: 4, y: composerRow(), button: "wheel-up" });
		await term.waitFor(rows => rows.some(row => row.includes("row 2")) && !rows.some(row => row.includes("row 6")));
		expect(term.frame.composer.cursor()).toBe(caret);
		expect(term.screen().some(row => row.includes("line 39"))).toBe(true);
		term.type("!");
		await term.waitFor(rows => rows.some(row => row.includes("row 6!")));
		expect(term.frame.composer.text().endsWith("row 6!")).toBe(true);
	});

	it("leaves the whole transcript on the normal screen at exit without erasing scrollback", async () => {
		await term.frame.shell.stop();
		expect(term.engine.isMainScreen).toBe(true);
		const text = term.text();
		expect(text).toContain("line 0");
		expect(text).toContain("line 39");
		expect(term.memory.output.join("")).not.toContain(ERASE_SCROLLBACK);
	});
});

describe("inline screen mode", () => {
	it("asks for no mouse reports without tui.mouse, so clicks and the wheel over the composer stay the terminal's", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		const term = createModeTerminal({ columns: 60, rows: 16 });
		try {
			await term.start();
			term.type("draft");
			await term.waitFor(() => term.frame.composer.text() === "draft");
			expect(term.memory.output.join("")).not.toMatch(/\x1b\[\?100[0-3]h/);
		} finally {
			await term.frame.shell.stop();
			term.dispose();
			resetSettingsForTest();
		}
	});
});

/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";

describe("createTestTerminal", () => {
	it("routes typing through the focused editor and keys up the focus path", () => {
		const text = signal("");
		const caret = signal(0);
		const submitted: string[] = [];
		const term = createTestTerminal(() => ({
			dock: (
				<col
					onKey={key => {
						if (key.id !== "enter") return false;
						submitted.push(text());
						return true;
					}}
				>
					<editor
						text={text}
						cursor={caret}
						onEdit={edit => {
							text.update(value => value.slice(0, edit.from) + edit.text + value.slice(edit.to));
							caret.set(edit.cursor);
						}}
					/>
				</col>
			),
		}));
		term.focus(term.surface.dock()[0]!.children()[0]!);
		term.type("hi there");
		term.press("enter");
		expect(submitted).toEqual(["hi there"]);
		expect(term.screen().join("\n")).toContain("hi there");
		expect(term.cursor()?.col).toBe(8);
		term.dispose();
	});

	it("paints clocked kinds from the scripted clock", () => {
		const term = createTestTerminal(() => ({ dock: <spinner /> }), { columns: 10, rows: 2, now: 0 });
		const first = term.screen()[0];
		term.tick(80);
		expect(term.screen()[0]).not.toBe(first);
		term.dispose();
	});
});

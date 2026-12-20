/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { anchoredRows } from "@oh-my-pi/pi-tui/driver/images/anchor";
import type { ScreenMode } from "@oh-my-pi/pi-tui/term/backend";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { memoryHost } from "../helpers/ttui1";

let term: TestTerminal;

afterEach(() => term?.dispose());

function mouse(
	row: number,
	col: number,
	button: MouseEvent["button"] = "left",
	action: MouseEvent["action"] = "press",
	mods: MouseEvent["mods"] = [],
): void {
	term.mouse({ row, col, button, action, mods });
}

it("restores images beside a sheet in physical columns but masks overlaps in session columns", async () => {
	const file = "\x1b]1337;File=inline=1;width=2;height=2:AA==\x07";
	const image = anchoredRows(file, 2);
	// The sheet covers session columns [16,48). Only the first image is outside it.
	const lines = [...image.map(row => `  ${row}`), ...image.map(row => " ".repeat(18) + row)];
	await using s = await memoryHost(
		() => ({
			main: <canvas paint={() => lines} />,
			layer: (
				<overlay anchor="top" size="sm" head="sheet">
					<rows lines={["a", "b", "c"]} />
				</overlay>
			),
		}),
		{
			terminal: { columns: 84, rows: 6 },
			host: { screen: () => "fullscreen", sidebar: () => ({ width: 20, render: () => ["agents"] }) },
		},
	);
	const output = s.term.output.join("");
	expect(output).toContain("sheet");
	expect(output).toContain(`\x1b[23G${image[1]}`);
	expect(output.split(file)).toHaveLength(2);
});

it("shifts scrollbar image anchors once as the sidebar resizes and hides", () => {
	const width = signal(10);
	const image = anchoredRows("\x1b]1337;File=inline=1;width=2;height=2:AA==\x07", 2);
	const sixel = '\x1bP9;1;0q"1;1;8;6#1!8~\x1b\\';
	const kitty = "\x1b_Ga=T,f=100;AA==\x1b\\";
	const lines = ["offscreen", ...image.map(row => `  ${row}`), sixel, ` ${kitty}`];
	term = createTestTerminal(() => ({ main: <canvas paint={() => lines} /> }), {
		columns: 80,
		rows: 4,
		screen: () => "fullscreen",
		sidebar: () => ({ width: width(), render: () => ["agents"] }),
	});
	for (const size of [10, 20, 21]) {
		width.set(size);
		term.render();
		const origin = size > 20 ? 0 : size;
		expect(term.rows()[1]).toContain(`\x1b[${origin + 3}G${image[1]}`);
		expect(term.rows()[2]).toContain(`\x1b[${origin + 1}G${sixel}`);
		expect(term.rows()[3]).toContain(`\x1b[${origin + 2}G${kitty}`);
	}
});

it("reserves exact sidebar cells for the whole session, reflows at the 60-column boundary and never prefixes history", () => {
	const width = signal(6);
	const screen = signal<ScreenMode>("fullscreen");
	const full = signal(false);
	term = createTestTerminal(
		() => ({
			main: <canvas paint={cols => [`main ${cols}`, "second", "third"]} />,
			dock: <canvas paint={cols => [`dock ${cols}`]} />,
			layer: () =>
				full() ? (
					<overlay size="full">
						<rows lines={["sheet"]} />
					</overlay>
				) : undefined,
		}),
		{
			columns: 66,
			rows: 4,
			screen,
			sidebar: () => ({
				width: width(),
				render: (cols, rows) => [`${cols}x${rows}`, "\x1b[32m界abcdef"],
			}),
		},
	);
	expect(term.screen()).toEqual(["6x4   main 59", "界abcdsecond", "      third", "      dock 60"]);
	expect(term.rows()[1]).toContain("\x1b[0msecond");
	term.resize(65, 5);
	expect(term.screen()).toEqual(["main 64", "second", "third", "", "dock 65"]);
	width.set(5);
	term.backend.presentPending();
	expect(term.screen()[0]).toBe("5x5  main 59");
	expect(term.screen().at(-1)).toBe("     dock 60");
	full.set(true);
	term.render();
	expect(term.screen()[1]).toContain("sheet");
	expect(Bun.stringWidth(term.screen()[0]!)).toBe(65);
	expect(term.screen().join("\n")).not.toContain("5x5");
	full.set(false);
	screen.set("inline");
	term.render();
	expect(term.screen()).toEqual(["main 65", "second", "third", "dock 65"]);
	screen.set("fullscreen");
	term.render();
	term.backend.flush();
	expect(term.history()).toEqual(["main 65", "second", "third"]);
});

it("routes only sidebar presses to its cells and keeps transcript scrolling, capture and clipboard in document coordinates", () => {
	const events: string[] = [];
	const copied: string[] = [];
	const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
	term = createTestTerminal(() => ({ main: <rows lines={lines} />, dock: <rows lines={["draft"]} /> }), {
		columns: 80,
		rows: 6,
		screen: () => "fullscreen",
		sidebar: () => ({
			width: 12,
			render: () => ["agents"],
			onMouse: ({ row, col, kind }) => events.push(`${kind}:${row}:${col}`),
		}),
		wheelLines: () => 2,
		copySelection: text => copied.push(text),
	});
	mouse(5, 11);
	mouse(5, 11, "left", "release");
	mouse(1, 5, "left", "press", ["ctrl"]);
	mouse(1, 5, "right");
	mouse(0, 0, "wheel-up");
	expect(term.backend.following).toBe(true);
	mouse(5, 12, "wheel-up");
	mouse(1, 11, "wheel-down");
	expect(term.screen()[0]).toStartWith("agents      line 13 ");
	mouse(0, 79);
	expect(term.screen()[0]).toStartWith("agents      line 0 ");
	mouse(0, 79, "left", "release");
	mouse(0, 13);
	mouse(1, 15, "left", "drag");
	mouse(1, 15, "left", "release");
	mouse(0, 17);
	mouse(0, 2, "left", "drag");
	mouse(0, 2, "left", "release");
	expect(copied).toEqual(["ine 0\nline", "line 0"]);
	expect(events).toEqual(["click:5:11", "up:0:0", "down:1:11"]);
});

it("shows a fallback grip until motion arrives, then follows only divider hovers without moving content", () => {
	term = createTestTerminal(() => ({ main: <rows lines={["first", "second", "third"]} /> }), {
		columns: 80,
		rows: 7,
		screen: () => "fullscreen",
		sidebar: () => ({
			width: 6,
			render: (_, height) => Array.from({ length: height }, () => "left │"),
			onResize: width => {
				throw new Error(`hover resized to ${width}`);
			},
		}),
	});
	expect(term.screen()[3]).toBe("left ↔");
	mouse(1, 4, "none", "move");
	expect(term.screen()[3]).toBe("left │");
	mouse(0, 5, "none", "move");
	expect(term.screen().slice(0, 3)).toEqual(["left ┃first", "left ↔second", "left ┃third"]);
	mouse(6, 5, "none", "move");
	expect(term.screen().slice(4)).toEqual(["left ┃", "left ↔", "left ┃"]);
	mouse(6, 6, "none", "move");
	expect(term.screen()[6]).toBe("left │");
});

it("scrolls the unfocused pane under the wheel without reactivating the divider or a lost drag", () => {
	const events: string[] = [];
	const widths: number[] = [];
	const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
	term = createTestTerminal(() => ({ main: <rows lines={lines} /> }), {
		columns: 80,
		rows: 6,
		screen: () => "fullscreen",
		sidebar: () => ({
			width: 10,
			render: () => [],
			onMouse: event => events.push(event.kind),
			onResize: width => widths.push(width),
		}),
	});
	mouse(1, 9, "none", "move");
	mouse(1, 9);
	term.backend.dispatch({ type: "focus", focused: false });
	mouse(1, 9, "wheel-up");
	mouse(1, 3);
	expect(events).toEqual(["up"]);
	expect(term.screen().join("")).not.toContain("↔");
	expect(term.backend.following).toBe(true);
	mouse(1, 10, "wheel-up");
	expect(term.backend.following).toBe(false);
	term.backend.dispatch({ type: "focus", focused: true });
	mouse(1, 13, "left", "drag");
	expect(widths).toEqual([]);
});

it("cancels divider capture when another handler takes the release", () => {
	const widths: number[] = [];
	term = createTestTerminal(() => ({ main: <rows lines={["hello"]} /> }), {
		columns: 80,
		rows: 4,
		screen: () => "fullscreen",
		sidebar: () => ({ width: 10, render: () => [], onResize: width => widths.push(width) }),
		intercept: event => event.type === "mouse" && event.mouse.action === "release",
	});
	mouse(0, 9);
	mouse(0, 12, "left", "drag");
	mouse(0, 12, "left", "release");
	mouse(0, 15, "left", "drag");
	expect(widths).toEqual([13]);
});

it("uses the iTerm2 resize pointer and restores the default when focus leaves", async () => {
	const width = signal(10);
	await using s = await memoryHost(() => ({ main: <rows lines={["text"]} /> }), {
		terminal: { columns: 80, rows: 6, env: { TERM_PROGRAM: "iTerm.app" } },
		host: {
			screen: () => "fullscreen",
			sidebar: () => ({ width: width(), render: () => [], onResize: width.set }),
		},
	});
	s.host.setMouse("drag");
	s.term.feed("\x1b[<35;10;2M");
	expect(s.term.output.join("")).toContain("\x1b]22;sb_h_double_arrow\x1b\\");
	const before = s.term.output.length;
	s.term.feed("\x1b[O");
	expect(s.term.output.slice(before).join("")).toContain("\x1b]22;\x1b\\");
});

it("requests resize pointers only on the divider and restores drag tracking when the sidebar disappears", async () => {
	const visible = signal(true);
	const width = signal(10);
	await using s = await memoryHost(() => ({ main: <rows lines={["text"]} /> }), {
		terminal: { columns: 80, rows: 6 },
		host: {
			screen: () => "fullscreen",
			sidebar: () => (visible() ? { width: width(), render: () => [], onResize: width.set } : undefined),
		},
	});
	s.host.setMouse("drag");
	expect(s.term.output.join("")).toContain("\x1b[?1003h");
	s.term.feed("\x1b[<35;10;2M\x1b[<35;10;4M\x1b[<35;11;4M");
	const output = s.term.output.join("");
	expect(output.split("\x1b]22;ew-resize\x1b\\")).toHaveLength(2);
	expect(output).toContain("\x1b]22;\x1b\\");
	s.term.feed("\x1b[<35;10;4M");
	visible.set(false);
	s.host.presentNow();
	const after = s.term.output.join("").slice(output.length);
	expect(after).toContain("\x1b]22;\x1b\\");
	expect(after).toContain("\x1b[?1003l\x1b[?1002h");
});

it("captures the divider across both panes, including same-key remounts before repaint and the release cell", () => {
	const widths: number[] = [];
	const clicks: string[] = [];
	const width = signal(10);
	term = createTestTerminal(
		() => ({
			main: (
				<canvas
					paint={cols => [`main ${cols}`]}
					onMouse={event => {
						clicks.push(event.action);
						return true;
					}}
				/>
			),
		}),
		{
			columns: 80,
			rows: 4,
			screen: () => "fullscreen",
			sidebar: () => {
				const mounted = width();
				return {
					key: "agents",
					width: mounted,
					render: () => [`${mounted}`],
					onMouse: event => clicks.push(event.kind),
					onResize: next => {
						expect(width()).toBe(mounted);
						widths.push(next);
						width.set(next);
					},
				};
			},
		},
	);
	mouse(0, 8);
	mouse(0, 9, "wheel-up");
	mouse(0, 9);
	mouse(0, 9, "left", "release");
	mouse(3, 9);
	for (const col of [13, 15, 79, 78])
		term.backend.dispatch({ type: "mouse", mouse: { row: 0, col, button: "left", action: "drag", mods: [] } });
	term.render();
	expect(term.screen()[0]).toBe(`20${" ".repeat(17)}┃main 59`);
	mouse(2, 6, "left", "drag");
	mouse(0, 11, "none", "release");
	mouse(0, 15, "left", "drag");
	expect(widths).toEqual([14, 16, 20, 7, 12]);
	expect(clicks).toEqual(["click", "up", "drag"]);
	expect(term.screen()[0]).toBe(`12${" ".repeat(10)}main 67`);
});

it("never resizes on modified presses, lost releases, focus loss or terminal clipping", () => {
	const widths: number[] = [];
	const copied: string[] = [];
	term = createTestTerminal(() => ({ main: <rows lines={["hello"]} /> }), {
		columns: 80,
		rows: 4,
		screen: () => "fullscreen",
		sidebar: () => ({ width: 10, render: () => [], onResize: width => widths.push(width) }),
		copySelection: text => copied.push(text),
	});
	mouse(0, 9, "left", "press", ["ctrl"]);
	mouse(0, 13, "left", "drag");
	mouse(0, 9, "right");
	mouse(0, 14, "right", "drag");
	mouse(0, 9);
	mouse(0, 12, "none", "move");
	mouse(0, 13, "left", "drag");
	mouse(0, 9);
	term.backend.dispatch({ type: "focus", focused: false });
	term.backend.dispatch({ type: "focus", focused: true });
	mouse(0, 12, "left", "drag");
	mouse(0, 9);
	term.resize(69, 4);
	term.resize(80, 4);
	mouse(0, 12, "left", "drag");
	mouse(0, 9);
	mouse(0, 14);
	mouse(0, 9, "left", "drag");
	mouse(0, 9, "left", "release");
	expect(widths).toEqual([]);
	expect(copied).toEqual(["hello"]);
});

it("does not transfer a drag to a replacement sidebar or resume it after a modal", () => {
	const key = signal("first");
	const modal = signal(false);
	const widths: number[] = [];
	term = createTestTerminal(
		() => ({
			main: <rows lines={["top"]} />,
			layer: () =>
				modal() ? (
					<overlay modal>
						<rows lines={["dialog"]} />
					</overlay>
				) : undefined,
		}),
		{
			columns: 80,
			rows: 4,
			screen: () => "fullscreen",
			sidebar: () => ({ key: key(), width: 10, render: () => [], onResize: width => widths.push(width) }),
		},
	);
	mouse(0, 9);
	key.set("second");
	mouse(0, 12, "left", "drag"); // queued before repaint
	mouse(0, 9);
	modal.set(true);
	term.render();
	mouse(0, 9);
	modal.set(false);
	term.render();
	mouse(0, 12, "left", "drag");
	mouse(0, 9);
	mouse(0, 0, "left", "drag");
	mouse(0, 0, "left", "release");
	expect(widths).toEqual([1]);
});

it("offsets transcript and dock hits but blocks sidebar and underlying widgets before and during a modal", () => {
	const modal = signal(false);
	const hits: string[] = [];
	const hit = (where: string) => (event: MouseEvent) => {
		hits.push(`${where}:${event.col}`);
		return true;
	};
	term = createTestTerminal(
		() => ({
			main: <canvas paint={() => ["top"]} onMouse={hit("main")} />,
			dock: <canvas paint={() => ["bottom"]} onMouse={hit("dock")} />,
			layer: () =>
				modal() ? (
					<overlay modal>
						<rows lines={["dialog"]} />
					</overlay>
				) : undefined,
		}),
		{
			columns: 80,
			rows: 7,
			screen: () => "fullscreen",
			sidebar: () => ({ width: 10, render: () => ["left"], onMouse: () => hits.push("sidebar") }),
		},
	);
	mouse(0, 10);
	mouse(6, 79);
	mouse(0, 9);
	modal.set(true);
	mouse(0, 9); // queued against the previous frame
	mouse(0, 9);
	mouse(6, 0, "wheel-down");
	mouse(0, 10);
	modal.set(false);
	term.render();
	mouse(6, 10);
	expect(hits).toEqual(["main:0", "dock:69", "sidebar", "dock:0"]);
});

it("shifts the composer and search caret once and hits search controls at the physical right edge", () => {
	const visible = signal(false);
	term = createTestTerminal(
		() => ({ main: <rows lines={["one", "another one"]} />, dock: <input text="draft" cursor={3} /> }),
		{
			columns: 80,
			rows: 5,
			screen: () => "fullscreen",
			sidebar: () => (visible() ? { width: 12, render: () => ["one"] } : undefined),
		},
	);
	term.focus(term.surface.dock()[0]!);
	const caret = term.cursor()!;
	visible.set(true);
	term.render();
	expect(term.cursor()).toEqual({ row: 4, col: caret.col + 12 });
	term.backend.openSearch();
	term.type("one");
	expect(term.screen()[4]).toContain("1/2");
	expect(term.cursor()?.col).toBe(term.screen()[4]!.indexOf("one") + 3);
	mouse(4, 79);
	expect(term.screen()[4]).toContain("2/2");
	term.press("escape");
	visible.set(false);
	term.render();
	expect(term.cursor()).toEqual(caret);
});

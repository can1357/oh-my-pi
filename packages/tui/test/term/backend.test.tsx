/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import { anchoredRows, RESERVED_ROW } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { createSurface, type Surface, type SurfaceTemplate, settle } from "@oh-my-pi/pi-tui/surface";
import { TermBackend, type TermBackendOptions } from "@oh-my-pi/pi-tui/term/backend";
import { CARET_MARK, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";

import { Vt } from "../driver-output/vt";
import { FakeDriver, lines } from "../helpers/ttui1";

/** Backends a test started: stopped, and their surfaces disposed, after it. */
const started: { backend: TermBackend; surface: Surface }[] = [];
afterEach(() => {
	for (const { backend, surface } of started.splice(0)) {
		backend.stop();
		surface.dispose();
	}
	vi.useRealTimers();
});

type MountOptions = Partial<Omit<TermBackendOptions, "surface" | "driver">> & { readonly rows?: number };

/** A started backend over a {@link FakeDriver}; `render` paints and returns the viewport. */
function mount(template: () => SurfaceTemplate, { rows, ...options }: MountOptions = {}) {
	const driver = new FakeDriver();
	driver.resetReplays = true;
	if (rows) driver.rows = rows;
	const surface = createSurface(template);
	const backend = new TermBackend({ surface, driver, theme: () => PLAIN_THEME, separator: () => 0, ...options });
	backend.start();
	started.push({ backend, surface });
	const render = (): string[] => {
		backend.renderNow();
		return driver.viewport;
	};
	return { driver, surface, backend, render };
}

const IMAGE = anchoredRows("\x1b]1337;File=inline=1;width=2;height=3:AA==\x07", 3);
const R = RESERVED_ROW;

/** Rows painted verbatim; `term.stable` rows are final (negative: all but that many). */
defineRolePainter("rows", "test.image", node => {
	const { lines: rows, term } = node.props() as { lines: readonly string[]; term?: { stable?: number } };
	const stable = term?.stable;
	if (stable === undefined) return { rows };
	return { rows, stable: stable < 0 ? rows.length + stable : stable };
});

describe("TermBackend animation", () => {
	it("keeps ticking past identical output and presents cursor-only changes", () => {
		vi.useFakeTimers();
		const start = Date.now();
		const active = signal(false);
		defineRolePainter("rows", "test.clock-caret", (_node, cx) => {
			const elapsed = active() ? cx.now() - start : 0;
			return { rows: ["spin"], cursor: { row: 0, col: Math.floor(elapsed / 160) % 4 } };
		});
		const { driver } = mount(() => ({ dock: <rows role="test.clock-caret" lines={[]} /> }), {
			spinnerInterval: 80,
		});
		active.set(true); // Starts reading the clock, but the caret is still at 0.
		vi.advanceTimersByTime(80);
		expect(driver.frames.length).toBe(1);
		vi.advanceTimersByTime(80);
		expect(driver.frames.length).toBe(2);
		expect(driver.frames.at(-1)?.cursor).toEqual({ row: 0, col: 1 });
	});

	it("carries the current animation in a content frame instead of drawing the old tick immediately after it", () => {
		vi.useFakeTimers();
		const start = Date.now();
		defineRolePainter("rows", "test.running-clock", (_node, cx) => ({ rows: [String(cx.now() - start)] }));
		const { driver, render } = mount(() => ({ dock: <rows role="test.running-clock" lines={[]} /> }), {
			spinnerInterval: 80,
		});
		vi.advanceTimersByTime(79);
		expect(render()).toEqual(["79"]);
		vi.advanceTimersByTime(1);
		expect(driver.frames.length).toBe(2);
		vi.advanceTimersByTime(79);
		expect(driver.viewport).toEqual(["159"]);
	});

	it("picks spinner frames at the spinner interval, re-read when it changes; a 0 interval stills them", () => {
		vi.useFakeTimers({ now: 0 });
		const interval = signal(250);
		const { driver, render } = mount(() => ({ dock: <spinner /> }), { spinnerInterval: interval });
		const frames = PLAIN_THEME.symbols.spinnerFrames;
		expect(render()).toEqual([frames[0]]);
		// Ticks land at 80, 160, 240: still inside the first 250 ms frame.
		vi.advanceTimersByTime(240);
		expect(driver.viewport).toEqual([frames[0]]);
		vi.advanceTimersByTime(80);
		expect(driver.viewport).toEqual([frames[1]]);
		interval.set(0);
		expect(render()).toEqual([frames[0]]);
		const presented = driver.frames.length;
		vi.advanceTimersByTime(1_000);
		expect(driver.frames.length).toBe(presented);
	});

	it("keeps other clock readers at the default tick under a slow spinner interval", () => {
		vi.useFakeTimers({ now: 0 });
		defineRolePainter("rows", "test.slow-spinner-clock", (_node, cx) => ({ rows: [String(cx.now())] }));
		const { driver, render } = mount(() => ({ dock: <rows role="test.slow-spinner-clock" lines={[]} /> }), {
			spinnerInterval: 1_000,
		});
		render();
		vi.advanceTimersByTime(80);
		expect(driver.viewport).toEqual(["80"]);
	});

	it("keeps ticking an animation that starts between frames", async () => {
		// The welcome intro: a cached block repaints, reading the clock, the moment its start is set.
		let clockReads = 0;
		defineRolePainter("canvas", "test.intro", (node, cx) => {
			if ((node.props() as { term?: { running?: boolean } }).term?.running !== true) {
				return { rows: ["still"], width: 5 };
			}
			clockReads++;
			return { rows: [`t${cx.now()}`], width: 20 };
		});
		const running = signal(false);
		const { driver, backend } = mount(
			() => ({ main: <canvas role="test.intro" paint={() => []} term={() => ({ running: running() })} /> }),
			{ spinnerInterval: 5 },
		);
		running.set(true);
		await Bun.sleep(100);
		backend.stop();
		expect(clockReads).toBeGreaterThan(3);
		expect(new Set(driver.frames.map(frame => frame.viewport.join("\n"))).size).toBeGreaterThan(3);
	});
});

describe("TermBackend marked carets", () => {
	// A search keeps its caret above the field being typed into.
	const rows = [`${CARET_MARK}\x1b[7m \x1b[27m`, `ね${CARET_MARK}\x1b[7m \x1b[27m`];

	it("puts the cursor on the last one of a layer, under no modal sheet", () => {
		const sheet = signal(false);
		const term = createTestTerminal(
			() => ({
				layer: [
					<overlay size="full">
						<rows role="test.image" lines={rows} />
					</overlay>,
					() => sheet() && <overlay modal>help</overlay>,
				],
			}),
			{ columns: 12, rows: 4 },
		);
		try {
			term.render();
			// Past the sheet's own frame, a row and two cells.
			expect(term.cursor()).toEqual({ row: 2, col: 4 });
			sheet.set(true);
			term.render();
			expect(term.cursor()).toBeNull();
		} finally {
			term.dispose();
		}
	});

	it("skips one below the screen, and all of them without a hardware cursor", () => {
		const hardwareCursor = signal(true);
		const term = createTestTerminal(
			() => ({ layer: <rows role="test.image" lines={[rows[0]!, "", "", rows[1]!]} /> }),
			{ columns: 12, rows: 3, hardwareCursor },
		);
		try {
			term.render();
			expect(term.cursor()).toEqual({ row: 0, col: 0 });
			hardwareCursor.set(false);
			term.render();
			expect(term.cursor()).toBeNull();
		} finally {
			term.dispose();
		}
	});

	it.each(["inline", "fullscreen"] as const)("puts the cursor on the last one of an %s dock", screen => {
		const term = createTestTerminal(() => ({ dock: <rows role="test.image" lines={rows} /> }), {
			columns: 12,
			rows: 4,
			screen: () => screen,
		});
		try {
			term.render();
			expect(term.cursor()).toEqual({ row: screen === "inline" ? 1 : 3, col: 2 });
		} finally {
			term.dispose();
		}
	});
});

describe("TermBackend main surface", () => {
	it("redraws the dock without reading retired blocks and replays the surviving prefix after removal", () => {
		const dock = signal(["idle"]);
		const tail = signal(["t0"]);
		const surface = createSurface(() => ({
			main: [<rows lines={["a"]} />, <rows lines={["b"]} />, <rows lines={tail} />],
			dock: <rows lines={dock} />,
		}));
		const nodes = surface.main();
		settle(nodes[0]!);
		settle(nodes[1]!);
		let reads = 0;
		const observed = nodes.slice();
		Object.defineProperty(observed, 0, {
			get() {
				reads++;
				return nodes[0]!;
			},
		});
		const main = signal<readonly UiNode[]>(observed);
		const driver = new FakeDriver();
		driver.rows = 3;
		driver.ack = false;
		const backend = new TermBackend({
			surface: { ...surface, main },
			driver,
			theme: () => PLAIN_THEME,
			separator: () => 0,
		});
		started.push({ backend, surface });
		backend.start();
		expect(driver.history).toEqual([]);
		driver.ack = true;
		backend.renderNow();
		backend.renderNow();
		expect(driver.history).toEqual(["a"]);
		expect(reads).toBeGreaterThan(0);

		reads = 0;
		dock.set(["\x1b[32mready\x1b[0m"]);
		backend.renderNow();
		expect(reads).toBe(0);
		expect(driver.frames.at(-1)?.viewport).toEqual(["b", "t0", "\x1b[32mready\x1b[0m"]);

		tail.set(["t0", "t1"]);
		backend.renderNow();
		backend.renderNow();
		expect(driver.transcript).toEqual(["a", "b", "t0", "t1", "ready"]);

		main.set(nodes.slice(1));
		backend.renderNow();
		expect(driver.frames.at(-1)?.history?.kind).toBe("replay");
		expect(driver.transcript).toEqual(["b", "t0", "t1", "ready"]);
	});

	it("moves settled rows into history exactly once, only the rows the live tail cannot fit", () => {
		const a = signal(lines("a", 4));
		const b = signal(lines("b", 4));
		const { driver, surface, render } = mount(() => ({
			main: [<rows key="a" lines={a} />, <rows key="b" lines={b} />],
		}));
		// 8 rows in a 6-row viewport, nothing settled: the tail shows, nothing retires.
		expect(render()).toEqual(["a2", "a3", "b0", "b1", "b2", "b3"]);
		expect(driver.history).toEqual([]);

		// Settled: the two rows that scroll away go into history, the rest of `a` stays live.
		settle(surface.main()[0]!);
		expect(render()).toEqual(["a2", "a3", "b0", "b1", "b2", "b3"]);
		expect(driver.history).toEqual(["a0", "a1"]);
		render();
		expect(driver.history).toEqual(["a0", "a1"]);

		// Its live rows still repaint (a tool card collapsing below the rows already in history).
		a.set(["a0", "a1", "A2"]);
		expect(render()).toEqual(["A2", "b0", "b1", "b2", "b3"]);
		expect(driver.history).toEqual(["a0", "a1"]);

		// Once nothing of it fits, the rest retires, exactly once.
		b.set(lines("b", 6));
		expect(render()).toEqual(lines("b", 6));
		expect(driver.history).toEqual(["a0", "a1", "A2"]);
	});

	it("moves a streaming answer's stable rows into history before it settles", () => {
		const text = signal("one\n\ntwo\n\nthree\n\nfour");
		const { driver, surface, render } = mount(() => ({ main: <md key="answer" text={text} stream /> }));
		driver.rows = 4;
		// "one", "", "two", "", "three", "", "four": stable through "three"'s paragraph break.
		expect(render()).toEqual(["", "three", "", "four"]);
		expect(driver.history).toEqual(["one", "", "two"]);

		text.set(`${text()}\n\nfive`);
		expect(render()).toEqual(["", "four", "", "five"]);
		expect(driver.history).toEqual(["one", "", "two", "", "three"]);

		// Settled, it still gives up only the rows that do not fit, after those already in history.
		text.set(`${text()}\n\nsix`);
		settle(surface.main()[0]!);
		expect(render()).toEqual(["", "five", "", "six"]);
		expect(driver.history).toEqual(["one", "", "two", "", "three", "", "four"]);
	});

	it.each(["internal", "compaction"])("keeps the dock on the last row after replay (%s)", replay => {
		const compacted = signal(false);
		const tail = signal(["summary"]);
		const { driver, surface, backend, render } = mount(() => ({
			main: () =>
				compacted() ? (
					<rows key="summary" lines={tail} />
				) : (
					[<rows key="old" lines={lines("old", 7)} />, <rows key="live" lines={lines("live", 5)} />]
				),
			dock: <rows key="dock" lines={["dock"]} />,
		}));
		settle(surface.main()[0]!);
		expect(render()).toEqual([...lines("live", 5), "dock"]);
		expect(driver.history).toEqual(lines("old", 7));

		compacted.set(true);
		// Removing a retired block triggers the backend's own replay on the next render.
		if (replay === "compaction") {
			// Both Transcript.retain and /compact request a replay of the same transcript.
			backend.replayHistory({ preserveDock: true });
			backend.replayHistory({ preserveDock: true });
		}
		expect(render()).toEqual(["summary", "", "", "", "", "dock"]);
		expect(driver.frames.at(-1)?.history?.kind).toBe("replay");
		expect(driver.history).toEqual([]);

		tail.set(["summary", "next"]);
		expect(render()).toEqual(["summary", "next", "", "", "", "dock"]);
		expect(driver.history).toEqual([]);
		driver.resetDisplay();
		expect(render()).toEqual(["summary", "next", "dock"]);
	});

	it("keeps a compacted inline dock on the resized screen after a ConPTY rebuild", async () => {
		defineRolePainter("rows", "test.resize-dock", () => ({ rows: ["dock"], cursor: { row: 0, col: 2 } }));
		const driver = new FakeDriver();
		const vt = new Vt({
			columns: driver.columns,
			rows: driver.rows,
			hostOwnsGrid: () => true,
			canReplay: () => true,
			onInvalidate: (request, cause) => {
				if (request === "replay") driver.replay(cause);
			},
		});
		driver.present = frame => vt.present(frame);
		driver.resetDisplay = () => vt.writer.resetDisplay();
		const retired = signal(false);
		const tail = signal(["start"]);
		const surface = createSurface(() => ({
			main: () => [
				...(retired() ? [<rows key="past" lines={lines("past", 9)} />] : []),
				<text key="tail" text={() => tail().join("\n")} />,
			],
			dock: <rows key="dock" role="test.resize-dock" lines={[]} />,
		}));
		const backend = new TermBackend({ surface, driver, theme: () => PLAIN_THEME, separator: () => 0 });
		const setSize = (cols: number, rows: number) => {
			driver.columns = cols;
			driver.rows = rows;
			vt.resize(cols, rows);
			backend.renderNow();
		};
		const resize = async (cols: number, rows: number) => {
			setSize(cols, rows);
			await vt.settle();
			backend.renderNow();
		};
		backend.start();
		started.push({ backend, surface });
		await resize(22, 8);
		expect(vt.screen().slice(0, 3)).toEqual(["start", "dock", ""]);
		// A drag can briefly fit only these two rows; borrowed frames do not pin a short session.
		setSize(22, 2);
		await resize(22, 8);
		expect(vt.screen().slice(0, 3)).toEqual(["start", "dock", ""]);
		retired.set(true);
		tail.set([...lines("live", 8), "long unbroken marker wrap"]);
		backend.renderNow();
		for (const node of surface.main()) settle(node);
		backend.renderNow();
		const text = [...lines("past", 9), ...tail(), "dock"].join("").replaceAll(" ", "");
		for (const [cols, rows] of [
			[12, 5],
			[25, 10],
		] as const) {
			await resize(cols, rows);
			expect(vt.transcript().join("").replaceAll(" ", "")).toBe(text);
			expect(vt.screen().at(-1)).toBe("dock");
		}

		retired.set(false);
		tail.set(["summary"]);
		backend.replayHistory({ preserveDock: true });
		backend.replayHistory({ preserveDock: true });
		backend.renderNow();
		expect(vt.screen().at(-1)).toBe("dock");
		for (const [cols, rows] of [
			[13, 5],
			[13, 10],
			[26, 7],
			[18, 7],
		] as const) {
			await resize(cols, rows);
			expect(vt.screen().at(-1)).toBe("dock");
			expect(vt.term.cursor.y).toBe(rows - 1);
			expect(vt.transcript().filter(Boolean)).toEqual(["summary", ...tail().slice(1), "dock"]);
			tail.set(["summary", "next"]);
			backend.renderNow();
			expect(vt.screen().at(-1)).toBe("dock");
		}
		// A reset while the resize burst is settling also starts fresh.
		driver.rows++;
		vt.resize(driver.columns, driver.rows);
		backend.replayHistory();
		backend.renderNow();
		await vt.settle();
		backend.renderNow();
		expect(vt.screen().slice(0, 4)).toEqual(["summary", "next", "dock", ""]);
		await resize(17, 8);
		expect(vt.screen().slice(0, 4)).toEqual(["summary", "next", "dock", ""]);
	});

	it("lets a dock the surface stops holding rise under the transcript", () => {
		const driver = new FakeDriver();
		driver.rows = 6;
		const vt = new Vt({ columns: driver.columns, rows: driver.rows });
		driver.present = frame => vt.present(frame);
		const panel = signal(lines("p", 3));
		const hold = signal(true);
		const surface = createSurface(() => ({
			main: [<rows key="a" lines={lines("a", 8)} />],
			dock: [<rows key="panel" lines={panel} />, <rows key="dock" lines={["dock"]} />],
			holdDock: hold,
		}));
		const backend = new TermBackend({ surface, driver, theme: () => PLAIN_THEME, separator: () => 0 });
		backend.start();
		started.push({ backend, surface });
		settle(surface.main()[0]!);
		backend.renderNow();
		expect(vt.screen()).toEqual(["a6", "a7", "p0", "p1", "p2", "dock"]);

		// Held (a turn runs): the panel's rows stay blank over the dock.
		panel.set([]);
		backend.renderNow();
		expect(vt.screen()).toEqual(["a6", "a7", "", "", "", "dock"]);
		// Released: the dock rises under the transcript, the rows it left blank below it.
		hold.set(false);
		backend.renderNow();
		expect(vt.screen()).toEqual(["a6", "a7", "dock", "", "", ""]);
		// Growing back takes those rows first: the transcript does not scroll.
		panel.set(lines("p", 2));
		backend.renderNow();
		expect(vt.screen()).toEqual(["a6", "a7", "p0", "p1", "dock", ""]);
		expect(vt.transcript()).toEqual([...lines("a", 8), "p0", "p1", "dock"]);
	});

	it("keeps the dock at the bottom once the viewport filled the screen", () => {
		const tool = signal(lines("t", 5));
		const sheet = signal(false);
		const { driver, surface, render } = mount(() => ({
			main: [<rows key="a" lines={lines("a", 2)} />, <rows key="tool" lines={tool} />],
			dock: <rows key="dock" lines={["dock"]} />,
			layer: () =>
				sheet() ? (
					<overlay key="sheet" size="full">
						<rows key="body" lines={["sheet"]} />
					</overlay>
				) : null,
		}));
		// 7 live rows in 5: both blocks still run, each keeps a row and the newer the rest.
		expect(driver.viewport).toEqual(["a1", "t1", "t2", "t3", "t4", "dock"]);

		// The tool's output collapses: blank rows hold the dock where it was.
		tool.set(["t0"]);
		expect(render()).toEqual(["a0", "a1", "t0", "", "", "dock"]);
		// The padding is no live content: a settled block does not retire for it.
		settle(surface.main()[0]!);
		render();
		expect(driver.history).toEqual([]);
		// A fullscreen layer leaves the normal screen as it was: closing it keeps the dock in place.
		sheet.set(true);
		render();
		expect(driver.frames.at(-1)!.fullscreen).toBeDefined();
		sheet.set(false);
		expect(render()).toEqual(["a0", "a1", "t0", "", "", "dock"]);

		// An explicit display reset releases the pin. This driver also resizes without rebuilding history.
		driver.replay();
		expect(render()).toEqual(["a0", "a1", "t0", "dock"]);
		tool.set(lines("t", 5));
		render();
		tool.set(["t0"]);
		expect(render().length).toBe(6);
		driver.rows = 8;
		expect(render()).toEqual(["t0", "dock"]);
	});

	it.each([
		[
			"a transcript taller than the screen, through a fullscreen layer",
			8,
			3,
			"layer",
			["a7", "t0", "p0", "p1", "p2", "dock"],
			["a4", "a5", "a6", "a7", "t0", "dock"],
		],
		[
			"a short transcript, through a fullscreen layer",
			2,
			2,
			"layer",
			["a0", "a1", "t0", "p0", "p1", "dock"],
			["a0", "a1", "t0", "dock"],
		],
		[
			"a short history, in a frame that already replays",
			2,
			4,
			"replay",
			["t0", "p0", "p1", "p2", "p3", "dock"],
			["x0", "a0", "a1", "t0", "dock"],
		],
	] as const)("a dismissed dock panel leaves no blank rows under %s", (_name, count, panelRows, via, open, closed) => {
		const panel = signal(lines("p", panelRows));
		const sheet = signal(false);
		// A block inserted above settled ones makes the renderer replay history.
		const inserted = signal(false);
		const { surface, backend, render } = mount(() => ({
			main: () => [
				...(inserted() ? [<rows key="x" lines={["x0"]} />] : []),
				<rows key="a" lines={lines("a", count)} />,
				<rows key="tool" lines={["t0"]} />,
			],
			dock: [<rows key="panel" lines={panel} />, <rows key="dock" lines={["dock"]} />],
			layer: () =>
				sheet() ? (
					<overlay key="sheet" size="full">
						<rows key="body" lines={["sheet"]} />
					</overlay>
				) : null,
		}));
		settle(surface.main()[0]!);
		expect(render()).toEqual([...open]);

		panel.set([]);
		backend.replayHistory({ ifHeld: true });
		if (via === "layer") {
			// Dismissed for a fullscreen layer (/btw history): the decision waits for the normal screen.
			sheet.set(true);
			render();
			sheet.set(false);
		} else {
			inserted.set(true);
			settle(surface.main()[0]!);
		}
		render();
		expect(render()).toEqual([...closed]);
	});

	it("does not replay for a dismissed dock panel whose rows the transcript took", () => {
		const panel = signal(lines("p", 3));
		const tool = signal(["t0"]);
		const { driver, surface, backend, render } = mount(() => ({
			main: [<rows key="a" lines={lines("a", 8)} />, <rows key="tool" lines={tool} />],
			dock: [<rows key="panel" lines={panel} />, <rows key="dock" lines={["dock"]} />],
		}));
		settle(surface.main()[0]!);
		expect(render()).toEqual(["a7", "t0", "p0", "p1", "p2", "dock"]);

		const frames = driver.frames.length;
		panel.set([]);
		tool.set(lines("t", 4));
		backend.replayHistory({ ifHeld: true });
		render();
		expect(render()).toEqual(["a7", "t0", "t1", "t2", "t3", "dock"]);
		expect(driver.frames.slice(frames).some(frame => frame.history?.kind === "replay")).toBe(false);
	});

	it("hides live rows under a covering dock popup instead of retiring them", () => {
		// A composer whose completion popup (its last rows) draws over the transcript.
		defineRolePainter("rows", "test.covering", node => {
			const props = node.props() as { lines: readonly string[]; term: { covering: number } };
			return { rows: props.lines, covering: props.term.covering };
		});
		const popup = signal(false);
		const { driver, surface, render } = mount(() => ({
			main: [<rows key="a" lines={lines("a", 3)} />, <rows key="b" lines={lines("b", 2)} />],
			dock: () => (
				<rows
					key="composer"
					role="test.covering"
					lines={popup() ? ["> /x", "p0", "p1"] : ["> /x"]}
					term={{ covering: popup() ? 2 : 0 }}
				/>
			),
		}));
		settle(surface.main()[0]!);
		expect(render()).toEqual([...lines("a", 3), "b0", "b1", "> /x"]);

		// The popup draws over the transcript: nothing retires, the rows under it come back when it closes.
		popup.set(true);
		expect(render()).toEqual(["a2", "b0", "b1", "> /x", "p0", "p1"]);
		popup.set(false);
		expect(render()).toEqual([...lines("a", 3), "b0", "b1", "> /x"]);
		expect(driver.history).toEqual([]);
	});

	it("leaves out a live image whose first row the viewport cuts off, until that row fits again", () => {
		const dock = signal(lines("d", 3));
		const { driver, backend } = mount(() => ({
			main: <rows key="reply" role="test.image" lines={["a0", ...IMAGE, "a1"]} />,
			dock: <rows key="dock" lines={dock} />,
		}));
		const main = () => driver.frames.at(-1)!.viewport.slice(0, -dock().length);
		// Three rows for five: the tail shows, and its last image row would move up into the dock.
		expect(main()).toEqual([R, R, "a1"]);
		dock.set(lines("d", 2));
		backend.renderNow();
		expect(main()).toEqual([...IMAGE, "a1"]);
	});

	// The stable head (through the image's first row) goes to history over a full screen: that row is off
	// the screen, so the live image (and a later batch cut through it) would draw from the top row, over the
	// rows below. Later batches leave it out too: when the rows after the head retire, or the flush retires the rest.
	it.each([
		{ after: "rows after the head retire", stable: -3, flush: false, batch: [R, R, "t0", "t1"] },
		{ after: "flush retires the block", stable: 3, flush: true, batch: [R, R, "t0", "t1", "t2"] },
	])("leaves out a live image whose head went to history, also when the $after", ({ stable, flush, batch }) => {
		const reply = signal(["h0", "h1", ...IMAGE, "t0", "t1", "t2"]);
		const { driver, backend } = mount(() => ({
			main: <rows key="reply" role="test.image" lines={reply} term={{ stable }} />,
			dock: <rows key="dock" lines={["dock"]} />,
		}));
		expect(driver.history).toEqual(["h0", "h1", ""]);
		expect(driver.frames.at(-1)!.history?.rows).toEqual(["h0", "h1", R]);
		expect(driver.frames.at(-1)!.viewport).toEqual([R, R, "t0", "t1", "t2", "dock"]);
		if (flush) backend.flush();
		else {
			reply.set([...reply(), "t3", "t4", "t5", "t6"]);
			backend.renderNow();
		}
		expect(driver.frames.at(-1)!.history?.rows).toEqual(batch);
	});

	it("keeps leaving out that image once the tail shrinks under a viewport with no dock to hold it down", () => {
		const tail = signal(lines("t", 4));
		const { driver, backend } = mount(() => ({
			main: (
				<rows
					key="reply"
					role="test.image"
					lines={() => ["h0", "h1", "h2", ...IMAGE, ...tail()]}
					term={{ stable: 4 }}
				/>
			),
		}));
		expect(driver.history).toEqual(["h0", "h1", "h2", ""]);
		expect(driver.frames.at(-1)!.viewport.slice(0, 2)).toEqual([R, R]);
		// The viewport shrinks in place: its top stays, so the image's first row is still off the screen.
		tail.set(["t0"]);
		backend.renderNow();
		expect(driver.frames.at(-1)!.viewport).toEqual([R, R, "t0"]);
	});

	/**
	 * A transcript (`a` settled, `b` live) over a dock of an optional cover (a docked report: every
	 * row of it draws over the transcript; a `fittable` or `plain` block takes room from it instead)
	 * and a one-row composer.
	 */
	function covered(
		options: {
			main?: () => unknown;
			fit?: boolean;
			block?: "fittable" | "plain" | (() => "fittable" | "plain");
		} = {},
	) {
		const paints = { count: 0 };
		defineRolePainter("rows", "test.cover", (node, cx) => {
			paints.count++;
			const all = (node.props() as { lines: readonly string[] }).lines;
			// A fitting cover keeps its top rows when the dock gives it a height.
			const rows = options.fit && cx.height !== undefined ? all.slice(0, cx.height) : all;
			const kind = typeof options.block === "function" ? options.block() : options.block;
			if (kind === "plain") return { rows };
			return kind === "fittable" ? { rows, fittable: true } : { rows, covering: rows.length };
		});
		const cover = signal<string[] | undefined>(undefined);
		const mounted = mount(() => ({
			main: (options.main?.() ?? [
				<rows key="a" lines={lines("a", 3)} />,
				<rows key="b" lines={lines("b", 2)} />,
			]) as never,
			dock: () => [
				cover() ? <rows key="cover" role="test.cover" lines={cover()!} /> : null,
				<rows key="composer" lines={[">"]} />,
			],
		}));
		const { driver, surface, backend } = mounted;
		settle(surface.main()[0]!);
		backend.renderNow();
		/** What the terminal shows: the frame's last rows (a taller frame scrolls its top away). */
		const screen = (): string[] => driver.viewport.slice(-driver.rows);
		const show = (rows: string[] | undefined): string[] => {
			cover.set(rows);
			backend.renderNow();
			return screen();
		};
		return { ...mounted, show, screen, paints };
	}

	it("keeps the transcript live under a covering dock block: clipped off the top, whole again once it closes", () => {
		const { driver, show, screen } = covered();
		expect(screen()).toEqual([...lines("a", 3), "b0", "b1", ">"]);
		// The cover takes no room from the transcript: its rows stay live, the top ones clipped.
		expect(show(lines("c", 2))).toEqual(["a2", "b0", "b1", "c0", "c1", ">"]);
		expect(show(lines("c", 4))).toEqual(["b1", ...lines("c", 4), ">"]);
		// A cover taller than the screen shows its bottom.
		expect(show(lines("c", 8))).toEqual([...lines("c", 8).slice(3), ">"]);
		expect(show(undefined)).toEqual([...lines("a", 3), "b0", "b1", ">"]);
		expect(driver.history).toEqual([]);
	});

	it("paints a cover the dock would push off the screen in the rows the rest of the dock leaves it", () => {
		const { show } = covered({ fit: true });
		// Six rows less the composer's one: the cover's top five rows, none of them pushed off the screen.
		expect(show(lines("c", 8))).toEqual([...lines("c", 5), ">"]);
	});

	it("paints a fittable dock block in the rows the rest of the dock leaves it", () => {
		const { driver, show } = covered({ fit: true, block: "fittable" });
		expect(show(lines("c", 8))).toEqual([...lines("c", 5), ">"]);
		// It takes room from the transcript: the settled rows it pushes off go into history.
		expect(driver.history).toEqual(lines("a", 3));
	});

	it("leaves any other dock block at its natural height when the dock overflows, painted once", () => {
		const { show, paints } = covered({ fit: true, block: "plain" });
		const before = paints.count;
		expect(show(lines("c", 8))).toEqual([...lines("c", 8).slice(3), ">"]);
		expect(paints.count - before).toBe(1);
	});

	it("gives a block that is no longer fittable its natural height back", () => {
		const kind = signal<"fittable" | "plain">("fittable");
		const { backend, show, screen, paints } = covered({ fit: true, block: kind });
		expect(show(lines("c", 8))).toEqual([...lines("c", 5), ">"]);
		kind.set("plain");
		backend.renderNow();
		expect(screen()).toEqual([...lines("c", 8).slice(3), ">"]);
		// Later frames keep it at its natural height, painted once each.
		const before = paints.count;
		expect(show(lines("c", 9))).toEqual([...lines("c", 9).slice(4), ">"]);
		expect(paints.count - before).toBe(1);
	});

	it("retires under a cover only what the screen without it cannot fit", () => {
		const b = signal(lines("b", 2));
		const { driver, backend, show, screen } = covered({
			main: () => [<rows key="a" lines={lines("a", 3)} />, <rows key="b" lines={b} />],
		});
		show(lines("c", 2));
		// The transcript outgrows the rows the composer leaves it: the settled head retires as it would uncovered.
		b.set(lines("b", 4));
		backend.renderNow();
		expect(screen()).toEqual(["b1", "b2", "b3", "c0", "c1", ">"]);
		expect(driver.history).toEqual(["a0", "a1"]);
		expect(show(undefined)).toEqual(["a2", ...lines("b", 4), ">"]);
		expect(driver.history).toEqual(["a0", "a1"]);
	});

	it("follows a resize while covered", () => {
		const { driver, backend, show, screen } = covered();
		show(lines("c", 2));
		// Shorter: the rows the screen no longer fits beside the composer retire, the cover still clips the rest.
		driver.rows = 4;
		backend.renderNow();
		expect(screen()).toEqual(["b1", "c0", "c1", ">"]);
		expect(driver.history).toEqual(["a0", "a1"]);
		// Taller: the live rows show whole again above the cover.
		driver.rows = 8;
		backend.renderNow();
		expect(screen()).toEqual(["a2", "b0", "b1", "c0", "c1", ">"]);
		expect(driver.history).toEqual(["a0", "a1"]);
		expect(show(undefined)).toEqual(["a2", "b0", "b1", ">"]);
	});

	it("gives a cover a fixed height only while the dock overflows; its last run is the block on screen", () => {
		// A painter that fills whatever height it is given, as `cx.height` allows.
		const heights: (number | undefined)[] = [];
		defineRolePainter("rows", "test.fill", (node, cx) => {
			heights.push(cx.height);
			const own = (node.props() as { lines: readonly string[] }).lines;
			const rows = cx.height === undefined ? own : own.slice(0, cx.height);
			return { rows, covering: rows.length };
		});
		const cover = signal(lines("c", 4));
		const dock = signal(lines("d", 3));
		const { driver, render } = mount(() => ({
			dock: () => [<rows key="cover" role="test.fill" lines={cover()} />, <rows key="dock" lines={dock} />],
		}));
		const screen = () => render().slice(-driver.rows);
		expect(screen()).toEqual([...lines("c", 3), ...lines("d", 3)]);
		expect(heights.at(-1)).toBe(3);
		// Room for the whole cover: its natural height, not a fixed one.
		dock.set(lines("d", 1));
		expect(render().slice(-5)).toEqual([...lines("c", 4), "d0"]);
		expect(heights.at(-1)).toBeUndefined();
		dock.set(lines("d", 3));
		expect(screen()).toEqual([...lines("c", 3), ...lines("d", 3)]);
		expect(heights.at(-1)).toBe(3);
		expect(screen()).toEqual([...lines("c", 3), ...lines("d", 3)]);
		expect(heights.at(-1)).toBe(3);
		// The cover itself shrinks to fit: natural height again, and an unchanged frame runs no painter.
		cover.set(["c0"]);
		expect(screen().filter(row => row !== "")).toEqual(["c0", ...lines("d", 3)]);
		expect(heights.at(-1)).toBeUndefined();
		const runs = heights.length;
		render();
		expect(heights.length).toBe(runs);
	});

	it("gives the later cover the remaining rows; an earlier cover the rest of the dock fills draws nothing", () => {
		defineRolePainter("rows", "test.cut", (node, cx) => {
			const rows = (node.props() as { lines: readonly string[] }).lines.slice(0, cx.height);
			return { rows, covering: rows.length };
		});
		const { driver, render } = mount(() => ({
			dock: () => [
				<rows key="report" role="test.cut" lines={lines("r", 5)} />,
				<rows key="ask" role="test.cut" lines={lines("a", 5)} />,
				<rows key="composer" lines={[">"]} />,
			],
		}));
		expect(render()).toEqual([...lines("a", 5), ">"]);
		expect(driver.viewport.length).toBe(driver.rows);
	});

	it("fits a cover above later covering rows whose painter ignores the height budget", () => {
		defineRolePainter("rows", "test.budget", (_node, cx) => {
			const rows = lines("c", Math.min(5, cx.height ?? 5));
			return { rows, covering: rows.length };
		});
		defineRolePainter("rows", "test.popup", () => ({ rows: ["p0", "p1", ">"], covering: 2 }));
		const { render } = mount(() => ({
			dock: () => [<rows key="cover" role="test.budget" />, <rows key="composer" role="test.popup" />],
		}));
		expect(render()).toEqual([...lines("c", 3), "p0", "p1", ">"]);
	});

	it("counts a block retiring in the same batch as retired when separating the next one", () => {
		const driver = new FakeDriver();
		driver.rows = 3;
		const surface = createSurface(() => ({
			main: [<rows key="w" lines={["w"]} />, <rows key="a" lines={["a"]} />, <rows key="b" lines={lines("b", 3)} />],
		}));
		const [w] = surface.main();
		// A gap under `w` only once it is in history (the coding agent's welcome block).
		const backend: TermBackend = new TermBackend({
			surface,
			driver,
			theme: () => PLAIN_THEME,
			separator: above => (above === w && backend.retired(above) ? 1 : 0),
		});
		backend.start();
		started.push({ backend, surface });
		for (const node of surface.main().slice(0, 2)) settle(node);
		backend.renderNow();
		expect(driver.history).toEqual(["w", "", "a"]);
	});

	it("separates blocks by the separator rule, also across the history boundary", () => {
		const compact = new Set(["c1", "c2"]);
		const packed = (node: UiNode) => compact.has(node.key() ?? "");
		const { driver, surface, render } = mount(
			() => ({
				main: ["a", "c1", "", "c2", "b"].map(key => <rows key={key || "empty"} lines={key ? [key] : []} />),
			}),
			{ rows: 4, separator: (above, below) => (packed(above) && packed(below) ? 0 : 1) },
		);
		// a · c1 c2 (packed across the empty block) · b = 6 rows; 4 fit. `a` and the separator under it
		// leave; that is room enough, so `c1` stays live.
		for (const node of surface.main().slice(0, 2)) settle(node);
		expect(render()).toEqual(["c1", "c2", "", "b"]);
		expect(driver.history).toEqual(["a", ""]);
	});

	it("follows a hyperlinks override changed at runtime", () => {
		const override = signal<boolean | undefined>(true);
		const { driver, backend } = mount(() => ({ main: <md text="see [docs](https://example.com)" /> }), {
			hyperlinks: override,
		});
		const linked = () => driver.frames.at(-1)!.viewport.some(row => row.includes("\x1b]8;"));
		expect(linked()).toBe(true);
		override.set(undefined); // the terminal (FakeDriver) has no hyperlinks
		backend.renderNow();
		expect(linked()).toBe(false);
	});

	it("schedules one frame when anything the last frame read changes, under a frame-rate cap changed at runtime", async () => {
		const interval = signal(10_000);
		const label = signal("a");
		const { driver, backend } = mount(() => ({ main: <text text={label} /> }), { frameInterval: interval });
		let frames = driver.frames.length;
		label.set("b");
		await Bun.sleep(20);
		expect(driver.frames.length).toBe(frames);
		backend.stop();
		interval.set(0);
		backend.start();
		frames = driver.frames.length;
		label.set("c");
		await Bun.sleep(20);
		expect(driver.frames.length).toBe(frames + 1);
		expect(driver.viewport).toEqual(["c"]);
	});

	it("tells painters which hit the pointer is over, repaints as it moves, and forgets it when asked", () => {
		defineRolePainter("canvas", "test.hover", (node, cx) => {
			const hover = cx.hovered(node)?.item;
			return {
				rows: ["a", "b"].map((row, i) => (hover === `r${i}` ? `> ${row}` : row)),
				hits: [0, 1].map(i => ({ row: i, col: 0, width: cx.width, height: 1, node, item: `r${i}` })),
			};
		});
		const { driver, backend, render } = mount(() => ({ main: <canvas role="test.hover" paint={() => []} /> }), {
			frameInterval: 0,
		});
		const move = (row: number) => {
			driver.input!({ type: "mouse", mouse: { row, col: 0, button: "none", action: "move", mods: [] } });
			return render();
		};
		expect(move(1)).toEqual(["a", "> b"]);
		expect(move(0)).toEqual(["> a", "b"]);
		expect(move(5)).toEqual(["a", "b"]);
		expect(move(1)).toEqual(["a", "> b"]);
		// Pointer tracking turned off.
		backend.clearHover();
		expect(render()).toEqual(["a", "b"]);
	});

	it("anchors a full-width sheet to the screen's bottom rows, under a transcript that leaves room", () => {
		const open = signal(true);
		const { driver, render } = mount(() => ({
			main: <rows lines={["base"]} />,
			dock: <rows lines={["dock"]} />,
			layer: () =>
				open() && (
					<overlay anchor="bottom" term={{ width: "full" }}>
						<canvas paint={() => ["sheet"]} />
					</overlay>
				),
		}));
		// Six screen rows: the transcript keeps its place at the top, the framed sheet spans every column of the last three.
		expect(driver.viewport).toEqual([
			"base",
			"dock",
			"",
			`╭${"─".repeat(18)}╮`,
			`│ sheet${" ".repeat(12)}│`,
			`╰${"─".repeat(18)}╯`,
		]);
		open.set(false);
		expect(render()).toEqual(["base", "dock"]);
	});

	it("places a screen by its terminal-only anchor", () => {
		const { driver } = mount(() => ({
			main: <rows lines={["base"]} />,
			layer: <rows term={{ anchor: "bottom" }} cols={20} lines={["box"]} />,
		}));
		expect(driver.viewport).toEqual(["base", "", "", "", "", "box"]);
	});

	it("replays the committed ledger after the driver lost history", () => {
		const { driver, surface, render } = mount(() => ({
			main: [<rows key="a" lines={lines("a", 5)} />, <rows key="b" lines={lines("b", 6)} />],
		}));
		// `b` takes the whole screen: every row of settled `a` leaves, so `a` is committed.
		settle(surface.main()[0]!);
		render();
		expect(driver.history).toEqual(lines("a", 5));

		driver.replay();
		expect(render()).toEqual(lines("b", 6));
		expect(driver.frames.at(-1)!.history?.kind).toBe("replay");
		expect(driver.history).toEqual(lines("a", 5));
		render();
		expect(driver.frames.at(-1)!.history).toBeUndefined();
	});
});

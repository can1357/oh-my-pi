import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { InputEvent, TerminalCapabilities, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import type { ScreenSwitch, TerminalIdentity, TerminalInput, TerminalPort } from "@oh-my-pi/pi-tui/driver/io";
import { ALT_LEAVE, AUTOWRAP_ON, CURSOR_SHOW, STREAM_RESET } from "@oh-my-pi/pi-tui/driver/output/ansi";
import { streamSink, type StreamSink } from "@oh-my-pi/pi-tui/driver/output/sink";
import { jamoWidth, setJamoWidth } from "@oh-my-pi/pi-tui/text/width";
import { KittyTerminal } from "kitty-vt-wasm";

import { terminalCapabilities } from "../helpers/Utui1";

/** An input half that records its lifecycle and lets the test fire resizes. */
class FakeInput implements TerminalInput {
	columns = 20;
	rows = 6;
	capabilities = terminalCapabilities();
	identity: TerminalIdentity = {
		id: "kitty",
		multiplexer: null,
		ssh: false,
		conpty: false,
		version: null,
		notify: "osc99",
		richNotifications: false,
	};
	readonly log: string[] = [];
	readonly #port: TerminalPort;
	readonly #resize = new Set<(columns: number, rows: number) => void>();
	#input: ((event: InputEvent) => void) | undefined;

	constructor(port: TerminalPort) {
		this.#port = port;
	}

	async start(): Promise<void> {
		this.log.push("start");
		this.#port.write("<modes>");
	}

	async stop(): Promise<void> {
		this.log.push("stop");
		this.#port.write("<restore>");
	}
	drainInput?: (flush: () => Promise<void>) => Promise<void>;
	restoreSequence?: () => string;

	onInput(listener: (event: InputEvent) => void): () => void {
		this.#input = listener;
		return () => {
			this.#input = undefined;
		};
	}

	input(event: InputEvent): void {
		this.#input?.(event);
	}

	onResize(listener: (columns: number, rows: number) => void): () => void {
		this.#resize.add(listener);
		return () => this.#resize.delete(listener);
	}

	onCapabilities(_listener: (capabilities: TerminalCapabilities) => void): () => void {
		return () => {};
	}

	rearmsPaste = false;
	readonly #disconnect = new Set<(reason: string) => void>();
	onDisconnect(listener: (reason: string) => void): () => void {
		this.#disconnect.add(listener);
		return () => this.#disconnect.delete(listener);
	}
	disconnect(reason: string): void {
		for (const listener of this.#disconnect) listener(reason);
	}
	readonly tspExpected = false;
	onHelloSettled(): () => void {
		return () => {};
	}
	setTitle(): void {}
	setMouse(): void {}
	refreshAppearance(): void {}
	setProgress(): void {}
	setCursorShape(): void {}

	switchScreen(alternate: boolean): ScreenSwitch {
		return alternate
			? { before: "<alt-before>", after: "<alt-after>" }
			: { before: "<main-before>", after: "<main-after>" };
	}

	async queryCursor(): Promise<{ row: number; col: number } | null> {
		return { row: 0, col: 0 };
	}

	passthrough(sequence: string): string {
		return sequence;
	}

	resize(columns: number, rows: number): void {
		this.columns = columns;
		this.rows = rows;
		for (const listener of this.#resize) listener(columns, rows);
	}
}

async function setup(
	identity: Partial<TerminalIdentity> = {},
	sink: Partial<StreamSink> = {},
	env: Record<string, string> = {},
	prepare?: (driver: TerminalDriver, input: FakeInput) => void,
) {
	let out = "";
	let input: FakeInput | undefined;
	const driver = createTerminalDriver({
		env,
		sink: {
			write: data => {
				out += data;
			},
			flush: async () => {},
			...sink,
		},
		input: port => {
			input = new FakeInput(port);
			input.identity = { ...input.identity, ...identity };
			return input;
		},
	});

	prepare?.(driver, input!);
	await driver.start();
	return { driver, input: input!, output: () => out };
}

describe("createTerminalDriver", () => {
	it("routes the input half's bytes and frames through one sink, in order", async () => {
		const { driver, input, output } = await setup();

		expect(driver.present({ history: { id: 1, rows: ["done"] }, viewport: ["live"], cursor: null })).toBe(1);
		await driver.stop();
		const bytes = output();
		expect(bytes.indexOf("<modes>")).toBeLessThan(bytes.indexOf("done"));
		expect(bytes.indexOf("done")).toBeLessThan(bytes.indexOf("<restore>"));
		expect(input.log).toEqual(["start", "stop"]);
	});

	it("wraps alternate-screen switches in the input half's per-screen bytes", async () => {
		const { driver, output } = await setup();

		driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		driver.present({ viewport: ["live"], cursor: null });
		expect(output()).toContain("<alt-before>\x1b[?1049h<alt-after>");
		expect(output()).toContain("<main-before>\x1b[?1049l<main-after>");
	});

	it("delivers an input event only to listeners subscribed before it and still subscribed at their turn", async () => {
		const { driver, input } = await setup();

		const seen: string[] = [];
		const label = (event: InputEvent) => (event.type === "osc" ? event.raw : event.type);
		// The first listener opens a page (a new listener) and closes another, as Esc Esc's rewind does.
		let unsubscribeLate: () => void = () => {};
		driver.onInput(event => {
			seen.push(`opener:${label(event)}`);
			if (label(event) !== "first") return;
			driver.onInput(next => seen.push(`page:${label(next)}`));
			unsubscribeLate();
		});
		unsubscribeLate = driver.onInput(event => seen.push(`closed:${label(event)}`));
		input.input({ type: "osc", raw: "first" });
		input.input({ type: "osc", raw: "second" });
		expect(seen).toEqual(["opener:first", "opener:second", "page:second"]);
		await driver.stop();
	});

	it("forwards resizes and asks replay listeners for the ledger after a display reset", async () => {
		const { driver, input } = await setup();

		const sizes: string[] = [];
		let replays = 0;
		driver.onResize((columns, rows) => sizes.push(`${columns}x${rows}`));
		driver.onReplay(() => replays++);
		input.resize(30, 8);
		expect(sizes).toEqual(["30x8"]);
		driver.resetDisplay();
		expect(replays).toBe(1);
		await driver.stop();
	});
});

describe("createTerminalDriver terminal quirks", () => {
	it("re-asserts bracketed paste ahead of every write while the input half asks for it", async () => {
		const { driver, input, output } = await setup();

		input.rearmsPaste = true;
		driver.writeRaw("<x>");
		expect(output().endsWith("\x1b[?2004h<x>")).toBe(true);
	});

	it("sets the terminal's Hangul jamo width on start", async () => {
		try {
			await (await setup({ id: "ghostty" })).driver.stop();
			expect(jamoWidth()).toBe(2);
			await (await setup({ id: "warp" })).driver.stop();
			expect(jamoWidth()).toBe(1);
			// Paradev drops TERM_PROGRAM but draws jamo at two cells (xterm.js, Unicode 11).
			await (await setup({ id: "trueColor" }, {}, { SUPERSET_TERMINAL_ID: "term-1" })).driver.stop();
			expect(jamoWidth()).toBe(2);
		} finally {
			setJamoWidth("platform");
		}
	});

	it.each(["drain", "shutdown"])("ES-14 holds a backlogged frame until %s", async outcome => {
		let pending = 0;
		let drain: (() => void) | undefined;
		const { driver, output } = await setup({}, { pending: () => pending, onDrain: callback => (drain = callback) });
		const repaint = vi.fn();
		driver.onResize(repaint);
		pending = 1 << 20;
		const before = output();
		const frame = { history: { id: 1, rows: ["transcript"] }, viewport: ["live"], cursor: null };
		expect(driver.present(frame)).toBeUndefined();
		expect(output()).toBe(before);
		if (outcome === "drain") {
			pending = 0;
			drain!();
			expect(repaint).toHaveBeenCalledTimes(1);
			expect(driver.present(frame)).toBe(1);
		}
		await driver.stop();
		expect(output()).toContain("transcript");
	});

	it("reports the sink backlog and runs onOutputDrain callbacks once it clears", async () => {
		let pending = 64 * 1024;
		const drains: (() => void)[] = [];
		const { driver } = await setup({}, { pending: () => pending, onDrain: callback => drains.push(callback) });
		const drained = vi.fn();
		expect(driver.outputPending()).toBe(pending);
		driver.onOutputDrain(drained);
		expect(drained).not.toHaveBeenCalled();
		pending = 0;
		for (const callback of drains.splice(0)) callback();
		expect(drained).toHaveBeenCalledTimes(1);
		await driver.stop();
	});

	it("runs onOutputDrain immediately without a sink backlog to wait for", async () => {
		const pending = 0;
		const { driver } = await setup({}, { pending: () => pending, onDrain: () => {} });
		const drained = vi.fn();
		expect(driver.outputPending()).toBe(0);
		driver.onOutputDrain(drained);
		expect(drained).toHaveBeenCalledTimes(1);
		await driver.stop();
	});

	it("probes the anchor after a resize on ConPTY inside a multiplexer (the mux answers), not outside", async () => {
		vi.useFakeTimers();
		try {
			for (const [multiplexer, probes] of [
				[null, 1],
				["tmux", 2],
			] as const) {
				let queries = 0;
				const { driver, input } = await setup({ conpty: true, multiplexer }, {}, {}, (_, input) => {
					input.queryCursor = async () => {
						queries++;
						return { row: 0, col: 0 };
					};
				});
				driver.present({ viewport: ["live"], cursor: null });
				input.resize(30, 8);
				driver.present({ viewport: ["live"], cursor: null });
				vi.advanceTimersByTime(100);
				await Promise.resolve();
				expect(queries).toBe(probes);
				await driver.stop();
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not deliver a superseded ConPTY frame after widening back to 144 columns", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-conpty-resize-"));
		const output = path.join(dir, "frames.bin");
		const fd = fs.openSync(output, "w");
		vi.useFakeTimers();
		try {
			const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd }, { conpty: () => true });
			const term = KittyTerminal.createSync({ columns: 144, rows: 6, scrollback: 0 });
			const { driver, input } = await setup({ conpty: true }, sink, { HC_TERMINAL_ID: "t7" }, (_, input) => {
				input.resize(144, 6);
			});
			try {
				const present = (row: string) => driver.present({ viewport: [row], cursor: null });
				await sink.flush();
				present("a".repeat(144));
				await sink.flush();
				const beforeResize = await Bun.file(output).text();
				term.write(beforeResize);
				term.resize(102, 6);
				input.resize(102, 6);
				vi.advanceTimersByTime(100);

				// Neither fd callback can run before the geometry changes again.
				present("b".repeat(102));
				const superseded = "c".repeat(102);
				present(superseded);
				term.resize(144, 6);
				input.resize(144, 6);
				const restored = "d".repeat(144);
				driver.onResize(() => present(restored));
				vi.advanceTimersByTime(100);
				await sink.flush();
				await sink.flush(); // The first drain can submit the current-width repaint.

				const delivered = (await Bun.file(output).text()).slice(beforeResize.length);
				expect(delivered).not.toContain(superseded);
				term.write(delivered);
				expect(term.line(0)).toBe(restored);
			} finally {
				await driver.stop();
				term.dispose();
			}
		} finally {
			vi.useRealTimers();
			fs.closeSync(fd);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	// Herdr toggles its scrollbar gutter on an alternate-screen switch, resizing the pane again (#8433).
	it("repaints a settled resize in place inside Herdr instead of replaying history", async () => {
		const cases: Record<string, [Partial<TerminalIdentity>, Record<string, string>]> = {
			tmux: [{ multiplexer: "tmux" }, {}],
			herdr: [{ multiplexer: "herdr" }, {}],
			// herdr-core keeps history server-side; ED3 + replay would erase it (#21099).
			herdrDesktop: [{}, { HC_TERMINAL_ID: "t7" }],
			tmuxInsideHerdrDesktop: [{ multiplexer: "tmux" }, { HC_TERMINAL_ID: "t7" }],
			herdrDesktopConpty: [{ conpty: true }, { HC_TERMINAL_ID: "t7" }],
			herdrDesktopInOrca: [{ multiplexer: "orca" }, { HC_TERMINAL_ID: "t7" }],
			// WSL counts as ConPTY, but there the core's Linux pty owns the history.
			...(process.platform === "linux"
				? { herdrDesktopWsl: [{ conpty: true }, { HC_TERMINAL_ID: "t7", WSL_DISTRO_NAME: "Ubuntu" }] }
				: {}),
		};
		const replays: Record<string, boolean | undefined> = {};
		for (const [name, [identity, env]] of Object.entries(cases)) {
			const { driver } = await setup(identity, {}, { ...env, PI_TUI_RESIZE_SCROLLBACK: "rebuild" }, driver => {
				driver.onReplay(() => {});
			});

			replays[name] = driver.replaysOnResize?.();
			await driver.stop();
		}
		expect(replays).toEqual({
			tmux: true,
			herdr: false,
			herdrDesktop: false,
			tmuxInsideHerdrDesktop: true,
			herdrDesktopConpty: true,
			herdrDesktopInOrca: false,
			...(process.platform === "linux" ? { herdrDesktopWsl: false } : {}),
		});
	});

	it("settles Warp over ConPTY without borrowing the alternate screen unless borrowing is forced", async () => {
		vi.useFakeTimers();
		try {
			let queries = 0;
			let replays = 0;
			const { driver, input, output } = await setup(
				{ id: "warp", conpty: true },
				{},
				{ PI_TUI_RESIZE_SCROLLBACK: "preserve" },
				(driver, input) => {
					driver.onReplay(() => replays++);
					input.resize(100, 24);
					input.queryCursor = async () => {
						queries++;
						return { row: 0, col: 0 };
					};
				},
			);
			const startQueries = queries;
			expect(driver.replaysOnResize?.()).toBe(true);
			driver.present({ history: { id: 1, rows: ["transcript"] }, viewport: ["live"], cursor: null });
			input.resize(80, 24);
			driver.present({ viewport: ["live"], cursor: null });
			input.resize(80, 22);
			vi.advanceTimersByTime(100);
			await Promise.resolve();
			expect(replays).toBe(1);
			driver.present({ history: { id: 2, rows: ["transcript"], kind: "replay" }, viewport: ["live"], cursor: null });
			input.resize(80, 24);
			driver.present({ viewport: ["live"], cursor: null });
			const bytes = output();
			expect(bytes).not.toContain("\x1b[?1049h");
			expect(bytes).not.toContain(ALT_LEAVE);
			expect(bytes).toContain("\x1b[3J");
			expect(queries).toBe(startQueries);
			await driver.stop();

			const forced = await setup({ id: "warp", conpty: true }, {}, { PI_TUI_RESIZE_IN_PLACE: "0" }, (_, input) => {
				input.resize(100, 24);
			});
			forced.driver.present({ history: { id: 1, rows: ["transcript"] }, viewport: ["live"], cursor: null });
			forced.input.resize(80, 24);
			forced.driver.present({ viewport: ["live"], cursor: null });
			expect(forced.output()).toContain("\x1b[?1049h");
			await forced.driver.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("hands the terminal back once when it goes away, and reports why", async () => {
		const { driver, input, output } = await setup();

		const reasons: string[] = [];
		driver.onDisconnect(reason => reasons.push(reason));
		input.disconnect("stdin ended");
		input.disconnect("stdin closed");
		expect(reasons).toEqual(["stdin ended"]);
		expect(input.log).toEqual(["start", "stop"]);
		expect(output()).toContain("<restore>");
	});

	const stallingWrites: [string, (driver: TerminalDriver) => void][] = [
		["a frame", driver => driver.present({ viewport: ["live"], cursor: null })],
		["a raw (TSP) write", driver => driver.writeRaw("\x1b_tsp\x1b\\")],
	];
	it.each(stallingWrites)("declares a terminal that stopped draining %s for good disconnected", async (_, write) => {
		vi.useFakeTimers();
		try {
			let pending = 0;
			const { driver } = await setup({}, { pending: () => pending, onDrain: () => {} });

			const reasons: string[] = [];
			driver.onDisconnect(reason => reasons.push(reason));
			pending = 100 * 1024 * 1024;
			write(driver);
			vi.advanceTimersByTime(59_000);
			expect(reasons).toEqual([]);
			vi.advanceTimersByTime(2_000);
			expect(reasons).toEqual(["output stalled"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("declares a terminal stalled when deferOutput holds output below the 64 MiB threshold without progress", async () => {
		vi.useFakeTimers();
		try {
			const pending = 2 * 1024 * 1024;
			const { driver } = await setup({}, { pending: () => pending, onDrain: () => {} });

			const reasons: string[] = [];
			driver.onDisconnect(reason => reasons.push(reason));
			expect(driver.deferOutput?.(() => {})).toBe(true);
			vi.advanceTimersByTime(59_000);
			expect(reasons).toEqual([]);
			vi.advanceTimersByTime(2_000);
			expect(reasons).toEqual(["output stalled"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps waiting while a deferred terminal makes progress and resumes on drain", async () => {
		vi.useFakeTimers();
		try {
			let pending = 2 * 1024 * 1024;
			let drain: (() => void) | undefined;
			const { driver } = await setup(
				{},
				{
					pending: () => pending,
					onDrain: cb => {
						drain = cb;
					},
				},
			);

			const reasons: string[] = [];
			let resumed = 0;
			driver.onDisconnect(reason => reasons.push(reason));
			expect(driver.deferOutput?.(() => resumed++)).toBe(true);
			vi.advanceTimersByTime(40_000);
			pending -= 256 * 1024;
			vi.advanceTimersByTime(40_000);
			expect(reasons).toEqual([]);
			pending = 0;
			drain?.();
			expect(resumed).toBe(1);
			vi.advanceTimersByTime(120_000);
			expect(reasons).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("delivers a stop's queued teardown when restoreNow interrupts it, without leaving a screen it never entered", async () => {
		/** A terminal that has not read anything yet: writes wait until `syncWrites` flushes or drops them. */
		const busySink = () => {
			const gate = Promise.withResolvers<void>();
			let queued = "";
			let synced = false;
			let delivered = "";
			const sink: StreamSink = {
				write: data => {
					if (synced) delivered += data;
					else queued += data;
				},
				flush: () => gate.promise,
				pending: () => queued.length,
				onDrain: callback => void gate.promise.then(callback),
				syncWrites: policy => {
					synced = true;
					if (policy === "flush") delivered += queued;
					queued = "";
				},
				asyncWrites: () => {
					synced = false;
				},
			};
			return { sink, delivered: () => delivered, drain: () => gate.resolve() };
		};

		const fullscreen = busySink();
		const { driver } = await setup({}, fullscreen.sink);
		driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
		const stopping = driver.stop();
		driver.restoreNow();
		const handedBack = fullscreen.delivered();
		expect(handedBack.split(ALT_LEAVE).length - 1).toBe(1);
		expect(handedBack).toContain(CURSOR_SHOW);
		expect(handedBack).toContain("<restore>");
		fullscreen.drain();
		await stopping;
		// Once stop() completes, a later restoreNow() emits nothing.
		driver.restoreNow();
		expect(fullscreen.delivered()).toBe(handedBack);

		const inline = busySink();
		const { driver: inlineDriver } = await setup({}, inline.sink);
		inlineDriver.present({ viewport: ["live"], cursor: null });
		const inlineStopping = inlineDriver.stop();
		inlineDriver.restoreNow();
		expect(inline.delivered()).toContain(CURSOR_SHOW);
		expect(inline.delivered()).not.toContain(ALT_LEAVE);
		inline.drain();
		await inlineStopping;
	});

	it("completes stop() and runs terminal.stop() when drainInput resolves while sink.flush() never resolves", async () => {
		vi.useFakeTimers();
		try {
			const gate = Promise.withResolvers<void>();
			let queued = "";
			let synced = false;
			let dropped = false;
			let delivered = "";
			const busySink: StreamSink = {
				write: data => {
					if (synced || dropped) delivered += data;
					else queued += data;
				},
				flush: () => gate.promise,
				pending: () => queued.length,
				onDrain: callback => void gate.promise.then(callback),
				dropQueued: () => {
					if (queued.length > 0) {
						queued = "";
						dropped = true;
						return "dropped";
					}
					return "flushed";
				},
				syncWrites: policy => {
					synced = true;
					if (policy === "drop" && queued.length > 0) {
						queued = "";
						return "dropped";
					}
					if (policy === "flush") delivered += queued;
					queued = "";
					return "flushed";
				},
				asyncWrites: () => {
					synced = false;
				},
			};

			const { driver, input } = await setup({}, busySink, {}, (_driver, fakeInput) => {
				fakeInput.drainInput = async flush => {
					void flush();
				};
				fakeInput.restoreSequence = () => "<input-restore>";
			});

			driver.present({ viewport: [], cursor: null, fullscreen: ["modal"] });
			driver.present({ viewport: ["inline"], cursor: null });
			const stopping = driver.stop();
			for (let i = 0; i < 18; i++) {
				vi.advanceTimersByTime(200);
				await Promise.resolve();
			}
			await stopping;
			expect(input.log).toContain("stop");
			expect(delivered).toContain(ALT_LEAVE);
			expect(delivered).toContain(`${AUTOWRAP_ON}${CURSOR_SHOW}`);
			expect(delivered).toContain("<input-restore>");
			gate.resolve();
		} finally {
			vi.useRealTimers();
		}
	});

	it("emits STREAM_RESET, CURSOR_SHOW, and <restore> when restoreNow interrupts stop() over a real streamSink with an in-flight >64 KiB frame", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-driver-restore-"));
		const outPath = path.join(dir, "restore.bin");
		const appendFd = fs.openSync(outPath, "a");
		try {
			const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd: appendFd });
			const { driver } = await setup({}, sink);

			driver.writeRaw("F".repeat(100 * 1024));
			expect(sink.pending()).toBeGreaterThan(0);
			const stopping = driver.stop();
			driver.restoreNow();

			await sink.flush();
			await stopping;

			const text = await Bun.file(outPath).text();
			expect(text).toContain(STREAM_RESET);
			expect(text).toContain(CURSOR_SHOW);
			expect(text).toContain("<restore>");
		} finally {
			fs.closeSync(appendFd);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps output-drain waiters pending through hand-back discard until the held fd write completes", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-driver-handback-"));
		const fd = fs.openSync(path.join(dir, "handback.bin"), "w");
		const realWrite = fs.write;
		let hold = false;
		let held: { callback: (error: null, written: number) => void; length: number } | undefined;
		const write = vi.spyOn(fs, "write").mockImplementation(((...args: unknown[]) => {
			if (!hold) return realWrite.apply(fs, args as Parameters<typeof fs.write>);
			const callback = args.at(-1) as (error: null, written: number) => void;
			held = { callback, length: args[3] as number };
			return undefined;
		}) as typeof fs.write);
		vi.useFakeTimers();
		try {
			const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd }, { conpty: () => false });
			const { driver } = await setup({}, sink, {}, (_driver, fakeInput) => {
				fakeInput.drainInput = async flush => {
					void flush();
				};
			});
			await sink.flush();
			hold = true;
			driver.writeRaw("F".repeat(60 * 1024));
			expect(held).toBeDefined();
			const drained = vi.fn();
			driver.onOutputDrain(drained);
			const stopping = driver.stop();
			for (let i = 0; i < 18; i++) {
				vi.advanceTimersByTime(200);
				await Promise.resolve();
			}
			expect(drained).not.toHaveBeenCalled();
			hold = false;
			held!.callback(null, held!.length);
			await stopping;
			await sink.flush();
			expect(drained).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
			write.mockRestore();
			fs.closeSync(fd);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not re-emit <input-restore> in handBack when restoreNow() interrupts stop() during drainInput", async () => {
		const drainGate = Promise.withResolvers<void>();
		let delivered = "";
		const sink: StreamSink = {
			write: data => {
				delivered += data;
			},
			flush: async () => {},
			pending: () => 0,
			onDrain: () => {},
			syncWrites: () => "flushed",
			asyncWrites: () => {},
		};

		const { driver, input } = await setup({}, sink, {}, (_driver, fakeInput) => {
			fakeInput.drainInput = async () => drainGate.promise;
			fakeInput.restoreSequence = () => "<input-restore>";
		});

		driver.present({ viewport: ["inline"], cursor: null });
		const stopping = driver.stop();
		driver.restoreNow();
		drainGate.resolve();
		await stopping;

		expect(input.log).toContain("stop");
		expect(delivered.split("<restore>").length - 1).toBe(1);
		expect(delivered).not.toContain("<input-restore>");
	});
});

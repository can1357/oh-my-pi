import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import * as os from "node:os";
import type { InputEvent, TerminalCapabilities } from "../../src/driver/contract";
import {
	type MacAppearanceWatcherFactory,
	type ProcessInputOptions,
	ProcessTerminalInput,
} from "../../src/driver/process";
import { kittyQueryFile } from "../../src/driver/images/kitty";
import { FakeClock } from "./fake-clock";

class FakeStdin extends EventEmitter {
	readonly isTTY = true;
	isRaw = false;
	paused = true;
	rawError: NodeJS.ErrnoException | null = null;
	setRawMode(mode: boolean): this {
		if (this.rawError) throw this.rawError;
		this.isRaw = mode;
		return this;
	}
	resume(): this {
		this.paused = false;
		return this;
	}
	pause(): this {
		this.paused = true;
		return this;
	}
}

const DA1 = "\x1b[?62;22c";
const KITTY = { KITTY_WINDOW_ID: "1" };
const TMUX = { TMUX: "/tmp/t,1,0" };
const WIN32 = { conpty: true, nativeWindowsConsole: true, platform: "win32" } as const;
const ORCA = { env: { TERM_PROGRAM: "Orca", ORCA_PANE_KEY: "p", ORCA_WORKTREE_ID: "w" }, platform: "linux" } as const;

/** A controllable macOS appearance watcher that records starts and stops. */
function macWatcher() {
	const reports: Array<(appearance: "dark" | "light") => void> = [];
	let stops = 0;
	const macAppearance: MacAppearanceWatcherFactory = report => {
		reports.push(report);
		return { stop: () => stops++ };
	};
	return {
		macAppearance,
		report: (appearance: "dark" | "light") => reports.at(-1)?.(appearance),
		starts: () => reports.length,
		stops: () => stops,
	};
}

function setup(options: Partial<ProcessInputOptions> = {}) {
	const clock = new FakeClock();
	const stdin = new FakeStdin();
	const stdout = Object.assign(new EventEmitter(), { columns: 100, rows: 30 });
	const events = new EventEmitter();
	const writes: string[] = [];
	const input = new ProcessTerminalInput(
		{ write: data => writes.push(data) },
		{
			stdin,
			stdout,
			events,
			clock,
			env: {},
			platform: "darwin",
			conpty: false,
			tmux: () => null,
			windowsTerminalCell: async () => null,
			macAppearance: () => ({ stop() {} }),
			...options,
		},
	);
	const received: InputEvent[] = [];
	const capabilities: TerminalCapabilities[] = [];
	const resizes: [number, number][] = [];
	input.onInput(event => received.push(event));
	input.onCapabilities(caps => capabilities.push(caps));
	input.onResize((columns, rows) => resizes.push([columns, rows]));
	const feed = (...reads: string[]) => {
		for (const read of reads) stdin.emit("data", Buffer.from(read));
	};
	const bytes = (text: string) => {
		for (const ch of text) stdin.emit("data", ch);
	};
	const out = () => writes.join("");
	const ids = () => received.map(event => (event.type === "key" ? event.key.id : event.type));
	const backgroundQueries = () => writes.filter(write => write.includes("\x1b]11;?")).length;
	/** Answer the three startup sentinels (keyboard, background, modes). */
	const settle = () => feed(DA1, DA1, DA1);
	return {
		clock,
		stdin,
		stdout,
		events,
		writes,
		input,
		received,
		capabilities,
		resizes,
		feed,
		bytes,
		out,
		ids,
		backgroundQueries,
		settle,
	};
}

/** Started without answering the startup probes. */
function begin(options: Partial<ProcessInputOptions> = {}) {
	const h = setup(options);
	void h.input.start();
	return h;
}

/** Started with the startup sentinels answered. */
async function started(options: Partial<ProcessInputOptions> = {}) {
	const h = setup(options);
	const done = h.input.start();
	h.settle();
	await done;
	return h;
}

describe("ProcessTerminalInput lifecycle", () => {
	it("waits for the shutdown fence and trailing replies after a slow Tern flush", async () => {
		const h = setup({ env: { TERM_PROGRAM: "tern" }, hello: "\x1b_tsp;q;{}\x1b\\" });
		const starting = h.input.start();
		h.feed('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":[]}\x1b\\');
		h.settle();
		await starting;
		h.feed(DA1); // Settle the width probe before issuing the shutdown fence.
		h.received.length = 0; // Only input delivered during handoff counts.
		const gate = Promise.withResolvers<void>();
		const draining = h.input.drainInput(() => gate.promise).then(() => h.input.stop());
		h.clock.advance(1500);
		gate.resolve();
		await gate.promise;
		h.clock.advance(100);
		await Promise.resolve();
		expect(h.stdin.isRaw).toBe(true);
		h.feed(DA1);
		h.clock.advance(49);
		h.feed('\x1b_tsp;e;{"ev":"ack","sf":"s:1","s":2}\x1b\\');
		h.clock.advance(49);
		await Promise.resolve();
		expect(h.stdin.isRaw).toBe(true);
		h.clock.advance(1);
		await draining;
		expect(h.stdin.isRaw).toBe(false);
		expect(h.received).toEqual([]);
	});

	it("enters raw mode, normalizes the keypad, and guards every startup probe behind DA1 sentinels", async () => {
		const h = setup();
		const done = h.input.start();
		expect([h.stdin.isRaw, h.stdin.paused]).toEqual([true, false]);
		const out = h.out();
		expect(out.startsWith("\x1b[?2004h\x1b[?1l\x1b>\x1b7\x1b[?7l\x1b[8m")).toBe(true);
		const modes = [2026, 2048, 2031, 2004, 1010, 1011, 1007].map(mode => `\x1b[?${mode}$p`);
		for (const probe of ["\x1b[?u\x1b[c", "\x1b]11;?\x07\x1b[c", "\x1b[>0q", "\x1b[16t", "\x1b[?2;1;0S", ...modes]) {
			expect(out).toContain(probe);
		}
		// No focus reporting; image support comes from the identity and SIXEL geometry, never a Kitty graphics probe.
		expect(out).not.toContain("\x1b[?1004h");
		expect(out).not.toContain("\x1b_G");
		expect(out.match(/\x1b\[c/g)).toHaveLength(3);
		// Every query of the batch sits between the guard's begin and end.
		expect(out.indexOf("\x1b[28m\x1b[?7h\x1b8")).toBeGreaterThan(out.lastIndexOf("\x1b[c"));
		h.settle();
		await done;
		expect(h.received).toEqual([]);
	});

	it("resolves start after the bounded wait when the terminal never answers", async () => {
		const h = setup({ probeTimeoutMs: 250 });
		let done = false;
		const start = h.input.start().then(() => {
			done = true;
		});
		await Promise.resolve();
		expect(done).toBe(false);
		h.clock.advance(250);
		await start;
		expect(done).toBe(true);
	});

	it("restores paste modes, mouse, keypad, raw mode and listeners on stop", async () => {
		const h = await started();
		h.writes.length = 0;
		await h.input.stop();
		expect(h.out()).toContain("\x1b[?2004l\x1b[?5522l\x1b[?1006l\x1b[?1003l\x1b[?1000l\x1b[?1l\x1b>");
		expect([h.stdin.isRaw, h.stdin.paused]).toEqual([false, true]);
		expect(h.stdin.listenerCount("data")).toBe(0);
		expect(h.stdout.listenerCount("resize")).toBe(0);
		expect(h.events.listenerCount("SIGWINCH")).toBe(0);
		expect(h.events.listenerCount("exit")).toBe(0);
	});

	it("ignores a raw-mode restore failure on a revoked pty but propagates others", async () => {
		const revoked = await started();
		revoked.stdin.rawError = Object.assign(new Error("EIO"), { code: "EIO" });
		await revoked.input.stop();
		const live = await started();
		live.stdin.rawError = Object.assign(new Error("boom"), { code: "EPERM" });
		expect(() => live.input.stop()).toThrow("boom");
		// Bun throws codeless errors that name only the errno (#21755).
		const codeless = await started();
		codeless.stdin.rawError = new Error(`setRawMode failed with errno: ${os.constants.errno.EBADF}`);
		await codeless.input.stop();
		const codelessLive = await started();
		codelessLive.stdin.rawError = new Error(`setRawMode failed with errno: ${os.constants.errno.EINVAL}`);
		expect(() => codelessLive.input.stop()).toThrow("setRawMode failed");
	});

	it("restores the terminal, DEC 2027 included, on process exit while running", () => {
		const h = begin();
		h.feed("\x1b[?2027;2$y");
		h.writes.length = 0;
		h.events.emit("exit");
		expect(h.out()).toContain("\x1b[?2004l");
		expect(h.out()).toContain("\x1b[?2027l");
		expect(h.stdin.isRaw).toBe(false);
	});
});

/** Replies fed after start, the capabilities they settle, and the bytes the input must (not) write. */
type ProbeCase = [
	name: string,
	options: Partial<ProcessInputOptions>,
	reads: string[],
	caps: Partial<TerminalCapabilities>,
	written?: string[],
	unwritten?: string[],
];

function probeCases(rows: ProbeCase[]) {
	it.each(rows)("%s", (...[, options, reads, caps, written = [], unwritten = []]: ProbeCase) => {
		const h = begin(options);
		h.feed(...reads);
		expect(h.input.capabilities).toMatchObject(caps);
		for (const bytes of written) expect(h.out()).toContain(bytes);
		for (const bytes of unwritten) expect(h.out()).not.toContain(bytes);
		expect(h.received).toEqual([]);
	});
}

describe("ProcessTerminalInput keyboard negotiation", () => {
	const kitty = { kittyKeyboard: true };
	probeCases([
		[
			"pushes disambiguate + alternate keys when the kitty reply precedes DA1",
			{},
			["\x1b[?0u", DA1],
			kitty,
			["\x1b[>5u"],
			["\x1b[>4;2m"],
		],
		["keeps event types a parent already enabled", {}, ["\x1b[?3u"], kitty, ["\x1b[>7u"]],
		["pushes no event types the parent did not enable", {}, ["\x1b[?5u"], kitty, ["\x1b[>5u"], ["\x1b[>7u"]],
		["uses disambiguation only on ConPTY", { conpty: true }, ["\x1b[?0u"], kitty, ["\x1b[>1u"]],
		["keeps parent event types on ConPTY", { conpty: true }, ["\x1b[?2u"], kitty, ["\x1b[>3u"]],
		[
			"requests win32-input-mode alongside modifyOtherKeys under WSL",
			{ env: { WSL_DISTRO_NAME: "Ubuntu" }, platform: "linux", conpty: true, nativeWindowsConsole: false },
			[DA1],
			{ kittyKeyboard: false },
			["\x1b[?9001h", "\x1b[>4;2m"],
		],
	]);

	it("replaces the modifyOtherKeys fallback when the kitty reply arrives after DA1", () => {
		const h = begin();
		h.feed(DA1, "\x1b[?0u");
		const out = h.out();
		const enable = out.indexOf("\x1b[>4;2m");
		expect(enable).toBeGreaterThan(0);
		expect(out.indexOf("\x1b[>4;0m")).toBeGreaterThan(enable);
		expect(out.indexOf("\x1b[>5u")).toBeGreaterThan(enable);
	});

	it.each([
		["a direct terminal", {}, true],
		["tmux", TMUX, true],
		["an unknown terminal behind SSH", { SSH_CONNECTION: "a 1 b 22" }, false],
	])("falls back to modifyOtherKeys when only DA1 answers in %s: %s", (_name, env, fallback) => {
		const h = begin({ env });
		h.feed(DA1);
		const enterAlt = fallback ? "\x1b[>4;2m" : "";
		expect(h.out().includes("\x1b[>4;2m")).toBe(fallback);
		expect(h.input.capabilities.kittyKeyboard).toBe(false);
		expect(h.input.switchScreen(true)).toEqual({ before: "", after: enterAlt });
		expect(h.input.switchScreen(false)).toEqual({ before: "", after: "" });
	});

	it("gives the writer per-screen kitty bytes and pops the single push on stop", async () => {
		const h = begin();
		h.feed("\x1b[?1u", DA1, DA1, DA1);
		expect(h.input.switchScreen(true)).toEqual({ before: "", after: "\x1b[>5u" });
		expect(h.input.switchScreen(false)).toEqual({ before: "\x1b[<u", after: "\x1b[=5;1u" });
		await h.input.stop();
		expect(h.writes.filter(write => write.includes("\x1b[>5u"))).toHaveLength(1);
		expect(h.out().match(/\x1b\[<u/g)).toHaveLength(1);
	});

	it.each([
		// iTerm2's default: reset. Its OSC 133;A prompt marks reset it again, so every alt entry and mouse-off there re-asserts.
		["reset", 2, true],
		// The user's own setting: never touched, never switched off on exit.
		["already set", 1, false],
	])("alternate scroll reported %s is set only while the alternate screen is up", async (_name, status, owned) => {
		const on = "\x1b[?1007h";
		const off = "\x1b[?1007l";
		const h = await started();
		h.input.setMouse("any");
		h.writes.length = 0;
		h.bytes(`\x1b[?1007;${status}$y`);
		h.input.setMouse("off");
		// Normal screen: some terminals (Kaku) honor 1007 there too, turning the wheel into arrow keys.
		expect(h.out()).not.toContain(on);
		expect(h.input.switchScreen(true).after.includes(on)).toBe(owned);
		h.input.setMouse("any");
		h.writes.length = 0;
		h.input.setMouse("off");
		expect(h.out().includes(on)).toBe(owned);
		expect(h.input.switchScreen(false).before.includes(off)).toBe(owned);
		h.input.setMouse("any");
		h.writes.length = 0;
		h.input.setMouse("off");
		expect(h.out()).not.toContain(on);
		await h.input.stop();
		expect(h.out().includes(off)).toBe(owned);
	});

	it("sets alternate scroll when its reset report lands while the alternate screen is up", async () => {
		const h = await started();
		h.input.switchScreen(true);
		h.writes.length = 0;
		h.bytes("\x1b[?1007;2$y");
		expect(h.out()).toBe("\x1b[?1007h");
	});

	it("enables win32-input-mode on a native console and decodes its key records", async () => {
		const h = begin(WIN32);
		h.feed(DA1);
		expect(h.out()).toContain("\x1b[?9001h");
		expect(h.out()).not.toContain("\x1b[>4;2m");
		h.feed("\x1b[13;28;13;1;16;1_", "\x1b[13;28;13;0;0;1_", "\x1b[13;28;10;1;8;1_");
		expect(h.ids()).toEqual(["shift+enter", "ctrl+enter"]);
		await h.input.stop();
		expect(h.out()).toContain("\x1b[?9001l");
	});

	it("turns win32-input-mode back off when a late kitty reply arrives", () => {
		const h = begin(WIN32);
		h.feed(DA1, "\x1b[?0u");
		expect(h.out()).toContain("\x1b[?9001l\x1b[>1u");
		h.feed("\x1b[13;2u");
		expect(h.ids()).toEqual(["shift+enter"]);
	});

	it("decodes a win32 Enter when its ESC timer expires before stdin delivers the rest", () => {
		const h = begin({ ...WIN32, decoder: { keyTimeout: 20 } });
		h.settle();
		h.feed("\x1b");
		// The expiry runs first, then the stdin read, then any timer scheduled by the expiry.
		h.clock.schedule(20, () => h.feed("[13;28;13;1;0;1_\x1b[13;28;13;0;0;1_"));
		h.clock.advance(50);
		expect(h.ids()).toEqual(["enter"]);
		h.feed("\x1b");
		h.clock.advance(50);
		expect(h.ids()).toEqual(["enter", "escape"]);
	});
});

describe("ProcessTerminalInput probe replies", () => {
	probeCases([
		[
			"reports modes the terminal does not support",
			{},
			["\x1b[?2026;0$y\x1b[?2004;4$y\x1b[?2048;0$y"],
			{ synchronizedOutput: false, bracketedPaste: false },
			[],
			["\x1b[?2048h"],
		],
		[
			"lets the user's sync-output override beat DECRQM",
			{ env: { PI_NO_SYNC_OUTPUT: "1" } },
			["\x1b[?2026;2$y"],
			{ synchronizedOutput: false },
		],
		[
			"keeps synchronized output on in Herdr whatever DECRQM says",
			{ env: { HERDR_ENV: "1" } },
			["\x1b[?2026;0$y"],
			{ synchronizedOutput: true },
		],
		[
			"matches DA1 sentinels in send order: keyboard first, then background",
			{},
			[DA1, "\x1b]11;rgb:ffff/ffff/ffff\x07", DA1],
			{ dark: false, background: { r: 255, g: 255, b: 255 } },
		],
		[
			"enables SIXEL from DA1 plus a positive XTSMGRAPHICS geometry",
			{},
			["\x1b[?2;0;1000;800S", "\x1b[?62;4;22c"],
			{ images: "sixel" },
		],
		["keeps SIXEL off for a zero geometry", {}, ["\x1b[?2;3;0;0S", "\x1b[?62;4;22c", DA1, DA1], { images: null }],
		[
			"takes a permanently reset DEC 2027 over a wide profile",
			{ env: KITTY },
			["\x1b[?2027;4$y"],
			{ emoji: { vs16Wide: false, bareFits: true } },
			[],
			["\x1b[?2027h"],
		],
	]);

	it("consumes every reply, split byte by byte, without leaking input", async () => {
		const h = setup();
		const done = h.input.start();
		h.bytes("\x1b[?5u");
		h.bytes("\x1b]11;rgb:1c1c/1c1c/1c1c\x1b\\");
		h.bytes("\x1b[?2026;2$y\x1b[?2048;2$y\x1b[?2031;2$y\x1b[?2004;2$y\x1b[?1010;1$y\x1b[?1011;2$y\x1b[?1007;2$y");
		h.bytes("\x1bP>|kitty(0.39.1)\x1b\\");
		h.bytes("\x1b[6;18;9t");
		h.bytes("\x1b_Gi=31;OK\x1b\\");
		h.bytes(DA1.repeat(3));
		await done;
		h.bytes(DA1);
		expect(h.received).toEqual([]);
		expect(h.input.capabilities).toMatchObject({
			kittyKeyboard: true,
			background: { r: 28, g: 28, b: 28 },
			dark: true,
			synchronizedOutput: true,
			bracketedPaste: true,
			cell: { w: 9, h: 18 },
			// A Kitty graphics reply is swallowed but upgrades nothing: the identity decides.
			images: null,
		});
		expect(h.input.identity.version).toBe("kitty(0.39.1)");
		const out = h.out();
		// Alternate scroll reset (iTerm2's default): owned, but set only on alternate-screen entry.
		for (const mode of ["\x1b[?2048h", "\x1b[?2031h", "\x1b[?1010l"]) expect(out).toContain(mode);
		expect(out).not.toContain("\x1b[?1007h");
		expect(out).not.toContain("\x1b[?1011l");
		h.writes.length = 0;
		await h.input.stop();
		for (const mode of ["\x1b[?2048l", "\x1b[?2031l", "\x1b[?1010h", "\x1b[?1007l"]) expect(h.out()).toContain(mode);
	});

	it("queues an appearance refresh behind the in-flight query until its sentinel or expiry", () => {
		const h = begin();
		h.input.refreshAppearance();
		h.input.refreshAppearance();
		expect(h.backgroundQueries()).toBe(1);
		h.feed(DA1);
		expect(h.backgroundQueries()).toBe(1);
		h.feed(DA1);
		expect(h.backgroundQueries()).toBe(2);
		const silent = begin({ replyTimeoutMs: 5000 });
		silent.input.refreshAppearance();
		silent.clock.advance(5000);
		expect(silent.backgroundQueries()).toBe(2);
	});

	it("takes Mode 2031 notifications at once and re-queries the background once, debounced", () => {
		const h = begin();
		h.settle();
		const before = h.backgroundQueries();
		h.feed("\x1b[?997;2n", "\x1b[?997;2n", "\x1b[?997;2n");
		expect(h.input.capabilities.dark).toBe(false);
		expect(h.backgroundQueries()).toBe(before);
		h.clock.advance(100);
		expect(h.backgroundQueries()).toBe(before + 1);
		h.clock.advance(10 * 60_000);
		expect(h.backgroundQueries()).toBe(before + 1);
	});

	it("starts the macOS appearance fallback only when Mode 2031 is not reported", async () => {
		const supported = macWatcher();
		const h = setup({ macAppearance: supported.macAppearance });
		const starting = h.input.start();
		h.feed("\x1b[?2031;2$y", DA1, DA1, DA1);
		await starting;
		expect(supported.starts()).toBe(0);
		h.input.stop();

		const unsupported = macWatcher();
		const other = await started({ macAppearance: unsupported.macAppearance });
		expect(unsupported.starts()).toBe(1);
		other.input.stop();
		expect(unsupported.stops()).toBe(1);

		const linux = macWatcher();
		const otherPlatform = await started({ platform: "linux", macAppearance: linux.macAppearance });
		expect(linux.starts()).toBe(0);
		otherPlatform.input.stop();
	});

	it("re-queries the background on macOS appearance changes with bounded retries", async () => {
		const watcher = macWatcher();
		const h = await started({ macAppearance: watcher.macAppearance });
		h.feed(DA1); // Settle the startup emoji-width probe sentinel.
		const before = h.backgroundQueries();

		// The report made on start carries the current appearance, not a change.
		watcher.report("dark");
		expect(h.backgroundQueries()).toBe(before);

		watcher.report("light");
		let queries = before + 1;
		expect(h.backgroundQueries()).toBe(queries);
		for (const delay of [25, 50, 100, 250, 500, 1000]) {
			h.feed(DA1);
			h.clock.advance(delay);
			queries++;
			expect(h.backgroundQueries()).toBe(queries);
		}
		h.feed(DA1);
		h.clock.advance(10_000);
		expect(h.backgroundQueries()).toBe(queries);

		// A later change starts a fresh bounded sequence; stop detaches the watcher and cancels it.
		watcher.report("dark");
		expect(h.backgroundQueries()).toBe(queries + 1);
		h.input.stop();
		expect(watcher.stops()).toBe(1);
		h.clock.advance(1000);
		expect(h.backgroundQueries()).toBe(queries + 1);
	});

	it("stops the macOS fallback once Mode 2031 support is reported", async () => {
		const watcher = macWatcher();
		const h = await started({ macAppearance: watcher.macAppearance });
		expect(watcher.starts()).toBe(1);
		h.feed("\x1b[?2031;2$y");
		expect(watcher.stops()).toBe(1);
		const before = h.backgroundQueries();
		watcher.report("light");
		expect(h.backgroundQueries()).toBe(before);
		h.input.stop();
		expect(watcher.stops()).toBe(1);
	});

	it("polls the background under Windows Terminal without Mode 2031", () => {
		const h = begin({ platform: "win32", env: { WT_SESSION: "x" }, conpty: true, nativeWindowsConsole: false });
		h.feed("\x1b[?2031;0$y");
		h.settle();
		const before = h.backgroundQueries();
		h.clock.advance(30_000);
		expect(h.backgroundQueries()).toBe(before + 1);
	});

	it("subscribes to Mode 2031 in an Orca pane though its DECRQM answers 0, and unsubscribes on stop", async () => {
		const h = begin(ORCA);
		h.feed("\x1b[?2031;0$y");
		expect(h.out()).toContain("\x1b[?2031h");
		h.writes.length = 0;
		await h.input.stop();
		expect(h.out()).toContain("\x1b[?2031l");

		const other = begin({ platform: "linux" });
		other.feed("\x1b[?2031;0$y");
		expect(other.out()).not.toContain("\x1b[?2031h");
		other.writes.length = 0;
		await other.input.stop();
		expect(other.out()).not.toContain("\x1b[?2031l");
	});

	it("polls the background in an Orca pane despite Mode 2031, until stopped", async () => {
		const h = begin(ORCA);
		h.feed("\x1b[?2031;0$y");
		h.settle();
		const before = h.backgroundQueries();
		h.clock.advance(11_999);
		expect(h.backgroundQueries()).toBe(before);
		h.clock.advance(1);
		expect(h.backgroundQueries()).toBe(before + 1);
		h.feed(DA1);
		h.clock.advance(12_000);
		expect(h.backgroundQueries()).toBe(before + 2);
		h.feed(DA1);
		await h.input.stop();
		h.clock.advance(10 * 60_000);
		expect(h.backgroundQueries()).toBe(before + 2);

		// Windows Terminal, the other polled terminal, stops being polled once it reports Mode 2031.
		const other = begin({ platform: "win32", env: { WT_SESSION: "x" }, conpty: true, nativeWindowsConsole: false });
		other.feed("\x1b[?2031;2$y");
		other.settle();
		const otherBefore = other.backgroundQueries();
		other.clock.advance(10 * 60_000);
		expect(other.backgroundQueries()).toBe(otherBefore);
	});

	it("keeps the macOS appearance fallback in an Orca pane after subscribing to Mode 2031", async () => {
		const watcher = macWatcher();
		const h = setup({ ...ORCA, platform: "darwin", macAppearance: watcher.macAppearance });
		const starting = h.input.start();
		h.feed("\x1b[?2031;0$y", DA1, DA1, DA1);
		await starting;
		expect(h.out()).toContain("\x1b[?2031h");
		expect(watcher.starts()).toBe(1);
		h.input.stop();
		expect(watcher.stops()).toBe(1);
	});

	it("re-queries the background on focus-in in an Orca pane that reports focus", async () => {
		const h = await started(ORCA);
		const before = h.backgroundQueries();
		h.feed("\x1b[I");
		expect(h.backgroundQueries()).toBe(before);
		h.input.setMouse("off", true);
		h.feed("\x1b[O");
		expect(h.backgroundQueries()).toBe(before);
		h.feed("\x1b[I");
		expect(h.backgroundQueries()).toBe(before + 1);

		const other = await started({ platform: "linux" });
		other.input.setMouse("off", true);
		const otherBefore = other.backgroundQueries();
		other.feed("\x1b[I");
		expect(other.backgroundQueries()).toBe(otherBefore);
	});

	describe("after an Orca Mode 2031 notification", () => {
		const DARK = "\x1b]11;rgb:0000/0000/0000\x07";
		const LIGHT = "\x1b]11;rgb:ffff/ffff/ffff\x07";
		const BURST_DELAYS = [25, 50, 100, 250, 500, 1000];

		/** Started in an Orca pane on a dark background; `darks()` lists the published appearances since. */
		async function orcaPane() {
			const h = await started(ORCA);
			h.feed(DA1); // Settle the startup emoji-width probe sentinel.
			h.feed(DARK);
			const from = h.capabilities.length;
			const darks = () => {
				const published: boolean[] = [];
				for (const { dark } of h.capabilities.slice(from)) if (published.at(-1) !== dark) published.push(dark);
				return published;
			};
			return { ...h, darks };
		}

		it("re-queries the background in a bounded burst and never republishes the stale appearance", async () => {
			const h = await orcaPane();
			const before = h.backgroundQueries();
			h.feed("\x1b[?997;2n");
			let queries = before + 1;
			expect(h.backgroundQueries()).toBe(queries);
			// Orca's PTY owner can still answer with the old background before the viewer's colors reach it.
			h.feed(DARK, DA1);
			for (const [i, delay] of BURST_DELAYS.entries()) {
				h.clock.advance(delay);
				queries++;
				expect(h.backgroundQueries()).toBe(queries);
				h.feed(i < 2 ? DARK : LIGHT, DA1);
			}
			expect(h.darks()).toEqual([false]);
			expect(h.input.capabilities.background).toEqual({ r: 255, g: 255, b: 255 });
			// Bounded: nothing more until the regular poll (12 s after start).
			h.clock.advance(10_000);
			expect(h.backgroundQueries()).toBe(queries);
		});

		it("settles on the background once every answer of the burst contradicts the notification", async () => {
			const h = await orcaPane();
			h.feed("\x1b[?997;2n", DARK, DA1);
			for (const [i, delay] of BURST_DELAYS.entries()) {
				h.clock.advance(delay);
				h.feed(DARK);
				expect(h.input.capabilities.dark).toBe(false);
				h.feed(DA1);
				expect(h.input.capabilities.dark).toBe(i === BURST_DELAYS.length - 1);
			}
			expect(h.darks()).toEqual([false, true]);
		});
	});

	it("waits at handoff for the DA1 reply of an appearance poll still in flight", async () => {
		const h = await started(ORCA);
		h.feed(DA1); // Settle the startup emoji-width probe sentinel.
		const before = h.backgroundQueries();
		h.clock.advance(12_000);
		expect(h.backgroundQueries()).toBe(before + 1);
		let drained = false;
		const draining = h.input
			.drainInput(async () => {})
			.then(() => {
				drained = true;
			});
		for (let i = 0; i < 5; i++) await Promise.resolve();
		h.clock.advance(100);
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(drained).toBe(false);
		h.feed("\x1b]11;rgb:0000/0000/0000\x07", DA1);
		h.clock.advance(50);
		await draining;
		expect(h.received).toEqual([]);
	});

	it("drains a plain terminal that ignores DA1 after the quiet window, appearance query or not", async () => {
		const h = begin({ platform: "linux" });
		h.clock.advance(250); // Start gives up on the unanswered probes.
		h.input.refreshAppearance();
		let drained = false;
		void h.input
			.drainInput(async () => {})
			.then(() => {
				drained = true;
			});
		for (let i = 0; i < 5; i++) await Promise.resolve();
		h.clock.advance(50);
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(drained).toBe(true);
	});

	it("applies DEC 2048 in-band resize reports and the cell size they imply", () => {
		const h = begin();
		h.feed("\x1b[?2048;2$y");
		h.bytes("\x1b[48;40;120;800;1200t");
		expect(h.resizes).toEqual([[120, 40]]);
		expect(h.input.capabilities.cell).toEqual({ w: 10, h: 20 });
		h.feed("\x1b[48;40;120;800;1200t");
		expect(h.resizes).toHaveLength(1);
	});

	it("sizes iTerm2's cell in device pixels from ReportCellSize, not its points-based CSI 16 t answer", () => {
		const h = begin({ env: { TERM_PROGRAM: "iTerm.app" } });
		expect(h.out()).toContain("\x1b]1337;ReportCellSize\x1b\\");
		// Retina: a 12x24-point cell at backing scale 2; the later points answer does not override it.
		h.feed("\x1b]1337;ReportCellSize=24.0;12.0;2.0\x1b\\", "\x1b[6;24;12t");
		expect(h.input.capabilities.cell).toEqual({ w: 24, h: 48 });
		expect(h.received).toEqual([]);
	});
	it("marks TSP from the hello reply and still forwards it", () => {
		const hello = '\x1b_tsp;q;{"q":"hello","v":[1],"app":"omp"}\x1b\\';
		const h = begin({ hello });
		expect(h.out()).toContain(`${hello}\x1b[c`);
		h.bytes('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":[]}\x1b\\');
		expect(h.input.capabilities.tsp).toBe(true);
		expect(h.received).toEqual([
			{ type: "tsp", verb: "r", params: {}, body: '{"r":"hello","v":1,"term":"tern","kinds":[]}' },
		]);
	});

	it("keeps Tern's profile only when the hello batch's reply comes before its DA1", async () => {
		// An editor's xterm.js terminal launched from a Tern shell inherits TERM_PROGRAM=tern and Tern's kitty markers.
		const env = { TERM_PROGRAM: "tern", TERM: "xterm-256color", COLORTERM: "truecolor", KITTY_WINDOW_ID: "1" };
		const hello = '\x1b_tsp;q;{"q":"hello","v":[1],"app":"omp"}\x1b\\';
		const facts = (input: ProcessTerminalInput) => [
			input.identity.id,
			input.identity.notify,
			input.capabilities.images,
			input.tspExpected,
		];
		const inherited = await started({ env, hello });
		expect(facts(inherited.input)).toEqual(["trueColor", "bell", null, false]);
		const tern = begin({ env, hello });
		tern.bytes('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":[]}\x1b\\');
		tern.settle();
		expect(facts(tern.input)).toEqual(["tern", "osc99", "kitty", true]);
	});

	it("answers cursor queries 0-based, and null when the terminal stays silent", async () => {
		const h = begin();
		const position = h.input.queryCursor();
		expect(h.out()).toContain("\x1b[6n");
		h.bytes("\x1b[12;40R");
		expect(await position).toEqual({ row: 11, col: 39 });
		const silent = h.input.queryCursor();
		h.clock.advance(500);
		expect(await silent).toBeNull();
		h.feed("\x1b[1;5R");
		expect(h.received.at(-1)).toMatchObject({ type: "key", key: { id: "ctrl+f3" } });
	});

	it("forgets what the terminal answered when stopped", async () => {
		const h = begin();
		h.feed("\x1b]11;rgb:ffff/ffff/ffff\x07", "\x1b[?0u");
		await h.input.stop();
		expect(h.input.capabilities).toMatchObject({ background: null, dark: true, kittyKeyboard: false });
	});
});

describe("ProcessTerminalInput input, resize, title and mouse", () => {
	it("delivers keys, pastes, mouse and focus to listeners", () => {
		const h = begin();
		h.feed("x", "\x1b[200~pasted\x1b[201~", "\x1b[<0;3;2M", "\x1b[I");
		expect(h.received).toEqual([
			{ type: "key", key: { id: "x", kind: "press", raw: "x", text: "x" } },
			{ type: "paste", paste: { text: "pasted" } },
			{ type: "mouse", mouse: { row: 1, col: 2, button: "left", action: "press", mods: [] } },
			{ type: "focus", focused: true },
		]);
	});

	it("coalesces an unbracketed burst unless the loop was stalled", () => {
		let stalled = false;
		const h = begin({ isLoopStalled: () => stalled });
		h.feed("1. a\r2. b\r3. c");
		expect(h.received).toEqual([{ type: "paste", paste: { text: "1. a\r2. b\r3. c" } }]);
		stalled = true;
		h.received.length = 0;
		h.feed("a\rb\rc");
		h.clock.advance(0);
		expect(h.ids()).toEqual(["a", "enter", "b", "enter", "c"]);
	});

	it("fires resize on SIGWINCH/resize only when the size changed", () => {
		const h = begin();
		h.stdout.columns = 120;
		h.stdout.emit("resize");
		h.events.emit("SIGWINCH");
		expect(h.resizes).toEqual([[120, 30]]);
		expect([h.input.columns, h.input.rows]).toEqual([120, 30]);
	});

	it("saves the title once, sanitizes it, and restores it on stop", async () => {
		const h = begin();
		h.writes.length = 0;
		h.input.setTitle("omp\x1b]evil\x07 — work");
		h.input.setTitle("next");
		expect(h.writes).toEqual(["\x1b[22;0t\x1b]0;omp]evil — work\x07", "\x1b]0;next\x07"]);
		await h.input.stop();
		expect(h.out()).toContain("\x1b[23;0t");
	});

	it("switches mouse tracking and turns it off on stop", async () => {
		const h = begin();
		h.writes.length = 0;
		h.input.setMouse("click");
		h.input.setMouse("any");
		h.input.setMouse("any");
		expect(h.writes).toEqual(["\x1b[?1000h\x1b[?1006h", "\x1b[?1000l\x1b[?1003h\x1b[?1006h"]);
		await h.input.stop();
		expect(h.out()).toContain("\x1b[?1003l\x1b[?1006l");
	});

	it("wraps passthrough for the multiplexer it runs in", () => {
		expect(setup({ env: TMUX }).input.passthrough("\x1b]9;x\x07")).toBe("\x1bPtmux;\x1b\x1b]9;x\x07\x1b\\");
		expect(setup().input.passthrough("\x1b]9;x\x07")).toBe("\x1b]9;x\x07");
	});

	it("resolves the terminal behind tmux through the client lookup", () => {
		const h = setup({
			env: { ...TMUX, TERM_PROGRAM: "tmux", TERM: "tmux-256color" },
			tmux: args => (args[0] === "display-message" ? "ghostty 1.2\txterm-ghostty" : "on"),
		});
		expect(h.input.identity).toMatchObject({ id: "ghostty", multiplexer: "tmux" });
		expect(h.input.capabilities).toMatchObject({ images: "kitty", multiplexer: "tmux" });
	});
});

describe("ProcessTerminalInput terminal quirks", () => {
	it("rearms paste for input in tmux without marking the pane active on focus loss", async () => {
		const h = await started({ env: TMUX });
		expect(h.input.rearmsPaste).toBe(true);
		h.writes.length = 0;
		h.feed("\x1b[", "O", DA1);
		expect(h.received).toEqual([{ type: "focus", focused: false }]);
		expect(h.out()).toBe("");
		h.feed("ab");
		expect(h.out()).toBe("\x1b[?2004h");
		h.writes.length = 0;
		h.feed("\x1b[200~one");
		h.feed(" two");
		expect(h.out()).toBe("");
		h.feed("\x1b[201~");
		expect(h.received.at(-1)).toEqual({ type: "paste", paste: { text: "one two" } });
		h.input.stop();
		expect(h.input.rearmsPaste).toBe(false);
	});

	it("re-asserts bracketed paste once the terminal confirms it, outside multiplexers too", async () => {
		const h = await started();
		expect(h.input.rearmsPaste).toBe(false);
		h.feed("\x1b[?2004;2$y");
		expect(h.input.rearmsPaste).toBe(true);
	});

	it("does not trust OSC 11 through Zellij on macOS", async () => {
		const h = setup({ env: { ZELLIJ: "0" }, platform: "darwin" });
		const done = h.input.start();
		expect(h.out()).not.toContain("\x1b]11;?");
		h.feed(DA1, DA1);
		await done;
		h.feed("\x1b]11;rgb:ffff/ffff/ffff\x07");
		expect(h.input.capabilities.background).toBeNull();
		expect(begin({ env: { ZELLIJ: "0" }, platform: "linux" }).out()).toContain("\x1b]11;?");
	});

	it("uses Zellij's 996 light report over a conflicting forwarded host background", () => {
		const h = begin({ env: { ZELLIJ: "0" }, platform: "linux" });
		expect(h.out()).toContain("\x1b[?996n");
		// Zellij answers DA1 and CSI ?996n itself, reporting light mode, while it
		// forwards OSC 11 to a dark host terminal.
		h.feed(DA1, DA1, "\x1b[?997;2n", "\x1b]11;rgb:0000/0000/0000\x07");
		expect(h.input.capabilities).toMatchObject({ dark: false, background: { r: 0, g: 0, b: 0 } });
		// Outside Zellij the background's luminance still decides, and nothing asks for 996.
		const direct = begin();
		expect(direct.out()).not.toContain("\x1b[?996n");
		direct.feed(DA1, DA1, "\x1b[?997;2n", "\x1b]11;rgb:0000/0000/0000\x07");
		expect(direct.input.capabilities.dark).toBe(true);
	});

	describe("in a Herdr desktop terminal", () => {
		const HERDR = { HC_TERMINAL_ID: "t7" };
		/** Started with in-band resize on and a first report matching the 100×30 pty. */
		async function inBand(env: Record<string, string>) {
			const h = await started({ env });
			h.feed("\x1b[?2048;2$y", "\x1b[48;30;100;600;1000t");
			return h;
		}

		it("returns to the pty size after a peek report read late", async () => {
			// Herdr reports the smaller size of a peek but sends no report when the
			// terminal returns to its pane; with the peek's SIGWINCH coalesced away,
			// stdout never shows the peek size.
			const h = await inBand(HERDR);
			h.feed("\x1b[48;20;80;400;800t");
			expect([h.input.rows, h.input.columns]).toEqual([20, 80]);
			h.clock.advance(499);
			expect(h.resizes).toEqual([[80, 20]]);
			h.clock.advance(1);
			expect(h.resizes).toEqual([
				[80, 20],
				[100, 30],
			]);
			expect(h.input.capabilities.cell).toEqual({ w: 10, h: 20 });
		});

		// A grid-owning multiplexer in a Herdr pane owns its own pty; its reports stay authoritative.
		it.each([
			["a height-only peek", HERDR, "\x1b[48;15;100;300;1000t", [30, 100]],
			[
				"a tmux session inside it",
				{ ...HERDR, TMUX: "/tmp/tmux-501/default,1,0" },
				"\x1b[48;30;140;600;1400t",
				[30, 140],
			],
			["tmux known only by TERM", { ...HERDR, TERM: "tmux-256color" }, "\x1b[48;30;140;600;1400t", [30, 140]],
			[
				"Orca, which does not own the grid",
				{ ...HERDR, ORCA_PANE_KEY: "pane", ORCA_WORKTREE_ID: "wt" },
				"\x1b[48;20;80;400;800t",
				[30, 100],
			],
			["outside Herdr", {}, "\x1b[48;20;80;400;800t", [20, 80]],
		])("settles the in-band size after %s", async (_name, env, report, size) => {
			const h = await inBand(env);
			h.feed(report);
			h.clock.advance(600);
			expect([h.input.rows, h.input.columns]).toEqual(size);
		});

		it("keeps a report whose SIGWINCH follows it", async () => {
			const h = await inBand(HERDR);
			h.feed("\x1b[48;30;140;600;1400t");
			h.stdout.columns = 140;
			h.events.emit("SIGWINCH");
			h.clock.advance(600);
			expect(h.input.columns).toBe(140);
			expect(h.resizes).toEqual([[140, 30]]);
		});

		it("returns to the native console's size, not stdout's startup size", async () => {
			// Resizes of a native Windows console reach only its batch reader; stdout keeps the startup 100×30.
			let deliver: ((text: string) => void) | undefined;
			let resize: ((columns: number, rows: number) => void) | undefined;
			const h = setup({
				...WIN32,
				env: HERDR,
				consoleMode: {
					enable: () => 7,
					restore: () => {},
					read: (onText, onResize) => {
						deliver = onText;
						resize = onResize;
						return () => {};
					},
				},
			});
			const done = h.input.start();
			deliver!(`${DA1}${DA1}${DA1}`);
			await done;
			deliver!("\x1b[?2048;2$y");
			resize!(90, 30);
			deliver!("\x1b[48;30;90;600;900t");
			h.clock.advance(600);
			expect([h.input.rows, h.input.columns]).toEqual([30, 90]);
			// A peek report still returns to the console's size.
			deliver!("\x1b[48;20;80;400;800t");
			h.clock.advance(600);
			expect([h.input.rows, h.input.columns]).toEqual([30, 90]);
		});
	});

	it("refreshes tmux's background cache from the outer terminal before asking it", async () => {
		const h = await started({ env: TMUX });
		h.writes.length = 0;
		h.input.refreshAppearance();
		expect(h.out()).toBe("\x1bPtmux;\x1b\x1b]11;?\x07\x1b\\");
		h.clock.advance(100);
		expect(h.out()).toContain("\x1b]11;?\x07\x1b[c");
	});

	it.each([
		["blind to SIXEL", "", null],
		["drawing SIXEL", "  12: Sxl: (flag) true\n", "sixel"],
	] as const)(
		"uses SIXEL inside tmux only when tmux draws it to the attached client (%s)",
		async (_name, info, images) => {
			const h = setup({ env: TMUX, tmux: args => (args[0] === "display-message" ? "client0" : info) });
			const done = h.input.start();
			h.feed("\x1b[?62;4;22c", "\x1b[?62;4;22c", "\x1b[?2;0;800;600S", "\x1b[?62;4;22c");
			await done;
			expect(h.input.capabilities.images).toBe(images);
		},
	);

	it("shows progress with OSC 9;4, keeps it alive on Ghostty and clears it on stop", async () => {
		const h = await started({ env: { TERM_PROGRAM: "ghostty" } });
		h.writes.length = 0;
		h.input.setProgress(true);
		h.input.setProgress(true);
		expect(h.out()).toBe("\x1b]9;4;3\x07");
		h.clock.advance(1000);
		h.clock.advance(1000);
		expect(h.out()).toBe("\x1b]9;4;3\x07".repeat(3));
		h.writes.length = 0;
		await h.input.stop();
		expect(h.out().startsWith("\x1b]9;4;0;\x07")).toBe(true);
		h.clock.advance(5000);
		expect(h.out()).not.toContain("\x1b]9;4;3");

		const plain = await started({ env: { TERM_PROGRAM: "WezTerm" } });
		plain.writes.length = 0;
		plain.input.setProgress(true);
		plain.clock.advance(5000);
		plain.input.setProgress(false);
		expect(plain.out()).toBe("\x1b]9;4;3\x07\x1b]9;4;0;\x07");
	});

	it("writes a cursor shape once per change and hands the user's own back on stop", async () => {
		const h = await started();
		h.writes.length = 0;
		for (const shape of ["default", "block", "block", "bar"] as const) h.input.setCursorShape(shape);
		expect(h.out()).toBe("\x1b[0 q\x1b[2 q\x1b[6 q");
		h.writes.length = 0;
		await h.input.stop();
		expect(h.out()).toContain("\x1b[0 q");
		// A default shape needs no restoring.
		const plain = await started();
		plain.input.setCursorShape("default");
		plain.writes.length = 0;
		await plain.input.stop();
		expect(plain.out()).not.toContain(" q");
	});

	it("turns on VT input on a native Windows console and puts the mode back on stop", async () => {
		const calls: string[] = [];
		const h = await started({
			platform: "win32",
			nativeWindowsConsole: true,
			consoleMode: { enable: () => (calls.push("enable"), 7), restore: mode => calls.push(`restore:${mode}`) },
		});
		expect(calls).toEqual(["enable"]);
		await h.input.stop();
		expect(calls).toEqual(["enable", "restore:7"]);
	});

	it("reads a VT console through its batch reader instead of stdin, resizes included, until stop", async () => {
		const calls: string[] = [];
		let deliver: ((text: string) => void) | undefined;
		let resize: ((columns: number, rows: number) => void) | undefined;
		let fail: ((reason: string) => void) | undefined;
		const consoleMode = (vt: boolean): ProcessInputOptions["consoleMode"] => ({
			enable: () => (vt ? 7 : null),
			restore: mode => calls.push(`restore:${mode}`),
			read: (onText, onResize, onFail) => {
				calls.push("read");
				deliver = onText;
				resize = onResize;
				fail = onFail;
				return () => calls.push("stop");
			},
		});
		const h = setup({ platform: "win32", nativeWindowsConsole: true, consoleMode: consoleMode(true) });
		const done = h.input.start();
		// stdin is never read: libuv would take the console's records from the batch reader.
		expect(h.stdin.paused).toBe(true);
		deliver!(`${DA1}${DA1}${DA1}`);
		await done;
		deliver!("a\x1b[A");
		expect(h.ids()).toEqual(["a", "up"]);
		resize!(90, 20);
		expect(h.resizes).toEqual([[90, 20]]);
		// A reader that dies on a failed console read disconnects, as a failed stdin would.
		const disconnects: string[] = [];
		h.input.onDisconnect(reason => disconnects.push(reason));
		fail!("reading console input failed");
		expect(disconnects).toEqual(["stdin failed"]);
		await h.input.stop();
		expect(calls).toEqual(["read", "stop", "restore:7"]);

		// A console that refuses VT input reports keys without their sequences: stdin reads it.
		calls.length = 0;
		const plain = await started({ platform: "win32", nativeWindowsConsole: true, consoleMode: consoleMode(false) });
		expect(calls).toEqual([]);
		expect(plain.stdin.paused).toBe(false);
	});

	it("applies an in-band resize body whose terminator comes late, without typing the `t`", async () => {
		const h = await started();
		h.feed("\x1b[48;40;120;800;1200");
		h.clock.advance(100);
		h.feed("t");
		h.feed("\x1b[48;41;121;820;1210\x1b[48;42;122;840;1220t");
		expect(h.received).toEqual([]);
		expect(h.resizes).toEqual([
			[120, 40],
			[121, 41],
			[122, 42],
		]);
		// A `t` long after a complete report is a keystroke.
		h.clock.advance(1000);
		h.feed("t");
		expect(h.received).toHaveLength(1);
	});

	it("sends the TSP hello only where APC reaches the terminal", () => {
		const HELLO = "\x1b_tsp;hello\x1b\\";
		const sent = (env: Record<string, string>, tmux: ProcessInputOptions["tmux"] = () => null) =>
			begin({ env, hello: HELLO, tmux }).out().includes(HELLO);
		expect(sent({})).toBe(true);
		expect(sent({ PI_TUI_NATIVE: "0" })).toBe(false);
		expect(sent({ TERM_PROGRAM: "tern", TERN_TSP: "0" })).toBe(false);
		expect(sent({ TERN_TSP: "0", PI_TUI_NATIVE: "1" })).toBe(false);
		expect(sent({ TERN_TSP: "1" })).toBe(true);
		expect(sent({ STY: "1.pts" })).toBe(false);
		expect(sent({ ZELLIJ: "0", PI_TUI_NATIVE: "1" })).toBe(true);
		expect(sent({ DEVENV_RELOAD_FILE: "/tmp/r" })).toBe(false);
		// A Tern pane trusts session markers only, not a multiplexer TERM it inherited.
		expect(sent({ TERM_PROGRAM: "tern", TERM: "screen-256color" })).toBe(true);
		expect(sent({ TERM_PROGRAM: "tern", HERDR_ENV: "1" })).toBe(false);
		// tmux: only when the hosting terminal set `@tern-tsp`, whatever PI_TUI_NATIVE says.
		expect(sent({ ...TMUX, PI_TUI_NATIVE: "1" })).toBe(false);
		expect(sent(TMUX, args => (args.includes("@tern-tsp") ? "1\n" : null))).toBe(true);
	});

	it("keeps tmux from turning TSP messages into the pane title while it runs", async () => {
		const calls: string[] = [];
		const h = await started({
			env: { ...TMUX, TMUX_PANE: "%3" },
			hello: "\x1b_tsp;hello\x1b\\",
			tmux: args => {
				calls.push(args.join(" "));
				return args.includes("@tern-tsp") ? "1" : "";
			},
		});
		expect(calls).toContain("set-option -p -t %3 allow-set-title off");
		await h.input.stop();
		expect(calls.at(-1)).toBe("set-option -pu -t %3 allow-set-title");
	});

	it("registers the bundled icons over the Glyph Protocol and reports the late confirmation", async () => {
		const h = setup();
		const done = h.input.start();
		expect(h.out()).toContain("\x1b_25a1;s\x1b\\");
		h.feed("\x1b_25a1;s;fmt=glyf\x1b\\");
		expect(h.out()).toContain("\x1b_25a1;r;cp=");
		expect(h.out()).toContain("\x1b_25a1;q;cp=f0d57\x1b\\\x1b[c");
		h.settle();
		await done;
		expect(h.input.capabilities.glyphs).toBe(false);
		// The confirmation answers a probe sent after the startup batch: listeners hear it.
		h.feed("\x1b_25a1;q;cp=f0d57;status=glossary\x1b\\", DA1);
		expect(h.capabilities.at(-1)?.glyphs).toBe(true);
		expect(h.input.capabilities.glyphs).toBe(true);
		expect(h.received).toEqual([]);
		expect(begin({ env: TMUX }).out()).not.toContain("\x1b_25a1;");
		expect(begin({ env: { PI_NO_GLYPH_PROTOCOL: "1" } }).out()).not.toContain("\x1b_25a1;");
	});
});

describe("ProcessTerminalInput emoji presentation", () => {
	const PROBE = "\x1b7\x1b[?7l\x1b[8m\x1b[6n\u2714\uFE0F\x1b[6n\x1b[28m\x1b[?7h\x1b8\x1b[2X\x1b[c";

	/** Started with `reads` answered before the startup sentinels. */
	async function answered(options: Partial<ProcessInputOptions>, ...reads: string[]) {
		const h = setup(options);
		const done = h.input.start();
		h.feed(...reads);
		h.settle();
		await done;
		return h;
	}

	it("starts from the profile's answer", () => {
		expect(setup({ env: KITTY }).input.capabilities.emoji).toEqual({ vs16Wide: true, bareFits: true });
		expect(setup().input.capabilities.emoji).toEqual({ vs16Wide: false, bareFits: false });
	});

	it.each([1, 3] as const)("takes DEC 2027 status %i as wide U+FE0F forms, changing no mode", async status => {
		const h = await answered({}, `\x1b[?2027;${status}$y`);
		expect(h.out()).toContain("\x1b[?2027$p");
		expect(h.input.capabilities.emoji.vs16Wide).toBe(true);
		expect(h.capabilities.at(-1)?.emoji.vs16Wide).toBe(true);
		expect(h.out()).not.toContain("\x1b[?2027h");
		// Settled by the mode: no width probe.
		expect(h.out()).not.toContain(PROBE);
		h.writes.length = 0;
		h.input.stop();
		expect(h.out()).not.toContain("\x1b[?2027l");
	});

	it("turns on a settable DEC 2027 for the session and off on stop", async () => {
		const h = setup();
		const done = h.input.start();
		h.feed("\x1b[?2027;2$y");
		expect(h.writes.at(-1)).toBe("\x1b[?2027h");
		h.settle();
		await done;
		expect(h.input.capabilities.emoji.vs16Wide).toBe(true);
		expect(h.out()).not.toContain(PROBE);
		h.writes.length = 0;
		h.input.stop();
		expect(h.out()).toContain("\x1b[?2027l");
		expect(h.input.capabilities.emoji.vs16Wide).toBe(false);
	});

	it("keeps a known profile's answer when DEC 2027 is unrecognized", async () => {
		const h = await answered({ env: KITTY }, "\x1b[?2027;0$y");
		expect(h.input.capabilities.emoji.vs16Wide).toBe(true);
		expect(h.out()).not.toContain(PROBE);
	});

	it("leaves emoji alone inside a multiplexer", async () => {
		const h = await answered({ env: { ...TMUX, TERM_PROGRAM: "tmux", WEZTERM_PANE: "0" } }, "\x1b[?2027;2$y");
		for (const bytes of ["\x1b[?2027$p", "\x1b[?2027h", "UnicodeVersion", PROBE])
			expect(h.out()).not.toContain(bytes);
		expect(h.input.capabilities.emoji.vs16Wide).toBe(false);
	});

	it("switches WezTerm to Unicode 14 under a label and pops back to it on stop", () => {
		const h = begin({ env: { WEZTERM_PANE: "0" } });
		expect(h.writes[0]).toContain("\x1b]1337;UnicodeVersion=push omp\x1b\\\x1b]1337;UnicodeVersion=14\x1b\\");
		// Its default Unicode 9 advances U+FE0F one cell; the pushed 14 advances it two.
		expect(h.input.capabilities.emoji.vs16Wide).toBe(true);
		h.writes.length = 0;
		h.input.stop();
		expect(h.out()).toContain("\x1b]1337;UnicodeVersion=pop omp\x1b\\");
		expect(setup({ env: KITTY }).out()).not.toContain("UnicodeVersion");
	});

	it.each([
		[3, true],
		[2, false],
	] as const)("measures the U+FE0F advance of an unknown terminal (column after: %i)", async (after, wide) => {
		const h = await started();
		expect(h.writes.at(-1)).toBe(PROBE);
		// The anchor query goes out while the probe's reports are still in flight.
		const anchor = h.input.queryCursor();
		h.feed(`\x1b[5;1R\x1b[5;${after}R`, DA1, "\x1b[7;4R");
		expect(await anchor).toEqual({ row: 6, col: 3 });
		expect(h.input.capabilities.emoji.vs16Wide).toBe(wide);
		// The base profile already says narrow: only a wide answer notifies.
		expect(h.capabilities.map(caps => caps.emoji.vs16Wide)).toEqual(wide ? [true] : []);
		expect(h.received).toEqual([]);
	});

	it("ignores a width measured against the right edge", async () => {
		const h = await started();
		// Autowrap is off: a sample started one cell from the edge cannot advance past it.
		h.feed("\x1b[5;99R\x1b[5;100R", DA1);
		expect(h.input.capabilities.emoji.vs16Wide).toBe(false);
		expect(h.capabilities).toEqual([]);
	});

	it("skips the width probe once startup is over", async () => {
		const h = setup();
		const done = h.input.start();
		h.clock.advance(250);
		await done;
		h.settle();
		expect(h.out()).not.toContain(PROBE);
	});
});

describe("ProcessTerminalInput Windows Terminal cell aspect", () => {
	const WT = { env: { WT_SESSION: "x" }, platform: "linux" } as const;

	/** A settings reader whose reads the test settles one by one. */
	interface SettingsReader {
		readonly reads: PromiseWithResolvers<number | null>[];
		read(): Promise<number | null>;
		/** Resolves read `index` and lets its result land. */
		land(index: number, aspect: number | null): Promise<void>;
	}

	function settingsReader(): SettingsReader {
		const reads: PromiseWithResolvers<number | null>[] = [];
		return {
			reads,
			read: () => {
				const pending = Promise.withResolvers<number | null>();
				reads.push(pending);
				return pending.promise;
			},
			land: async (index, aspect) => {
				reads[index]!.resolve(aspect);
				await reads[index]!.promise;
			},
		};
	}

	/** Lets every queued microtask (a start that no longer waits included) run. */
	async function drainMicrotasks(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}

	function resize(stdout: EventEmitter & { columns: number; rows: number }, columns: number, rows: number): void {
		stdout.columns = columns;
		stdout.rows = rows;
		stdout.emit("resize");
	}

	/** Started with the startup sentinels answered and the settings read outlasting the probe timeout. */
	async function startedBeforeRead(wt: SettingsReader) {
		const h = setup({ ...WT, windowsTerminalCell: wt.read });
		const done = h.input.start();
		h.settle();
		h.clock.advance(250);
		await done;
		return h;
	}

	it("holds start until the settings read lands, so the first frame uses the displayed cell", async () => {
		const wt = settingsReader();
		const h = setup({ ...WT, windowsTerminalCell: wt.read });
		let ready = false;
		const done = h.input.start().then(() => {
			ready = true;
		});
		h.settle();
		await drainMicrotasks();
		expect(wt.reads).toHaveLength(1);
		expect(ready).toBe(false);
		await wt.land(0, 0.8);
		await done;
		expect(h.input.capabilities.cellAspect).toBe(0.8);
		expect(h.capabilities.at(-1)?.cellAspect).toBe(0.8);
	});

	it("does not hold start past the probe timeout and publishes a slow read when it lands", async () => {
		const wt = settingsReader();
		const h = await startedBeforeRead(wt);
		expect(h.input.capabilities.cellAspect).toBeNull();
		await wt.land(0, 0.8);
		expect(h.input.capabilities.cellAspect).toBe(0.8);
	});

	it("re-reads once resizes settle and drops a read overtaken by a newer one", async () => {
		const wt = settingsReader();
		const h = await startedBeforeRead(wt);
		resize(h.stdout, 120, 40);
		h.clock.advance(200);
		resize(h.stdout, 130, 42);
		h.clock.advance(249);
		expect(wt.reads).toHaveLength(1);
		h.clock.advance(1);
		expect(wt.reads).toHaveLength(2);
		await wt.land(1, 0.6);
		expect(h.input.capabilities.cellAspect).toBe(0.6);
		// The startup read lands last: the settings it saw are older.
		await wt.land(0, 0.8);
		expect(h.input.capabilities.cellAspect).toBe(0.6);
	});

	it.each([
		["a plain terminal", {}],
		["Windows Terminal over SSH", { WT_SESSION: "x", SSH_CONNECTION: "a 1 b 22" }],
		["Windows Terminal inside tmux", { WT_SESSION: "x", TMUX: "/tmp/t,1,0" }],
	] as const)("never reads settings in %s", async (_name, env) => {
		const wt = settingsReader();
		const h = await started({ env, platform: "linux", windowsTerminalCell: wt.read });
		resize(h.stdout, 120, 40);
		h.clock.advance(1000);
		expect(wt.reads).toHaveLength(0);
		expect(h.input.capabilities.cellAspect).toBeNull();
	});

	it("ignores a read that lands after stop and reads afresh on the next start", async () => {
		const wt = settingsReader();
		const h = await startedBeforeRead(wt);
		h.input.stop();
		await wt.land(0, 0.8);
		expect(h.input.capabilities.cellAspect).toBeNull();
		expect(h.capabilities.some(caps => caps.cellAspect !== null)).toBe(false);
		const done = h.input.start();
		h.settle();
		expect(wt.reads).toHaveLength(2);
		await wt.land(1, 0.8);
		await done;
		expect(h.input.capabilities.cellAspect).toBe(0.8);
	});

	it("releases a start still waiting on the settings read when stopped", async () => {
		const wt = settingsReader();
		const h = setup({ ...WT, windowsTerminalCell: wt.read });
		let ready = false;
		void h.input.start().then(() => {
			ready = true;
		});
		h.settle();
		await drainMicrotasks();
		expect(ready).toBe(false);
		h.input.stop();
		await drainMicrotasks();
		expect(ready).toBe(true);
		await wt.land(0, 0.8);
		expect(h.input.capabilities.cellAspect).toBeNull();
	});

	it("survives a settings reader that rejects, at startup and on resize", async () => {
		let reads = 0;
		const h = setup({
			...WT,
			windowsTerminalCell: () => {
				reads++;
				return Promise.reject(new Error("unreadable"));
			},
		});
		let ready = false;
		const done = h.input.start().then(() => {
			ready = true;
		});
		h.settle();
		await drainMicrotasks();
		expect(ready).toBe(true);
		await done;
		expect(h.input.capabilities.cellAspect).toBeNull();
		resize(h.stdout, 120, 40);
		h.clock.advance(250);
		await drainMicrotasks();
		expect(reads).toBe(2);
		expect(h.input.capabilities.cellAspect).toBeNull();
	});
});

describe("ProcessTerminalInput kitty file query", () => {
	const PROBE = "/tmp/probe.png";
	const query = () => kittyQueryFile(PROBE, 1)!;

	it.each([
		["OK", true],
		["ENOENT:no such file", false],
	])("answers %s with file transfer %p", async (message, expected) => {
		const h = await started({ env: KITTY });
		const answer = h.input.queryKittyFile(PROBE);
		expect(h.out()).toEndWith(`${query()}\x1b[c`);
		h.feed(`\x1b_Gi=1;${message}\x1b\\`, DA1);
		expect(await answer).toBe(expected);
	});

	it("is off as soon as DA1 arrives without an answer", async () => {
		const h = await started({ env: KITTY });
		const answer = h.input.queryKittyFile(PROBE);
		// The clock never advances: only the DA1 sentinel can settle the query.
		h.feed(DA1);
		expect(await answer).toBe(false);
	});

	it.each([
		["over SSH", { ...KITTY, SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" }],
		["inside tmux", { ...KITTY, ...TMUX, PI_FORCE_IMAGE_PROTOCOL: "kitty" }],
		["with PI_NO_KITTY_FILES=1", { ...KITTY, PI_NO_KITTY_FILES: "1" }],
		["without kitty graphics", {}],
	])("is not asked %s", async (_name, env) => {
		const h = await started({ env });
		const before = h.out().length;
		expect(await h.input.queryKittyFile(PROBE)).toBe(false);
		expect(h.out().slice(before)).toBe("");
	});
});

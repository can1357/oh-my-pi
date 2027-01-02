import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as os from "node:os";
import { DEFAULT_SPINNER_INTERVAL_MS } from "@oh-my-pi/pi-coding-agent/config/spinner-interval";
import {
	buildTerminalTitleWithState,
	disposeTerminalTitleState,
	initTerminalTitleState,
	osc7Url,
	popTerminalTitle,
	setExtensionTerminalTitle,
	setSessionTerminalTitle,
	setTerminalSessionSource,
	setTerminalTitlePrefix,
	setTerminalTitleSpinnerInterval,
	setTerminalTitleSpinnerStyle,
	setTerminalTitleState,
	setTerminalTitleStateShownByTerminal,
	type TerminalTitleSpinnerStyle,
	type TerminalTitleState,
} from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { createTerminalDriver, type TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import type { ScreenSwitch, TerminalIdentity, TerminalInput, TerminalPort } from "@oh-my-pi/pi-tui/driver/io";
import { type StreamSink, streamSink, type TtyStream } from "@oh-my-pi/pi-tui/driver/output/sink";
import { setTerminalHeadless } from "@oh-my-pi/pi-utils";
import { mockWindowsConsoleTitle, type WindowsConsoleTitleMock } from "./terminal-title-test-utils";

const LABEL = "my-project";
// Plain π: window titles render in the OS UI font, so nerd-font glyphs are unusable.
const BRAND = "π";
const WSL = { WSL_DISTRO_NAME: "Ubuntu" };
const VSCODE = { TERM_PROGRAM: "vscode" };

describe("buildTerminalTitleWithState", () => {
	type Platform = NodeJS.Platform | undefined;
	type Style = TerminalTitleSpinnerStyle | undefined;
	// [label, state, frame, enabled, platform, style, env, expected]; `{}` env hides host WSL and VS Code markers.
	it.each<
		[
			string | undefined,
			TerminalTitleState,
			number,
			boolean,
			Platform,
			Style,
			Record<string, string> | undefined,
			string,
		]
	>([
		// The separator between brand and label carries the state: '>' your turn, '!' attention.
		[LABEL, "idle", 0, true, undefined, undefined, undefined, `${BRAND} > ${LABEL}`],
		[LABEL, "attention", 0, true, undefined, undefined, undefined, `${BRAND} ! ${LABEL}`],
		// Working animates spinner frames in the separator slot.
		[LABEL, "working", 0, true, "linux", "braille", {}, `${BRAND} ⠋ ${LABEL}`],
		[LABEL, "working", 1, true, "linux", "braille", {}, `${BRAND} ⠙ ${LABEL}`],
		[LABEL, "working", 0, true, "win32", undefined, {}, `${BRAND} ⠙ ${LABEL}`],
		[LABEL, "working", 1, true, "win32", undefined, {}, `${BRAND} ⠸ ${LABEL}`],
		[LABEL, "working", 0, true, "linux", "dots", {}, `${BRAND} ⠁ ${LABEL}`],
		[LABEL, "working", 1, true, "linux", "dots", {}, `${BRAND} ⠂ ${LABEL}`],
		[LABEL, "working", 0, true, "linux", "line", {}, `${BRAND} - ${LABEL}`],
		[LABEL, "working", 1, true, "linux", "line", {}, `${BRAND} \\ ${LABEL}`],
		[LABEL, "working", 0, true, "linux", "pulse", {}, `${BRAND} ○ ${LABEL}`],
		[LABEL, "working", 4, true, "linux", "pulse", {}, `${BRAND} ● ${LABEL}`],
		[LABEL, "working", 8, true, "linux", "pulse", {}, `${BRAND} ○ ${LABEL}`],
		[LABEL, "working", 0, true, "win32", "dots", {}, `${BRAND} ⠁ ${LABEL}`],
		[LABEL, "working", 0, true, "win32", "pulse", {}, `${BRAND} ○ ${LABEL}`],
		[LABEL, "working", 0, true, "win32", "line", {}, `${BRAND} - ${LABEL}`],
		// Without a label the state stays visible as a trailing separator.
		[undefined, "idle", 0, true, undefined, undefined, undefined, `${BRAND} >`],
		[undefined, "attention", 0, true, undefined, undefined, undefined, `${BRAND} !`],
		[undefined, "working", 0, true, "linux", "braille", {}, `${BRAND} ⠋`],
		[undefined, "working", 1, true, "win32", undefined, {}, `${BRAND} ⠸`],
		// Disabled: the pre-state `π: label` layout regardless of state.
		[LABEL, "working", 3, false, undefined, undefined, undefined, `${BRAND}: ${LABEL}`],
		[LABEL, "idle", 0, false, undefined, undefined, undefined, `${BRAND}: ${LABEL}`],
		[LABEL, "attention", 0, false, undefined, undefined, undefined, `${BRAND}: ${LABEL}`],
		[undefined, "idle", 0, false, undefined, undefined, undefined, BRAND],
		// WSL keeps a static colon regardless of style.
		[LABEL, "working", 0, true, "linux", "braille", WSL, `${BRAND} : ${LABEL}`],
		[LABEL, "working", 1, true, "linux", "dots", WSL, `${BRAND} : ${LABEL}`],
		[undefined, "working", 1, true, "linux", "line", WSL, `${BRAND} :`],
		// VS Code keeps a static colon too.
		[LABEL, "working", 1, true, "linux", "braille", VSCODE, `${BRAND} : ${LABEL}`],
		[LABEL, "working", 1, true, "win32", undefined, VSCODE, `${BRAND} : ${LABEL}`],
		[LABEL, "attention", 0, true, "linux", undefined, VSCODE, `${BRAND} ! ${LABEL}`],
	])("(%p, %s, frame %d, enabled %p, %s, %s) → %#", (label, state, frame, enabled, platform, style, env, expected) => {
		expect(buildTerminalTitleWithState(label, state, frame, enabled, platform, style, env)).toBe(expected);
	});

	it("takes the frame index modulo the frame count", () => {
		const wrapped = buildTerminalTitleWithState(LABEL, "working", 9999, true, "linux", "braille", {});
		expect(wrapped).toMatch(new RegExp(`^${BRAND} \\S ${LABEL}$`));
		expect(wrapped).not.toContain("undefined");
	});
});

// Shutdown-leak regression (PR #4451): the `working` spinner's interval re-emits the title as
// an OSC-0 write on every tick; left running past teardown, a tick lands in the parent shell's
// tab after its title was restored. Pinned at the observable sink (`process.stdout.write` plus
// the native Windows title), with headless mode off, a forced TTY, and fake timers.
describe("disposeTerminalTitleState", () => {
	let writes: string[] = [];
	let prevHeadless = false;
	let ttyDescriptor: PropertyDescriptor | undefined;
	let windowsTitleMock: WindowsConsoleTitleMock;
	// WSL and VS Code keep the working title static; hide the host's markers so the spinner ticks.
	const wslEnvKeys = ["WSL_DISTRO_NAME", "WSL_INTEROP", "TERM_PROGRAM", "VSCODE_PID"] as const;
	let savedWslEnv: Record<string, string | undefined> = {};

	/** Titles observed through either sink (OSC writes plus the native title mock). */
	const titles = () => [
		...writes.map(payload => /\x1b\]0;([\s\S]*?)\x07/.exec(payload)?.[1]).filter((t): t is string => t !== undefined),
		...windowsTitleMock.titles,
	];
	const reset = () => {
		writes.length = 0;
		windowsTitleMock.titles.length = 0;
	};
	/** Titles emitted while the clock advances by `ms`. */
	const ticked = (ms: number) => {
		reset();
		vi.advanceTimersByTime(ms);
		return titles();
	};

	beforeEach(() => {
		vi.useFakeTimers();
		savedWslEnv = Object.fromEntries(wslEnvKeys.map(key => [key, Bun.env[key]]));
		for (const key of wslEnvKeys) delete Bun.env[key];
		prevHeadless = setTerminalHeadless(false);
		ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		windowsTitleMock = mockWindowsConsoleTitle();
		windowsTitleMock.succeeds = true;
		writes = [];
		spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
			writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array));
			return true;
		});
		// A known state from the public API: the UI owns the terminal (the previous teardown
		// latched it off), a fresh session base, run state idle.
		initTerminalTitleState();
		setTerminalTitleSpinnerStyle("braille");
		setTerminalTitleSpinnerInterval(DEFAULT_SPINNER_INTERVAL_MS);
		setTerminalTitlePrefix("");
		setTerminalTitleStateShownByTerminal(false);
		setSessionTerminalTitle("my-project");
		setTerminalTitleState("idle");
		reset();
	});

	afterEach(() => {
		// A started interval must never leak between tests.
		disposeTerminalTitleState();
		spyOn(process.stdout, "write").mockRestore();
		windowsTitleMock.restore();
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		setTerminalHeadless(prevHeadless);
		vi.useRealTimers();
		for (const key of wslEnvKeys) {
			const value = savedWslEnv[key];
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});

	it("stops the spinner so no further OSC-title write fires on a tick after dispose", () => {
		setTerminalTitleState("working");
		// Control: the live interval does write, so the silence after dispose is meaningful.
		expect(ticked(400).length).toBeGreaterThan(0);
		disposeTerminalTitleState();
		expect(ticked(4000)).toEqual([]);
	});

	it("stops the clock under an extension title and resumes on either release path", () => {
		setTerminalTitleState("working");
		for (const release of [() => setExtensionTerminalTitle(""), () => setSessionTerminalTitle("next")]) {
			setExtensionTerminalTitle("owned");
			setTerminalTitleState("working");
			expect(vi.getTimerCount()).toBe(0);
			release();
			expect(ticked(DEFAULT_SPINNER_INTERVAL_MS)).toHaveLength(1);
		}
	});

	it.each([
		// `shutdown()` disposes before `stop()` unsubscribes the session, so a live
		// `#handleAgentStart` can still set `working`; dispose is teardown, not a pause.
		{ label: "a run-state change", change: () => setTerminalTitleState("working") },
		// Routine session updates (rename, cwd change, an extension `newSession()` resuming past its
		// `await`) can land after shutdown; only `initTerminalTitleState` releases the latch.
		{ label: "a routine session title update", change: () => setSessionTerminalTitle("late-async-session") },
	])("latches: $label after dispose writes nothing and re-arms no spinner", ({ change }) => {
		setTerminalTitleState("working");
		disposeTerminalTitleState();
		reset();
		change();
		expect(titles()).toEqual([]);
		// Assert on the timer too: the write latch would hide an interval re-armed past shutdown.
		expect(vi.getTimerCount()).toBe(0);
		expect(ticked(4000)).toEqual([]);
	});

	it("re-emits on ownership release even when the new session's title is unchanged", () => {
		// After `popTerminalTitle()` the runtime does not know what is on screen, so the first
		// post-release write must not be deduped against a pre-dispose title.
		setSessionTerminalTitle("same-session");
		disposeTerminalTitleState();
		reset();
		initTerminalTitleState();
		setSessionTerminalTitle("same-session");
		expect(titles().some(title => title.includes("same-session"))).toBe(true);
	});

	it("releases the latch and re-arms a live spinner when the terminal is claimed again", () => {
		// Releasing the flag alone would leave a stopped timer behind `working`: a frozen frame.
		setTerminalTitleState("working");
		disposeTerminalTitleState();
		reset();
		initTerminalTitleState();
		setSessionTerminalTitle("next-session");
		expect(titles().some(title => title.includes("next-session"))).toBe(true);
		expect(ticked(400).length).toBeGreaterThan(0);
	});

	it.each([
		{ style: "line", pattern: /^π [-\\|/] my-project$/ },
		{ style: "pulse", pattern: /^π [○◔◑◕●] my-project$/ },
	])("emits the $style glyph set on live spinner ticks", ({ style, pattern }) => {
		setTerminalTitleSpinnerStyle(style);
		setTerminalTitleState("working");
		const emitted = ticked(400);
		expect(emitted.length).toBeGreaterThan(0);
		for (const title of emitted) expect(title).toMatch(pattern);
	});

	it("falls back to the centered default for an unknown style", () => {
		setTerminalTitleSpinnerStyle("line");
		setTerminalTitleSpinnerStyle("nope");
		setTerminalTitleState("working");
		expect(ticked(DEFAULT_SPINNER_INTERVAL_MS * 2).some(title => title.includes("⠸") || title.includes("⢰"))).toBe(
			true,
		);
	});

	it("ticks at the configured interval, re-arming a live spinner on change", () => {
		setTerminalTitleState("working");
		setTerminalTitleSpinnerInterval(1000);
		reset();
		// Nothing before the new period elapses, though the default period passed several times.
		vi.advanceTimersByTime(999);
		expect(titles()).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(titles()).toHaveLength(1);
		vi.advanceTimersByTime(1000);
		expect(titles()).toHaveLength(2);
	});

	it("leaves the run state to a terminal that shows it, and takes it back when the terminal stops", () => {
		setTerminalTitleState("working");
		setTerminalTitleStateShownByTerminal(true);
		expect(titles().at(-1)).toBe("π: my-project");
		// No spinner frames rewrite the tab's label, and a wait on the user adds no `!`.
		expect(ticked(4000)).toEqual([]);
		setTerminalTitleState("attention");
		expect(titles()).toEqual([]);

		setTerminalTitleStateShownByTerminal(false);
		expect(titles()).toEqual(["π ! my-project"]);
		setTerminalTitleState("working");
		expect(ticked(400).length).toBeGreaterThan(0);
	});

	it("pins a static ':' working separator and schedules no timer at interval 0", () => {
		setTerminalTitleSpinnerInterval(0);
		reset();
		setTerminalTitleState("working");
		expect(titles()).toEqual(["π : my-project"]);
		expect(vi.getTimerCount()).toBe(0);
		expect(ticked(DEFAULT_SPINNER_INTERVAL_MS * 10)).toEqual([]);
		// Other states are unaffected by the static spinner.
		setTerminalTitleState("idle");
		expect(titles()).toEqual(["π > my-project"]);
	});

	it("puts the title prefix before the live title but not before an extension's title", () => {
		setTerminalTitlePrefix(" 🔵 ");
		expect(titles()).toEqual(["🔵 π > my-project"]);
		reset();
		setTerminalTitleState("working");
		const ticks = ticked(DEFAULT_SPINNER_INTERVAL_MS * 2);
		expect(ticks.length).toBeGreaterThan(0);
		for (const title of ticks) expect(title).toMatch(/^🔵 π \S my-project$/);
		reset();
		setExtensionTerminalTitle("owned");
		expect(titles()).toEqual(["owned"]);
		reset();
		setSessionTerminalTitle("next");
		setTerminalTitlePrefix("");
		expect(titles().at(-1)).toMatch(/^π \S next$/);
	});

	it("clears the title before popping the saved one on shutdown", () => {
		// Without a title stack the pop is ignored, so the clear takes omp's title off; with one,
		// the pop must come last or the clear would wipe the restored title.
		disposeTerminalTitleState();
		popTerminalTitle();
		expect(writes).toEqual(["\x1b]0;\x07\x1b[23;2t"]);
	});

	it("restores the initial Windows console title on teardown and does not overwrite it on pop", () => {
		const originalPlatform = process.platform;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			windowsTitleMock.current = "original-shell-title";
			initTerminalTitleState();
			setSessionTerminalTitle("running-session");
			expect(windowsTitleMock.titles).toContain("π > running-session");

			reset();
			// The `InteractiveMode.shutdown()` order: dispose, then pop.
			disposeTerminalTitleState();
			expect(windowsTitleMock.titles.at(-1)).toBe("original-shell-title");
			// ConPTY applies OSC 0 as a console-title set: the clear would blank the restore.
			popTerminalTitle();
			expect(writes).toEqual([]);
			expect(windowsTitleMock.titles.at(-1)).toBe("original-shell-title");
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		}
	});

	it("holds native Windows title writes while output drains and applies only the latest", async () => {
		const originalPlatform = process.platform;
		const controlled = controlledStream();
		const driver = await startTitleTestDriver(controlled.stream);
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			controlled.clearWrites();
			controlled.hold();
			driver.writeRaw("frame");
			reset();

			setSessionTerminalTitle("queued-session");
			setTerminalTitleState("working");
			vi.advanceTimersByTime(DEFAULT_SPINNER_INTERVAL_MS * 4);
			expect(titles()).toEqual([]);
			expect(writes).toEqual([]);

			setTerminalTitleState("idle");
			controlled.release();
			expect(titles()).toEqual(["π > queued-session"]);
			expect(writes).toEqual([]);
		} finally {
			controlled.release();
			await driver.stop();
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		}
	});

	it("restores the initial Windows console title only after queued output drains", async () => {
		const originalPlatform = process.platform;
		const controlled = controlledStream();
		const driver = await startTitleTestDriver(controlled.stream);
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			windowsTitleMock.current = "original-shell-title";
			initTerminalTitleState();
			controlled.clearWrites();
			controlled.hold();
			driver.writeRaw("frame");
			reset();

			setSessionTerminalTitle("running-session");
			expect(titles()).toEqual([]);
			disposeTerminalTitleState();
			popTerminalTitle();
			expect(windowsTitleMock.titles).toEqual([]);
			// popTerminalTitle's ordered OSC clear stays behind the queued frame; the native
			// restore follows once that frame has drained and wins over the clear.
			expect(controlled.writes.at(-1)).toContain("\x1b]0;\x07\x1b[23;2t");

			controlled.release();
			expect(windowsTitleMock.titles).toEqual(["original-shell-title"]);
		} finally {
			controlled.release();
			await driver.stop();
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		}
	});

	it("keeps a latched native failure on ordered OSC even if the native call would succeed again", async () => {
		const originalPlatform = process.platform;
		const controlled = controlledStream();
		const driver = await startTitleTestDriver(controlled.stream);
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			controlled.clearWrites();
			windowsTitleMock.succeeds = false;
			reset();

			setSessionTerminalTitle("first-session");
			expect(windowsTitleMock.titles).toEqual([]);
			expect(controlled.writes.join("")).toContain("π > first-session");

			controlled.clearWrites();
			controlled.hold();
			driver.writeRaw("SIXEL-FRAME");
			windowsTitleMock.succeeds = true;
			reset();
			setSessionTerminalTitle("second-session");

			expect(windowsTitleMock.titles).toEqual([]);
			expect(controlled.writes).toEqual(["SIXEL-FRAME", "\x1b]0;π > second-session\x07"]);
			controlled.release();
			expect(windowsTitleMock.titles).toEqual([]);
		} finally {
			controlled.release();
			await driver.stop();
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		}
	});

	it("applies a title once when the driver completes the drain callback inline", async () => {
		const originalPlatform = process.platform;
		const sink = inlineDrainSink();
		const driver = createTitleDriver(sink);
		await driver.start();
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			reset();
			expect(driver.outputPending()).toBeGreaterThan(0);
			setSessionTerminalTitle("inline-session");
			expect(windowsTitleMock.titles).toEqual(["π > inline-session"]);
			expect(sink.writes.join("")).not.toContain("π > inline-session");
		} finally {
			await driver.stop();
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		}
	});
});

/** A real driver over an in-memory stream whose write completions the test holds and releases. */
async function startTitleTestDriver(stream: TtyStream) {
	const driver = createTitleDriver(streamSink(stream, { conpty: () => false }));
	await driver.start();
	return driver;
}

/** Build the real driver without the Windows native console probe (the test drives an injected sink). */
function createTitleDriver(sink: NonNullable<TerminalDriverOptions["sink"]>) {
	const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
	try {
		return createTerminalDriver({ env: {}, sink, input: port => titleTestInput(port) });
	} finally {
		if (descriptor) Object.defineProperty(process.stdout, "isTTY", descriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
	}
}

function titleTestInput(port: TerminalPort): TerminalInput {
	const capabilities: TerminalCapabilities = {
		truecolor: true,
		colors: 16_777_216,
		synchronizedOutput: true,
		hyperlinks: true,
		images: null,
		kittyKeyboard: false,
		bracketedPaste: true,
		background: null,
		dark: true,
		cell: null,
		cellAspect: null,
		multiplexer: null,
		textSizing: false,
		tsp: false,
		emoji: { vs16Wide: false, bareFits: false },
		styledUnderlines: false,
		italics: true,
		glyphs: false,
	};
	const identity: TerminalIdentity = {
		id: "trueColor",
		multiplexer: null,
		ssh: false,
		conpty: false,
		version: null,
		notify: "osc99",
		richNotifications: false,
	};
	return {
		columns: 80,
		rows: 24,
		capabilities,
		identity,
		rearmsPaste: false,
		tspExpected: false,
		async start() {
			port.write("<modes>");
		},
		stop() {
			port.write("<restore>");
		},
		onInput: () => () => {},
		onResize: () => () => {},
		onCapabilities: () => () => {},
		onDisconnect: () => () => {},
		setTitle() {},
		setMouse() {},
		refreshAppearance() {},
		queryCursor: async () => ({ row: 0, col: 0 }),
		passthrough: sequence => sequence,
		switchScreen(alternate): ScreenSwitch {
			return alternate
				? { before: "<alt-before>", after: "<alt-after>" }
				: { before: "<main-before>", after: "<main-after>" };
		},
		setProgress() {},
		setCursorShape() {},
		onHelloSettled: () => () => {},
	};
}

/** A non-fd stream whose write callbacks stay pending until released. */
function controlledStream() {
	const writes: string[] = [];
	const held: ((error?: Error | null) => void)[] = [];
	let auto = true;
	const stream: TtyStream = {
		get writableLength() {
			return held.length > 0 ? 32 * 1024 : 0;
		},
		writableNeedDrain: false,
		once() {},
		write(data, callback) {
			writes.push(data);
			if (!callback) return true;
			if (auto) callback();
			else held.push(callback);
			return true;
		},
	};
	return {
		stream,
		writes,
		clearWrites() {
			writes.length = 0;
		},
		hold() {
			auto = false;
		},
		release() {
			auto = true;
			for (const callback of held.splice(0)) callback();
		},
	};
}

/** A sink that always reports a backlog but invokes drain callbacks synchronously. */
function inlineDrainSink(): StreamSink & { writes: string[] } {
	const writes: string[] = [];
	return {
		writes,
		write(data) {
			writes.push(data);
		},
		flush: async () => {},
		pending: () => 1,
		onDrain(callback) {
			callback();
		},
	};
}

// Tern names omp's directory in its composer bar from the OSC 7 omp writes, as
// it does for a shell's prompt; other terminals must not hear it.
describe("reporting the session to Tern", () => {
	const OSC7 = /\x1b\]7;([^\x07]*)\x07/g;
	let writes = "";
	let stdoutSpy: { mockRestore(): void } | undefined;
	let prevHeadless = false;
	let ttyDescriptor: PropertyDescriptor | undefined;
	let prevTermProgram: string | undefined;

	beforeEach(() => {
		prevHeadless = setTerminalHeadless(false);
		ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		writes = "";
		stdoutSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
			writes += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
			return true;
		});
		initTerminalTitleState();
	});

	afterEach(() => {
		disposeTerminalTitleState();
		stdoutSpy?.mockRestore();
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
		else Bun.env.TERM_PROGRAM = prevTermProgram;
		setTerminalHeadless(prevHeadless);
	});

	it.skipIf(process.platform === "win32")("reports the directory with OSC 7 when it changes", () => {
		let cwd = "/work/my project";
		setTerminalSessionSource({ file: () => undefined, cwd: () => cwd });
		// Retitling in the same directory says nothing new.
		setSessionTerminalTitle("my-project");
		cwd = "/work/other";
		setSessionTerminalTitle("my-project");
		expect([...writes.matchAll(OSC7)].map(match => match[1])).toEqual([
			`file://${os.hostname()}/work/my%20project`,
			`file://${os.hostname()}/work/other`,
		]);
	});

	it("keeps a Windows share's server in the path, not the host", () => {
		const host = os.hostname();
		expect(osc7Url(String.raw`\\127.0.0.1\ovnfs\wt-example`, { windows: true })).toBe(
			`file://${host}//127.0.0.1/ovnfs/wt-example`,
		);
		expect(osc7Url(String.raw`C:\Users\me\My Repo`, { windows: true })).toBe(`file://${host}/C:/Users/me/My%20Repo`);
	});

	it("reports nothing to other terminals", () => {
		Bun.env.TERM_PROGRAM = "ghostty";
		setTerminalSessionSource({ file: () => undefined, cwd: () => "/work/other" });
		setSessionTerminalTitle("my-project");
		expect(writes).not.toContain("\x1b]7;");
	});
});

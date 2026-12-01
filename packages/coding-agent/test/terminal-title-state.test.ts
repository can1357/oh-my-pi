import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as os from "node:os";
import { DEFAULT_SPINNER_INTERVAL_MS } from "@oh-my-pi/pi-coding-agent/config/spinner-interval";
import {
	buildTerminalTitleWithState,
	disposeTerminalTitleState,
	initTerminalTitleState,
	popTerminalTitle,
	setExtensionTerminalTitle,
	setSessionTerminalTitle,
	setTerminalSessionSource,
	setTerminalTitle,
	setTerminalTitleLayout,
	setTerminalTitleSpinnerInterval,
	setTerminalTitleSpinnerStyle,
	setTerminalTitleState,
	type TerminalTitleSpinnerStyle,
	type TerminalTitleState,
} from "@oh-my-pi/pi-coding-agent/utils/title-generator";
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

	it("drops the brand when it is turned off, down to the bare label without run state", () => {
		const unbranded = (label: string | undefined, state: TerminalTitleState, enabled: boolean) =>
			buildTerminalTitleWithState(label, state, 0, enabled, "linux", "braille", {}, false, false);
		expect(unbranded(LABEL, "idle", true)).toBe(`> ${LABEL}`);
		expect(unbranded(LABEL, "working", true)).toBe(`⠋ ${LABEL}`);
		expect(unbranded(LABEL, "attention", true)).toBe(`! ${LABEL}`);
		expect(unbranded(LABEL, "working", false)).toBe(LABEL);
		// With neither brand nor label the title still names the program instead of going blank.
		expect(unbranded(undefined, "idle", true)).toBe("> omp");
		expect(unbranded(undefined, "idle", false)).toBe("omp");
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
		setTerminalTitleLayout(true, true);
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

	it("latches: a direct setTerminalTitle after dispose cannot write the shell's tab", () => {
		// `setTerminalTitle` is exported and writes straight out, bypassing the composed state; a
		// delayed caller after teardown would land in the tab `popTerminalTitle()` restored.
		const writesFor = (title: string) => {
			reset();
			setTerminalTitle(title);
			return titles();
		};
		expect(writesFor("live write").length).toBeGreaterThan(0);
		disposeTerminalTitleState();
		expect(writesFor("after teardown")).toEqual([]);
		// The latch releases only on the explicit ownership path.
		initTerminalTitleState();
		expect(writesFor("owned again").length).toBeGreaterThan(0);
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

	it("turns the brand and run state off in one write, with no intermediate title", () => {
		setTerminalTitleState("working");
		reset();

		setTerminalTitleLayout(false, false);

		expect(titles()).toEqual(["my-project"]);
		expect(vi.getTimerCount()).toBe(0);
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
});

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

	it("reports nothing to other terminals", () => {
		Bun.env.TERM_PROGRAM = "ghostty";
		setTerminalSessionSource({ file: () => undefined, cwd: () => "/work/other" });
		setSessionTerminalTitle("my-project");
		expect(writes).not.toContain("\x1b]7;");
	});
});

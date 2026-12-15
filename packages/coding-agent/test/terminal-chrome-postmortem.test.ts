import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ProcessTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import * as driverSession from "@oh-my-pi/pi-tui/driver/session";
import { postmortem, setTerminalHeadless } from "@oh-my-pi/pi-utils";
import { createModeHarness } from "./helpers/tcodingagen19";

const TITLE_POP = "\x1b]0;\x07\x1b[23;2t";
const CLEAR_TERN_SESSION = "\x1b]1337;SetUserVar=omp_session_file\x07";

function captureTerminalOutput(driver: ProcessTerminalDriver, onStdout?: (text: string) => void) {
	const stdoutWrites: string[] = [];
	const driverWrites: string[] = [];
	const prevHeadless = setTerminalHeadless(false);
	const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
		stdoutWrites.push(text);
		onStdout?.(text);
		return true;
	});
	const origWriteRaw = driver.writeRaw.bind(driver);
	const driverSpy = vi.spyOn(driver, "writeRaw").mockImplementation(data => {
		driverWrites.push(data);
		origWriteRaw(data);
	});
	return {
		stdoutWrites,
		driverWrites,
		allOutput: () => stdoutWrites.join("") + driverWrites.join(""),
		clear() {
			stdoutWrites.length = 0;
			driverWrites.length = 0;
		},
		restore() {
			driverSpy.mockRestore();
			stdoutSpy.mockRestore();
			if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
			else Reflect.deleteProperty(process.stdout, "isTTY");
			setTerminalHeadless(prevHeadless);
		},
	};
}

async function setupModeWithChromeCallback() {
	let chromeCallback: ((reason: postmortem.Reason) => Promise<void> | void) | undefined;
	const unregisterCallbacks: Array<() => void> = [];
	const origRegister = postmortem.register.bind(postmortem);
	const registerSpy = vi.spyOn(postmortem, "register").mockImplementation((id, cb, opts) => {
		const unsub = origRegister(id, cb, opts);
		unregisterCallbacks.push(unsub);
		if (id === "terminal-chrome") chromeCallback = cb;
		return unsub;
	});

	const h = await createModeHarness({
		startTerminal: true,
		terminal: { settings: Settings.isolated({ "startup.quiet": true }) },
	});
	await h.mode.init({ suppressWelcomeIntro: true });
	registerSpy.mockRestore();
	if (!chromeCallback) throw new Error("Expected terminal-chrome postmortem callback to be registered");

	const driver = driverSession.activeTerminalDriver();
	if (!driver) throw new Error("Expected an active terminal driver after init");

	return {
		h,
		driver,
		chromeCallback,
		cleanup() {
			for (const unsub of unregisterCallbacks) unsub();
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("terminal-chrome postmortem cleanup", () => {
	it("latches without writing to stdout when the terminal is already declared dead", async () => {
		const prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		const { h, driver, chromeCallback, cleanup } = await setupModeWithChromeCallback();
		const output = captureTerminalOutput(driver);
		try {
			vi.spyOn(postmortem, "isTerminalDeclaredDead").mockReturnValue(true);
			output.clear();

			await chromeCallback(postmortem.Reason.SIGTERM);

			expect(output.allOutput()).not.toContain(TITLE_POP);
			expect(output.allOutput()).not.toContain(CLEAR_TERN_SESSION);

			// State is latched: a subsequent releaseTerminalChrome() is a no-op and writes nothing.
			h.mode.releaseTerminalChrome();
			expect(output.allOutput()).not.toContain(TITLE_POP);
		} finally {
			output.restore();
			cleanup();
			await h.dispose();
			if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
			else Bun.env.TERM_PROGRAM = prevTermProgram;
		}
	});

	it("calls emergencyTerminalRestore() before popping the terminal title on Reason.EXIT", async () => {
		const prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		const { h, driver, chromeCallback, cleanup } = await setupModeWithChromeCallback();
		const order: string[] = [];
		const output = captureTerminalOutput(driver, text => {
			if (text.includes(TITLE_POP)) order.push("popTitle");
		});
		try {
			const origRestoreNow = driver.restoreNow.bind(driver);
			vi.spyOn(driver, "restoreNow").mockImplementation(() => {
				order.push("restoreNow");
				origRestoreNow();
			});

			output.clear();
			await chromeCallback(postmortem.Reason.EXIT);

			expect(order).toEqual(["restoreNow", "popTitle"]);
			expect(output.allOutput()).not.toContain(CLEAR_TERN_SESSION);
		} finally {
			output.restore();
			cleanup();
			await h.dispose();
			if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
			else Bun.env.TERM_PROGRAM = prevTermProgram;
		}
	});

	it("pops the terminal title while preserving Tern omp_session_file on signal exits", async () => {
		const prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		const { h, driver, chromeCallback, cleanup } = await setupModeWithChromeCallback();
		const output = captureTerminalOutput(driver);
		try {
			const restoreSpy = vi.spyOn(driver, "restoreNow");
			output.clear();

			await chromeCallback(postmortem.Reason.SIGTERM);

			expect(restoreSpy).not.toHaveBeenCalled();
			expect(output.allOutput()).toContain(TITLE_POP);
			expect(output.allOutput()).not.toContain(CLEAR_TERN_SESSION);
		} finally {
			output.restore();
			cleanup();
			await h.dispose();
			if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
			else Bun.env.TERM_PROGRAM = prevTermProgram;
		}
	});
});

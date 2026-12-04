import { describe, expect, it } from "bun:test";
import type { TerminalCapabilities, TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import type { TerminalInput, TerminalPort } from "@oh-my-pi/pi-tui/driver/io";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { Shell } from "../src/ui/shell/shell";

function deferredDriver(): {
	driver: TerminalDriverOptions;
	releaseStop: () => void;
	stopCount: () => number;
	startCount: () => number;
} {
	let starts = 0;
	let stops = 0;
	let gate = Promise.withResolvers<void>();

	const capabilities: TerminalCapabilities = {
		truecolor: true,
		colors: 16_777_216,
		synchronizedOutput: false,
		hyperlinks: false,
		textSizing: false,
		images: null,
		kittyKeyboard: false,
		bracketedPaste: false,
		background: null,
		dark: true,
		cell: null,
		multiplexer: null,
		tsp: false,
		emoji: { vs16Wide: false, bareFits: false },
		styledUnderlines: false,
		italics: false,
		glyphs: false,
	};

	const driver: TerminalDriverOptions = {
		sink: {
			write() {},
			async flush() {},
		},
		input(_port: TerminalPort): TerminalInput {
			return {
				columns: 80,
				rows: 24,
				capabilities,
				identity: {
					id: "base",
					multiplexer: null,
					ssh: false,
					conpty: false,
					version: null,
					notify: "bell",
					richNotifications: false,
				},
				rearmsPaste: false,
				async start() {
					starts++;
				},
				async drainInput() {
					stops++;
					await gate.promise;
				},
				stop() {},
				keyboardScreenModes() {
					return { enterAlt: "", leaveAltBefore: "", leaveAltAfter: "" };
				},
				setTitle() {},
				setMouse() {},
				refreshAppearance() {},
				async queryCursor() {
					return null;
				},
				passthrough(sequence: string) {
					return sequence;
				},
				setProgress() {},
				setCursorShape() {},
				tspExpected: false,
				onHelloSettled() {
					return () => {};
				},
				onInput() {
					return () => {};
				},
				onResize() {
					return () => {};
				},
				onCapabilities() {
					return () => {};
				},
				onDisconnect() {
					return () => {};
				},
			};
		},
	};

	return {
		driver,
		releaseStop: () => {
			gate.resolve();
			gate = Promise.withResolvers<void>();
		},
		stopCount: () => stops,
		startCount: () => starts,
	};
}

describe("Shell.stop", () => {
	it("awaits an in-flight stop on concurrent stop() and subsequent start()", async () => {
		const shell = new Shell();
		const { driver, releaseStop, stopCount, startCount } = deferredDriver();
		const theme = () => ({}) as Theme;

		await shell.start({ theme, native: false, driver });
		expect(startCount()).toBe(1);

		let firstSettled = false;
		let secondSettled = false;
		const first = shell.stop().then(() => {
			firstSettled = true;
		});
		const second = shell.stop().then(() => {
			secondSettled = true;
		});

		await Promise.resolve();
		await Promise.resolve();
		expect(stopCount()).toBe(1);
		expect(firstSettled).toBe(false);
		expect(secondSettled).toBe(false);

		let restartSettled = false;
		const restart = shell.start({ theme, native: false, driver }).then(() => {
			restartSettled = true;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(restartSettled).toBe(false);
		expect(startCount()).toBe(1);

		releaseStop();
		await Promise.all([first, second, restart]);
		expect(firstSettled).toBe(true);
		expect(secondSettled).toBe(true);
		expect(restartSettled).toBe(true);
		expect(startCount()).toBe(2);

		const finalStop = shell.stop();
		releaseStop();
		await finalStop;
	});
});

/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { Settings, resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { signal } from "@oh-my-pi/pi-tui";
import type { Clock } from "@oh-my-pi/pi-tui/driver/input/clock";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

let term: ModeTerminal;
let release: (() => void) | undefined;

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	initTheme();
	term = createModeTerminal({ columns: 60, rows: 16 });
	release = undefined;
	const clock: Clock = {
		now: () => performance.now(),
		schedule(ms, fn) {
			// The tokenizer's default lone-Esc key timeout and its burst window: held until the test releases them.
			if (ms === 20 || ms === 10) {
				release = fn;
				return () => {
					release = undefined;
				};
			}
			const timer = setTimeout(fn, ms);
			return () => clearTimeout(timer);
		},
	};
	// A loop the watchdog sees as stalled makes the tokenizer deliver a burst at once instead of holding it.
	Object.assign(term.memory.options, { clock, isLoopStalled: () => false });
	await term.start();
});

afterEach(async () => {
	await term.frame.shell.stop();
	term.dispose();
	resetSettingsForTest();
});

it.each(["escape", "enter"])("waits for held %s to be delivered before its covering frame", async key => {
	const label = signal("BEFORE INPUT");
	term.frame.shell.overlays.show(() => (
		<col
			onKey={event => {
				label.set(`TAKEN ${event.id}`);
				return true;
			}}
		>
			<text text={label} />
		</col>
	));
	await term.settle();
	term.press(key);
	let settled = false;
	const settling = term.settle().then(() => {
		settled = true;
	});
	await Bun.sleep(60);
	expect(settled).toBe(false);
	expect(label()).toBe("BEFORE INPUT");
	expect(release).toBeDefined();
	release?.();
	await settling;
	expect(label()).toBe(`TAKEN ${key}`);
	expect(term.text()).toContain(`TAKEN ${key}`);
});

it("replaces a frame wait when more held input arrives before settling", async () => {
	const label = signal("BEFORE INPUT");
	term.frame.shell.overlays.show(() => (
		<col
			onKey={event => {
				label.set(`TAKEN ${event.id}`);
				return true;
			}}
		>
			<text text={label} />
		</col>
	));
	await term.settle();
	const painted = Promise.withResolvers<void>();
	const stop = term.frame.shell.host!.onFrame(() => {
		stop();
		term.press("escape");
		painted.resolve();
	});
	const settling = term.settle();
	await painted.promise;
	await Bun.sleep(60);
	release?.();
	await settling;
	expect(term.text()).toContain("TAKEN escape");
});

it("waits for the next input's frame when a complete key arrives between polls", async () => {
	const label = signal("BEFORE INPUT");
	term.frame.shell.overlays.show(() => (
		<col
			onKey={event => {
				label.set(`TAKEN ${event.id}`);
				return true;
			}}
		>
			<text text={label} />
		</col>
	));
	await term.settle();
	term.frame.frameInterval.set(150);
	const stop = term.frame.shell.host!.onFrame(() => {
		stop();
		term.press("x");
	});
	await term.settle();
	expect(label()).toBe("TAKEN x");
	expect(term.text()).toContain("TAKEN x");
});

it("throws instead of treating an undelivered Escape as settled output", async () => {
	term.press("escape");
	await expect(term.settle()).rejects.toThrow("tokenizer still held input");
});

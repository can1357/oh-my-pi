import { describe, expect, it } from "bun:test";
import type { TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Shell } from "../src/ui/shell/shell";

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("Shell.stop", () => {
	it("waits for a terminal hand-back that is already in progress", async () => {
		const term = memoryTerminal({ columns: 80, rows: 24 });
		let held: PromiseWithResolvers<void> | undefined;
		const driver: TerminalDriverOptions = {
			...term.options,
			sink: {
				write: data => term.options.sink!.write(data),
				flush: () => held?.promise ?? Promise.resolve(),
			},
		};
		const shell = new Shell();
		await shell.start({ theme: currentTheme, native: false, driver });

		held = Promise.withResolvers<void>();
		const settled: string[] = [];
		void shell.stop();
		const stopped = shell.stop().then(() => settled.push("stop"));
		const restarted = shell.start({ theme: currentTheme, native: false, driver }).then(() => settled.push("start"));
		await flushMicrotasks();
		expect(settled).toEqual([]);

		held.resolve();
		held = undefined;
		await Promise.all([stopped, restarted]);
		expect(settled).toEqual(["stop", "start"]);

		await shell.stop();
	});
});

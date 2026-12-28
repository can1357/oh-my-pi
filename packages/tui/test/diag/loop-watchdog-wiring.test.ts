import { afterEach, expect, it, vi } from "bun:test";
import { createSurface, startHost } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { LoopWatchdog } from "@oh-my-pi/pi-tui/diag/loop-watchdog";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

afterEach(() => {
	vi.restoreAllMocks();
});

it("hands the input decoder a stall probe backed by the watchdog", async () => {
	// An unmarked multi-line burst is one paste on a responsive loop, but
	// batched typing during a stall: without the probe every Enter typed into
	// a stall would be swallowed into a paste.
	const stalled = vi.spyOn(LoopWatchdog.prototype, "isStalled").mockReturnValue(true);
	const terminal = memoryTerminal({ columns: 40, rows: 10 });
	const surface = createSurface(() => ({}));
	const host = await startHost({
		surface,
		theme: () => loadThemeSync("dark"),
		native: false,
		driver: terminal.options,
	});
	const received: InputEvent[] = [];
	host.driver.onInput(event => received.push(event));
	try {
		terminal.feed("a\rb");
		// Keys behind an Enter arrive on the turn after it.
		await Bun.sleep(1);
		expect(received.map(event => (event.type === "key" ? event.key.id : event.type))).toEqual(["a", "enter", "b"]);

		stalled.mockReturnValue(false);
		received.length = 0;
		terminal.feed("1. a\r2. b\r3. c");
		expect(received.map(event => event.type)).toEqual(["paste"]);
	} finally {
		await host.stop();
		surface.dispose();
	}
});

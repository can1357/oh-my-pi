/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { startHost } from "@oh-my-pi/pi-tui/host";
import { createSurface } from "@oh-my-pi/pi-tui/surface";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { KittyTerminal } from "kitty-vt-wasm";

it("does not pin the dock to a full-screen live frame the terminal never drew", async () => {
	const vt = KittyTerminal.createSync({ columns: 40, rows: 6, scrollback: 100 });
	const tool = signal(["working"]);
	const surface = createSurface(() => ({ main: <rows lines={tool} />, dock: <rows lines={["dock"]} /> }));
	const term = memoryTerminal({ columns: 40, rows: 6, env: { TERM: "foot" }, onWrite: data => vt.write(data) });
	let pending = 0;
	let drained: (() => void) | undefined;
	const sink = {
		...term.options.sink!,
		pending: () => pending,
		onDrain: (callback: () => void) => {
			drained = callback;
		},
	};
	const host = await startHost({
		surface,
		native: false,
		theme: () => PLAIN_THEME,
		driver: { ...term.options, sink },
	});
	const row = (n: number) => vt.line(n).trimEnd();
	const draw = () => {
		host.requestFrame();
		host.presentNow();
	};
	try {
		expect(row(1)).toBe("dock");
		pending = 1 << 20;
		tool.set(["working", "one", "two", "three", "four"]);
		draw();
		expect(row(1)).toBe("dock"); // The full frame was held, not drawn.
		tool.set(["finished"]);
		pending = 0;
		drained!();
		draw();
		expect(row(0)).toBe("finished");
		expect(row(1)).toBe("dock");
		expect(row(5)).toBe("");
	} finally {
		await host.stop();
		surface.dispose();
		vt.dispose();
	}
});

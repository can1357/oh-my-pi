/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import { startHost } from "@oh-my-pi/pi-tui/host";
import { createSurface, settle } from "@oh-my-pi/pi-tui/surface";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { KittyTerminal } from "kitty-vt-wasm";
import { memoryHost } from "../helpers/ttui1";

it("restores the full transcript when shutdown interrupts a resize during a history fill", async () => {
	const vt = KittyTerminal.createSync({ columns: 200, rows: 8, scrollback: 300 });
	const rows = Array.from({ length: 120 }, (_, i) => `line-${i}`.padEnd(180, "."));
	try {
		await using s = await memoryHost(() => ({ main: <rows lines={rows} />, dock: <rows lines={["dock"]} /> }), {
			terminal: {
				columns: vt.columns,
				rows: vt.rows,
				env: { TERM: "foot" },
				onWrite: data => vt.write(data),
				cursor: () => vt.cursor,
				driver: { resizeScrollback: "rebuild" },
			},
		});
		settle(s.surface.main()[0]!);
		s.host.requestFrame();
		s.host.presentNow();
		expect(vt.scrollbackLength).toBeGreaterThan(100);
		s.host.replayHistory();
		s.host.presentNow();
		expect(vt.scrollbackLength).toBe(0); // Acknowledged the replay, but only the last screen is drawn.
		vt.resize(200, 7);
		s.term.resize(200, 7);
		s.host.presentNow();
		await s.host.stop();
		expect(vt.isMainScreen).toBe(true);
		const transcript = [
			...Array.from({ length: vt.scrollbackLength }, (_, i) => vt.scrollbackLine(i)?.trimEnd()),
			...Array.from({ length: vt.rows }, (_, y) => vt.line(y).trimEnd()),
		];
		expect(transcript.filter(Boolean)).toEqual([...rows, "dock"]);
	} finally {
		vt.dispose();
	}
});


it("preserves native history and transcript when append-mode shutdown runs while a post-settle cursor probe is pending", async () => {
	const vt = KittyTerminal.createSync({ columns: 201, rows: 8, scrollback: 600 });
	vt.write("shell\r\n");
	const rows = Array.from({ length: 120 }, (_, i) => `line-${i}`.padEnd(180, "."));
	const surface = createSurface(() => ({ main: <rows lines={rows} />, dock: <rows lines={["dock"]} /> }));
	let holdProbe = false;
	let sawHeldProbe = false;
	let allOutput = "";
	const term = memoryTerminal({
		columns: vt.columns,
		rows: vt.rows,
		env: { TERM: "foot" },
		onWrite: data => {
			allOutput += data;
			vt.write(data);
		},
		cursor: () => vt.cursor,
		driver: { resizeScrollback: "append", resizeSettleMs: 0 },
	});
	const baseWrite = term.options.sink!.write;
	const sink = {
		...term.options.sink!,
		write: (data: string) => {
			if (holdProbe && data.includes("\x1b[6n")) {
				sawHeldProbe = true;
				allOutput += data;
				vt.write(data);
				return true;
			}
			return baseWrite(data);
		},
	};
	const host = await startHost({
		surface,
		native: false,
		theme: () => PLAIN_THEME,
		driver: { ...term.options, sink },
	});
	try {
		settle(surface.main()[0]!);
		host.requestFrame();
		host.presentNow();
		// Width change triggers an append replay (fill).
		vt.resize(200, 8);
		term.resize(200, 8);
		await Bun.sleep(15);
		host.presentNow();
		// Interrupt the active append fill with a height shrink and hold the post-settle CPR probe.
		holdProbe = true;
		vt.resize(200, 7);
		term.resize(200, 7);
		host.presentNow();
		await Bun.sleep(15);
		expect(sawHeldProbe).toBe(true);
		await host.stop();
		expect(allOutput).not.toContain("\x1b[3J");
		const transcript = [
			...Array.from({ length: vt.scrollbackLength }, (_, i) => vt.scrollbackLine(i)?.trimEnd()),
			...Array.from({ length: vt.rows }, (_, y) => vt.line(y).trimEnd()),
		].filter(Boolean);
		expect(transcript[0]).toBe("shell");
		expect(transcript.slice(-121)).toEqual([...rows, "dock"]);
	} finally {
		surface.dispose();
		vt.dispose();
	}
});

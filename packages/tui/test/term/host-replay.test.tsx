/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import { settle } from "@oh-my-pi/pi-tui/surface";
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

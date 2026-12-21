/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `Host.setMouse`: sets the driver's mouse reporting, and turning it off forgets the hovered hit
 * (no report would clear its band anymore).
 */
import { expect, it } from "bun:test";
import { createSurface, signal } from "@oh-my-pi/pi-tui";
import type { FramePlan } from "@oh-my-pi/pi-tui/driver/contract";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { settle } from "@oh-my-pi/pi-tui/surface";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { memoryHost } from "../helpers/ttui1";

/** A canvas role drawing rows `a` and `b`, each one hit carrying its letter; `>` marks the hovered row. */
defineRolePainter("canvas", "test.history-hits", (node, cx) => {
	const hover = cx.hovered(node)?.item;
	return {
		rows: ["a", "b"].map(item => (item === hover ? `> ${item}` : item)),
		hits: ["a", "b"].map((item, row) => ({ row, col: 0, width: cx.width, height: 1, node, item })),
	};
});

it("routes clicks and hover below visible history and ignores reports over that history", async () => {
	const memory = memoryTerminal({ columns: 20, rows: 6, driver: { resizeScrollback: "preserve" } });
	const driver = createTerminalDriver(memory.options);
	const selected: string[] = [];
	const surface = createSurface(() => ({
		main: <rows lines={["1", "2", "3", "4", "5"]} />,
		dock: <canvas role="test.history-hits" paint={() => []} onSelect={item => selected.push(item)} />,
	}));
	const backend = new TermBackend({ surface, driver, theme: () => loadThemeSync("dark") });
	await driver.start();
	try {
		backend.start();
		settle(surface.main()[0]!);
		backend.renderNow();
		expect(backend.retired(surface.main()[0]!)).toBe(true);
		// The whole settled block retired; the last four history rows remain above the two live rows.
		memory.feed("\x1b[<35;1;6M");
		expect(backend.environment.hover?.()?.item).toBe("b");
		memory.feed("\x1b[<0;1;5M");
		memory.feed("\x1b[<0;1;1M");
		expect(selected).toEqual(["a"]);
		expect(backend.environment.hover?.()).toBeNull();
	} finally {
		backend.stop();
		await driver.stop();
		surface.dispose();
	}
});

it("forgets the hovered hit when pointer tracking turns off", async () => {
	const seen: (string | undefined)[] = [];
	defineRolePainter("canvas", "test.host-hover", (node, cx) => {
		seen.push(cx.hovered(node)?.item);
		return {
			rows: ["a", "b"],
			hits: [0, 1].map(i => ({ row: i, col: 0, width: cx.width, height: 1, node, item: `r${i}` })),
		};
	});
	await using s = await memoryHost(() => ({ main: <canvas role="test.host-hover" paint={() => []} /> }));
	s.host.setMouse("any");
	const lastSeen = async (): Promise<string | undefined> => {
		await Bun.sleep(40);
		return seen.at(-1);
	};
	// SGR motion (no button) over the second row of the canvas, wherever it is on screen.
	for (let row = 1; row <= 6 && (await lastSeen()) === undefined; row++) s.term.feed(`\x1b[<35;1;${row}M`);
	expect(seen.at(-1)).toMatch(/^r[01]$/);
	s.host.setMouse("off");
	expect(await lastSeen()).toBeUndefined();
});

it("reflects active mouse tracking in PaintContext.pointer", async () => {
	const seen: boolean[] = [];
	defineRolePainter("canvas", "test.host-pointer-flag", (_node, cx) => {
		seen.push(cx.pointer);
		return { rows: [cx.pointer ? "ptr:on" : "ptr:off"] };
	});
	await using s = await memoryHost(() => ({ main: <canvas role="test.host-pointer-flag" paint={() => []} /> }));
	await Bun.sleep(30);
	expect(seen.at(-1)).toBe(false);
	s.host.setMouse("any");
	await Bun.sleep(40);
	expect(seen.at(-1)).toBe(true);
	s.host.setMouse("off");
	await Bun.sleep(40);
	expect(seen.at(-1)).toBe(false);
});

it("blocks non-modal overlay clicks from falling through to underlying dock hits in both inline and fullscreen modes", async () => {
	for (const screenMode of ["inline", "fullscreen"] as const) {
		const dockClicks: string[] = [];
		const showOverlay = signal(false);
		const memory = memoryTerminal({ columns: 30, rows: 10, driver: { resizeScrollback: "preserve" } });
		const driver = createTerminalDriver(memory.options);
		let lastFrame: FramePlan | undefined;
		const origPresent = driver.present.bind(driver);
		driver.present = frame => {
			lastFrame = frame;
			return origPresent(frame);
		};
		const surface = createSurface(() => ({
			main: (
				<rows lines={["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8", "line 9"]} />
			),
			dock: <button text="Stop" actions={{ click: "interrupt" }} onAction={act => dockClicks.push(act)} />,
			layer: () =>
				showOverlay() ? (
					<overlay anchor="bottom" size="lg">
						<rows lines={["sheet row 1", "sheet row 2", "sheet row 3"]} />
					</overlay>
				) : undefined,
		}));
		const backend = new TermBackend({
			surface,
			driver,
			theme: () => loadThemeSync("dark"),
			screen: () => screenMode,
		});
		await driver.start();
		try {
			backend.start();
			backend.renderNow();
			const rows = (lastFrame?.fullscreen ?? lastFrame?.viewport ?? []).map(stripEscapes);
			const stopRowIdx = rows.findIndex(line => line.includes("Stop"));
			expect(stopRowIdx).toBeGreaterThan(-1);
			const stopColIdx = rows[stopRowIdx]!.indexOf("Stop");
			const sgrRow = stopRowIdx + 1;
			const sgrCol = stopColIdx + 1;
			const clickSeq = `\x1b[<0;${sgrCol};${sgrRow}M\x1b[<0;${sgrCol};${sgrRow}m`;

			// Control: without overlay, clicking the exact rendered Stop coordinates triggers the dock button.
			memory.feed(clickSeq);
			expect(dockClicks).toEqual(["interrupt"]);

			// Shield: mounting a non-modal overlay over that exact row blocks clicks at the same coordinates.
			dockClicks.length = 0;
			showOverlay.set(true);
			backend.renderNow();
			const coveredRows = (lastFrame?.fullscreen ?? lastFrame?.viewport ?? []).map(stripEscapes);
			expect(coveredRows[stopRowIdx]).not.toContain("Stop");
			expect(coveredRows[stopRowIdx - 1]).toContain("sheet row");
			memory.feed(clickSeq);
			expect(dockClicks).toEqual([]);

			// Control after dismiss: removing the overlay restores the dock click at the same coordinates.
			showOverlay.set(false);
			backend.renderNow();
			memory.feed(clickSeq);
			expect(dockClicks).toEqual(["interrupt"]);
		} finally {
			backend.stop();
			await driver.stop();
			surface.dispose();
		}
	}
});

it("skips redundant renders for no-op pointer moves in fullscreen blank areas and within the same hit", async () => {
	const memory = memoryTerminal({ columns: 30, rows: 10, driver: { resizeScrollback: "preserve" } });
	const driver = createTerminalDriver(memory.options);
	let presentCalls = 0;
	let lastFrame: FramePlan | undefined;
	const origPresent = driver.present.bind(driver);
	driver.present = frame => {
		presentCalls++;
		lastFrame = frame;
		return origPresent(frame);
	};
	const surface = createSurface(() => ({
		main: <rows lines={["line 1", "line 2"]} />,
		dock: <canvas role="test.history-hits" paint={() => []} />,
	}));
	const backend = new TermBackend({
		surface,
		driver,
		theme: () => loadThemeSync("dark"),
		screen: () => "fullscreen",
	});
	await driver.start();
	try {
		backend.start();
		backend.renderNow();
		const rows = (lastFrame?.fullscreen ?? []).map(stripEscapes);
		const hitRowIdx = rows.findIndex(line => line.trim() === "a");
		expect(hitRowIdx).toBeGreaterThan(-1);

		presentCalls = 0;
		for (let col = 10; col < 15; col++) memory.feed(`\x1b[<35;${col};1M`);
		await Bun.sleep(40);
		expect(presentCalls).toBe(0);

		// Moving onto a hover-reactive hit schedules a repaint once, and moving within the same hit does not redraw again.
		memory.feed(`\x1b[<35;1;${hitRowIdx + 1}M`);
		await Bun.sleep(40);
		expect(presentCalls).toBe(1);

		presentCalls = 0;
		for (let col = 2; col <= 4; col++) memory.feed(`\x1b[<35;${col};${hitRowIdx + 1}M`);
		await Bun.sleep(40);
		expect(presentCalls).toBe(0);
	} finally {
		backend.stop();
		await driver.stop();
		surface.dispose();
	}
});

it("shields only the cells each non-modal overlay row actually paints so visible dock controls to its right remain clickable", async () => {
	const dockClicks: string[] = [];
	const memory = memoryTerminal({ columns: 40, rows: 8, driver: { resizeScrollback: "preserve" } });
	const driver = createTerminalDriver(memory.options);
	let lastFrame: FramePlan | undefined;
	const origPresent = driver.present.bind(driver);
	driver.present = frame => {
		lastFrame = frame;
		return origPresent(frame);
	};
	const surface = createSurface(() => ({
		main: <rows lines={["line 1", "line 2", "line 3", "line 4"]} />,
		dock: (
			<row>
				<button text="LeftBtn" actions={{ click: "left" }} onAction={act => dockClicks.push(act)} />
				<text text="      " />
				<button text="RightBtn" actions={{ click: "right" }} onAction={act => dockClicks.push(act)} />
			</row>
		),
		layer: () => <rows lines={["hi"]} term={{ anchor: "bottom" }} />,
	}));
	const backend = new TermBackend({
		surface,
		driver,
		theme: () => loadThemeSync("dark"),
		screen: () => "fullscreen",
	});
	await driver.start();
	try {
		backend.start();
		backend.renderNow();
		const rows = (lastFrame?.fullscreen ?? []).map(stripEscapes);
		const rowIdx = rows.findIndex(line => line.includes("RightBtn"));
		expect(rowIdx).toBeGreaterThan(-1);
		expect(rows[rowIdx]!.startsWith("hi")).toBe(true);
		const rightCol = rows[rowIdx]!.indexOf("RightBtn");
		expect(rightCol).toBeGreaterThan(2);

		// Clicking inside the painted overlay prefix ("hi", cols 0..1) is shielded.
		memory.feed(`\x1b[<0;1;${rowIdx + 1}M\x1b[<0;1;${rowIdx + 1}m`);
		expect(dockClicks).toEqual([]);

		// Clicking the still-visible RightBtn to the right of the short overlay row still triggers its dock action.
		memory.feed(`\x1b[<0;${rightCol + 1};${rowIdx + 1}M\x1b[<0;${rightCol + 1};${rowIdx + 1}m`);
		expect(dockClicks).toEqual(["right"]);
	} finally {
		backend.stop();
		await driver.stop();
		surface.dispose();
	}
});

it("restores mouse reporting after an inline suspend/resume when mouse tracking is active", async () => {
	const selected: string[] = [];
	await using s = await memoryHost(() => ({
		dock: <canvas role="test.history-hits" paint={() => []} onSelect={item => selected.push(item)} />,
	}));
	s.host.setMouse("any");
	await Bun.sleep(30);
	const beforeSuspend = s.term.output.length;
	await s.host.suspend(async () => {});
	await Bun.sleep(30);
	const afterResume = s.term.output.slice(beforeSuspend).join("");
	expect(afterResume).toContain("\x1b[?1003h\x1b[?1006h");
});

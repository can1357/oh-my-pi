import { expect, it, vi } from "bun:test";
import { Event, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { ART, rampsOf } from "../extension/overlay/art";
import { Pointer } from "../extension/overlay/pointer";

/**
 * Install a DOM fixture whose canvases answer `getContext` with `context(canvas)`; returns what restores the globals.
 * `reducedMotion` skips the glides, which the fixture cannot animate.
 */
function mountDom(context: (canvas: HTMLCanvasElement) => unknown, reducedMotion = false): () => void {
	const { document } = parseHTML("<html></html>");
	// The DOM fixture doesn't implement canvas.
	const create = document.createElement.bind(document);
	vi.spyOn(document, "createElement").mockImplementation(tag => {
		const node = create(tag);
		if (tag === "canvas") Object.assign(node, { getContext: () => context(node as unknown as HTMLCanvasElement) });
		return node;
	});
	vi.useFakeTimers();
	const globals = {
		document,
		window: { innerWidth: 800, innerHeight: 600, setTimeout },
		matchMedia: () => ({ matches: reducedMotion }),
		requestAnimationFrame: (draw: () => void) => setTimeout(draw, 10),
		cancelAnimationFrame: clearTimeout,
		// A decoded sheet is the PNG it came from, so a test can see which one a canvas shows.
		createImageBitmap: async (blob: Blob) => ({ png: Buffer.from(await blob.arrayBuffer()).toString("base64") }),
	};
	const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
	Object.assign(globalThis, globals);
	return () => {
		vi.restoreAllMocks();
		vi.clearAllTimers();
		vi.useRealTimers();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
}

function offset(node: HTMLElement, property = "transform"): number[] {
	return (
		node.style
			.getPropertyValue(property)
			.match(/-?[\d.]+(?=px)/g)
			?.map(Number) ?? []
	);
}

it("interrupts a glide at press and follows the held pointer through release before gliding again", () => {
	// Exercise the gesture and animation state without a drawing context.
	const restore = mountDom(() => null);
	try {
		const pointer = new Pointer(() => {});
		const cursor = pointer.layer.querySelector<HTMLElement>(".cursor")!;
		const arrow = cursor.querySelector(".arrow")!;
		// Keep each animation in flight until the pointer cancels it.
		const playing = new Set<Element>();
		for (const node of [cursor, cursor.querySelector(".lean")!]) {
			Object.assign(node, {
				animate() {
					playing.add(node);
					return { currentTime: 40, cancel: () => playing.delete(node) };
				},
			});
		}
		pointer.input({ kind: "move", x: 400, y: 150 });
		expect(playing.has(cursor)).toBe(true);
		pointer.input({ kind: "press", x: 400, y: 150, button: "left", clickCount: 1 });
		expect(playing.size).toBe(0);
		expect(offset(pointer.layer.querySelector<HTMLElement>(".ring")!, "translate")).toEqual([400, 150]);
		pointer.input({ kind: "move", x: 400.25, y: 150 });
		expect(offset(cursor)).toEqual([400.25, 150]);
		pointer.input({ kind: "move", x: 500, y: 240 });
		expect(arrow.classList.contains("pressed")).toBe(true);
		expect(playing.size).toBe(0);
		expect(offset(cursor)).toEqual([500, 240]);
		pointer.input({ kind: "release", x: 700, y: 270 });
		// A release in the same frame lets the full downstroke play without delaying the next move.
		expect(arrow.classList.contains("pressed")).toBe(true);
		expect(playing.size).toBe(0);
		expect(offset(cursor)).toEqual([700, 270]);
		pointer.input({ kind: "move", x: 100, y: 110 });
		expect(playing.has(cursor)).toBe(true);
		expect(pointer.layer.querySelectorAll(".ring")).toHaveLength(1);
		vi.advanceTimersByTime(40);
		expect(arrow.classList.contains("pressed")).toBe(true);
		vi.advanceTimersByTime(120);
		expect(arrow.classList.contains("pressed")).toBe(false);
		expect(arrow.classList.contains("released")).toBe(true);
		// A press whose release was sent off-page and never drawn: a move with no button down ends it, so that move
		// and a later one with no mask glide and read as moves.
		pointer.input({ kind: "press", x: 100, y: 110, button: "left", clickCount: 1 });
		pointer.input({ kind: "move", x: 300, y: 320, buttons: 0 });
		vi.advanceTimersByTime(200);
		expect(arrow.classList.contains("pressed")).toBe(false);
		expect(playing.has(cursor)).toBe(true);
		pointer.input({ kind: "move", x: 360, y: 200 });
		expect(playing.has(cursor)).toBe(true);
		// A button held whose press was never drawn is a drag: it interrupts the glide too.
		pointer.input({ kind: "move", x: 500, y: 300, buttons: 1 });
		expect(playing.size).toBe(0);
		expect(offset(cursor)).toEqual([500, 300]);
		expect(arrow.classList.contains("pressed")).toBe(true);
		pointer.clear();
		expect(arrow.classList.contains("pressed")).toBe(false);
	} finally {
		restore();
	}
});

it("keeps keycaps at the last pointer location and cancels the old strike when the wheel takes over", () => {
	const widths = new Set<number>();
	const restore = mountDom(canvas => {
		if (!canvas.classList.contains("signal")) return null;
		return { clearRect() {}, fillRect: () => widths.add(canvas.width) };
	});
	try {
		const pointer = new Pointer(() => {});
		const signal = pointer.layer.querySelector<HTMLCanvasElement>(".signal")!;
		pointer.input({ kind: "press", x: 799, y: 599, button: "left", clickCount: 1 });
		expect(signal.classList.contains("on")).toBe(false);
		pointer.input({ kind: "key" });
		expect(signal.classList.contains("on")).toBe(true);
		const [x, y] = offset(signal);
		expect(x + signal.width).toBeLessThanOrEqual(0);
		expect(y + signal.height).toBeLessThanOrEqual(0);
		const keyWidth = signal.width;
		vi.advanceTimersByTime(50);
		widths.clear();
		pointer.input({ kind: "wheel", x: 799, y: 599 });
		expect(signal.width).not.toBe(keyWidth);
		// The old key strike must never flash back, even briefly, over the wheel.
		vi.advanceTimersByTime(200);
		expect(widths).toEqual(new Set([signal.width]));
		expect(signal.classList.contains("on")).toBe(true);
		vi.advanceTimersByTime(800);
		expect(signal.classList.contains("on")).toBe(false);
		pointer.input({ kind: "key" });
		pointer.input({ kind: "move", x: 799, y: 599 });
		expect(signal.classList.contains("on")).toBe(false);
		// The wheel arrives while the arrow is still in the middle of the page. Its chevrons
		// need to switch sides during the glide, without another wheel event.
		pointer.input({ kind: "release", x: 400, y: 300 });
		const flight = { currentTime: 0, cancel() {} };
		for (const node of pointer.layer.querySelectorAll(".cursor, .lean")) {
			Object.assign(node, { animate: () => flight });
		}
		pointer.input({ kind: "wheel", x: 795, y: 595 });
		expect(offset(signal)[0]).toBeGreaterThan(0);
		flight.currentTime = 400;
		vi.advanceTimersByTime(10);
		const [dx, dy] = offset(signal);
		expect(795 + dx + signal.width).toBeLessThanOrEqual(window.innerWidth);
		expect(595 + dy + signal.height).toBeLessThanOrEqual(window.innerHeight);
	} finally {
		restore();
	}
});

it("keeps the last bend of a sparse drag through an immediate drop but never refreshes a stationary trail", () => {
	const marks: { x: number; y: number }[] = [];
	const restore = mountDom(canvas => {
		if (canvas.className !== "grip" && canvas.className !== "comet") return null;
		return {
			canvas,
			clearRect() {
				if (canvas.className === "comet") marks.length = 0;
			},
			fillRect(x: number, y: number) {
				if (canvas.className === "comet") marks.push({ x: x - canvas.width / 2, y: y - canvas.height / 2 });
			},
		};
	});
	try {
		const pointer = new Pointer(() => {});
		pointer.input({ kind: "press", x: 10, y: 100, button: "left", clickCount: 1 });
		pointer.input({ kind: "move", x: 13, y: 100 });
		expect(pointer.layer.querySelector(".grip")).toBeNull();
		pointer.input({ kind: "wheel", x: 13, y: 100 });
		pointer.input({ kind: "key" });
		pointer.input({ kind: "move", x: 500, y: 100 });
		vi.advanceTimersByTime(10);
		// A single jump must trace from the press, even without a second move.
		expect(marks.some(p => p.x < -15 && Math.abs(p.y) < 3)).toBe(true);
		vi.advanceTimersByTime(490);
		pointer.input({ kind: "move", x: 500, y: 100 });
		vi.advanceTimersByTime(200);
		expect(marks).toHaveLength(0);
		expect(pointer.layer.querySelector(".grip")).not.toBeNull();

		pointer.input({ kind: "move", x: 100, y: 100 });
		pointer.input({ kind: "release", x: 100, y: 120 });
		pointer.input({ kind: "key" });
		vi.advanceTimersByTime(10);
		// The fresh horizontal and vertical legs, not a chord or a line all the way to the start.
		expect(marks.some(p => p.x > 15 && Math.abs(p.y + 20) < 2)).toBe(true);
		expect(marks.some(p => Math.abs(p.x) < 2 && Math.abs(p.y + 8) < 2)).toBe(true);
		expect(marks.some(p => p.x > 110)).toBe(false);
		vi.advanceTimersByTime(130);
		expect(pointer.layer.querySelector(".grip")).toBeNull();
		expect(marks.some(p => p.x > 10)).toBe(true);
		vi.advanceTimersByTime(560);
		expect(marks).toHaveLength(0);
	} finally {
		restore();
	}
});

it("keeps a quiet hold but not another agent's path, even when their gradients match", () => {
	const ink = new Set<HTMLCanvasElement>();
	const restore = mountDom(canvas => {
		if (canvas.className !== "comet" && canvas.className !== "grip") return null;
		return { canvas, clearRect: () => ink.delete(canvas), fillRect: () => ink.add(canvas) };
	});
	try {
		const pointer = new Pointer(() => {});
		const cursor = pointer.layer.querySelector(".cursor")!;
		const arrow = cursor.querySelector(".arrow")!;
		const first = { driver: "chat", slot: 0, appearance: { dark: false, palette: 4 } };
		pointer.input({ kind: "press", x: 10, y: 10, button: "left", clickCount: 1, ...first });
		pointer.input({ kind: "move", x: 130, y: 10, buttons: 1, ...first });
		const painted = (selector: string) => ink.has(cursor.querySelector<HTMLCanvasElement>(selector)!);
		vi.advanceTimersByTime(60_000);
		expect(cursor.classList.contains("rest")).toBe(false);
		expect(arrow.classList.contains("pressed")).toBe(true);
		expect(painted(".grip")).toBe(true);
		expect(painted(".comet")).toBe(false);
		pointer.input({ kind: "move", x: 140, y: 10, buttons: 1, ...first });
		vi.advanceTimersByTime(10);
		expect(painted(".comet")).toBe(true);
		pointer.input({ kind: "key", ...first, slot: 6 });
		vi.advanceTimersByTime(80);
		expect(painted(".comet")).toBe(false);
		expect(painted(".grip")).toBe(true);
		pointer.input({ kind: "move", x: 150, y: 10, buttons: 1, ...first, slot: 6, driver: "discovery" });
		pointer.input({ kind: "cancel", driver: first.driver });
		expect(arrow.classList.contains("pressed")).toBe(true);
		pointer.input({ kind: "cancel", driver: "discovery" });
		expect(cursor.querySelector(".grip")).toBeNull();
		expect(arrow.classList.contains("pressed")).toBe(false);

		// An older relay can't send a cancellation. Even a parked cursor must shed a stranded hold.
		pointer.setPersistent(true);
		pointer.input({ kind: "move", x: 160, y: 10, buttons: 1 });
		expect(arrow.classList.contains("pressed")).toBe(true);
		vi.advanceTimersByTime(60_000);
		expect(arrow.classList.contains("pressed")).toBe(false);
		expect(cursor.querySelector(".grip")).toBeNull();
	} finally {
		restore();
	}
});

it("keeps the trail's dark edge under the color where it crosses itself", () => {
	const pixels = new Map<number, string>();
	const ink = "#1c1523";
	let overlaps = 0;
	const restore = mountDom(canvas => {
		if (canvas.className !== "grip" && canvas.className !== "comet") return null;
		return {
			canvas,
			fillStyle: "",
			clearRect() {
				if (canvas.className !== "comet") return;
				pixels.clear();
				overlaps = 0;
			},
			fillRect(this: { fillStyle: string }, x: number, y: number) {
				if (canvas.className !== "comet") return;
				const at = y * canvas.width + x;
				const previous = pixels.get(at);
				if (previous === ink && this.fillStyle !== ink) overlaps++;
				if (previous && this.fillStyle === ink) expect(previous).toBe(ink);
				pixels.set(at, this.fillStyle);
			},
		};
	});
	try {
		const pointer = new Pointer(() => {});
		pointer.input({ kind: "press", x: 100, y: 100, button: "left", clickCount: 1 });
		// Out, back over the top and down through the first leg, all within the ribbon's reach.
		pointer.input({ kind: "move", x: 110, y: 100 });
		pointer.input({ kind: "move", x: 105, y: 95 });
		pointer.input({ kind: "move", x: 105, y: 105 });
		vi.advanceTimersByTime(10);
		expect(overlaps).toBeGreaterThan(0);
	} finally {
		restore();
	}
});

it("shows the native sheets and rim of the palette each input names", async () => {
	const sheets = new Map<HTMLCanvasElement, string>();
	const paints = new Map<HTMLCanvasElement, Set<string>>();
	const restore = mountDom(canvas => {
		const colors = new Set<string>();
		paints.set(canvas, colors);
		return {
			canvas,
			fillStyle: "",
			fillRect(this: { fillStyle: string }) {
				colors.add(this.fillStyle);
			},
			clearRect: () => sheets.delete(canvas),
			drawImage: (bitmap: { png: string }) => sheets.set(canvas, bitmap.png),
		};
	}, true);
	// Decoding a sheet settles in microtasks; fake timers don't hold them.
	const decoded = async () => {
		for (let i = 0; i < 5; i++) await Promise.resolve();
	};
	try {
		const pointer = new Pointer(() => {});
		const canvas = (selector: string) => pointer.layer.querySelector<HTMLCanvasElement>(selector)!;
		const sheet = (selector: string) => sheets.get(canvas(selector));
		const rim = () => [...paints.get(canvas(".grip"))!];
		const blue = { dark: false, palette: 4 };
		const press = (x: number, appearance?: typeof blue) =>
			pointer.input({ kind: "press", x, y: 10, button: "left", clickCount: 1, appearance });

		press(10, blue);
		await decoded();
		expect(sheet(".arrow")).toBe(ART.palettes[4]!.arrow.light);
		expect(sheet(".ring")).toBe(ART.palettes[4]!.ring);

		// Reduced motion keeps the rim through a keyboard handoff, without a trail.
		pointer.input({ kind: "move", x: 40, y: 10, buttons: 1, appearance: blue });
		expect(rim().length).toBeGreaterThan(0);
		expect(rim().every(color => rampsOf(4).mid.includes(color))).toBe(true);
		expect(pointer.layer.querySelector(".comet")).toBeNull();
		// An older relay's input names no appearance: Main's light arrow, and its rim.
		pointer.input({ kind: "key" });
		await decoded();
		expect(sheet(".arrow")).toBe(ART.palettes[0]!.arrow.light);
		expect(rim().every(color => rampsOf(0).mid.includes(color))).toBe(true);
		pointer.input({ kind: "release", x: 60, y: 10 });
		expect(pointer.layer.querySelector(".grip")).toBeNull();

		// Switching callers must not recolor a fading ring or leave stale colors on the next click.
		press(80);
		await decoded();
		expect(sheet(".ring")).toBe(ART.palettes[0]!.ring);
		expect(sheet(".ring:last-of-type")).toBe(ART.palettes[4]!.ring);
		canvas(".ring").dispatchEvent(new Event("animationend") as unknown as globalThis.Event);
		press(120, blue);
		// The reused ring never flashes Main's colors while the agent's sheet decodes.
		expect(sheet(".ring")).toBeUndefined();
		await decoded();
		expect(sheet(".ring")).toBe(ART.palettes[4]!.ring);

		pointer.input({ kind: "key", appearance: { dark: true, palette: 0 } });
		// The arrow keeps its last sheet until the next one is ready: it never blinks out.
		expect(sheet(".arrow")).toBe(ART.palettes[4]!.arrow.light);
		await decoded();
		expect(sheet(".arrow")).toBe(ART.palettes[0]!.arrow.dark);
		pointer.input({ kind: "key", appearance: { dark: true, palette: 4 } });
		await decoded();
		expect(sheet(".arrow")).toBe(ART.palettes[4]!.arrow.dark);
		// A newer relay's palette this extension has no art for draws Main's.
		pointer.input({ kind: "key", appearance: { dark: false, palette: ART.palettes.length } });
		await decoded();
		expect(sheet(".arrow")).toBe(ART.palettes[0]!.arrow.light);
	} finally {
		restore();
	}
});

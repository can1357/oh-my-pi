import { expect, it, vi } from "bun:test";
import { Event, parseHTML } from "@oh-my-pi/pi-utils/dom";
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
		expect(pointer.layer.querySelector<HTMLElement>(".ring")?.style.getPropertyValue("translate")).toBe(
			"400.00px 150.00px",
		);
		pointer.input({ kind: "move", x: 400.25, y: 150 });
		expect(cursor.style.getPropertyValue("transform")).toBe("translate(400.25px, 150.00px)");
		pointer.input({ kind: "move", x: 500, y: 240 });
		expect(arrow.classList.contains("pressed")).toBe(true);
		expect(playing.size).toBe(0);
		expect(cursor.style.getPropertyValue("transform")).toBe("translate(500.00px, 240.00px)");
		pointer.input({ kind: "release", x: 700, y: 270 });
		// A release in the same frame lets the full downstroke play without delaying the next move.
		expect(arrow.classList.contains("pressed")).toBe(true);
		expect(playing.size).toBe(0);
		expect(cursor.style.getPropertyValue("transform")).toBe("translate(700.00px, 270.00px)");
		pointer.input({ kind: "move", x: 100, y: 110 });
		expect(playing.has(cursor)).toBe(true);
		expect(pointer.layer.querySelectorAll(".ring")).toHaveLength(1);
		vi.advanceTimersByTime(69);
		expect(arrow.classList.contains("pressed")).toBe(true);
		vi.advanceTimersByTime(1);
		expect(arrow.classList.contains("pressed")).toBe(false);
		expect(arrow.classList.contains("released")).toBe(true);
		// A press whose release was sent off-page and never drawn: a move with no button down ends it, so that move
		// and a later one with no mask glide and read as moves.
		pointer.input({ kind: "press", x: 100, y: 110, button: "left", clickCount: 1 });
		pointer.input({ kind: "move", x: 300, y: 320, buttons: 0 });
		vi.advanceTimersByTime(80);
		expect(arrow.classList.contains("pressed")).toBe(false);
		expect(playing.has(cursor)).toBe(true);
		pointer.input({ kind: "move", x: 360, y: 200 });
		expect(playing.has(cursor)).toBe(true);
		// A button held whose press was never drawn is a drag: it interrupts the glide too.
		pointer.input({ kind: "move", x: 500, y: 300, buttons: 1 });
		expect(playing.size).toBe(0);
		expect(cursor.style.getPropertyValue("transform")).toBe("translate(500.00px, 300.00px)");
		expect(arrow.classList.contains("pressed")).toBe(true);
		pointer.clear();
		expect(arrow.classList.contains("pressed")).toBe(false);
	} finally {
		restore();
	}
});

it("keeps keycaps at the last pointer location and cancels the old strike when the wheel takes over", () => {
	const paints: number[] = [];
	const restore = mountDom(canvas => {
		if (!canvas.classList.contains("signal")) return null;
		return {
			clearRect() {},
			fillRect() {
				paints.push(canvas.width);
			},
		};
	});
	try {
		const pointer = new Pointer(() => {});
		const signal = pointer.layer.querySelector<HTMLCanvasElement>(".signal")!;
		pointer.input({ kind: "press", x: 799, y: 599, button: "left", clickCount: 1 });
		expect(signal.classList.contains("on")).toBe(false);
		pointer.input({ kind: "key" });
		expect(signal.classList.contains("on")).toBe(true);
		expect(signal.style.getPropertyValue("transform")).toBe("translate(-22px, -11px)");
		const keyWidth = paints.at(-1);
		vi.advanceTimersByTime(50);
		pointer.input({ kind: "wheel", x: 799, y: 599 });
		const wheelWidth = paints.at(-1);
		expect(wheelWidth).not.toBe(keyWidth);
		paints.length = 0;
		vi.advanceTimersByTime(40);
		expect(paints).toEqual([]);
		vi.advanceTimersByTime(50);
		expect(paints.at(-1)).toBe(wheelWidth);
		vi.advanceTimersByTime(600);
		expect(signal.classList.contains("on")).toBe(true);
		vi.advanceTimersByTime(10);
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
		expect(signal.style.getPropertyValue("transform")).toBe("translate(16px, 16px)");
		flight.currentTime = 400;
		vi.advanceTimersByTime(10);
		expect(signal.style.getPropertyValue("transform")).toBe("translate(-15px, -13px)");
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
		const first = { driver: 1, slot: 0, appearance: { dark: false, fill: [0x6972ff, 0x4465ff, 0x005bfb] as const } };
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
		pointer.input({ kind: "move", x: 150, y: 10, buttons: 1, ...first, slot: 6, driver: 2 });
		pointer.input({ kind: "cancel", driver: 1 });
		expect(arrow.classList.contains("pressed")).toBe(true);
		pointer.input({ kind: "cancel", driver: 2 });
		expect(cursor.querySelector(".grip")).toBeNull();
		expect(arrow.classList.contains("pressed")).toBe(false);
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

it("paints the arrow and each ring in the appearance of the input that drew them", () => {
	/** Every color each canvas was painted with, one list per paint. */
	const paints = new Map<HTMLCanvasElement, string[][]>();
	const restore = mountDom(canvas => {
		const colors: string[] = [];
		paints.set(canvas, [...(paints.get(canvas) ?? []), colors]);
		const gradient = { addColorStop: (_: number, color: string) => colors.push(color) };
		return {
			canvas,
			fillStyle: "" as unknown,
			fillRect(this: { fillStyle: unknown }) {
				if (typeof this.fillStyle === "string") colors.push(this.fillStyle);
			},
			createRadialGradient: () => gradient,
			getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
			putImageData() {},
			clearRect() {},
			translate() {},
			rotate() {},
			setTransform() {},
		};
	}, true);
	try {
		const pointer = new Pointer(() => {});
		const arrow = pointer.layer.querySelector<HTMLCanvasElement>(".arrow")!;
		const ring = (index: number) => [...pointer.layer.querySelectorAll<HTMLCanvasElement>(".ring")].at(index)!;
		/** The colors of `canvas`'s latest paint, and how often it was painted. */
		const painted = (canvas: HTMLCanvasElement) => {
			const all = paints.get(canvas) ?? [];
			return { count: all.length, colors: all.at(-1)?.join(" ") ?? "" };
		};
		const press = (x: number, appearance?: { dark: boolean; fill?: [number, number, number] }) =>
			pointer.input({ kind: "press", x, y: 10, button: "left", clickCount: 1, appearance });
		const blue = { dark: false, fill: [0x6972ff, 0x4465ff, 0x005bfb] as [number, number, number] };

		// An input with no appearance, or the light one, keeps the arrow omp painted at the start.
		expect(painted(arrow)).toMatchObject({ count: 1 });
		expect(painted(arrow).colors).toContain("#ffb46e");
		pointer.input({ kind: "move", x: 5, y: 5, appearance: { dark: false } });
		expect(painted(arrow).count).toBe(1);

		press(10, blue);
		expect(painted(arrow).count).toBe(2);
		expect(painted(arrow).colors).toContain("#6972ff");
		expect(painted(arrow).colors).not.toContain("#ffb46e");
		const blueRing = ring(0);
		expect(painted(blueRing).colors).toContain("#6972ff");
		// Reduced motion lights the rim immediately without a trail or a repaint of the arrow.
		pointer.input({ kind: "move", x: 40, y: 10, buttons: 1, appearance: blue });
		expect(painted(pointer.layer.querySelector<HTMLCanvasElement>(".grip")!).colors).toContain("#6972ff");
		expect(pointer.layer.querySelector(".comet")).toBeNull();
		expect(painted(arrow).count).toBe(2);

		// A key can switch agents without moving the held pointer. Keep the rim in the new colors.
		pointer.input({ kind: "key" });
		const rim = painted(pointer.layer.querySelector<HTMLCanvasElement>(".grip")!).colors;
		expect(rim).toContain("#ffb46e");
		expect(rim).not.toContain("#6972ff");
		pointer.input({ kind: "move", x: 60, y: 10, buttons: 1, appearance: blue });
		expect(painted(pointer.layer.querySelector<HTMLCanvasElement>(".grip")!).colors).toContain("#6972ff");
		pointer.input({ kind: "release", x: 60, y: 10, appearance: blue });
		expect(pointer.layer.querySelector(".grip")).toBeNull();

		// Main presses while the blue ring still fades: the new ring is omp's, the blue one keeps its colors.
		press(80);
		expect(painted(arrow).colors).toContain("#ffb46e");
		expect(painted(ring(0)).colors).toContain("#ffbd71");
		expect(painted(blueRing)).toEqual({ count: 1, colors: expect.stringContaining("#6972ff") });

		// The dark face: an ink center with Main's dusk band, or the agent's stops darkened.
		pointer.input({ kind: "key", appearance: { dark: true } });
		expect(painted(arrow).colors).toContain("#1c1523");
		expect(painted(arrow).colors).toContain("#c65a32");
		pointer.input({ kind: "key", appearance: { ...blue, dark: true } });
		expect(painted(arrow).colors).toContain("#1c1523");
		expect(painted(arrow).colors).not.toContain("#c65a32");
		expect(painted(arrow).colors).toMatch(
			/color-mix\(in srgb, color-mix\(in srgb, #6972ff [\d.]+%, #4465ff\) 60%, #1c1523\)/,
		);

		// A ring that finished is reused, repainted only when the next press is another agent's.
		const mainRing = ring(0);
		const end = (canvas: HTMLCanvasElement) =>
			canvas.dispatchEvent(new Event("animationend") as unknown as globalThis.Event);
		end(blueRing);
		press(120, blue);
		expect(ring(0)).toBe(blueRing);
		expect(painted(blueRing).count).toBe(1);
		end(mainRing);
		press(160, blue);
		expect(ring(0)).toBe(mainRing);
		expect(painted(mainRing)).toEqual({ count: 2, colors: expect.stringContaining("#6972ff") });
	} finally {
		restore();
	}
});

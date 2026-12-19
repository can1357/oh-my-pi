import { expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { Pointer } from "../extension/overlay/pointer";

it("interrupts a glide at press and follows the held pointer through release before gliding again", () => {
	const { document } = parseHTML("<html></html>");
	// The DOM fixture doesn't implement canvas. Exercise the gesture and animation state without a drawing context.
	const create = document.createElement.bind(document);
	vi.spyOn(document, "createElement").mockImplementation(tag => {
		const node = create(tag);
		if (tag === "canvas") Object.assign(node, { getContext: () => null });
		return node;
	});
	vi.useFakeTimers();
	const globals = {
		document,
		window: { innerWidth: 800, innerHeight: 600, setTimeout },
		matchMedia: () => ({ matches: false }),
	};
	const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
	try {
		Object.assign(globalThis, globals);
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
		expect(pointer.layer.querySelector(".chip")?.textContent).toBe("Moving");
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
		vi.restoreAllMocks();
		vi.clearAllTimers();
		vi.useRealTimers();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
});

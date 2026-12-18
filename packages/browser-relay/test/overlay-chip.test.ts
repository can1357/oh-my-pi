import { expect, it } from "bun:test";
import type { OverlayInput } from "../extension/messages";
import { NO_GESTURE, nameInput, placeChip, type Verb } from "../extension/overlay/chip";

const viewport = { width: 1000, height: 700 };

it.each([
	[919, 300, { dx: 13, dy: 16, flipped: false, bottom: false }],
	[920, 300, { dx: -52, dy: 18, flipped: true, bottom: false }],
	[400, 654, { dx: 13, dy: 16, flipped: false, bottom: false }],
	[400, 655, { dx: 24, dy: 2, flipped: false, bottom: true }],
	[980, 690, { dx: -66, dy: -20, flipped: true, bottom: true }],
])("places the chip at (%d, %d), flipping or lifting it just past the edge threshold", (x, y, expected) => {
	expect(placeChip({ x, y }, 60, viewport)).toEqual(expected);
});

it.each([
	[-20, 300, 220, 1000, 8],
	[-20, 690, 220, 1000, 8],
	[1020, 300, 220, 1000, 772],
	[1020, 690, 220, 1000, 772],
	[50, 100, 220, 200, 8],
])("clamps the horizontal offset for (%d, %d), chip %d and viewport %d", (x, y, width, available, left) => {
	expect(x + placeChip({ x, y }, width, { ...viewport, width: available }).dx).toBe(left);
});

const pointer = (kind: "move" | "release", x: number): OverlayInput => ({ kind, x, y: 10 });
const press: OverlayInput = { kind: "press", x: 10, y: 10, button: "left", clickCount: 1 };

it("names a held gesture through jitter, wheel and key input, drag, and release", () => {
	const sequence: [OverlayInput, Verb][] = [
		[pointer("release", 10), "Clicking"],
		[pointer("move", 10), "Moving"],
		[press, "Clicking"],
		[pointer("release", 10), "Clicking"],
		[{ ...press, clickCount: 2 }, "Clicking"],
		[pointer("move", 13), "Clicking"],
		[{ kind: "wheel", x: 10, y: 10 }, "Scrolling"],
		[{ kind: "key" }, "Typing"],
		[pointer("move", 14), "Dragging"],
		[pointer("move", 10), "Dragging"],
		[pointer("release", 10), "Dragging"],
		[pointer("move", 40), "Moving"],
		// A held button whose press this overlay never saw is a drag; a move with none held ends a press whose
		// release went undrawn.
		[{ kind: "move", x: 50, y: 10, buttons: 1 }, "Dragging"],
		[pointer("release", 50), "Dragging"],
		[press, "Clicking"],
		[{ kind: "move", x: 30, y: 10, buttons: 0 }, "Moving"],
		[pointer("move", 50), "Moving"],
	];
	let gesture = NO_GESTURE;
	for (const [input, verb] of sequence) {
		const named = nameInput(gesture, input);
		expect(named.verb).toBe(verb);
		gesture = named.gesture;
	}
});

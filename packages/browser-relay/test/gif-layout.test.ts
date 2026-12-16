import { expect, it } from "bun:test";
import type { GifFrame } from "../extension/messages";
import { dragHead, frameLayout, labelBox } from "../extension/offscreen/layout";

const frame: GifFrame = {
	image: { type: "image", mimeType: "image/png", data: "" },
	viewport: { width: 400, height: 280 },
};
const canvas = { width: 1000, height: 750 };

it("scales decorations by canvas-to-viewport width and puts progress along the actual bottom", () => {
	const layout = frameLayout(canvas, frame, 1, 4);
	expect(layout.scale).toBe(2.5);
	expect(layout.mark).toEqual({ x: 364, y: 260, size: 28 });
	expect(layout.progress.width * layout.scale).toBe(canvas.width / 2);
	expect((layout.progress.y + layout.progress.height) * layout.scale).toBe(canvas.height);
	expect(frameLayout(canvas, frame, 3, 4).progress.width).toBe(frame.viewport.width);
});

it.each<[GifFrame["action"], number | undefined, number, number]>([
	[undefined, undefined, 0, 800],
	[{ kind: "click", x: 10, y: 20 }, undefined, 0, 1500],
	[{ kind: "drag", from: { x: 10, y: 20 }, to: { x: 40, y: 50 } }, undefined, 1, 3500],
	[{ kind: "scroll", x: 0, y: 50 }, 1100, 1, 3100],
])("times action %j with override %s at frame %d", (action, delayMs, index, expected) => {
	expect(frameLayout(canvas, { ...frame, action, delayMs }, index, 2).delay).toBe(expected);
});

it("places a pill beside the action, flipping and clamping for markers at the viewport edge", () => {
	expect(labelBox(frame.viewport, 70, { x: 100, y: 70 })).toEqual({ x: 120, y: 60, height: 28 });
	expect(labelBox(frame.viewport, 70, { x: 395, y: 277 })).toEqual({ x: 305, y: 244, height: 28 });
	expect(labelBox(frame.viewport, 70)).toEqual({ x: 8, y: 244, height: 28 });
});

it("keeps a drag arrow clear of its endpoint disks and does not invent a heading for tiny drags", () => {
	const anchor = { x: 20, y: 10 };
	expect(dragHead(anchor, { x: 120, y: 10 })).toEqual({
		tip: { x: 114, y: 10 },
		left: { x: 100, y: 17 },
		right: { x: 100, y: 3 },
	});
	expect(dragHead(anchor, { x: 20, y: 30 })).toEqual({
		tip: { x: 20, y: 24 },
		left: { x: 16, y: 16 },
		right: { x: 24, y: 16 },
	});
	expect(dragHead(anchor, { x: 20, y: 12 })).toBeUndefined();
});

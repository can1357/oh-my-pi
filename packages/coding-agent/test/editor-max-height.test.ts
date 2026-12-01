import { expect, it } from "bun:test";
import { computeEditorMaxHeight } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";

it.each([
	[30, 18],
	[18, 6],
	[8, 4],
	[6, 3],
	[0, 12],
	[Number.NaN, 12],
])("caps the editor on a %s-row terminal to %s rows", (rows, height) =>
	expect(computeEditorMaxHeight(rows)).toBe(height),
);

it("reserves four chrome rows whenever the three-row editor floor can fit", () => {
	for (let rows = 7; rows <= 18; rows++) {
		expect(rows - computeEditorMaxHeight(rows)).toBeGreaterThanOrEqual(4);
	}
});

it.each([
	[30, 6, 12],
	[24, 6, 6],
	[20, 6, 6],
	[18, 6, 6],
	[8, 6, 3],
	[20, 0, 8],
])("caps the editor on a %s-row terminal with %s reserved attachment rows to %s rows", (rows, reserved, height) =>
	expect(computeEditorMaxHeight(rows, reserved)).toBe(height),
);

it("leaves room for the reserved attachment rows plus the four chrome rows while the floor fits", () => {
	for (let rows = 25; rows <= 60; rows++) {
		expect(rows - 6 - computeEditorMaxHeight(rows, 6)).toBeGreaterThanOrEqual(4);
	}
});

it("never drops the editor below its three-row floor, reserved rows or not", () => {
	for (let rows = 0; rows <= 12; rows++) {
		for (const reserved of [0, 6, 30]) {
			expect(computeEditorMaxHeight(rows, reserved)).toBeGreaterThanOrEqual(3);
		}
	}
});

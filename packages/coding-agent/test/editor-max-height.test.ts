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

import { describe, expect, it } from "bun:test";
import { computeFigureMaxRows } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";

/** The bordered composer at rest: top border, one input row, bottom border. */
const RESTING_COMPOSER_ROWS = 3;

describe("computeFigureMaxRows", () => {
	// A SIXEL/iTerm2 figure whose first row the transcript viewport cuts is left out entirely (#20977),
	// so the figure, the blank row and the text line after it must fit above the composer.
	it("leaves a figure and the line after it room above the resting composer", () => {
		for (let rows = 12; rows <= 80; rows++) {
			expect(computeFigureMaxRows(rows) + 2).toBeLessThanOrEqual(rows - RESTING_COMPOSER_ROWS);
		}
	});
});

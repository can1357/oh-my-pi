import { describe, expect, it } from "bun:test";
import { renderAsciiBar } from "@oh-my-pi/pi-coding-agent/modes/view-model/chrome/format";

describe("renderAsciiBar", () => {
	it("preserves the visible progress-bar contract", () => {
		expect(renderAsciiBar(0.5, { width: 4 })).toBe("[██░░] 50%");
	});

	it("keeps the bar within its width and draws a dotted placeholder without a label when unknown", () => {
		expect(renderAsciiBar(1.7, { width: 4 })).toBe("[████] 170%");
		expect(renderAsciiBar(-1, { width: 4 })).toBe("[░░░░] 0%");
		expect(renderAsciiBar(undefined, { width: 4 })).toBe("[····]");
		expect(renderAsciiBar(Number.NaN, { width: 4 })).toBe("[····]");
	});
});

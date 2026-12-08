import { expect, it } from "bun:test";
import { colorLuma, hexToOklch, hslToHex, oklchToHex, relativeLuminance } from "@oh-my-pi/pi-utils/color";

it.each([colorLuma, relativeLuminance])(
	"%p accepts sRGB and palette indices but rejects unresolved colors",
	measure => {
		for (const black of ["#000000", 0]) expect(measure(black)).toBeCloseTo(0, 5);
		for (const white of ["#ffffff", "#fff", 15]) expect(measure(white)).toBeCloseTo(1, 5);
		for (const invalid of ["#ff", "primary", 256]) expect(measure(invalid)).toBeUndefined();
	},
);

it("distinguishes WCAG-dark from perceptually mid-gray", () => {
	expect(relativeLuminance("#808080")).toBeCloseTo(0.216, 2);
	expect(colorLuma("#808080")).toBeCloseTo(0.502, 2);
});

it.each([
	[0, 1, 0.5, "#ff0000"],
	[120, 1, 0.5, "#00ff00"],
	[240, 1, 0.5, "#0000ff"],
	[210, 0, 0.5, "#808080"],
] as const)("converts HSL(%d, %d, %d) to %s", (h, s, l, hex) => expect(hslToHex(h, s, l)).toBe(hex));

it("round-trips in-gamut colors and keeps gray on the neutral axis", () => {
	for (const hex of ["#e5c07b", "#7287fd", "#808080", "#ff0000"]) expect(oklchToHex(hexToOklch(hex))).toBe(hex);
	expect(hexToOklch("#808080").c).toBeLessThan(0.01);
	expect(hexToOklch("#000000").l).toBeCloseTo(0, 3);
	expect(hexToOklch("#ffffff").l).toBeCloseTo(1, 2);
});

it("desaturates out-of-gamut OKLCH while preserving lightness and hue", () => {
	const mapped = hexToOklch(oklchToHex({ l: 0.6, c: 0.4, h: 250 }));
	expect(mapped.c).toBeLessThan(0.4);
	expect(mapped.l).toBeCloseTo(0.6, 2);
	expect(Math.abs(mapped.h - 250)).toBeLessThan(2);
});

/**
 * The theme accent re-applied at another hue: the session accent, the agent identity palette and the figure
 * series colors pick a hue clear of the theme's own hues (or of colors already taken), then carry the accent's
 * lightness and chroma to it.
 */
import { hexToOklch, hueDistance, oklchCusp, oklchToHex, relativeLuminance } from "@oh-my-pi/pi-utils";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

/** Theme colors a derived hue must not collide with. */
const MAJOR_COLORS = [
	"accent",
	"border",
	"borderAccent",
	"borderMuted",
	"success",
	"error",
	"warning",
	"mdHeading",
	"mdLink",
	"mdCode",
	"mdCodeBlock",
	"mdQuoteBorder",
	"mdListBullet",
	"toolDiffAdded",
	"toolDiffRemoved",
	"customMessageLabel",
	"thinkingText",
] as const;
/** Below this chroma a color has no hue. */
const GRAY_CHROMA = 0.03;
/** Degrees a derived hue keeps from every theme hue. */
const MIN_HUE_GAP = 10;
/** Upper lightness of a dark-theme color; hues whose sRGB cusp sits above it are unusable there. */
export const DARK_MAX_LIGHTNESS = 0.88;
const DARK_LIGHTNESS = { min: 0.65, max: DARK_MAX_LIGHTNESS };
const CHROMA = { min: 0.05, max: 0.21 };
/** Chroma fraction of the cusp used when the theme accent has no usable hue. */
const FALLBACK_CHROMA_FRACTION = 0.7;
/** WCAG contrast a light-theme color needs against its surface. */
const LIGHT_CONTRAST = 3;

/** Hues of the theme's major colors, grays left out: what a derived hue keeps clear of. */
export function majorThemeHues(theme: Theme): number[] {
	const hues: number[] = [];
	for (const key of MAJOR_COLORS) {
		if (!theme.has(key)) continue;
		const { c, h } = hexToOklch(theme.hex(key));
		if (Number.isFinite(h) && c >= GRAY_CHROMA) hues.push(h);
	}
	return hues;
}

/** Whether `hue` keeps the minimum gap from every `taken` hue. */
export function isHueClear(hue: number, taken: readonly number[]): boolean {
	return taken.every(other => hueDistance(hue, other) >= MIN_HUE_GAP);
}

/**
 * The accent's lightness and chroma, relative to its own hue's cusp, re-applied at `hue`'s cusp. Dark themes
 * (`surface` undefined) clamp lightness into a visible band; light ones darken until the color has 3:1 contrast
 * against the `surface` luminance.
 */
export function accentAtHue(hue: number, accentHex: string, surface: number | undefined): string {
	const cusp = oklchCusp(hue);
	const accent = hexToOklch(accentHex);
	let lightness = cusp.l;
	let fraction = FALLBACK_CHROMA_FRACTION;
	if (Number.isFinite(accent.l) && Number.isFinite(accent.h) && accent.c >= GRAY_CHROMA) {
		const own = oklchCusp(accent.h);
		lightness =
			accent.l <= own.l ? (accent.l / own.l) * cusp.l : cusp.l + ((accent.l - own.l) / (1 - own.l)) * (1 - cusp.l);
		fraction = accent.c / own.c;
	}
	const c = Math.max(CHROMA.min, Math.min(CHROMA.max, fraction * cusp.c));
	if (surface === undefined) {
		return oklchToHex({ l: Math.max(DARK_LIGHTNESS.min, Math.min(DARK_LIGHTNESS.max, lightness)), c, h: hue });
	}
	const cap = Math.max(0, (surface + 0.05) / LIGHT_CONTRAST - 0.05);
	const luminance = (l: number): number => relativeLuminance(oklchToHex({ l, c, h: hue })) ?? 0;
	if (luminance(lightness) <= cap) return oklchToHex({ l: lightness, c, h: hue });
	let lo = 0;
	let hi = lightness;
	for (let i = 0; i < 20; i++) {
		const mid = (lo + hi) / 2;
		if (luminance(mid) > cap) hi = mid;
		else lo = mid;
	}
	return oklchToHex({ l: lo, c, h: hue });
}

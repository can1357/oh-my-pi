/**
 * Session accent: a per-session color derived from the session title, so
 * concurrent sessions read apart at a glance (status bar model, title, mode
 * badges).
 *
 * The title's djb2-xor hash picks a hue on an arc that suits the theme
 * (dark: every hue whose sRGB cusp sits at or below the dark lightness cap;
 * light: the cool 195°–330° band), nudged at least 10° away from the theme's
 * own major hues. Lightness and chroma copy the theme accent's position
 * relative to its own hue's cusp, re-applied at the target hue's cusp; dark
 * themes clamp lightness into a visible band, light themes darken until the
 * color has 3:1 contrast against the status surface.
 */
import { oklchCusp, relativeLuminance } from "@oh-my-pi/pi-utils";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { accentAtHue, DARK_MAX_LIGHTNESS, isHueClear, majorThemeHues } from "../theme/accent-hue";

type Arc = readonly (readonly [number, number])[];

const DARK_ARC: Arc = (() => {
	const arc: [number, number][] = [];
	let start = -1;
	for (let hue = 0; hue <= 360; hue++) {
		const usable = hue < 360 && oklchCusp(hue).l <= DARK_MAX_LIGHTNESS;
		if (usable && start < 0) start = hue;
		else if (!usable && start >= 0) {
			arc.push([start, hue - 1]);
			start = -1;
		}
	}
	return arc;
})();
const LIGHT_ARC: Arc = [[195, 330]];

function arcSize(arc: Arc): number {
	let size = 0;
	for (const [from, to] of arc) size += to - from + 1;
	return size;
}

function arcHue(arc: Arc, position: number): number {
	let rest = position;
	for (const [from, to] of arc) {
		if (rest <= to - from) return from + rest;
		rest -= to - from + 1;
	}
	return arc[arc.length - 1]?.[1] ?? 0;
}

function titleHash(title: string): number {
	let hash = 5381;
	for (let i = 0; i < title.length; i++) hash = (((hash << 5) + hash) ^ title.charCodeAt(i)) >>> 0;
	return hash;
}

/** The hue at `position`, or the nearest one along the arc clear of every `taken` hue. */
function clearHue(arc: Arc, position: number, taken: readonly number[]): number {
	const size = arcSize(arc);
	const at = (p: number) => arcHue(arc, Math.max(0, Math.min(size - 1, p)));
	if (isHueClear(at(position), taken)) return at(position);
	for (let step = 1; step < size; step++) {
		if (isHueClear(at(position + step), taken)) return at(position + step);
		if (isHueClear(at(position - step), taken)) return at(position - step);
	}
	return at(position);
}

interface AccentInputs {
	readonly accentHex: string;
	readonly hues: readonly number[];
	/** WCAG luminance of the status surface on light themes; undefined on dark ones. */
	readonly surface: number | undefined;
}

function accentHex(title: string, inputs: AccentInputs): string {
	const arc = inputs.surface === undefined ? DARK_ARC : LIGHT_ARC;
	return accentAtHue(clearHue(arc, titleHash(title) % arcSize(arc), inputs.hues), inputs.accentHex, inputs.surface);
}

const accentInputs = new WeakMap<Theme, AccentInputs>();

function themeInputs(theme: Theme): AccentInputs {
	let inputs = accentInputs.get(theme);
	if (inputs) return inputs;
	inputs = {
		accentHex: theme.hex("accent"),
		hues: majorThemeHues(theme),
		surface: theme.dark ? undefined : relativeLuminance(theme.hex("statusLineBg")),
	};
	accentInputs.set(theme, inputs);
	return inputs;
}

const hexCache = new Map<string, string>();

/** Hex of the session accent for `title` under `theme`; undefined without a title. */
export function sessionAccentHex(theme: Theme, title: string | undefined): string | undefined {
	if (!title) return undefined;
	const inputs = themeInputs(theme);
	const key = `${title}\0${inputs.accentHex}\0${inputs.surface}\0${inputs.hues.join(",")}`;
	let hex = hexCache.get(key);
	if (hex === undefined) {
		if (hexCache.size >= 256) hexCache.clear();
		hex = accentHex(title, inputs);
		hexCache.set(key, hex);
	}
	return hex;
}

/** Foreground SGR of the session accent for `title` under `theme`; undefined without a title. */
export function sessionAccentSgr(theme: Theme, title: string | undefined): string | undefined {
	const hex = sessionAccentHex(theme, title);
	return hex === undefined ? undefined : fgSgr(hex, theme.depth);
}

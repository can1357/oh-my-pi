/**
 * Key names as the UI shows them, for one symbol preset and platform:
 * keycap glyphs in the unicode preset, icons in nerd, words in ascii.
 * Modifiers are platform-aware: macOS reads ⌃ ⌥ ⌘ (`key.*Mac`), other
 * platforms keep `Ctrl`/`Alt`/`Super`, which no PC keycap shows as a glyph.
 *
 * Addon-free (only the preset tables), so CLI help text can format keys
 * without loading the native addon.
 */
import type { SymbolSet } from "./contract";
import type { SymbolPreset } from "./schema";
import { presetSymbols } from "./symbols";

/** How keys read: the symbol preset and the platform whose modifier keycaps they name. */
export interface KeyStyle {
	readonly preset: SymbolPreset;
	readonly platform: NodeJS.Platform;
	/** The glyphs keys draw from, a theme's with its overrides applied; the preset's own table when unset. */
	readonly symbols?: SymbolSet;
}

/** The key style a theme draws: its glyphs (overrides included) on `platform`. */
export function keyStyleOf(symbols: SymbolSet, platform: NodeJS.Platform): KeyStyle {
	return { preset: symbols.preset, platform, symbols };
}

/** Modifiers in display order (⌃⌥⇧⌘, as macOS menus list them). */
const MODIFIERS = ["ctrl", "alt", "shift", "super"] as const;
const NAMED_KEYS: Readonly<Record<string, string>> = {
	esc: "key.esc",
	escape: "key.esc",
	enter: "key.enter",
	return: "key.enter",
	space: "key.space",
	tab: "key.tab",
	backspace: "key.backspace",
	delete: "key.delete",
	up: "key.up",
	down: "key.down",
	left: "key.left",
	right: "key.right",
};
/** Keys without a keycap glyph; spelled out in every preset. */
const WORD_KEYS: Readonly<Record<string, string>> = {
	home: "Home",
	end: "End",
	pageup: "PgUp",
	pagedown: "PgDn",
	insert: "Ins",
};
const LETTERS = /[A-Za-z0-9]/;

let platformOverride: NodeJS.Platform | undefined;

/** Pin the platform key hints render modifiers for; `undefined` restores the host's (test seam). */
export function setKeyHintPlatform(platform: NodeJS.Platform | undefined): void {
	platformOverride = platform;
}

/** The platform key hints render modifiers for. */
export function keyHintPlatform(): NodeJS.Platform {
	return platformOverride ?? process.platform;
}

function isModifier(key: string): boolean {
	return MODIFIERS.some(modifier => modifier === key);
}

function modifierSymbol(modifier: string, mac: boolean): string {
	return modifier === "shift" ? "key.shift" : `key.${modifier}${mac ? "Mac" : ""}`;
}

/** The glyph of symbol `key` in `style`; undefined when `key` is not a symbol key, "" when a theme blanked it. */
function glyph(style: KeyStyle, key: string): string | undefined {
	const preset = presetSymbols(style.preset);
	if (!(key in preset)) return undefined;
	return style.symbols ? style.symbols.symbol(key) : preset[key];
}

/** A chord's parts: modifiers then the key; a trailing `+` is the plus key itself (`+`, `ctrl++`). */
function chordParts(key: string): string[] {
	return key.endsWith("+") ? [...key.slice(0, -1).split("+").slice(0, -1), "+"] : key.split("+");
}

/**
 * One key as `style` draws it: `ctrl+shift+c` → `⌃⇧C` (macOS) / `Ctrl+⇧C`,
 * `escape` → `⎋`, `alt+up` → `⌥↑` / `Alt+↑`, a bare modifier `shift` → `⇧`.
 * A glyph modifier is followed by the preset's `key.joiner` (nothing in
 * unicode, a space in nerd, whose icons blur together when adjacent); a word
 * modifier takes a `+`. Modifiers render in canonical order whatever the
 * binding says (`shift+ctrl+p` → `⌃⇧P`). A bare letter stays lowercase (`q`,
 * since `Q` would read as ⇧Q); in a chord it is capitalized. Other keys are
 * capitalized (`f5` → `F5`).
 */
export function formatKey(key: string, style: KeyStyle): string {
	const mac = style.platform === "darwin";
	const parts = chordParts(key);
	const base = parts.pop()!;
	const label = baseLabel(style, base, parts.length === 0);
	// A blanked key draws nothing, so its modifiers must not dangle without it (`alt+left` → "").
	if (label === "") return "";
	const modifiers = parts.map(part => part.toLowerCase());
	let out = "";
	for (const modifier of MODIFIERS) {
		if (!modifiers.includes(modifier)) continue;
		const modifierLabel = glyph(style, modifierSymbol(modifier, mac)) ?? modifier;
		if (modifierLabel === "") continue;
		out += LETTERS.test(modifierLabel)
			? `${modifierLabel}+`
			: modifierLabel + (glyph(style, "key.joiner") ?? "");
	}
	return out + label;
}

/** The chord's last part as `style` draws it: a glyph, a word, or a capitalized key; "" when a theme blanked it. */
function baseLabel(style: KeyStyle, base: string, bare: boolean): string {
	const lower = base.toLowerCase();
	if (isModifier(lower)) return glyph(style, modifierSymbol(lower, style.platform === "darwin")) ?? lower;
	if (NAMED_KEYS[lower]) return glyph(style, NAMED_KEYS[lower]) ?? lower;
	if (WORD_KEYS[lower]) return WORD_KEYS[lower];
	if (base.length === 1) return bare ? base : base.toUpperCase();
	return base[0]!.toUpperCase() + base.slice(1);
}

/** Alternative keys slash-separated (`["f5", "alt+r"]` → `F5/⌥R`). */
export function formatKeys(keys: string | readonly string[], style: KeyStyle): string {
	return typeof keys === "string"
		? formatKey(keys, style)
		: keys
				.map(key => formatKey(key, style))
				.filter(label => label !== "")
				.join("/");
}

/** Picker action keycaps: attach bare modifiers to the next key and separate alternatives with `/`. */
export function formatKeyCaps(keys: readonly string[], style: KeyStyle): string {
	const labels: string[] = [];
	let chord = "";
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i]!;
		chord += key;
		if (i + 1 < keys.length && isModifier(key.toLowerCase())) {
			chord += "+";
			continue;
		}
		const label = formatKey(chord, style);
		if (label !== "") labels.push(label);
		chord = "";
	}
	return labels.join("/");
}

/** A double tap of `key`: `←←` with glyphs, `Left Left` with words. */
export function formatKeyTwice(key: string, style: KeyStyle): string {
	const label = formatKey(key, style);
	if (label === "") return "";
	return `${label}${LETTERS.test(label) ? " " : (glyph(style, "key.joiner") ?? "")}${label}`;
}

/** The keycaps of a `kbd` node (`alt+up` → `["alt", "up"]`, `ctrl++` → `["ctrl", "+"]`). */
export function kbdKeys(key: string): string[] {
	return chordParts(key).filter(part => part.length > 0);
}

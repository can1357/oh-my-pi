import { unicodeCompactionGlyphs } from "@oh-my-pi/pi-tui/theme/compaction-symbols";

/** Human-readable exports must not depend on the terminal's font or theme. */
export const portableCompactionSymbols = {
	symbol(key: string): string {
		const glyph = unicodeCompactionGlyphs[key] ?? "";
		return glyph && !/\p{Emoji_Presentation}/u.test(glyph) ? `${glyph}\uFE0F` : glyph;
	},
};

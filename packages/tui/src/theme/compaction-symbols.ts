/**
 * Bare Unicode glyphs shared by terminal presets and portable transcript renderers.
 *
 * The pending-compaction badge shares the composer's caret row, so the caret column
 * depends on these widths. Emoji-presentation glyphs must date from Unicode 11 or
 * earlier: xterm.js hosts (VS Code, Orca) still measure with the Unicode 11 table and
 * advance newer pictographs (e.g. U+1FAE8 🫨) one cell while `Bun.stringWidth` counts two.
 */
export const unicodeCompactionGlyphs: Readonly<Record<string, string>> = {
	"icon.compact.snapcompact": "📸",
	"icon.compact.spotlight": "🔦",
	"icon.compact.shake": "📳",
	"icon.compact.smolscan": "🔬",
	"icon.compact.handoff": "🤝",
	"icon.compact.remote": "☁",
	"icon.compact.soft": "🍃",
	"icon.compact.generic": "📦",
	"icon.compact.cold": "❄",
};

/** Shared hover highlight helpers for terminal chrome painters (resuming background across nested resets). */
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

const BG_DEFAULT = "\x1b[49m";
const SGR_RE = /\x1b\[([0-9;]*)m/g;
const EDGE_BG_DEFAULT_RE = /^(?:\x1b\[49m)+|(?:\x1b\[49m)+$/g;

/** Extract the opening SGR for `selectedBg`, or empty when the theme uses the terminal default. */
function selectedBgOpen(theme: Theme): string {
	const probe = theme.bg("selectedBg", "\u0000");
	const at = probe.indexOf("\u0000");
	if (at <= 0) return "";
	const open = probe.slice(0, at);
	return open === BG_DEFAULT ? "" : open;
}

/** Whether an SGR parameter list leaves the background reset to default at its end. */
function resetsBackground(params: string): boolean {
	if (params === "" || params === "0" || params === "49") return true;
	const parts = params.split(";");
	let reset = false;
	for (let i = 0; i < parts.length; i++) {
		const code = parts[i]!;
		if (code === "" || code === "0" || code === "49") {
			reset = true;
		} else if (code === "48") {
			reset = false;
			i += parts[i + 1] === "5" ? 2 : parts[i + 1] === "2" ? 4 : 0;
		} else if (code === "38" || code === "58") {
			i += parts[i + 1] === "5" ? 2 : parts[i + 1] === "2" ? 4 : 0;
		} else {
			const num = Number(code);
			if ((num >= 40 && num <= 47) || (num >= 100 && num <= 107)) reset = false;
		}
	}
	return reset;
}

/** Apply `selectedBg` hover highlighting across `text`, reopening it after nested `\x1b[0m` / `\x1b[49m` resets. */
export function hoverHighlight(theme: Theme, text: string): string {
	if (!text) return text;
	const open = selectedBgOpen(theme);
	if (!open) return `\x1b[4m${text}\x1b[24m`;
	const stripped = text.replace(EDGE_BG_DEFAULT_RE, "");
	const body = stripped.replace(SGR_RE, (match, params: string, offset: number) => {
		if (!resetsBackground(params)) return match;
		if (params === "49") return open;
		return offset + match.length === stripped.length ? match : `${match}${open}`;
	});
	return `${open}${body}${BG_DEFAULT}`;
}

/** Hover style for destructive/cancel controls (`[stop]`, `[×]`, `(Esc to cancel)`). */
export function hoverDangerHighlight(theme: Theme, text: string): string {
	return hoverHighlight(theme, theme.style("strong", theme.fg("error", text)));
}

/** Hover style for primary action controls (`[send]`, `[expand]`). */
export function hoverAccentHighlight(theme: Theme, text: string): string {
	return hoverHighlight(theme, theme.style("strong", theme.fg("accent", text)));
}

/** Shared hover highlight helpers for terminal chrome painters (resuming style across nested SGR resets). */
import { sgrPair, sgrParams, SgrState, tokens } from "@oh-my-pi/pi-tui/text/ansi";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

const BG_DEFAULT = "\x1b[49m";
const UNDERLINE_ON = "\x1b[4m";
const UNDERLINE_OFF = "\x1b[24m";

/**
 * Apply `selectedBg` hover highlighting (or underline fallback when `selectedBg` is terminal default)
 * across `text`, reopening it after nested `\x1b[0m` / `\x1b[49m` / `\x1b[24m` resets.
 */
export function hoverHighlight(theme: Theme, text: string): string {
	if (!text) return text;
	const [selectedOpen] = sgrPair(sample => theme.bg("selectedBg", sample));
	const useBg = selectedOpen !== "" && selectedOpen !== BG_DEFAULT;
	const open = useBg ? selectedOpen : UNDERLINE_ON;
	const openParams = sgrParams(open);
	const close = useBg ? BG_DEFAULT : UNDERLINE_OFF;
	const state = new SgrState();
	let hoverActive = false;
	let out = "";

	if (useBg) {
		out += open;
		if (openParams !== undefined) state.apply(openParams);
		hoverActive = true;
	}

	for (const token of tokens(text)) {
		if (!token.escape) {
			if (!hoverActive && (useBg ? state.background === undefined : !state.underlined)) {
				out += open;
				if (openParams !== undefined) state.apply(openParams);
				hoverActive = true;
			}
			out += token.text;
			continue;
		}
		const params = sgrParams(token.text);
		if (params === undefined) {
			out += token.text;
			continue;
		}
		if (hoverActive && params === (useBg ? "49" : "24")) continue;
		state.apply(params);
		out += token.text;
		if (hoverActive && (useBg ? state.background !== open : !state.underlined)) {
			hoverActive = false;
		}
	}
	// Always end bg-mode hover with BG_DEFAULT so callers on filled bars (e.g. `omp.status.top`)
	// can rewrite `\x1b[49m` back to the bar's background even after an inner `\x1b[0m`.
	if (useBg || hoverActive) out += close;
	return out;
}

/** Hover style for destructive/cancel controls (`[stop]`, `[×]`, `(Esc to cancel)`). */
export function hoverDangerHighlight(theme: Theme, text: string): string {
	return hoverHighlight(theme, theme.style("strong", theme.fg("error", text)));
}

/** Hover style for primary action controls (`[send]`, `[expand]`). */
export function hoverAccentHighlight(theme: Theme, text: string): string {
	return hoverHighlight(theme, theme.style("strong", theme.fg("accent", text)));
}

import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

/** Whether faint thinking text applies: opt-in on dark themes only. */
export function thinkingFaintApplies(theme: Pick<Theme, "dark">, enabled: boolean): boolean {
	return enabled && theme.dark;
}

/** Span-token key for thinking Markdown: italic thinking text, faint when opted in on a dark theme. */
export function thinkingStyleTokens(
	theme: Pick<Theme, "dark">,
	enabled: boolean,
): "thinkingText em faint" | "thinkingText em" {
	return thinkingFaintApplies(theme, enabled) ? "thinkingText em faint" : "thinkingText em";
}

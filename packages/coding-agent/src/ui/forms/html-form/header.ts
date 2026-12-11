import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import { sanitizeText } from "@oh-my-pi/pi-utils";

/** Sanitize and collapse a dialog title to a single line, returning `undefined` when empty. */
export function sanitizeAskTitle(title: string | undefined): string | undefined {
	if (!title) return undefined;
	return flattenLine(sanitizeText(title)).trim() || undefined;
}

/** Format the shared heading across TUI dialogs, field-by-field fallbacks, and ACP elicitation. */
export function formatAskHeading(options?: {
	title?: string;
	sourceAgentId?: string;
	nonBlocking?: boolean;
}): string | undefined {
	const title = sanitizeAskTitle(options?.title);
	const source = sanitizeAskTitle(options?.sourceAgentId);
	const base = source && title ? `${source}: ${title}` : source ? `Ask · ${source}` : title;
	return options?.nonBlocking ? (base ? `${base} · async` : "Ask · async") : base;
}

/** Format the ask header metadata (`progress · +N queued`), omitting empty segments. */
export function formatAskHeaderMeta(progress: string, queued?: number): string {
	const queuedLabel = queued !== undefined && queued > 0 ? `+${queued} queued` : "";
	return [progress, queuedLabel].filter(Boolean).join(" · ");
}

/** Format the terminal ask box title with sanitized heading, metadata, and optional countdown in seconds. */
export function formatAskBoxTitle(
	title: string | undefined,
	fallbackTitle: string,
	progress: string,
	queued?: number,
	remaining?: number | null,
): string {
	const base = sanitizeAskTitle(title) ?? fallbackTitle;
	const meta = formatAskHeaderMeta(progress, queued);
	const head = meta ? `${base} · ${meta}` : base;
	return remaining != null ? `${head} (${remaining}s)` : head;
}

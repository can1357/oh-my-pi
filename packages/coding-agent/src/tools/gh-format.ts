/** First 12 hex characters of a commit SHA; undefined when missing. */
export function formatShortSha(value: string | undefined): string | undefined {
	return value ? value.slice(0, 12) : undefined;
}

/** Append a labeled Markdown metadata value when present. */
export function pushLine(lines: string[], label: string, value: string | number | boolean | undefined): void {
	if (value === undefined || value === "") return;
	lines.push(`${label}: ${value}`);
}

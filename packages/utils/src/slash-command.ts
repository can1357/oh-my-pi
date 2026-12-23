/** Name of a leading slash invocation, up to its first whitespace or `:` argument separator. */
export function slashCommandName(text: string): string | undefined {
	if (!text.startsWith("/") || text.length === 1) return undefined;
	const end = text.search(/[\s:]/);
	return text.slice(1, end === -1 ? undefined : end);
}

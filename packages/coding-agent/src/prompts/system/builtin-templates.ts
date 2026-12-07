/**
 * Bundled system prompt templates selectable by `builtin:<name>` in `systemPromptTemplates`
 * entries and `--system-prompt-template`, in place of a template file path.
 */
import systemPromptMinimalTemplate from "./system-prompt-minimal.md" with { type: "text" };

export const BUILTIN_SYSTEM_PROMPT_TEMPLATE_PREFIX = "builtin:";

/** Lowercase template name → template source. `freehand` is an alias of `minimal`. */
export const BUILTIN_SYSTEM_PROMPT_TEMPLATES: Readonly<Record<string, string>> = Object.freeze({
	minimal: systemPromptMinimalTemplate,
	freehand: systemPromptMinimalTemplate,
});

const BUILTIN_TEMPLATE_NAMES: readonly string[] = Object.freeze(Object.keys(BUILTIN_SYSTEM_PROMPT_TEMPLATES));

/** The trimmed name after `builtin:`, or undefined when `specifier` is not a builtin selector. */
function extractBuiltinSystemPromptTemplateName(specifier: string): string | undefined {
	const normalized = specifier.trim();
	if (!normalized.toLowerCase().startsWith(BUILTIN_SYSTEM_PROMPT_TEMPLATE_PREFIX)) return undefined;
	return normalized.slice(BUILTIN_SYSTEM_PROMPT_TEMPLATE_PREFIX.length).trim();
}

/** True iff `specifier` names a bundled template (known or not) rather than a path or template text. */
export function isBuiltinSystemPromptTemplateSpecifier(specifier: string): boolean {
	return extractBuiltinSystemPromptTemplateName(specifier) !== undefined;
}

/** The template `builtin:<name>` selects (name matched case-insensitively), or undefined. */
export function resolveBuiltinSystemPromptTemplate(specifier: string): { name: string; content: string } | undefined {
	const name = extractBuiltinSystemPromptTemplateName(specifier)?.toLowerCase();
	if (name === undefined || !Object.hasOwn(BUILTIN_SYSTEM_PROMPT_TEMPLATES, name)) return undefined;
	return { name, content: BUILTIN_SYSTEM_PROMPT_TEMPLATES[name] };
}

/** Comma-separated `builtin:<name>` choices for error messages. */
export function formatBuiltinSystemPromptTemplateChoices(): string {
	return BUILTIN_TEMPLATE_NAMES.map(name => BUILTIN_SYSTEM_PROMPT_TEMPLATE_PREFIX + name).join(", ");
}

/**
 * The template `builtin:<name>` selects.
 * @throws Error naming the unknown specifier and the valid choices.
 */
export function requireBuiltinSystemPromptTemplate(specifier: string): { name: string; content: string } {
	const resolved = resolveBuiltinSystemPromptTemplate(specifier);
	if (resolved) return resolved;
	throw new Error(
		`Unknown system prompt template ${JSON.stringify(specifier)}; valid: ${formatBuiltinSystemPromptTemplateChoices()}`,
	);
}

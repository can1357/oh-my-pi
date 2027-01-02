import * as fs from "node:fs";
import * as path from "node:path";
import {
	getProjectDir,
	getProjectPromptsDir,
	getPromptsDir,
	isProjectTrusted,
	logger,
	parseFrontmatter,
	prompt,
} from "@oh-my-pi/pi-utils";
import { jtdToTypeScript } from "../tools/jtd-to-typescript";
import { parseCommandArgs, substituteArgs } from "../utils/command-args";

/**
 * Represents a prompt template loaded from a markdown file
 */
export interface PromptTemplate {
	name: string;
	description: string;
	content: string;
	source: string; // e.g., "(user)", "(project)", "(project:frontend)"
}

/**
 * Render a subagent output schema inside the `yield` tool's `{ data: … }`
 * argument shape so the model sees the exact call it must make, not just the
 * user-facing payload. Without this the LLM pattern-matches on the bare
 * interface and puts schema fields at the top level of the call, tripping
 * schema validation repeatedly.
 */
prompt.filter("yield_schema", (schema: unknown): string => {
	let ts: string;
	try {
		ts = jtdToTypeScript(schema);
	} catch {
		ts = "unknown";
	}
	const lines = ts.split("\n");
	const [first, ...rest] = lines;
	const body = rest.length === 0 ? first : `${first}\n${rest.map(l => `  ${l}`).join("\n")}`;
	return `{\n  data: ${body};\n}`;
});

const INLINE_ARG_SHELL_PATTERN = /\$(?:ARGUMENTS|@(?:\[\d+(?::\d*)?\])?|\d+)/;
const SHELL_ARG_PLACEHOLDERS = new RegExp(INLINE_ARG_SHELL_PATTERN, "g");

/**
 * Keep the check source-level and cheap: if the template text contains any explicit
 * inline-arg placeholder syntax, do not append the fallback text again.
 */
function templateUsesInlineArgPlaceholders(templateSource: string): boolean {
	if (INLINE_ARG_SHELL_PATTERN.test(templateSource)) return true;
	const names = prompt.parameters(templateSource);
	return names.has("args") || names.has("arguments") || names.has("ARGUMENTS");
}

function appendInlineArgsFallback(rendered: string, argsText: string, usesInlineArgPlaceholders: boolean): string {
	if (argsText.length === 0 || usesInlineArgPlaceholders) return rendered;
	if (rendered.length === 0) return argsText;

	return `${rendered}\n\n${argsText}`;
}

/**
 * Render a user-authored command template with its arguments.
 *
 * Shell-style placeholders (`$1`, `$@`, `$ARGUMENTS`) and the template variables `args`,
 * `ARGUMENTS` and `arguments` all resolve to values, so argument text is never parsed as template
 * syntax. Arguments are appended when the template names none of them.
 *
 * @throws {prompt.TemplateError} on a malformed template.
 */
export function renderArgTemplate(content: string, args: string[], name: string): string {
	const argsText = args.join(" ");
	const rendered = prompt.render(
		content,
		{ args, ARGUMENTS: argsText, arguments: argsText },
		{
			lenient: true,
			name,
			*substituteText(literal) {
				let cursor = 0;
				for (const match of literal.matchAll(SHELL_ARG_PLACEHOLDERS)) {
					const start = match.index;
					if (start > cursor) yield literal.slice(cursor, start);
					yield { value: substituteArgs(match[0], args) };
					cursor = start + match[0].length;
				}
				if (cursor < literal.length) yield literal.slice(cursor);
			},
		},
	);
	return appendInlineArgsFallback(rendered, argsText, templateUsesInlineArgPlaceholders(content));
}

/** A template's description: `frontmatterDescription`, else its first non-empty body line clipped to 60 chars; shared with slash commands. */
export function templateDescription(frontmatterDescription: string, body: string): string {
	if (frontmatterDescription) return frontmatterDescription;
	const firstLine = body.split("\n").find(line => line.trim());
	if (!firstLine) return "";
	return firstLine.length > 60 ? `${firstLine.slice(0, 60)}...` : firstLine;
}

/**
 * Recursively scan a directory for .md files (and symlinks to .md files) and load them as prompt templates
 */
async function loadTemplatesFromDir(
	dir: string,
	source: "user" | "project",
	subdir: string = "",
): Promise<PromptTemplate[]> {
	const templates: PromptTemplate[] = [];
	try {
		const glob = new Bun.Glob("**/*");
		const entries = [];
		for await (const entry of glob.scan({ cwd: dir, absolute: false, onlyFiles: false })) {
			entries.push(entry);
		}

		// Group by path depth to process directories before deeply nested files
		entries.sort((a, b) => a.split("/").length - b.split("/").length);

		for (const entry of entries) {
			const fullPath = path.join(dir, entry);
			const file = Bun.file(fullPath);

			try {
				const stat = await file.exists();
				if (!stat) continue;

				if (entry.endsWith(".md")) {
					const rawContent = await file.text();
					const { frontmatter, body } = parseFrontmatter(rawContent, { source: fullPath });

					const name = entry.split("/").pop()!.slice(0, -3); // Remove .md extension

					// Build source string based on subdirectory structure
					const entryDir = entry.includes("/") ? entry.split("/").slice(0, -1).join(":") : "";
					const fullSubdir = subdir && entryDir ? `${subdir}:${entryDir}` : entryDir || subdir;

					let sourceStr: string;
					if (source === "user") {
						sourceStr = fullSubdir ? `(user:${fullSubdir})` : "(user)";
					} else {
						sourceStr = fullSubdir ? `(project:${fullSubdir})` : "(project)";
					}

					const summary = templateDescription(String(frontmatter.description || ""), body);
					const description = summary ? `${summary} ${sourceStr}` : sourceStr;

					templates.push({
						name,
						description,
						content: body,
						source: sourceStr,
					});
				}
			} catch (error) {
				logger.warn("Failed to load prompt template", { path: fullPath, error: String(error) });
			}
		}
	} catch (error) {
		if (!fs.existsSync(dir)) {
			return [];
		}
		logger.warn("Failed to scan prompt templates directory", { dir, error: String(error) });
	}

	return templates;
}

export interface LoadPromptTemplatesOptions {
	/** Working directory for project-local templates. Default: getProjectDir() */
	cwd?: string;
	/** Agent config directory for global templates. Default: from getPromptsDir() */
	agentDir?: string;
}

/**
 * Load all prompt templates from:
 * 1. Global: agentDir/prompts/
 * 2. Project: cwd/.omp/prompts/
 */
export async function loadPromptTemplates(options: LoadPromptTemplatesOptions = {}): Promise<PromptTemplate[]> {
	const resolvedCwd = options.cwd ?? getProjectDir();
	const resolvedAgentDir = options.agentDir ?? getPromptsDir();

	const templates: PromptTemplate[] = [];

	// 1. Load global templates from agentDir/prompts/
	// Note: if agentDir is provided, it should be the agent dir, not the prompts dir
	const globalPromptsDir = options.agentDir ? path.join(options.agentDir, "prompts") : resolvedAgentDir;
	templates.push(...(await loadTemplatesFromDir(globalPromptsDir, "user")));

	// 2. Load project templates from cwd/.omp/prompts/
	if (isProjectTrusted()) {
		templates.push(...(await loadTemplatesFromDir(getProjectPromptsDir(resolvedCwd), "project")));
	}

	return templates;
}

/**
 * Expand a prompt template if it matches a template name.
 * Returns the expanded content or the original text if not a template.
 */
export function expandPromptTemplate(
	text: string,
	templates: readonly PromptTemplate[],
	onExpand?: () => void,
): string {
	if (!text.startsWith("/")) return text;

	const spaceIndex = text.indexOf(" ");
	const templateName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
	const argsString = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

	const template = templates.find(t => t.name === templateName);
	if (!template) return text;
	const expanded = renderArgTemplate(template.content, parseCommandArgs(argsString), `/${template.name}`);
	onExpand?.();
	return expanded;
}

import { parseFrontmatter } from "@oh-my-pi/pi-utils";
import { isSingleGrapheme } from "@oh-my-pi/pi-utils/graphemes";
import { slashCommandCapability } from "../capability/slash-command";
import { slashCommandFrontmatterDisplay } from "./inventory/inspector-model";
import type { EffectiveExtensionRoots } from "../capability/types";
import { renderArgTemplate, templateDescription } from "../config/prompt-templates";
import type { SlashCommand } from "../discovery";
import { loadCapability } from "../discovery";
import { EMBEDDED_COMMAND_TEMPLATES } from "../task/commands";
import { parseCommandArgs } from "../utils/command-args";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export type SlashCommandLocation = "user" | "project" | "path";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	location?: SlashCommandLocation;
	path?: string;
}

export type { BuiltinSlashCommand, SubcommandDef } from "../slash-commands/types";

/**
 * Represents a custom slash command loaded from a file
 */
export interface FileSlashCommand {
	name: string;
	description: string;
	/** Argument hint from `argument-hint`/`argumentHint` frontmatter, shown as inline ghost text. */
	argumentHint?: string;
	/** `icon` frontmatter: a glyph that overrides the default slash menu icon. */
	icon?: string;
	content: string;
	/**
	 * `side: true` frontmatter: the interactive TUI answers the expanded command as a `/btw`
	 * side question (off the transcript, runnable mid-turn). Other modes expand it as a prompt.
	 */
	side?: boolean;
	source: string; // e.g., "via Claude Code (User)"
	/** Source metadata for display */
	_source?: { providerName: string; level: "user" | "project" | "native" };
}

const EMBEDDED_SLASH_COMMANDS = EMBEDDED_COMMAND_TEMPLATES;

function parseCommandTemplate(
	content: string,
	options: { source: string; level?: "off" | "warn" | "fatal" },
): { description: string; body: string; argumentHint?: string; side: boolean; icon?: string } {
	const { frontmatter, body } = parseFrontmatter(content, options);
	const { description: frontmatterDesc, argumentHint } = slashCommandFrontmatterDisplay(frontmatter);
	const icon = typeof frontmatter.icon === "string" ? frontmatter.icon.trim() : "";
	const width = isSingleGrapheme(icon) ? Bun.stringWidth(icon) : 0;

	return {
		description: templateDescription(frontmatterDesc ?? "", body),
		body,
		argumentHint,
		...(width > 0 && width <= 2 && !/[\p{Cc}\p{Bidi_Control}]/u.test(icon) ? { icon } : {}),
		side: frontmatter.side === true,
	};
}

export interface LoadSlashCommandsOptions {
	/** Working directory for project-local commands. Default: getProjectDir() */
	cwd?: string;
	/** Session-local extension roots for post-startup reloads (explicit + mode + configured). */
	extensionRoots?: EffectiveExtensionRoots;
}

/**
 * Load all custom slash commands using the capability API.
 * Loads from all registered providers (builtin, user, project).
 */
export async function loadSlashCommands(options: LoadSlashCommandsOptions = {}): Promise<FileSlashCommand[]> {
	const result = await loadCapability<SlashCommand>(slashCommandCapability.id, {
		cwd: options.cwd,
		extensionRoots: options.extensionRoots,
	});

	const fileCommands: FileSlashCommand[] = result.items.map(cmd => {
		const { description, body, argumentHint, side, icon } = parseCommandTemplate(cmd.content, {
			source: cmd.path ?? `slash-command:${cmd.name}`,
			level: cmd.level === "native" ? "fatal" : "warn",
		});

		// Format source label: "via ProviderName Level"
		const capitalizedLevel = cmd.level.charAt(0).toUpperCase() + cmd.level.slice(1);
		const sourceStr = `via ${cmd._source.providerName} ${capitalizedLevel}`;

		return {
			name: cmd.name,
			description,
			argumentHint: cmd.argumentHint ?? argumentHint,
			content: body,
			source: sourceStr,
			...(side || cmd.side === true ? { side: true } : {}),
			...(icon ? { icon } : {}),
			_source: { providerName: cmd._source.providerName, level: cmd.level },
		};
	});

	const seenNames = new Set(fileCommands.map(cmd => cmd.name));
	for (const cmd of EMBEDDED_SLASH_COMMANDS) {
		const name = cmd.name.replace(/\.md$/, "");
		if (seenNames.has(name)) continue;

		const { description, body, argumentHint, side, icon } = parseCommandTemplate(cmd.content, {
			source: `embedded:${cmd.name}`,
			level: "fatal",
		});
		fileCommands.push({
			name,
			description,
			argumentHint,
			content: body,
			...(side ? { side } : {}),
			...(icon ? { icon } : {}),
			source: "bundled",
		});
		seenNames.add(name);
	}

	return fileCommands;
}

/**
 * Split a `/name args` invocation into the file-command name (the whole first token,
 * so namespaced `/plugin:cmd` stays intact) and its raw argument string.
 */
export function parseFileSlashInvocation(text: string): { name: string; args: string } | undefined {
	if (!text.startsWith("/")) return undefined;
	const spaceIndex = text.indexOf(" ");
	if (spaceIndex === -1) return { name: text.slice(1), args: "" };
	return { name: text.slice(1, spaceIndex), args: text.slice(spaceIndex + 1) };
}

/** Render a file command's template with `argsString`. Throws on a malformed template. */
export function renderFileSlashCommand(command: FileSlashCommand, argsString: string): string {
	return renderArgTemplate(command.content, parseCommandArgs(argsString), `/${command.name}`);
}

/**
 * Expand a slash command if it matches a file-based command.
 * Returns the expanded content or the original text if not a slash command.
 */
export function expandSlashCommand(text: string, fileCommands: readonly FileSlashCommand[]): string {
	const invocation = parseFileSlashInvocation(text);
	if (!invocation) return text;
	const command = fileCommands.find(cmd => cmd.name === invocation.name);
	return command ? renderFileSlashCommand(command, invocation.args) : text;
}

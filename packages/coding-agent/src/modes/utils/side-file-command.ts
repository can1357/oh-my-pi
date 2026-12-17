import type { FileSlashCommand } from "../../extensibility/slash-commands";
import { parseFileSlashInvocation } from "../../extensibility/slash-commands";
import { isKnownSkillCommand } from "../skill-command";
import type { InteractiveModeContext } from "../types";

/**
 * The `side: true` file command `text` invokes, if any: it answers as a /btw side question, off the
 * transcript. Extension, custom, and skill commands of the same name take precedence.
 */
export function findSideFileCommand(
	ctx: InteractiveModeContext,
	text: string,
): { command: FileSlashCommand; args: string } | undefined {
	const invocation = parseFileSlashInvocation(text);
	if (!invocation || !ctx.fileSlashCommands.has(invocation.name)) return undefined;
	const session = ctx.session;
	if (session.extensionRunner?.getCommand(invocation.name) !== undefined) return undefined;
	if (session.customCommands.some(loaded => loaded.command.name === invocation.name)) return undefined;
	if (isKnownSkillCommand(ctx, text)) return undefined;
	const command = session.slashCommands.find(cmd => cmd.name === invocation.name);
	return command?.side ? { command, args: invocation.args } : undefined;
}

/** The `/btw` title of a side command run: its name and arguments as typed. */
export function sideFileCommandTitle(command: FileSlashCommand, args: string): string {
	const trimmed = args.trim();
	return trimmed ? `/${command.name} ${trimmed}` : `/${command.name}`;
}

/**
 * Slash commands a full-control collab guest sends as a prompt. The host resolves them as typed
 * input resolves: builtins, `/skill:` commands, extension and custom TypeScript commands, file
 * commands, then prompt templates. Text that names none of them stays a prompt.
 *
 * Guest text never passes through the host user's input parsing (named-secret `@s:` and `^`
 * model mentions authorize host resources), so whatever a command makes for the model comes
 * back as a prompt the host delivers on the guest's behalf, like any other guest prompt.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { expandPromptTemplate } from "../config/prompt-templates";
import {
	getSkillSlashCommandName,
	loadSkillPrompt,
	parseSkillInvocation,
	renderSkillPromptMessage,
} from "../extensibility/skills";
import { parseFileSlashInvocation, renderFileSlashCommand } from "../extensibility/slash-commands";
import { type BuiltSkillCommandPrompt, createSkillPromptMessage } from "../modes/skill-command";
import type { InteractiveModeContext } from "../modes/types";
import { reloadTuiPluginState } from "../slash-commands/builtin-marketplace";
import { lookupBuiltinSlashCommand } from "../slash-commands/builtin-registry";
import { parseSlashCommand } from "../slash-commands/helpers/parse";
import type { SlashCommandRuntime } from "../slash-commands/types";

export type GuestCommandOutcome =
	/** Send `text` to the model as the guest's prompt: a command's expansion, or text that names no command. */
	| { kind: "prompt"; text: string }
	/** Send a `/skill:` invocation's message as the guest's prompt. */
	| { kind: "skill"; message: BuiltSkillCommandPrompt["message"]; queueChipText: string }
	/** The command handled the input. */
	| { kind: "done" }
	/** The command cannot run on a guest's behalf; `message` names it and says why. */
	| { kind: "rejected"; message: string };

export interface GuestCommandIo {
	/** A command matched `text` and is about to run; `command` is its `/name`. */
	announce(command: string): void;
	/** Output of a builtin's text handler. */
	output(text: string): void;
}

function needsHostTerminal(command: string): GuestCommandOutcome {
	return {
		kind: "rejected",
		message: `${command} needs the host's terminal UI and cannot be run by a collab guest`,
	};
}

/**
 * Resolve `text` (a guest prompt starting with `/`) against the host's commands and run the
 * matching one. Commands that only have a terminal UI (pickers, dashboards, `/btw`-style side
 * panels, session lifecycle) are rejected rather than left waiting on the host's keyboard.
 * Throws whatever the command's handler throws.
 */
export async function runGuestSlashCommand(
	ctx: InteractiveModeContext,
	text: string,
	images: ImageContent[] | undefined,
	io: GuestCommandIo,
): Promise<GuestCommandOutcome> {
	const session = ctx.session;
	const token = text.split(/\s/, 1)[0]!;

	// Builtins: the text-mode handler RPC and ACP clients run, since a guest has no host terminal.
	const parsed = parseSlashCommand(text);
	const builtin = parsed && lookupBuiltinSlashCommand(parsed.name);
	if (parsed && builtin && (builtin.allowArgs || !parsed.args)) {
		const name = `/${parsed.name}`;
		if (!builtin.handle) return needsHostTerminal(name);
		const runtime: SlashCommandRuntime = {
			session,
			sessionManager: ctx.sessionManager,
			settings: ctx.settings,
			cwd: ctx.sessionManager.getCwd(),
			output: io.output,
			refreshCommands: () => ctx.refreshSlashCommandState(),
			reloadPlugins: () => reloadTuiPluginState(ctx),
			notifySessionPinChanged: (sessionId, pinned) => ctx.applySessionPin(sessionId, pinned),
		};
		io.announce(name);
		const result = await builtin.handle(parsed, runtime);
		return result && "prompt" in result ? { kind: "prompt", text: result.prompt } : { kind: "done" };
	}

	const invocation = parseSkillInvocation(text);
	const skill = invocation && ctx.skillCommands.get(getSkillSlashCommandName({ name: invocation.name }));
	if (invocation && skill) {
		const loaded = await loadSkillPrompt(skill, session);
		const built = renderSkillPromptMessage(
			loaded.skill,
			{ args: invocation.args, prompt: invocation.prompt },
			loaded.body,
			"user",
		);
		io.announce(`/${getSkillSlashCommandName(skill)}`);
		return { kind: "skill", message: createSkillPromptMessage(built, images), queueChipText: invocation.prompt };
	}

	const local = await session.runLocalCommand(text, () => io.announce(token));
	if (local !== undefined) return local ? { kind: "prompt", text: expandFileCommand(ctx, local) } : { kind: "done" };

	// A side file command answers as a /btw note, which only the host's terminal shows.
	const file = parseFileSlashInvocation(text);
	if (file && session.slashCommands.some(command => command.side && command.name === file.name)) {
		return needsHostTerminal(token);
	}
	const expanded = expandFileCommand(ctx, text);
	if (expanded !== text) io.announce(token);
	return { kind: "prompt", text: expanded };
}

/** Expand a file command, then a prompt template, as {@link AgentSession.prompt} does. */
function expandFileCommand(ctx: InteractiveModeContext, text: string): string {
	const file = parseFileSlashInvocation(text);
	const command = file && ctx.session.slashCommands.find(candidate => candidate.name === file.name);
	const expanded = file && command ? renderFileSlashCommand(command, file.args) : text;
	return expandPromptTemplate(expanded, [...ctx.session.promptTemplates]);
}

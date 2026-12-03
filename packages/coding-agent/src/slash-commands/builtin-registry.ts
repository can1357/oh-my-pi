import { clearSubmittedText, restoreDetachedDraft } from "./helpers/draft";
import type { AutocompleteItem } from "../autocomplete/autocomplete";
import { COLLAB_GUEST_ALLOWED_COMMANDS } from "../collab/guest";
import { reportTextView } from "../modes/controllers/command-views";
import type { InteractiveModeContext } from "../modes/types";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { BUILTIN_COLLABORATION_SLASH_COMMANDS } from "./builtin-collaboration";
import { BUILTIN_COMMIT_SLASH_COMMANDS } from "./builtin-commit";
import {
	buildArgumentCompletions,
	buildDirectoryArgumentCompletions,
	buildEffortArgumentCompletions,
	buildEffortInlineHint,
	buildLocalFileArgumentCompletions,
	buildMcpArgumentCompletions,
	buildModelRoleCompletions,
	buildStaticInlineHint,
	buildSubcommandInlineHint,
} from "./builtin-completions";
import { BUILTIN_CONTROL_SLASH_COMMANDS } from "./builtin-control";
import { BUILTIN_LIFECYCLE_SLASH_COMMANDS } from "./builtin-lifecycle";
import { BUILTIN_MARKETPLACE_SLASH_COMMANDS, reloadTuiPluginState } from "./builtin-marketplace";
import { BUILTIN_MODE_SLASH_COMMANDS } from "./builtin-modes";
import { BUILTIN_SESSION_SLASH_COMMANDS } from "./builtin-session";
import { BUILTIN_SKILLS_SLASH_COMMANDS } from "./builtin-skills";
import { parseSlashCommand } from "./helpers/parse";
import type {
	BuiltinSlashCommand,
	ParsedSlashCommand,
	SlashCommandHost,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";

export type { BuiltinSlashCommand, SubcommandDef } from "./types";

/** TUI-specific runtime accepted by `executeBuiltinSlashCommand`. */
export type BuiltinSlashCommandRuntime = TuiSlashCommandRuntime;

export interface TuiBuiltinSlashCommand extends BuiltinSlashCommand {
	getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	getInlineHint?: (argumentText: string) => string | null;
	getAutocompleteDescription?: () => string | undefined;
}

const BUILTIN_SLASH_COMMAND_REGISTRY: ReadonlyArray<SlashCommandSpec> = [
	...BUILTIN_MODE_SLASH_COMMANDS,
	...BUILTIN_COLLABORATION_SLASH_COMMANDS,
	...BUILTIN_SESSION_SLASH_COMMANDS,
	...BUILTIN_COMMIT_SLASH_COMMANDS,
	...BUILTIN_LIFECYCLE_SLASH_COMMANDS,
	...BUILTIN_MARKETPLACE_SLASH_COMMANDS,
	...BUILTIN_SKILLS_SLASH_COMMANDS,
	...BUILTIN_CONTROL_SLASH_COMMANDS,
];

const BUILTIN_SLASH_COMMAND_LOOKUP = new Map<string, SlashCommandSpec>();
for (const command of BUILTIN_SLASH_COMMAND_REGISTRY) {
	BUILTIN_SLASH_COMMAND_LOOKUP.set(command.name, command);
	for (const alias of command.aliases ?? []) {
		BUILTIN_SLASH_COMMAND_LOOKUP.set(alias, command);
	}
}

export const BUILTIN_SLASH_COMMAND_RESERVED_NAMES: ReadonlySet<string> = new Set(BUILTIN_SLASH_COMMAND_LOOKUP.keys());

/** Builtin command metadata used for slash-command autocomplete and help text. */
export const BUILTIN_SLASH_COMMAND_DEFS: ReadonlyArray<BuiltinSlashCommand> = BUILTIN_SLASH_COMMAND_REGISTRY.map(
	command => ({
		name: command.name,
		aliases: command.aliases,
		allowArgs: command.allowArgs === true,
		modelArgument: command.modelArgument,
		// Getter: some descriptions name keys, formatted at read time (theme/preset may change).
		get description() {
			return command.description;
		},
		icon: command.icon,
		subcommands: command.subcommands,
		subcommandOptional: command.subcommandOptional,
		inlineHint: command.inlineHint,
		getTuiAutocompleteDescription: command.getTuiAutocompleteDescription,
	}),
);

function materializeTuiBuiltinSlashCommand(
	cmd: BuiltinSlashCommand,
	runtime?: TuiSlashCommandRuntime,
): TuiBuiltinSlashCommand {
	const materialized: TuiBuiltinSlashCommand = { ...cmd };
	const { subcommands, inlineHint } = cmd;
	// `/mcp` and `/effort` narrow their declarative lists to live session
	// state so the dropdown never offers a value the handler would reject.
	if (subcommands && runtime && cmd.name === "mcp") {
		materialized.getArgumentCompletions = buildMcpArgumentCompletions(subcommands, runtime);
		materialized.getInlineHint = buildSubcommandInlineHint(subcommands);
	} else if (subcommands && runtime && cmd.name === "effort") {
		materialized.getArgumentCompletions = buildEffortArgumentCompletions(runtime);
		materialized.getInlineHint = buildEffortInlineHint(runtime);
	} else if (subcommands) {
		const options = { optional: cmd.subcommandOptional };
		materialized.getArgumentCompletions = buildArgumentCompletions(subcommands, options);
		materialized.getInlineHint = buildSubcommandInlineHint(subcommands, options);
	} else {
		const complete =
			cmd.name === "move"
				? buildDirectoryArgumentCompletions()
				: runtime && cmd.name === "local"
					? buildLocalFileArgumentCompletions(runtime)
					: runtime && cmd.modelArgument
						? buildModelRoleCompletions(runtime)
						: undefined;
		if (complete) materialized.getArgumentCompletions = complete;
		if (inlineHint) materialized.getInlineHint = buildStaticInlineHint(inlineHint);
	}
	if (runtime && cmd.getTuiAutocompleteDescription) {
		materialized.getAutocompleteDescription = () => cmd.getTuiAutocompleteDescription?.(runtime);
	}
	return materialized;
}

/** Builtin slash commands with completion functions derived from their declarative definitions. */
export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<TuiBuiltinSlashCommand> = BUILTIN_SLASH_COMMAND_DEFS.map(cmd =>
	materializeTuiBuiltinSlashCommand(cmd),
);

export function buildTuiBuiltinSlashCommands(runtime: TuiSlashCommandRuntime): ReadonlyArray<TuiBuiltinSlashCommand> {
	return BUILTIN_SLASH_COMMAND_DEFS.map(cmd => materializeTuiBuiltinSlashCommand(cmd, runtime));
}

/**
 * Unified registry exposed for cross-mode tooling. Each spec carries at least
 * one of `handle` / `handleTui`. The TUI dispatcher prefers `handleTui`; the
 * ACP dispatcher requires `handle` and skips TUI-only entries.
 */
export const BUILTIN_SLASH_COMMANDS_INTERNAL: ReadonlyArray<SlashCommandSpec> = BUILTIN_SLASH_COMMAND_REGISTRY;

/**
 * Execute a builtin slash command in the interactive TUI.
 *
 * Returns `false` when no builtin matched. Returns `true` when a command
 * consumed the input entirely. Returns a `string` when the command was handled
 * but remaining text should be sent as a prompt.
 */
export async function executeBuiltinSlashCommand(
	text: string,
	runtime: BuiltinSlashCommandRuntime,
): Promise<string | boolean> {
	const parsed = parseSlashCommand(text);
	if (!parsed) return false;

	const command = BUILTIN_SLASH_COMMAND_LOOKUP.get(parsed.name);
	if (!command) return false;
	if (parsed.args.length > 0 && !command.allowArgs) return false;
	// Collab guests run a read-mostly replica: session-mutating builtins are
	// host-only; the allowlist covers purely local/read-only commands.
	if (runtime.ctx.collabGuest && !COLLAB_GUEST_ALLOWED_COMMANDS[command.name]) {
		runtime.ctx.showStatus(`/${command.name} is host-only during a collab session`);
		// A detached draft already left the editor: give it back, images included.
		if (runtime.draftDetached) {
			restoreDetachedDraft(
				runtime.ctx.composer,
				runtime.input?.richText ?? parsed.text,
				runtime.input?.images,
				runtime.input?.imageLinks,
			);
		} else {
			clearSubmittedText(runtime);
		}
		return true;
	}
	if (command.handleTui) return promptOrConsumed(await command.handleTui(parsed, runtime));
	if (command.handle) {
		// No TUI-specific override: adapt the text-mode `handle`, routing output
		// through `ctx.showStatus` and clearing the editor after the call.
		const ctx = runtime.ctx;
		const result = await command.handle(
			parsed,
			buildTuiSlashCommandRuntime(
				ctx,
				{
					session: ctx.session,
					sessionManager: ctx.sessionManager,
					settings: ctx.settings,
					cwd: ctx.sessionManager.getCwd(),
				},
				command,
			),
		);
		clearSubmittedText(runtime);
		return promptOrConsumed(result);
	}
	return false;
}

/**
 * Execute a builtin slash command from a focused subagent view through its
 * text-mode `handle`, bound to the viewed session. Reports such as `/tools`,
 * `/dump` and `/context` then answer for the focused subagent instead of the
 * main session.
 *
 * Returns `false` when the input is not a text-mode builtin, the command
 * rejects the given arguments, or the view session is not a local session (a
 * worker-thread subagent cannot run commands in this process).
 */
export async function executeViewedBuiltinSlashCommand(
	text: string,
	runtime: BuiltinSlashCommandRuntime,
): Promise<string | boolean> {
	const parsed = parseSlashCommand(text);
	if (!parsed) return false;
	const command = BUILTIN_SLASH_COMMAND_LOOKUP.get(parsed.name);
	if (!command?.handle) return false;
	if (parsed.args.length > 0 && !command.allowArgs) return false;
	const viewed = runtime.ctx.viewSession;
	if (!isLocalAgentSession(viewed)) return false;
	const ctx = runtime.ctx;
	const result = await command.handle(
		parsed,
		buildTuiSlashCommandRuntime(
			ctx,
			{
				session: viewed,
				sessionManager: viewed.sessionManager,
				settings: viewed.settings,
				cwd: viewed.sessionManager.getCwd(),
			},
			command,
			true,
		),
	);
	return promptOrConsumed(result);
}

/**
 * Adapt a builtin's text-mode `handle` to the interactive TUI: the TUI's host hooks
 * ({@link tuiSlashCommandHost}) with the session facts from `facts`. Output goes to a
 * status line (a titled report panel for multi-line text when `multilineReport` is set,
 * or via `runtime.report`). `command` titles the report panel.
 */
function buildTuiSlashCommandRuntime(
	ctx: InteractiveModeContext,
	facts: Pick<SlashCommandRuntime, "session" | "sessionManager" | "settings" | "cwd">,
	command: SlashCommandSpec,
	multilineReport = false,
): SlashCommandRuntime {
	return {
		...facts,
		...tuiSlashCommandHost(ctx),
		output: (text: string) => {
			if (multilineReport && text.includes("\n")) showTuiCommandReport(ctx, command.description, text);
			else ctx.showStatus(text);
		},
	};
}

function showTuiCommandReport(ctx: InteractiveModeContext, title: string, text: string): void {
	ctx.showCommandReport({ title, body: () => reportTextView(text.trim()) });
}

function promptOrConsumed(result: SlashCommandResult | void): string | true {
	return result && "prompt" in result ? result.prompt : true;
}

/**
 * The interactive TUI's {@link SlashCommandHost}: output as a status line, listings as a command
 * report, the TUI's own command refresh and plugin reload. Used by a typed built-in that has no
 * `handleTui` (through {@link buildTuiSlashCommandRuntime}), and by expanded extension input.
 */
export function tuiSlashCommandHost(ctx: TuiSlashCommandRuntime["ctx"]): SlashCommandHost {
	return {
		output: (text: string) => {
			ctx.showStatus(text);
		},
		report: (title: string, text: string) => showTuiCommandReport(ctx, title, text),
		refreshCommands: () => ctx.refreshSlashCommandState(),
		reloadPlugins: () => reloadTuiPluginState(ctx),
		notifySessionPinChanged: (sessionId: string, pinned: boolean) => ctx.applySessionPin(sessionId, pinned),
	};
}

/** Look up a unified spec by name or alias. Used by the ACP dispatcher. */
export function lookupBuiltinSlashCommand(name: string): SlashCommandSpec | undefined {
	return BUILTIN_SLASH_COMMAND_LOOKUP.get(name);
}

export type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime };

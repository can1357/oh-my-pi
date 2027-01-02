import { clearSubmittedText, restoreDetachedDraft } from "./helpers/draft";
import type { AutocompleteItem, SlashCommand } from "../autocomplete/autocomplete";
import { COLLAB_GUEST_ALLOWED_COMMANDS } from "../collab/guest";
import { reportTextView } from "../modes/controllers/command-views";
import type { InteractiveModeContext } from "../modes/types";
import type { AgentSession } from "../session/agent-session";
import { CommandFailedError } from "../session/agent-session-types";
import { BUILTIN_COLLABORATION_SLASH_COMMANDS } from "./builtin-collaboration";
import { BUILTIN_COMMIT_SLASH_COMMANDS } from "./builtin-commit";
import {
	buildArgumentCompletions,
	buildCompactArgumentCompletions,
	buildCompactInlineHint,
	buildDirectoryArgumentCompletions,
	buildDoseArgumentCompletions,
	buildEffortArgumentCompletions,
	buildEffortInlineHint,
	buildLocalFileArgumentCompletions,
	buildMcpArgumentCompletions,
	buildReloadArgumentCompletions,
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
import { isSubagentCommand } from "./subagent-commands";
import type {
	BuiltinSlashCommand,
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";

export type { BuiltinSlashCommand, SubcommandDef } from "./types";

/** TUI-specific runtime accepted by `executeBuiltinSlashCommand`. */
export type BuiltinSlashCommandRuntime = TuiSlashCommandRuntime;

export interface TuiBuiltinSlashCommand
	extends BuiltinSlashCommand, Pick<SlashCommand, "runInline" | "getInlineArgumentCompletions"> {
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
		allowFileArgs: command.allowFileArgs,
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
	// `/mcp`, `/effort`, and `/compact` narrow their declarative lists to live
	// session state so the dropdown never offers a value the session cannot use.
	if (subcommands && runtime && cmd.name === "mcp") {
		materialized.getArgumentCompletions = buildMcpArgumentCompletions(subcommands, runtime);
		materialized.getInlineHint = buildSubcommandInlineHint(subcommands);
	} else if (subcommands && runtime && cmd.name === "effort") {
		materialized.getArgumentCompletions = buildEffortArgumentCompletions(runtime);
		materialized.getInlineHint = buildEffortInlineHint(runtime);
	} else if (subcommands && runtime && cmd.name === "compact") {
		materialized.getArgumentCompletions = buildCompactArgumentCompletions(subcommands, runtime);
		materialized.getInlineHint = buildCompactInlineHint(subcommands, runtime);
	} else if (subcommands && runtime && cmd.name === "reload") {
		materialized.getArgumentCompletions = buildReloadArgumentCompletions(subcommands, runtime);
		materialized.getInlineHint = buildSubcommandInlineHint(subcommands);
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
					: runtime && cmd.name === "dose"
						? buildDoseArgumentCompletions(runtime)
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

/** Both the picker and dispatch draw from these exact, finite choices. */
function inlineArgumentCompleter(command: SlashCommandSpec, runtime: TuiSlashCommandRuntime) {
	if (command.inlineArgumentCompleter) return command.inlineArgumentCompleter(runtime);
	const reviewed = command.subcommands?.filter(sub => sub.inline);
	return reviewed?.length ? buildArgumentCompletions(reviewed) : undefined;
}

export function buildTuiBuiltinSlashCommands(
	runtime: TuiSlashCommandRuntime,
	runInline?: (name: string, argument?: string) => void,
): ReadonlyArray<TuiBuiltinSlashCommand> {
	return BUILTIN_SLASH_COMMAND_DEFS.map(cmd => {
		const item = materializeTuiBuiltinSlashCommand(cmd, runtime);
		const spec = BUILTIN_SLASH_COMMAND_LOOKUP.get(cmd.name)!;
		if (runInline && spec.inline) {
			item.runInline = () => runInline(cmd.name);
			const complete = inlineArgumentCompleter(spec, runtime);
			if (complete) {
				item.getInlineArgumentCompletions = prefix => {
					const { ctx } = runtime;
					if (ctx.collabGuest && !COLLAB_GUEST_ALLOWED_COMMANDS[cmd.name]) return null;
					const choices = complete(prefix);
					if (!choices) return null;
					const focused = ctx.focusedAgentId && !ctx.approvalOwnsComposer;
					const rows: AutocompleteItem[] = [];
					for (const choice of choices) {
						const argument = choice.value.trimEnd();
						if (focused && !isSubagentCommand(cmd.name, argument)) continue;
						rows.push({
							value: argument,
							label: choice.label,
							description: choice.description,
							inlineAction: { accept: "pick", run: () => runInline(cmd.name, argument) },
						});
					}
					return rows.length ? rows : null;
				};
			}
		}
		return item;
	});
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
	target: "main" | "focused" = "main",
): Promise<string | boolean> {
	const parsed = parseSlashCommand(text);
	return parsed ? dispatchBuiltinSlashCommand(parsed, runtime, target) : false;
}

/** Dispatch a picked command without interpreting an editor string as an invocation. */
export function executeInlineBuiltinSlashCommand(
	name: string,
	args: string,
	ctx: InteractiveModeContext,
	target: "main" | "focused",
): Promise<string | boolean> {
	return dispatchBuiltinSlashCommand(
		{ name, args, text: args ? `/${name} ${args}` : `/${name}` },
		{ ctx, inline: true },
		target,
	);
}

async function dispatchBuiltinSlashCommand(
	parsed: ParsedSlashCommand,
	runtime: BuiltinSlashCommandRuntime,
	target: "main" | "focused",
): Promise<string | boolean> {
	const command = BUILTIN_SLASH_COMMAND_LOOKUP.get(parsed.name);
	if (!command) return false;
	if (parsed.args.length > 0 && !command.allowArgs) return false;
	if (runtime.inline) {
		if (!command.inline || command.name !== parsed.name) return false;
		if (parsed.args) {
			const choices = inlineArgumentCompleter(command, runtime)?.(parsed.args);
			if (!choices?.some(choice => choice.value.trimEnd() === parsed.args)) return false;
		}
	}
	const focused = target === "focused";
	if (focused && !isSubagentCommand(command.name, parsed.args)) return false;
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
	// A focused view runs the same handler as main; session-scoped handlers act on the viewed session.
	if (command.handleTui) return settleResult(await command.handleTui(parsed, runtime), runtime, parsed);
	if (command.handle) {
		// No TUI-specific override: adapt the text-mode `handle`, routing output
		// through `ctx.showStatus` and clearing the editor after the call.
		const ctx = runtime.ctx;
		const session = focused ? ctx.commandSession() : ctx.session;
		const result = session && (await command.handle(parsed, buildTuiSlashCommandRuntime(ctx, session)));
		clearSubmittedText(runtime);
		return settleResult(result, runtime, parsed);
	}
	return false;
}

/**
 * Adapt a builtin's text-mode `handle` to the interactive TUI: output goes to a
 * status line (or a titled report panel via `runtime.report`) and the runtime
 * resolves the session facts from `session`.
 */
function buildTuiSlashCommandRuntime(ctx: InteractiveModeContext, session: AgentSession): SlashCommandRuntime {
	const { sessionManager, settings } = session;
	return {
		session,
		sessionManager,
		settings,
		cwd: sessionManager.getCwd(),
		output: (text, ...status) => ctx.showStatus(text, ...status),
		warn: text => ctx.showWarning(text),
		report: (title, text) => ctx.showCommandReport({ title, body: () => reportTextView(text.trim()) }),
		refreshCommands: () => ctx.refreshSlashCommandState(),
		reloadPlugins: restartExtensions => reloadTuiPluginState(ctx, restartExtensions),
		notifySessionPinChanged: (sessionId: string, pinned: boolean) => ctx.applySessionPin(sessionId, pinned),
	};
}

/** The prompt to send, or `true` when consumed; a reported failure throws under `throwOnFailure`. */
function settleResult(
	result: SlashCommandResult | void,
	runtime: BuiltinSlashCommandRuntime,
	parsed: ParsedSlashCommand,
): string | true {
	if (!result) return true;
	if ("prompt" in result) return result.prompt;
	if (result.failed && runtime.throwOnFailure) throw new CommandFailedError(parsed.text);
	return true;
}

/** Look up a unified spec by name or alias. Used by the ACP dispatcher. */
export function lookupBuiltinSlashCommand(name: string): SlashCommandSpec | undefined {
	return BUILTIN_SLASH_COMMAND_LOOKUP.get(name);
}

export type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime };

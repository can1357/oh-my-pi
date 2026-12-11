import { clearSubmittedText, restoreDetachedDraft } from "./helpers/draft";
import type { AutocompleteItem, SlashCommand } from "../autocomplete/autocomplete";
import { COLLAB_GUEST_ALLOWED_COMMANDS } from "../collab/guest";
import { reportTextView } from "../modes/controllers/command-views";
import type { InteractiveModeContext } from "../modes/types";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { BUILTIN_COLLABORATION_SLASH_COMMANDS } from "./builtin-collaboration";
import { BUILTIN_COMMIT_SLASH_COMMANDS } from "./builtin-commit";
import {
	buildArgumentCompletions,
	buildCompactArgumentCompletions,
	buildCompactInlineHint,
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
import { resolveSubagentCommand } from "./subagent-commands";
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
						if (focused && !resolveSubagentCommand(cmd.name, argument)) continue;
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
 * but remaining text should be sent as a prompt. `options.onDispatch` runs
 * once a builtin matched, right before its handler starts.
 */
export async function executeBuiltinSlashCommand(
	text: string,
	runtime: BuiltinSlashCommandRuntime,
	target: "main" | "focused" = "main",
	options?: { onDispatch?: () => void },
): Promise<string | boolean> {
	const parsed = parseSlashCommand(text);
	return parsed ? dispatchBuiltinSlashCommand(parsed, runtime, target, options) : false;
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
	options?: { onDispatch?: () => void },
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
	const focused = target === "focused" ? resolveSubagentCommand(command.name, parsed.args) : undefined;
	if (target === "focused" && !focused) return false;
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
	if (focused && !focused.tui) {
		const { ctx } = runtime;
		const session = ctx.viewSession;
		if (!command.handle || !isLocalAgentSession(session)) return false;
		if (!command.mayReturnPrompt) options?.onDispatch?.();
		const { sessionManager, settings } = session;
		const facts = { session, sessionManager, settings, cwd: sessionManager.getCwd() };
		return promptOrConsumed(await command.handle(parsed, buildTuiSlashCommandRuntime(ctx, facts, command, true)));
	}
	if (command.handleTui) {
		if (!command.mayReturnPrompt) options?.onDispatch?.();
		return promptOrConsumed(await command.handleTui(parsed, runtime));
	}
	if (command.handle) {
		if (!command.mayReturnPrompt) options?.onDispatch?.();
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
 * Adapt a builtin's text-mode `handle` to the interactive TUI: output goes to a
 * status line (a titled report panel for multi-line text when `multilineReport`
 * is set, or via `runtime.report`) and the runtime resolves the session facts
 * from `facts`. `command` titles the report panel.
 */
function buildTuiSlashCommandRuntime(
	ctx: InteractiveModeContext,
	facts: Pick<SlashCommandRuntime, "session" | "sessionManager" | "settings" | "cwd">,
	command: SlashCommandSpec,
	multilineReport = false,
): SlashCommandRuntime {
	const showReport = (title: string, text: string) => {
		ctx.showCommandReport({ title, body: () => reportTextView(text.trim()) });
	};
	return {
		...facts,
		output: (text: string) => {
			if (multilineReport && text.includes("\n")) showReport(command.description, text);
			else ctx.showStatus(text);
		},
		report: (title: string, text: string) => showReport(title, text),
		refreshCommands: () => ctx.refreshSlashCommandState(),
		reloadPlugins: () => reloadTuiPluginState(ctx),
		notifySessionPinChanged: (sessionId: string, pinned: boolean) => ctx.applySessionPin(sessionId, pinned),
	};
}

function promptOrConsumed(result: SlashCommandResult | void): string | true {
	return result && "prompt" in result ? result.prompt : true;
}

/** Look up a unified spec by name or alias. Used by the ACP dispatcher. */
export function lookupBuiltinSlashCommand(name: string): SlashCommandSpec | undefined {
	return BUILTIN_SLASH_COMMAND_LOOKUP.get(name);
}

export type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime };

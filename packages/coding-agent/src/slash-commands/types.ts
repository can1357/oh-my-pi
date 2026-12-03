import type { Settings } from "../config/settings";
import type { SlashCommandIconName } from "../modes/view-model/theme/symbols";
import type { InteractiveModeContext, SubmittedUserInput } from "../modes/types";
import type { ConversationPosition } from "../modes/utils/conversation-position";
import type { MCPManager } from "../mcp/manager";
import type { MCPServerConfig } from "../mcp/types";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";

/** Declarative subcommand definition for commands like /mcp. */
export interface SubcommandDef {
	name: string;
	description: string;
	/** Usage hint shown as dim ghost text, e.g. "<name> [--scope project|user]". */
	usage?: string;
}

/** Declarative builtin slash command metadata used by autocomplete and help UI. */
export interface BuiltinSlashCommand {
	name: string;
	aliases?: string[];
	description: string;
	/** Autocomplete type-indicator icon. Defaults to "action" (generic terminal glyph). */
	icon?: SlashCommandIconName;
	/** Whether the command consumes text after the command name; the dispatcher refuses arguments otherwise. */
	allowArgs?: boolean;
	/** The argument is one model selector (`/model opus:high:fast`), completed by the model mention palette. */
	modelArgument?: boolean;
	/** Subcommands for dropdown completion (e.g. /mcp add, /mcp list). */
	subcommands?: SubcommandDef[];
	/**
	 * The bare command is a complete invocation (`/fork`): subcommand completion waits for a typed
	 * prefix, so Enter on `/name ` submits the bare command instead of accepting the first subcommand.
	 */
	subcommandOptional?: boolean;
	/** Static inline hint when command takes a simple argument (no subcommands). */
	inlineHint?: string;
	/** TUI-only dynamic status text for command-name autocomplete. Static `description` remains canonical for ACP/help. */
	getTuiAutocompleteDescription?: (runtime: TuiSlashCommandRuntime) => string | undefined;
}

/** Parsed slash-command text after stripping the leading "/". */
export interface ParsedSlashCommand {
	name: string;
	args: string;
	text: string;
}

/**
 * Result returned by a slash-command handler: `undefined` (or a plain `return`) and
 * `{ consumed: true }` mean handled; `{ prompt }` passes `prompt` on as the new user input.
 */
export type SlashCommandResult =
	| undefined
	| { consumed: true; agentInvoked?: boolean; failed?: boolean }
	| { prompt: string };

/** Runtime for text/ACP-mode handlers; implementations MUST NOT depend on TUI-only state. */
export interface SlashCommandRuntime {
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	cwd: string;
	/** Cancellation of the host prompt/request, when supported. */
	signal?: AbortSignal;
	/** Emit text to the operator. TUI maps to `ctx.showStatus`, ACP to `sessionUpdate`. */
	output: (text: string) => Promise<void> | void;
	/** Show a titled read-only listing; absent where the host has no report surface (callers then use `output`). */
	report?: (title: string, text: string) => void;
	/** Re-advertise the available command list (no-op outside ACP). */
	refreshCommands: () => Promise<void> | void;
	/** Reload plugin state (caches, skills, slash commands, project registries) and re-emit available commands. */
	reloadPlugins: () => Promise<void>;
	/**
	 * Keep the host's prompt turn open until the session goes idle. ACP only: its prompt turn owns
	 * the event subscription, so work a command merely schedules (`/retry`) would otherwise stream
	 * into a closed turn. RPC and TUI observe it through their own subscription, and blocking RPC's
	 * serialized queue would keep a client from aborting the turn it waits on.
	 */
	keepTurnOpenUntilIdle?: () => Promise<void>;
	/** Start a command operation without holding the host's prompt response (RPC: its prompt API returns immediately). */
	runCommandInBackground?: (task: () => Promise<void>) => void;
	/**
	 * Reconnect one live-manager MCP server after its credentials changed (`/mcp reauth`) and report
	 * its state; `undefined` when the host keeps no live manager for it. `selected` is the refreshed
	 * definition, matched against the manager entry so a name collision never reconnects another server.
	 */
	reconnectMcpServer?: (
		name: string,
		selected: MCPServerConfig,
	) => Promise<"connected" | "connecting" | "disconnected" | undefined>;
	/** The host's live MCP manager (ACP keeps one for client-declared servers that live in no config file). */
	mcpManager?: MCPManager | undefined;
	notifyTitleChanged?: () => Promise<void> | void;
	notifySessionPinChanged?: (sessionId: string, pinned: boolean) => Promise<void> | void;
	/**
	 * Push the host's view of the session config (model, thinking level, mode).
	 * `handledBySessionEvent` marks changes an `AgentSession` event already reports; ACP skips the
	 * push once subscribed to them, hosts without such a subscription (RPC) always push.
	 */
	notifyConfigChanged?: (options?: { handledBySessionEvent?: boolean }) => Promise<void> | void;
}

/**
 * The host side of {@link SlashCommandRuntime}: where a built-in's output goes, how the host's
 * client hears about command-list, plugin, title and config changes, and the host's live MCP
 * manager. A host passes the same hooks to its own typed-input dispatch and to expanded extension
 * input (`pi.sendUserMessage(…, { expand: true })`), so a built-in reaches the same client from
 * either. Hooks scoped to one host request (`signal`, `keepTurnOpenUntilIdle`,
 * `runCommandInBackground`) stay with that request.
 */
export type SlashCommandHost = Pick<
	SlashCommandRuntime,
	| "output"
	| "report"
	| "refreshCommands"
	| "reloadPlugins"
	| "notifyTitleChanged"
	| "notifySessionPinChanged"
	| "notifyConfigChanged"
	| "mcpManager"
	| "reconnectMcpServer"
>;

/** What running expanded input as a built-in slash command did (see `runHeadlessBuiltinSlashCommand`). */
export type BuiltinSlashCommandOutcome =
	/** A built-in only the interactive terminal runs; nothing ran. */
	| { kind: "terminal-only" }
	/** The built-in's text-mode `handle` ran; `output` joins the lines it printed. */
	| { kind: "ran"; result: SlashCommandResult | void; output?: string };

/** Runs text as a host's built-in slash command; undefined when the text names no built-in. */
export type BuiltinSlashCommandRunner = (text: string) => Promise<BuiltinSlashCommandOutcome | undefined>;

/**
 * Runtime for TUI-only handlers (`handleTui`). The TUI dispatcher synthesizes a
 * `SlashCommandRuntime` from `ctx` when a spec has only `handle`.
 */
export interface TuiSlashCommandRuntime {
	ctx: InteractiveModeContext;
	/** Post-extension-hook attachments belonging to the submitted slash draft. */
	input?: Pick<SubmittedUserInput, "richText" | "images" | "imageLinks">;
	/** The editor snapshot was cleared before asynchronous input hooks ran. */
	draftDetached?: boolean;
	/** Submitted with the follow-up key from this conversation position: queue behind the active run. */
	followUp?: ConversationPosition;
}

// Handlers are unions of a result-returning and a void-returning function type so a bare
// `return` typechecks under TS 5.x, which does not coerce `() => void` to `() => T | undefined`.
type SlashCommandHandler<Runtime> =
	| ((command: ParsedSlashCommand, runtime: Runtime) => SlashCommandResult | Promise<SlashCommandResult>)
	| ((command: ParsedSlashCommand, runtime: Runtime) => void | Promise<void>);

/** Unified slash-command spec consumed by both TUI and ACP dispatchers. */
export interface SlashCommandSpec extends BuiltinSlashCommand {
	/** ACP-specific override for `description` in `available_commands_update`. */
	acpDescription?: string;
	/** ACP-specific override for the advertised input hint. */
	acpInputHint?: string;
	/** Text/ACP-mode handler; the TUI adapts it when no `handleTui` is provided. */
	handle?: SlashCommandHandler<SlashCommandRuntime>;
	/** TUI-only handler that supersedes `handle` (selectors, wizards, dashboards). */
	handleTui?: SlashCommandHandler<TuiSlashCommandRuntime>;
}

/** Result returned by `executeAcpBuiltinSlashCommand`. */
export type AcpBuiltinSlashCommandResult =
	| false
	| { consumed: true; agentInvoked?: boolean; failed?: boolean }
	| { prompt: string };

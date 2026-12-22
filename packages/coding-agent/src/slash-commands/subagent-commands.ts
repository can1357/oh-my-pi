import { parseSubcommand } from "./helpers/parse";

/** Custom-message type carrying a subagent-run slash command's output into its transcript. */
export const SUBAGENT_COMMAND_OUTPUT_TYPE = "slash-command-output";

const anyArgs = () => true;

/** `""` or one of `on`/`off`; anything else is left to the handler's usage text. */
const onOff = (args: string) => {
	const arg = args.trim().toLowerCase();
	return arg === "" || arg === "on" || arg === "off";
};

/**
 * Slash commands a subagent session runs against its own session, keyed by
 * canonical name to an argument check.
 *
 * A focused subagent view runs the same TUI handler the main session does; the
 * handler acts on the viewed session (`InteractiveModeContext.viewSession` /
 * `commandSession()`), so a command looks and behaves the same in either view.
 * Headless subagent prompts run the text-mode `handle` and skip commands that
 * have none.
 *
 * Host-only commands (lifecycle, plugins, account, collab), workspace
 * relocation (`/move`, `/wt`, `/add-dir`), main modes (`/plan`, `/vibe`,
 * `/compact`), and mutating forms (such as `/usage reset`, which spends a saved
 * rate-limit reset, or `/jobs kill`, which cancels a running job) stay with the
 * main session.
 */
const SUBAGENT_COMMANDS: Readonly<Record<string, (args: string) => boolean>> = {
	btw: anyArgs,
	copy: anyArgs,
	effort: anyArgs,
	export: anyArgs,
	jobs: args => {
		const { verb, rest } = parseSubcommand(args);
		return !verb || (verb === "full" && !rest);
	},
	model: anyArgs,
	retry: anyArgs,
	switch: anyArgs,
	usage: args => {
		const { verb, rest } = parseSubcommand(args);
		return !verb || (verb === "show" && !rest);
	},
	advisor: args => {
		const { verb, rest } = parseSubcommand(args);
		return !verb || verb === "status" || verb === "dump" || ((verb === "on" || verb === "off") && !rest);
	},
	changelog: anyArgs,
	computer: onOff,
	context: anyArgs,
	debug: anyArgs,
	dirs: anyArgs,
	dump: args => {
		const { verb, rest } = parseSubcommand(args);
		return !verb || ((verb === "all" || verb === "anon") && !rest);
	},
	"extended-context": anyArgs,
	fast: onOff,
	memory: args => {
		const { verb } = parseSubcommand(args);
		return !verb || verb === "view" || verb === "stats" || verb === "diagnose" || verb === "queue";
	},
	reload: args =>
		args
			.trim()
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean)
			.every(word => word === "tree" || word === "keep"),
	rename: anyArgs,
	sampling: anyArgs,
	session: args => {
		const { verb, rest } = parseSubcommand(args);
		return !verb || (verb === "info" && !rest);
	},
	share: anyArgs,
	skillful: anyArgs,
	slow: anyArgs,
	stats: anyArgs,
	todo: args => !parseSubcommand(args).verb,
	tools: anyArgs,
	trace: anyArgs,
	ultrafast: onOff,
};

/** Whether canonical command `name` with `args` may run against a subagent session (not a main-only command or form). */
export function isSubagentCommand(name: string, args: string): boolean {
	return SUBAGENT_COMMANDS[name]?.(args) ?? false;
}

/**
 * Subagent commands whose handler starts a run of the session's agent rather than local work only: `/retry` continues
 * the failed turn as an explicit request of its own.
 */
export const SUBAGENT_RUN_COMMANDS: Readonly<Record<string, true>> = { retry: true };

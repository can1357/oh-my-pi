import { slashCommandName } from "@oh-my-pi/pi-utils/slash-command";
import type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime } from "../types";

export interface ParsedSubcommand {
	verb: string;
	rest: string;
}

export type ConfigScope = "user" | "project";

export interface NamedScopeArgs {
	name?: string;
	scope: ConfigScope;
	error?: string;
}

/**
 * Parse a slash-invocation string into `name`/`args`.
 *
 * The separator is the earliest whitespace or `:` character so that both
 * `/foo bar` and `/foo:bar` map to `{ name: "foo", args: "bar" }`.
 */
export function parseSlashCommand(text: string): ParsedSlashCommand | null {
	const name = slashCommandName(text);
	return name === undefined ? null : { name, args: text.slice(name.length + 2).trim(), text };
}

/**
 * Mark a command as fully consumed in the ACP shape.
 *
 * Pass `agentInvoked` when the command scheduled a real agent turn whose events
 * will stream after it returns (e.g. `/retry`). RPC hosts use that marker to
 * tell local-only commands apart from work that starts a turn, so reporting
 * `agentInvoked: false` there would have them finalize the request while the
 * agent is still running.
 *
 * Pass `failed` when the command consumed the input but did not accomplish
 * what was asked (usage error, unknown server, refused operation): interactive
 * hosts ignore it, print mode turns it into a nonzero exit code so `omp -p`
 * automation does not treat a failed builtin as success.
 */
export function commandConsumed(options?: { agentInvoked?: boolean; failed?: boolean }): {
	consumed: true;
	agentInvoked?: boolean;
	failed?: boolean;
} {
	return {
		consumed: true,
		...(options?.agentInvoked ? { agentInvoked: true } : {}),
		...(options?.failed ? { failed: true } : {}),
	};
}

/**
 * Emit a usage/error message and consume the command as failed: the command
 * consumed the input but did not accomplish what was asked. Interactive hosts
 * ignore the marker; print mode turns it into a nonzero exit code so `omp -p`
 * automation does not treat a failed builtin as success.
 */
export async function usage(text: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (runtime.warn) runtime.warn(text);
	else await runtime.output(text);
	return commandConsumed({ failed: true });
}

/** Split `<verb> <rest>` on the first whitespace; lowercases `verb`. */
export function parseSubcommand(input: string): ParsedSubcommand {
	const trimmed = input.trim();
	if (!trimmed) return { verb: "", rest: "" };
	const spaceIdx = trimmed.search(/\s/);
	if (spaceIdx === -1) return { verb: trimmed.toLowerCase(), rest: "" };
	return { verb: trimmed.slice(0, spaceIdx).toLowerCase(), rest: trimmed.slice(spaceIdx + 1).trim() };
}

/** Map `pane` / `window` / `tab` (alias for window) to a launch placement; any other input is `undefined`. */
export function parseTerminalPlacement(args: string): "pane" | "window" | undefined {
	const value = args.trim().toLowerCase();
	return value === "pane" ? "pane" : value === "window" || value === "tab" ? "window" : undefined;
}

/**
 * Parse the `<name?> [--scope project|user]` tokens of remove/rm-style
 * subcommands; callers tokenize the way their command line does. `name` is
 * optional so callers can surface "name required" diagnostics with their own messaging.
 */
export function parseNamedScopeArgs(tokens: string[]): NamedScopeArgs {
	let name: string | undefined;
	let scope: ConfigScope = "project";
	let i = 0;
	if (tokens.length > 0 && !tokens[0]!.startsWith("-")) {
		name = tokens[0];
		i = 1;
	}
	while (i < tokens.length) {
		const token = tokens[i]!;
		if (token !== "--scope") return { scope, error: `Unknown option: ${token}` };
		const value = tokens[i + 1];
		if (!value || (value !== "project" && value !== "user")) {
			return { scope, error: "Invalid --scope value. Use project or user." };
		}
		scope = value;
		i += 2;
	}
	return { name, scope };
}

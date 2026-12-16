import type { Settings } from "../../config/settings";
import type { InteractiveModeContext } from "../../modes/types";
import type { ShowStatusOptions } from "../../modes/view-model/chrome/status-notice";
import type { AgentSession } from "../../session/agent-session";
import type { ParsedSlashCommand, SlashCommandSpec, SubcommandDef, TuiSlashCommandRuntime } from "../types";
import { clearSubmittedText } from "./draft";
import { usage } from "./parse";

type TuiHandler = NonNullable<SlashCommandSpec["handleTui"]>;
type TuiAction = (ctx: InteractiveModeContext, command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime) => unknown;

/** TUI handler: run `action`, then clear the submitted text. */
export function thenClear(action: TuiAction): TuiHandler {
	return async (command, runtime) => {
		await action(runtime.ctx, command, runtime);
		clearSubmittedText(runtime);
	};
}

/** TUI handler: clear the submitted text, then run `action`. */
export function clearThen(action: TuiAction): TuiHandler {
	return async (command, runtime) => {
		clearSubmittedText(runtime);
		await action(runtime.ctx, command, runtime);
	};
}

type Reply = string | { result: string } | { error: string } | undefined;

/** A confirmation, a result that stays visible regardless of confirmation settings, an error, or `undefined` for invalid arguments. */
export type CommandReply = (
	args: string,
	session: AgentSession,
	settings: Settings,
	tui: boolean,
) => Reply | Promise<Reply>;

/**
 * `handle`/`handleTui` for a command whose reply is computed the same way in both modes: ACP
 * outputs it (rejected arguments fail with `usageText`); the TUI refreshes the status line and shows it.
 */
export function replyHandlers(
	usageText: string,
	reply: CommandReply,
	...status: [options?: ShowStatusOptions]
): Pick<SlashCommandSpec, "handle" | "handleTui"> {
	return {
		handle: async (command, runtime) => {
			const message = await reply(command.args, runtime.session, runtime.settings, false);
			if (typeof message === "string") await runtime.output(message, ...status);
			else if (message && "result" in message) await runtime.output(message.result);
			else return usage(message?.error ?? usageText, runtime);
		},
		handleTui: thenClear(async (ctx, command) => {
			const session = ctx.commandSession();
			if (!session) return;
			const message = await reply(command.args, session, session.settings, true);
			ctx.statusLine.refresh();
			if (typeof message === "string") ctx.showStatus(message, ...status);
			else if (message && "result" in message) ctx.showStatus(message.result);
			else ctx.showWarning(message?.error ?? usageText);
		}),
	};
}

/** `""` flips `enabled`, `on`/`off` set it; anything else is `undefined`. */
export function toggleTarget(arg: string, enabled: boolean): boolean | undefined {
	switch (arg) {
		case "":
			return !enabled;
		case "on":
			return true;
		case "off":
			return false;
	}
}

type InlineChoice = Omit<SubcommandDef, "name"> & { inline: true };

/** Opt in only this argument, not its optional trailing operands. */
export function inlineChoice(description: string, usage?: string): InlineChoice {
	return { description, usage, inline: true };
}

/** Subcommand definitions from `name → description` or `name → [description, usage]`, in key order. */
export function subcommands(
	defs: Readonly<Record<string, string | readonly [string, string] | InlineChoice>>,
): SubcommandDef[] {
	const result: SubcommandDef[] = [];
	for (const name in defs) {
		const def = defs[name]!;
		if (typeof def === "string") result.push({ name, description: def });
		else if ("inline" in def) result.push({ name, ...def });
		else result.push({ name, description: def[0], usage: def[1] });
	}
	return result;
}

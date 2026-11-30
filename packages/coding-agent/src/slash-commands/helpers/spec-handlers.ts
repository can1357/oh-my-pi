import type { Settings } from "../../config/settings";
import type { InteractiveModeContext } from "../../modes/types";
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

/** Reply to a command's arguments, or `undefined` for arguments it rejects. */
export type CommandReply = (
	args: string,
	session: AgentSession,
	settings: Settings,
	tui: boolean,
) => string | undefined | Promise<string | undefined>;

/**
 * `handle`/`handleTui` for a command whose reply is computed the same way in both modes: ACP
 * outputs it (rejected arguments fail with `usageText`); the TUI refreshes the status line and shows it.
 */
export function replyHandlers(usageText: string, reply: CommandReply): Pick<SlashCommandSpec, "handle" | "handleTui"> {
	return {
		handle: async (command, runtime) => {
			const message = await reply(command.args, runtime.session, runtime.settings, false);
			if (message === undefined) return usage(usageText, runtime);
			await runtime.output(message);
		},
		handleTui: thenClear(async (ctx, command) => {
			const message = await reply(command.args, ctx.session, ctx.settings, true);
			ctx.statusLine.refresh();
			ctx.showStatus(message ?? usageText);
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

/** Subcommand definitions from `name → description` or `name → [description, usage]`, in key order. */
export function subcommands(defs: Readonly<Record<string, string | readonly [string, string]>>): SubcommandDef[] {
	const result: SubcommandDef[] = [];
	for (const name in defs) {
		const def = defs[name]!;
		result.push(typeof def === "string" ? { name, description: def } : { name, description: def[0], usage: def[1] });
	}
	return result;
}

import { vi } from "bun:test";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { SlashCommandRuntime, TuiSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

/**
 * A TUI builtin slash-command harness: `members` on a fake interactive ctx whose composer
 * (`setText`/`clearDraft`/`addToHistory`) and status surfaces are mocks.
 */
export function tuiSlash<T extends object>(members: T) {
	const composer = { setText: vi.fn(), clearDraft: vi.fn(), addToHistory: vi.fn() };
	const surfaces = { showStatus: vi.fn(), showError: vi.fn(), showWarning: vi.fn() };
	const ctx = { composer, session: {}, ...surfaces, ...members } as unknown as InteractiveModeContext;
	return {
		...surfaces,
		...members,
		composer,
		ctx,
		run: (input: string, extra: Omit<TuiSlashCommandRuntime, "ctx"> = {}) =>
			executeBuiltinSlashCommand(input, { ctx, ...extra }),
	};
}

/** An ACP/RPC slash-command harness over a fake `session`; `output` records every line the command prints. */
export function acpSlash<T extends object>(session: T, extra: Partial<SlashCommandRuntime> = {}) {
	const output = vi.fn((_text: string) => {});
	const runtime = { session, output, ...extra } as unknown as SlashCommandRuntime;
	return {
		output,
		runtime,
		run: (input: string) => executeAcpBuiltinSlashCommand(input, runtime),
		printed: () => output.mock.calls.map(call => call[0]).join("\n"),
	};
}

import { BUILTIN_SLASH_COMMANDS_INTERNAL, lookupBuiltinSlashCommand } from "./builtin-registry";
import { parseSlashCommand } from "./helpers/parse";
import type { AcpBuiltinSlashCommandResult, SlashCommandHostFeature, SlashCommandRuntime } from "./types";

export type { AcpBuiltinSlashCommandResult } from "./types";

/**
 * All names (primary + aliases) that builtins take in a host with `hostFeatures`.
 * Used to filter out extension commands that would shadow a builtin or its alias at
 * dispatch time (e.g. `models` is an alias for `/model`, so an extension
 * registering `models` would appear in the palette but execute the builtin).
 * A builtin whose feature the host lacks takes no name: dispatch leaves it to
 * whatever other command has it.
 */
export function acpReservedNames(hostFeatures: Readonly<Record<SlashCommandHostFeature, boolean>>): Set<string> {
	const names = new Set<string>();
	for (const { name, aliases, handle, hostFeature } of BUILTIN_SLASH_COMMANDS_INTERNAL) {
		if (!handle || (hostFeature && !hostFeatures[hostFeature])) continue;
		names.add(name);
		for (const alias of aliases ?? []) names.add(alias);
	}
	return names;
}

/**
 * Whether an extension command named `name` would be captured by ACP builtin
 * dispatch before reaching the extension handler. Beyond exact name/alias
 * collisions, `parseSlashCommand` treats `:` as a name/args separator, so a
 * colon-namespaced name whose prefix is a handled builtin (e.g. `model:foo`)
 * executes the `/model` builtin with `foo` as args. Such names must not be
 * advertised to ACP clients.
 */
export function isAcpBuiltinShadowedName(name: string, reserved: ReadonlySet<string>): boolean {
	if (reserved.has(name)) return true;
	const colon = name.indexOf(":");
	return colon !== -1 && reserved.has(name.slice(0, colon));
}

/**
 * Dispatch a slash command in ACP/text mode. Returns:
 * - `false` when no builtin matched (or matched a TUI-only entry, or one whose
 *   feature the host lacks while another command has the name); the caller should
 *   forward the input as a prompt.
 * - `{ consumed: true }` when the command handled the input entirely.
 * - `{ prompt }` when the command was handled but a residual prompt should be
 *   sent to the model.
 */
export async function executeAcpBuiltinSlashCommand(
	text: string,
	runtime: SlashCommandRuntime,
): Promise<AcpBuiltinSlashCommandResult> {
	const parsed = parseSlashCommand(text);
	if (!parsed) return false;
	const command = lookupBuiltinSlashCommand(parsed.name);
	if (!command?.handle) return false;
	// The builtin could only refuse, so the user's own command of that name runs instead.
	if (command.hostFeature && !runtime[command.hostFeature] && runtime.session.hasSlashCommand(text)) return false;
	const result = await command.handle(parsed, runtime);
	if (result === undefined) return { consumed: true };
	return result;
}

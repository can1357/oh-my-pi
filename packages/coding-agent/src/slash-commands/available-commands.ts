import type { AvailableCommand } from "@oh-my-pi/pi-utils/acp";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { SkillsSettings } from "../extensibility/settings";
import type { LoadedCustomCommand } from "../extensibility/custom-commands";
import type { ExtensionRunner } from "../extensibility/extensions";
import { getSkillSlashCommandName, type Skill } from "../extensibility/skills";
import { type FileSlashCommand, loadSlashCommands } from "../extensibility/slash-commands";
import { ACP_BUILTIN_RESERVED_NAMES, isAcpBuiltinShadowedName } from "./acp-builtins";
import { compactInputHint } from "./builtin-lifecycle";
import { BUILTIN_SLASH_COMMANDS_INTERNAL } from "./builtin-registry";
import type { SlashCommandHostFeature } from "./types";

export type AvailableSlashCommandSource = "builtin" | "skill" | "extension" | "custom" | "mcp_prompt" | "file";

/**
 * Budget for the serialized `available_commands_update` frame. RPC hosts read
 * stdout through fixed startup caps (often ~256 KB) and reject the session when
 * one line exceeds them (#23961), so the advertisement degrades before it grows
 * past this. Skill commands are the unbounded family and their bodies are
 * lazy-read from disk anyway, so they absorb the trimming.
 */
export const AVAILABLE_COMMANDS_FRAME_BUDGET_BYTES = 128 * 1024;

const SKILL_DESCRIPTION_KEEP = 100;

const commandsFrameBytes = (commands: readonly InternalAvailableSlashCommand[]): number =>
	Buffer.byteLength(JSON.stringify(commands), "utf8");

/** Cut on a code point boundary: UTF-16 `slice` can split an astral character into a lone surrogate. */
const truncateDescription = (description: string, keepCodePoints: number): string =>
	`${Array.from(description).slice(0, keepCodePoints).join("")}…`;

const capSkillDescriptions = (commands: InternalAvailableSlashCommand[], keepCodePoints: number) =>
	commands.map(command =>
		command.source === "skill" && command.description && Array.from(command.description).length > keepCodePoints
			? { ...command, description: truncateDescription(command.description, keepCodePoints) }
			: command,
	);

/**
 * Degrade skill-command entries until the commands array fits `budgetBytes`.
 * Non-skill commands are bounded by configuration, so only skill entries are
 * trimmed: descriptions first, with a per-description cap derived from the
 * remaining budget so a small overshort does not strip every description;
 * then the whole description, then the input hint. Command names survive
 * every level, so typed `/skill:<name>` dispatch keeps working and clients
 * only see shorter catalog entries. Sizes are UTF-8 bytes; best-effort when
 * names alone exceed the budget.
 */
export function fitAvailableCommandsFrame(
	commands: InternalAvailableSlashCommand[],
	budgetBytes: number = AVAILABLE_COMMANDS_FRAME_BUDGET_BYTES,
): InternalAvailableSlashCommand[] {
	if (commandsFrameBytes(commands) <= budgetBytes) return commands;

	let fitted = commands;
	let keep = SKILL_DESCRIPTION_KEEP;
	while (keep > 0) {
		fitted = capSkillDescriptions(commands, keep);
		const bytes = commandsFrameBytes(fitted);
		if (bytes <= budgetBytes) return fitted;
		// Derive the next cap from the overshoot; shrink by at least one code point to converge.
		keep = Math.min(keep - 1, Math.floor((keep * budgetBytes) / bytes));
	}

	fitted = fitted.map(command => (command.source === "skill" ? { ...command, description: undefined } : command));
	if (commandsFrameBytes(fitted) <= budgetBytes) return fitted;

	return fitted.map(command => (command.source === "skill" ? { ...command, input: undefined } : command));
}

export interface InternalAvailableSlashCommand {
	name: string;
	aliases?: string[];
	description?: string;
	input?: { hint: string };
	subcommands?: Array<{ name: string; description?: string; usage?: string }>;
	source: AvailableSlashCommandSource;
}

export interface AvailableCommandsSession {
	readonly extensionRunner?: ExtensionRunner;
	readonly customCommands: ReadonlyArray<LoadedCustomCommand>;
	readonly mcpPromptCommands?: ReadonlyArray<LoadedCustomCommand>;
	readonly skills: ReadonlyArray<Skill>;
	readonly skillsSettings?: SkillsSettings;
	readonly effectiveExtensionRoots?: EffectiveExtensionRoots;
	setSlashCommands(slashCommands: FileSlashCommand[]): void;
	sessionManager: { getCwd(): string };
	/** Whether Spotlight may serve the session; `/compact` advertises its `spotlight` mode only then. */
	isSpotlightCompactionAvailable(): boolean;
}

/**
 * @param hostFeatures what the calling host can run; a builtin needing another feature is not listed
 */
export async function buildAvailableSlashCommands(
	session: AvailableCommandsSession,
	hostFeatures: Readonly<Record<SlashCommandHostFeature, boolean>>,
	loadFileCommands: (cwd: string) => Promise<FileSlashCommand[]> = cwd =>
		loadSlashCommands({ cwd, extensionRoots: session.effectiveExtensionRoots }),
): Promise<InternalAvailableSlashCommand[]> {
	const commands: InternalAvailableSlashCommand[] = [];
	const seenNames = new Set<string>();
	const appendCommand = (command: InternalAvailableSlashCommand): void => {
		if (seenNames.has(command.name)) return;
		seenNames.add(command.name);
		commands.push(command);
	};

	for (const command of BUILTIN_SLASH_COMMANDS_INTERNAL) {
		if (!command.handle) continue;
		if (command.hostFeature && !hostFeatures[command.hostFeature]) {
			// Still dispatched as a builtin, so no other command may be listed under its names.
			for (const name of [command.name, ...(command.aliases ?? [])]) seenNames.add(name);
			continue;
		}
		let { subcommands } = command;
		let hint = command.acpInputHint ?? command.inlineHint;
		// As in its TUI completions, `/compact` names `spotlight` only where Spotlight may serve the session.
		if (command.name === "compact" && subcommands && !session.isSpotlightCompactionAvailable()) {
			subcommands = subcommands.filter(mode => mode.name !== "spotlight");
			hint = compactInputHint(subcommands);
		}
		appendCommand({
			name: command.name,
			aliases: command.aliases,
			description: command.acpDescription ?? command.description,
			input: hint ? { hint } : undefined,
			subcommands: subcommands?.map(({ name, description, usage }) => ({ name, description, usage })),
			source: "builtin",
		});
		// ACP dispatch resolves builtin aliases before `session.prompt()` sees the
		// input, so a custom/file command sharing an alias would be advertised but
		// never run. Reserve aliases here too; TUI-only builtins are skipped above,
		// so their aliases stay available.
		for (const alias of command.aliases ?? []) seenNames.add(alias);
	}

	if (session.skillsSettings?.enableSkillCommands) {
		for (const skill of session.skills) {
			appendCommand({
				name: getSkillSlashCommandName(skill),
				description: skill.description || `Run ${skill.name} skill`,
				input: { hint: "arguments" },
				source: "skill",
			});
		}
	}

	const runner = session.extensionRunner;
	if (runner) {
		for (const command of runner.getRegisteredCommands(ACP_BUILTIN_RESERVED_NAMES)) {
			if (isAcpBuiltinShadowedName(command.name)) continue;
			appendCommand({
				name: command.name,
				description: command.description ?? "(extension command)",
				input: { hint: "arguments" },
				source: "extension",
			});
		}
	}

	for (const command of session.customCommands) {
		const source: AvailableSlashCommandSource = command.path?.startsWith("mcp:") ? "mcp_prompt" : "custom";
		appendCommand({
			name: command.command.name,
			description: command.command.description,
			input: { hint: "arguments" },
			source,
		});
	}

	const fileCommands = await loadFileCommands(session.sessionManager.getCwd());
	session.setSlashCommands(fileCommands);
	for (const command of fileCommands) {
		appendCommand({
			name: command.name,
			description: command.description,
			input: command.argumentHint ? { hint: command.argumentHint } : undefined,
			source: "file",
		});
	}

	return commands;
}

export function toAcpAvailableCommands(commands: readonly InternalAvailableSlashCommand[]): AvailableCommand[] {
	return commands.map(command => ({
		name: command.name,
		description: command.description ?? "",
		input: command.input,
	}));
}

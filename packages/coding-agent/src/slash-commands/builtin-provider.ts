import { clearSubmittedText } from "./helpers/draft";
import { subcommands } from "./helpers/spec-handlers";
import type { SlashCommandSpec } from "./types";

/**
 * `/custom-model` — manage the custom providers saved in `models.yml` (add / edit / limits /
 * remove / list). Interactive-only: every flow is a chain of TUI prompts, so the command is not
 * advertised to text-only hosts.
 */
export const BUILTIN_PROVIDER_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "custom-model",
		icon: "model",
		description: "Add, edit, or remove a custom model provider in models.yml",
		inlineHint: "[add|edit|limits|remove|list]",
		subcommands: subcommands({
			add: "Add a custom provider (base URL, API key, detected models)",
			edit: ["Edit a saved custom provider", "[id]"],
			limits: ["Edit a provider's context window / max output tokens", "[id]"],
			remove: ["Remove a saved custom provider", "[id]"],
			list: "List custom providers saved in models.yml",
		}),
		allowArgs: true,
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleCustomModelCommand(command.args);
		},
	},
];

/**
 * Print the system prompt a fresh session in the current directory sends, or its tool prompts.
 */

import { postmortem } from "@oh-my-pi/pi-utils";
import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { renderSystemHelp as commandHelp } from "../cli/command-help";
import { runRenderSystemCommand } from "../cli/render-system-cli";

export default class RenderSystem extends Command {
	static description = commandHelp.description;
	static flags = {
		print: Flags.boolean({
			char: "p",
			description: "Render what print mode (`omp -p`) sends: no TUI rendering notes, no personality",
		}),
		model: Flags.string({
			description: "Model the session starts on, as `--model` takes it (default: the launch default)",
		}),
		"system-prompt-template": Flags.string({ description: "Template file to render in place of the bundled prompt" }),
		"no-project": Flags.boolean({
			description:
				"Leave out project context: context files (AGENTS.md, CLAUDE.md, …) and the nested-directory list",
		}),
		"no-skills": Flags.boolean({ description: "Leave out the skills listing" }),
		"no-rules": Flags.boolean({ description: "Leave out rules" }),
		"tool-prompts": Flags.boolean({
			description: "Print every active tool's prompt (description, parameter schema, examples) instead",
		}),
		tool: Flags.string({
			description: "Print only this tool's prompt instead (repeatable)",
			multiple: true,
		}),
	};

	static examples = [
		"omp render-system",
		"omp render-system | omp spot",
		"omp render-system --no-project --no-skills | omp spot --name system-prompt.md",
		"omp render-system --system-prompt-template ./variant.md | omp spot --name system-prompt.md",
		"omp render-system --tool-prompts",
		"omp render-system --tool bash | omp spot --name bash.md",
		"omp render-system -p --model sonnet",
	];

	async run(): Promise<void> {
		const { flags } = await this.parse(RenderSystem);
		const tools = flags.tool ?? [];
		await runRenderSystemCommand({
			print: flags.print ?? false,
			model: flags.model,
			systemPromptTemplate: flags["system-prompt-template"],
			noProject: flags["no-project"] ?? false,
			noSkills: flags["no-skills"] ?? false,
			noRules: flags["no-rules"] ?? false,
			toolPrompts: tools.length > 0 || flags["tool-prompts"] ? tools : undefined,
		});
		// MCP servers and model discovery can leave handles that outlive the disposed session.
		await postmortem.quit(Number(process.exitCode ?? 0));
	}
}

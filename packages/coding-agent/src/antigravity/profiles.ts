import { discoverAgents } from "../task/discovery";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
const fullTools =
	"view_file, write_to_file, replace_file_content, run_command, invoke_subagent, generate_image, search_web, read_url_content, schedule, finish";
const readTools = "view_file, grep_search, find_by_name, list_dir, read_url_content, search_web";
const toolNames = new Map(
	Object.entries({
		bash: "run_command",
		eval: "run_command",
		read: "view_file",
		glob: "find_by_name",
		find: "find_by_name",
		grep: "grep_search",
		write: "write_to_file",
		edit: "replace_file_content",
		web: "search_web",
		web_search: "search_web",
		task: "invoke_subagent",
		todo: "update_steps",
		browser: "browser_subagent",
		generate_image: "generate_image",
		schedule: "schedule",
		finish: "finish",
	}),
);

function profile(name: string, description: string, tools: string, body = "", model?: string) {
	return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\nmainAgent: false\nsubagent: true\ntools: [${tools}]${model ? `\nmodel: ${JSON.stringify(model)}` : ""}\ninheritCustomizations: false\nexcludeDefaultComponents: true\n---\n${body}`;
}

// OMP owns provider selection. An agy child cannot dispatch another provider's model.
function nativeModel(selectors: string[], models?: ExtensionContext["models"]) {
	for (const selector of selectors) {
		const selected = models?.resolve(selector);
		if (selected) return selected.provider === "antigravity" && selected.kind !== "image" ? selected.id : undefined;
		if (!models && /^antigravity\/[\w.-]+(?::\w+)?$/.test(selector)) return selector.split("/")[1]!.split(":")[0];
	}
	return undefined;
}

export async function subagentProfiles(cwd: string, models?: ExtensionContext["models"]) {
	const definitions = new Map<string, string>();
	for (const name of ["researcher", "Explore"]) definitions.set(name, profile(name, "Read-only research", readTools));
	for (const name of [
		"worker",
		"general",
		"general-purpose",
		"general_purpose",
		"default",
		"subagent",
		"coding_agent",
		"agent",
		"coding",
		"self",
		"browser_subagent",
		"browser",
	]) {
		definitions.set(name, profile(name, `Native ${name} agent`, fullTools));
	}
	definitions.set("image-generator", profile("image-generator", "Image generation", "generate_image"));
	// Use OMP's parser, embedded prompts and project > user > bundled precedence. No plugin discovery here.

	const { agents } = await discoverAgents(cwd, undefined, undefined, 0);
	for (const agent of agents) {
		if (!/^[\w-]+$/.test(agent.name) || /^(?:main|sub|print-chat|agy-image)$/i.test(agent.name)) continue;
		const tools =
			agent.tools === undefined
				? fullTools
				: [...new Set(agent.tools.map(tool => toolNames.get(tool)).filter(Boolean))].join(", ");
		definitions.set(
			agent.name,
			profile(agent.name, agent.description, tools, agent.systemPrompt, nativeModel(agent.model ?? [], models)),
		);
	}
	return definitions;
}

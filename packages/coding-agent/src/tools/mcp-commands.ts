/**
 * Large MCP servers as one session command each, `mcp-<base>`, with the
 * server's tools as subcommands:
 *
 *   mcp-<base> --help                    → groups and root commands
 *   mcp-<base> <group> --help            → the group's commands
 *   mcp-<base> <group> <command> ARGS    → one registry tool, schema-derived argv
 *   mcp-<base> <command> ARGS            → one root tool
 *
 * Grouping comes from the namespace planner ({@link buildMCPServerTrees}); this
 * module only maps argv onto its trees and renders the CLI help.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import type { ToolCliResult } from "../exec/tool-cli";
import {
	buildMCPServerTrees,
	type MCPServerTree,
	type MCPTreeGroup,
	type MCPTreeMember,
	mcpCommandName,
} from "../mcp/namespaces";
import mcpCommandGroupHelpPrompt from "../prompts/tools/mcp-command-group-help.md" with { type: "text" };
import mcpCommandHelpPrompt from "../prompts/tools/mcp-command-help.md" with { type: "text" };
import mcpCommandSummaryPrompt from "../prompts/tools/mcp-command-summary.md" with { type: "text" };
import type { Tool } from "./index";

/** One namespaced MCP server presented as a single session command. */
export interface MCPCommand {
	/** Session command name, `mcp-<base>`. */
	readonly name: string;
	readonly tree: MCPServerTree<Tool>;
}

/** One-line summary of a tool as listed in command help. */
export type MCPCommandSummarizer = (tool: Tool) => string;

/** Commands for the MCP servers among `tools` with more than `threshold` tools; none when `threshold <= 0`. */
export function mcpCommands(tools: readonly Tool[], threshold: number): MCPCommand[] {
	if (threshold <= 0) return [];
	return buildMCPServerTrees(tools, { groupAbove: threshold })
		.filter(tree => tree.size > threshold)
		.map(tree => ({ name: mcpCommandName(tree.base), tree }));
}

/** Every registry tool a command runs: root members, then each group's. */
export function mcpCommandTools(command: MCPCommand): Tool[] {
	const tools = command.tree.members.map(member => member.tool);
	for (const group of command.tree.groups) for (const member of group.members) tools.push(member.tool);
	return tools;
}

/** Unsanitized one-line catalog summary of a command. */
export function renderMCPCommandSummary(command: MCPCommand): string {
	return prompt.render(mcpCommandSummaryPrompt, {
		servers: command.tree.servers,
		size: command.tree.size,
		groups: command.tree.groups.map(group => group.name),
	});
}

/** `mcp-<base> --help`: usage, groups with their command names, root commands with summaries. */
export function renderMCPCommandHelp(command: MCPCommand, summarize: MCPCommandSummarizer): string {
	const rendered = prompt.render(mcpCommandHelpPrompt, {
		name: command.name,
		servers: command.tree.servers,
		size: command.tree.size,
		groups: command.tree.groups.map(group => ({
			name: group.name,
			commands: group.members.map(member => member.name),
		})),
		commands: command.tree.members.map(member => ({ name: member.name, summary: summarize(member.tool) })),
	});
	return `${rendered}\n`;
}

/** `mcp-<base> <group> --help`: the group's commands with summaries. */
export function renderMCPCommandGroupHelp(
	command: MCPCommand,
	group: MCPTreeGroup<Tool>,
	summarize: MCPCommandSummarizer,
): string {
	const rendered = prompt.render(mcpCommandGroupHelpPrompt, {
		name: command.name,
		group: group.name,
		servers: command.tree.servers,
		commands: group.members.map(member => ({ name: member.name, summary: summarize(member.tool) })),
	});
	return `${rendered}\n`;
}

/** argv of an MCP command resolved to one tool, or the help/usage result to print instead. */
export type MCPCommandResolution =
	| {
			readonly tool: Tool;
			/** Full command path (`mcp-x auth get_user`) for the tool's own help and usage errors. */
			readonly path: string;
			/** Arguments after the command path. */
			readonly argv: string[];
	  }
	| { readonly result: ToolCliResult };

function usageError(prefix: string, message: string, text: string): { result: ToolCliResult } {
	return { result: { stdout: "", stderr: `${prefix}: ${message}\n${text}`, exitCode: 2 } };
}

function resolvedMember(
	path: string,
	member: MCPTreeMember<Tool>,
	argv: readonly string[],
	from: number,
): MCPCommandResolution {
	return { tool: member.tool, path: `${path} ${member.name}`, argv: argv.slice(from) };
}

/**
 * Map an MCP command's argv onto one of its tools. Accepts `<group> <command>`,
 * a root `<command>`, and `<group>_<command>` (the server's own tool name minus
 * its server prefix); `-h`/`--help` at the root or group level prints that
 * level's help; anything else is a usage error (exit 2).
 */
export function resolveMCPCommand(
	command: MCPCommand,
	argv: readonly string[],
	summarize: MCPCommandSummarizer,
): MCPCommandResolution {
	const { name, tree } = command;
	const first = argv[0];
	if (first === undefined) return usageError(name, "missing command", renderMCPCommandHelp(command, summarize));
	if (first === "-h" || first === "--help") {
		return { result: { stdout: renderMCPCommandHelp(command, summarize), stderr: "", exitCode: 0 } };
	}

	// Subcommand words match member and group names with dashes read as underscores.
	const word = first.replaceAll("-", "_");
	const group = tree.groups.find(candidate => candidate.name === word);
	if (group) {
		const groupPath = `${name} ${group.name}`;
		const second = argv[1];
		if (second === undefined) {
			return usageError(groupPath, "missing command", renderMCPCommandGroupHelp(command, group, summarize));
		}
		if (second === "-h" || second === "--help") {
			return { result: { stdout: renderMCPCommandGroupHelp(command, group, summarize), stderr: "", exitCode: 0 } };
		}
		const memberWord = second.replaceAll("-", "_");
		const member = group.members.find(candidate => candidate.name === memberWord);
		if (member) return resolvedMember(groupPath, member, argv, 2);
		return usageError(
			groupPath,
			`unknown command \`${second}\` (available: ${group.members.map(candidate => candidate.name).join(", ")})`,
			`${groupPath}: run \`${groupPath} --help\`\n`,
		);
	}

	const root = tree.members.find(candidate => candidate.name === word);
	if (root) return resolvedMember(name, root, argv, 1);

	for (const candidate of tree.groups) {
		if (!word.startsWith(`${candidate.name}_`)) continue;
		const rest = word.slice(candidate.name.length + 1);
		const member = candidate.members.find(entry => entry.name === rest);
		if (member) return resolvedMember(`${name} ${candidate.name}`, member, argv, 1);
	}

	const available: string[] = [];
	if (tree.groups.length > 0) available.push(`groups: ${tree.groups.map(entry => entry.name).join(", ")}`);
	if (tree.members.length > 0) available.push(`commands: ${tree.members.map(entry => entry.name).join(", ")}`);
	return usageError(
		name,
		`unknown command \`${first}\` (${available.join("; ")})`,
		`${name}: run \`${name} --help\`\n`,
	);
}

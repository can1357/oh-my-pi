import { afterAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { type SlashCommand, slashCommandCapability } from "@oh-my-pi/pi-coding-agent/capability/slash-command";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { commandPreview } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/inspector-model";
import { applyFilter } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/state-manager";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/types";
import { loadSlashCommands } from "@oh-my-pi/pi-coding-agent/extensibility/slash-commands";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { useDiscoveryDirs, writeFile } from "../helpers/tcodingagen30-discovery-builtin";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const COMMAND_FILE = "---\ndescription: Deploy a service\nargument-hint: <service>\n---\n\nDeploy $ARGUMENTS\n";

/** The inventory entry the extensions dashboard builds for a slash command. */
function dashboardCommand(command: SlashCommand): Extension {
	const preserved = typeof command.description === "string" ? command.description.trim() : "";
	return {
		id: `slash-command:${command.name}`,
		kind: "slash-command",
		name: command.name,
		displayName: command.name,
		description: preserved || commandPreview(command.content).description,
		trigger: `/${command.name}`,
		path: command.path,
		source: { provider: command._source.provider, providerName: command._source.providerName, level: command.level },
		state: "active",
		raw: command,
	};
}

describe("OpenCode and Claude slash-command frontmatter", () => {
	const dirs = useDiscoveryDirs("omp-provider-commands-");

	// OpenCode strips parsed frontmatter from the content; Claude keeps it raw and resolves it through commandPreview.
	test.each([
		["opencode", ".opencode", "Deploy $ARGUMENTS\n", { description: "Deploy a service", argumentHint: "<service>" }],
		["claude", ".claude", COMMAND_FILE, {}],
	] as const)("%s command metadata reaches the inspector and filter", async (provider, dir, content, parsed) => {
		writeFile(path.join(dirs.project, dir, "commands", "deploy.md"), COMMAND_FILE);

		const { items } = await loadCapability<SlashCommand>(slashCommandCapability.id, {
			cwd: dirs.project,
			providers: [provider],
		});
		const command = items.find(item => item.name === "deploy");
		if (!command) throw new Error("deploy command missing");
		expect(command.content.trim()).toBe(content.trim());
		expect(command).toMatchObject(parsed);

		const ext = dashboardCommand(command);
		expect(applyFilter([ext], "Deploy a service").map(item => item.name)).toEqual(["deploy"]);
	});

	test("OpenCode side: true commands load as side commands; quoted true does not", async () => {
		const commandsDir = path.join(dirs.project, ".opencode", "commands");
		writeFile(
			path.join(commandsDir, "sitrep.md"),
			"---\ndescription: Situation report\nside: true\n---\nReport status\n",
		);
		writeFile(path.join(commandsDir, "quoted.md"), '---\ndescription: Quoted flag\nside: "true"\n---\nBody\n');

		const commands = await loadSlashCommands({ cwd: dirs.project });
		const sitrep = commands.find(command => command.name === "sitrep");
		expect(sitrep?.side).toBe(true);
		expect(sitrep?.content.trim()).toBe("Report status");
		const quoted = commands.find(command => command.name === "quoted");
		if (!quoted) throw new Error("quoted command missing");
		expect(quoted.side).toBeUndefined();
	});

	test("OpenCode command description reaches loaded slash commands", async () => {
		writeFile(
			path.join(dirs.project, ".opencode", "commands", "sitrep.md"),
			"---\ndescription: Situation report\n---\nReport status\n",
		);

		const commands = await loadSlashCommands({ cwd: dirs.project });
		expect(commands.find(command => command.name === "sitrep")?.description).toBe("Situation report");
	});

	test("frontmatter-only command preview keeps an empty body", () => {
		expect(commandPreview("---\ndescription: Deploy a service\nargument-hint: $ARGUMENTS\n---\n")).toMatchObject({
			description: "Deploy a service",
			argumentHint: "$ARGUMENTS",
			body: "",
			usesArguments: false,
		});
	});
});

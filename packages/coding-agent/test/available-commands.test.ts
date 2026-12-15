import { describe, expect, test } from "bun:test";
import { buildAvailableSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import { builtinSlashCommandIcon } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

type FileCommand = { name: string; description: string; content: string; source: string; argumentHint?: string };
const custom = (name: string, description: string, path?: string, source = "project") => ({
	...(path ? { path, resolvedPath: path, source } : {}),
	command: { name, description },
});

async function build(
	session: Record<string, unknown>,
	fileCommands: FileCommand[] = [],
	hostFeatures = {
		setPlanMode: true,
		reviewPlan: true,
		runLoopCommand: true,
		runGoalCommand: true,
		startGuidedGoal: true,
		runTanCommand: true,
	},
) {
	const loaded: FileCommand[][] = [];
	const commands = await buildAvailableSlashCommands(
		{
			customCommands: [],
			skills: [],
			sessionManager: { getCwd: () => process.cwd() },
			setSlashCommands: (commands: FileCommand[]) => loaded.push(commands),
			isSpotlightCompactionAvailable: () => false,
			...session,
		} as never,
		hostFeatures,
		async () => fileCommands,
	);
	return { byName: Object.fromEntries(commands.map(command => [command.name, command])), loaded };
}

describe("buildAvailableSlashCommands", () => {
	test("returns RPC-safe command metadata with stable sources", async () => {
		const fileCommands = [
			{ name: "notes", description: "Open notes", content: "body", source: "test" },
			{ name: "git-sync", description: "Rebase", content: "body", source: "test", argumentHint: "[base]" },
		];
		const mcpPrompt = custom("server:prompt", "MCP prompt", "mcp:server/prompt");
		const { byName, loaded } = await build(
			{
				extensionRunner: { getRegisteredCommands: () => [{ name: "ext:hello", description: "Extension hello" }] },
				customCommands: [
					mcpPrompt,
					custom("other:prompt", "Classified by path", "mcp:other/prompt"),
					custom("custom:hello", "Custom hello", "custom.ts"),
					custom("green", "Bundled custom command", "green.md", "bundled"),
					custom("legacy", "Legacy fixture"),
				],
				mcpPromptCommands: [mcpPrompt],
				skills: [{ name: "reviewer", description: "Review code", filePath: "/tmp/reviewer/SKILL.md" }],
				skillsSettings: { enableSkillCommands: true },
			},
			fileCommands,
		);
		// File commands are loaded into the session before being advertised.
		expect(loaded).toEqual([fileCommands]);

		expect(byName.usage.subcommands).toContainEqual({ name: "show", description: "Show provider usage and limits" });
		expect(byName.usage.subcommands).toContainEqual({
			name: "reset",
			description: "Spend a saved provider rate-limit reset",
			usage: "[provider/credential-id|provider/active][:credit-id]",
		});
		expect(byName["reset-usage"]).toBeUndefined();
		expect(byName["extended-context"].description).toBe("Toggle extended context");
		expect(byName["skill:reviewer"].description).toBe("Review code");
		expect(byName["git-sync"].input).toEqual({ hint: "[base]" });
		expect(byName.notes.input).toBeUndefined();

		// Each kind of command carries the icon the terminal's slash menu draws for it; MCP prompts differ from other custom commands.
		const icons = Object.fromEntries(
			["skill:reviewer", "ext:hello", "server:prompt", "custom:hello", "notes"].map(name => [
				name,
				byName[name].icon,
			]),
		);
		expect(icons).toEqual({
			"skill:reviewer": "skill",
			"ext:hello": "extension",
			"server:prompt": "mcp",
			"custom:hello": "prompt",
			notes: "prompt",
		});

		const sources = Object.fromEntries(
			[
				"model",
				"skill:reviewer",
				"ext:hello",
				"server:prompt",
				"other:prompt",
				"custom:hello",
				"green",
				"legacy",
				"notes",
			].map(name => [name, byName[name].source]),
		);
		expect(sources).toEqual({
			model: "builtin",
			"skill:reviewer": "skill",
			"ext:hello": "extension",
			"server:prompt": "mcp_prompt",
			"other:prompt": "mcp_prompt",
			"custom:hello": "custom",
			green: "custom",
			legacy: "custom",
			notes: "file",
		});
	});

	test("advertises /compact spotlight only where Spotlight may serve the session", async () => {
		const off = (await build({ isSpotlightCompactionAvailable: () => false })).byName.compact;
		expect(off.input?.hint).not.toContain("spotlight");
		expect(off.input?.hint).toContain("shake");
		expect(off.subcommands?.map(mode => mode.name)).not.toContain("spotlight");
		const on = (await build({ isSpotlightCompactionAvailable: () => true })).byName.compact;
		expect(on.input?.hint).toContain("spotlight");
		expect(on.subcommands?.map(mode => mode.name)).toContain("spotlight");
	});

	test("a builtin without an icon of its own gets the generic action icon", () => {
		expect(builtinSlashCommandIcon({ icon: "pencil" })).toBe("pencil");
		expect(builtinSlashCommandIcon({})).toBe("action");
	});

	test("does not advertise custom or file commands shadowed by a builtin alias", async () => {
		// ACP resolves builtin aliases before custom/file commands run, so advertising them would mislead.
		const { byName } = await build({ customCommands: [custom("plugin", "My plugin helper")] }, [
			{ name: "models", description: "My models note", content: "body", source: "test" },
		]);
		expect(byName.plugin).toBeUndefined();
		expect(byName.models).toBeUndefined();
		expect(byName.plugins.source).toBe("builtin");
		expect(byName.plugins.aliases).toEqual(["plugin"]);
	});

	test("lists a builtin only where the host runs its feature, and leaves its name to other commands elsewhere", async () => {
		const loopFile = [{ name: "loop", description: "My loop note", content: "body", source: "test" }];
		const extensionRunner = {
			getRegisteredCommands: (reserved: ReadonlySet<string>) =>
				[{ name: "tan" }, { name: "tan:notes" }, { name: "plan" }].filter(command => !reserved.has(command.name)),
		};
		const full = await build({ extensionRunner }, loopFile);
		expect(full.byName.loop.source).toBe("builtin");
		expect(full.byName.tan.source).toBe("builtin");
		expect(full.byName["tan:notes"]).toBeUndefined();

		const { byName } = await build({ extensionRunner }, loopFile, {
			setPlanMode: true,
			reviewPlan: true,
			runLoopCommand: false,
			runGoalCommand: true,
			startGuidedGoal: true,
			runTanCommand: false,
		});
		expect(byName.loop.source).toBe("file");
		expect(byName.tan.source).toBe("extension");
		expect(byName["tan:notes"].source).toBe("extension");
		expect(byName.plan.source).toBe("builtin");
	});
});

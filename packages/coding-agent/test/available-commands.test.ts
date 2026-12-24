import { describe, expect, test } from "bun:test";
import {
	AVAILABLE_COMMANDS_FRAME_BUDGET_BYTES,
	buildAvailableSlashCommands,
	fitAvailableCommandsFrame,
	type InternalAvailableSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";

type FileCommand = { name: string; description: string; content: string; source: string; argumentHint?: string };
const custom = (name: string, description: string, path?: string, source = "project") => ({
	...(path ? { path, resolvedPath: path, source } : {}),
	command: { name, description },
});

async function build(
	session: Record<string, unknown>,
	fileCommands: FileCommand[] = [],
	hostFeatures = { plan: true, loop: true, goal: true },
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

	test("lists a builtin only where the host runs its feature, and keeps its name reserved elsewhere", async () => {
		const loopFile = [{ name: "loop", description: "My loop note", content: "body", source: "test" }];
		expect((await build({}, loopFile)).byName.loop.source).toBe("builtin");
		// The host cannot run /loop, yet dispatch still resolves the builtin, so the file command is not offered.
		const { byName } = await build({}, loopFile, { plan: true, loop: false, goal: true });
		expect(byName.loop).toBeUndefined();
		expect(byName.plan.source).toBe("builtin");
	});
});

describe("fitAvailableCommandsFrame", () => {
	const longDescription = "x".repeat(400);
	const skillCommands = (count: number): InternalAvailableSlashCommand[] =>
		Array.from({ length: count }, (_, i) => ({
			name: `skill:skill-${i}`,
			description: longDescription,
			input: { hint: "arguments" },
			source: "skill" as const,
		}));
	const builtin = { name: "model", description: "Set the model", source: "builtin" as const };

	test("keeps names and non-skill commands intact while trimming oversized skill descriptions", () => {
		const commands = [builtin, ...skillCommands(20)];
		const fitted = fitAvailableCommandsFrame(commands, 4096);
		// Typed /skill:<name> dispatch must survive trimming: every name stays.
		expect(fitted.map(command => command.name).sort()).toEqual(commands.map(command => command.name).sort());
		expect(fitted.find(command => command.name === "model")).toEqual(builtin);
		const skill = fitted.find(command => command.name === "skill:skill-0");
		expect(skill?.description?.length).toBeLessThanOrEqual(101);
		expect(skill?.description?.endsWith("…")).toBe(true);
		expect(JSON.stringify(fitted).length).toBeLessThan(JSON.stringify(commands).length);
	});

	test("drops skill descriptions and then input hints as the budget tightens", () => {
		const commands = [builtin, ...skillCommands(20)];
		// Tight enough that even 1-char truncated descriptions cannot fit, so descriptions go.
		const noDescriptions = fitAvailableCommandsFrame(commands, 1900);
		expect(noDescriptions.every(command => command.source !== "skill" || command.description === undefined)).toBe(
			true,
		);
		const minimal = fitAvailableCommandsFrame(commands, 1024);
		expect(minimal.every(command => command.source !== "skill" || command.input === undefined)).toBe(true);
		expect(minimal.map(command => command.name).sort()).toEqual(commands.map(command => command.name).sort());
	});

	test("returns the input unchanged when the frame already fits the budget", () => {
		const commands = [builtin, ...skillCommands(2)];
		expect(fitAvailableCommandsFrame(commands, AVAILABLE_COMMANDS_FRAME_BUDGET_BYTES)).toBe(commands);
	});

	test("cuts skill descriptions on code point boundaries, never splitting an astral character", () => {
		// 99 ASCII chars + 🚀 + more text: a UTF-16 slice would end in a lone high surrogate,
		// which strict JSON decoders (the repo's Rust client) reject and close the RPC session.
		const commands: InternalAvailableSlashCommand[] = [
			{
				name: "skill:rocket",
				description: `${"a".repeat(99)}🚀${"b".repeat(50)}`,
				input: { hint: "arguments" },
				source: "skill",
			},
		];
		const fitted = fitAvailableCommandsFrame(commands, 200);
		const description = fitted[0].description ?? "";
		// The serialized frame must decode cleanly: no lone surrogates on the wire.
		expect(JSON.stringify(fitted)).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
		expect(description.endsWith("…")).toBe(true);
	});

	test("measures the frame in UTF-8 bytes so CJK catalogs still fit the host cap", () => {
		// 500 skills x 150 CJK chars: UTF-16 length (~125k units) hides a ~275 KB UTF-8 frame
		// that blows the ~256 KB host stdout cap from #23961.
		const commands = Array.from({ length: 500 }, (_, i) => ({
			name: `skill:skill-${i}`,
			description: "汉".repeat(150),
			input: { hint: "arguments" },
			source: "skill" as const,
		}));
		const fitted = fitAvailableCommandsFrame(commands, 128 * 1024);
		expect(Buffer.byteLength(JSON.stringify(fitted), "utf8")).toBeLessThanOrEqual(128 * 1024);
		// Budget-derived caps keep short descriptions instead of dropping them wholesale.
		expect(fitted[0].description).not.toBeUndefined();
	});
});

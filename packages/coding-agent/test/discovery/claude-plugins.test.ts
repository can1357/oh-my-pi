import { describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import type { MCPServer } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import type { Skill } from "@oh-my-pi/pi-coding-agent/capability/skill";
import { listClaudePluginRoots, parseClaudePluginsRegistry } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { loadSkillPromptBody, loadSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { loadSlashCommands } from "@oh-my-pi/pi-coding-agent/extensibility/slash-commands";
import { logger } from "@oh-my-pi/pi-utils";
import "@oh-my-pi/pi-coding-agent/discovery/claude-plugins";
import {
	clearDiscoveryCaches,
	skillMd,
	useTempHome,
	writeFiles,
	writeRegistry,
} from "../helpers/tcodingagen30-discovery-plugins";

// Concatenation avoids the noTemplateCurlyInString lint on literal placeholder names.
const CLAUDE_ROOT = "$" + "{CLAUDE_PLUGIN_ROOT}";
const OMP_ROOT = "$" + "{OMP_PLUGIN_ROOT}";

test.each([
	"not json",
	JSON.stringify({ plugins: {} }),
	JSON.stringify({ version: 2 }),
	'{"version":2,"plugins":null}',
])("parseClaudePluginsRegistry rejects %s", content => {
	expect(parseClaudePluginsRegistry(content)).toBeNull();
});

describe("listClaudePluginRoots", () => {
	const ctx = useTempHome("claude-plugins-test-");

	test("returns empty roots when no registry file exists", async () => {
		expect(await listClaudePluginRoots(ctx.home)).toEqual({ roots: [], warnings: [] });
	});

	test("logs registry warnings once per cached computation, including concurrent callers", async () => {
		const registryPath = path.join(ctx.home, ".omp", "plugins", "installed_plugins.json");
		await Bun.write(registryPath, "not json");
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

		const results = await Promise.all([1, 2, 3].map(() => listClaudePluginRoots(ctx.home)));
		const later = await listClaudePluginRoots(ctx.home);

		const message = `Failed to parse OMP plugin registry: ${registryPath}`;
		for (const result of results) expect(result.warnings).toEqual([message]);
		expect(later).toBe(results[0]);
		expect(warnSpy.mock.calls.filter(([m]) => m === message)).toHaveLength(1);
	});

	test("parses every entry per plugin ID, defaults scope, and warns on malformed entries", async () => {
		await writeRegistry(ctx.home, {
			"multi@market": [
				{ scope: "user", installPath: "/path/to/v2", version: "2.0.0" },
				{ scope: "project", installPath: "/path/to/v1", version: "1.0.0" },
			],
			"no-scope@market": [{ installPath: "/path/to/no-scope", version: "1.0.0" }],
			"invalid-no-at-symbol": "/path/to/invalid",
			"no-path@market": [{ scope: "user", version: "1.0.0" }],
		});

		const { roots, warnings } = await listClaudePluginRoots(ctx.home, ctx.home);
		expect(roots).toEqual([
			{
				id: "multi@market",
				marketplace: "market",
				plugin: "multi",
				version: "2.0.0",
				path: "/path/to/v2",
				scope: "user",
				origin: "omp",
			},
			expect.objectContaining({ id: "multi@market", version: "1.0.0", scope: "project" }),
			expect.objectContaining({ id: "no-scope@market", scope: "user" }),
		]);
		expect(warnings).toHaveLength(2);
		expect(warnings.some(w => w.includes("Invalid plugin ID format"))).toBe(true);
		expect(warnings.some(w => w.includes("has no installPath"))).toBe(true);
	});

	test("caches results per home until the cache is cleared", async () => {
		const otherHome = path.join(ctx.home, "other-home");
		await writeRegistry(ctx.home, { "cached@market": "/path/to/cached" });
		await writeRegistry(otherHome, { "other@market": "/path/to/other" });

		expect((await listClaudePluginRoots(ctx.home)).roots).toHaveLength(1);
		expect((await listClaudePluginRoots(otherHome)).roots.map(root => root.id)).toEqual(["other@market"]);

		await writeRegistry(ctx.home, { "cached@market": "/path/to/cached", "new@market": "/path/to/new" });
		expect((await listClaudePluginRoots(ctx.home)).roots).toHaveLength(1);

		clearDiscoveryCaches();
		expect((await listClaudePluginRoots(ctx.home)).roots).toHaveLength(2);
	});

	test("derives the namespace from the plugin name, not the Claude cache version segment (#12151)", async () => {
		// Claude Code's cache keeps `<marketplace>/<plugin>/<version>/skills/...`; deriving the
		// namespace from the segment owning `skills/` would collide both plugins on "1-0-0".
		const marketRoot = path.join(ctx.home, ".claude", "plugins", "cache", "test-market");
		const pluginA = path.join(marketRoot, "plugin-a", "1.0.0");
		const pluginB = path.join(marketRoot, "plugin-b", "1.0.0");
		await writeFiles(marketRoot, {
			"plugin-a/1.0.0/skills/shared-skill/SKILL.md": skillMd("name: shared-skill\ndescription: A"),
			"plugin-b/1.0.0/skills/shared-skill/SKILL.md": skillMd("name: shared-skill\ndescription: B"),
		});
		await writeRegistry(ctx.home, { "plugin-a@test-market": pluginA, "plugin-b@test-market": pluginB });

		const { skills, warnings } = await loadSkills({ cwd: ctx.home });
		const names = skills
			.map(skill => skill.name)
			.filter(name => name === "shared-skill" || name.endsWith("/shared-skill"))
			.sort();
		expect(names).toEqual(["plugin-b/shared-skill", "shared-skill"]);
		expect(warnings.some(warning => warning.message.includes("1-0-0"))).toBe(false);
	});

	test("ignores Claude Code's own plugin registry", async () => {
		const ompPlugin = path.join(ctx.home, "plugins", "omp-owned");
		const claudePlugin = path.join(ctx.home, "plugins", "claude-owned");
		await writeFiles(ctx.home, {
			"plugins/omp-owned/skills/omp-demo/SKILL.md": skillMd("name: omp-demo\ndescription: OMP skill"),
			"plugins/claude-owned/skills/claude-demo/SKILL.md": skillMd("name: claude-demo\ndescription: Claude skill"),
			".claude/plugins/installed_plugins.json": JSON.stringify({
				version: 2,
				plugins: { "claude-owned@market": [{ scope: "user", installPath: claudePlugin, version: "1.0.0" }] },
			}),
		});
		await writeRegistry(ctx.home, { "omp-owned@market": ompPlugin });

		expect((await listClaudePluginRoots(ctx.home, ctx.home)).roots.map(root => root.id)).toEqual([
			"omp-owned@market",
		]);
		const skills = await loadCapability<Skill>("skills", { cwd: ctx.home });
		expect(skills.all.find(skill => skill.name === "omp-demo")?._source.provider).toBe("claude-plugins");
		expect(skills.all.find(skill => skill.name === "claude-demo")).toBeUndefined();
	});

	test.each([".claude-plugin", ".omp-plugin"])(
		"marketplace-root %s entry limits shared skills to declared paths",
		async catalogDir => {
			const pluginPath = path.join(ctx.home, "plugins", "anthropic-skills");
			await writeFiles(pluginPath, {
				"skills/xlsx/SKILL.md": skillMd("name: xlsx\ndescription: Spreadsheet skill"),
				"skills/skill-creator/SKILL.md": skillMd("name: skill-creator\ndescription: Skill creation skill"),
				[`${catalogDir}/marketplace.json`]: JSON.stringify({
					name: "anthropic-agent-skills",
					owner: { name: "Anthropic" },
					plugins: [
						{ name: "document-skills", source: "./", strict: false, skills: ["./skills/xlsx"] },
						{ name: "example-skills", source: "./", strict: false, skills: ["./skills/skill-creator"] },
					],
				}),
			});
			await writeRegistry(ctx.home, { "document-skills@anthropic-agent-skills": pluginPath });

			const skills = (await loadCapability<Skill>("skills", { cwd: ctx.home })).all;
			expect(skills.filter(s => s.name === "xlsx" || s.name === "skill-creator").map(s => s.name)).toEqual(["xlsx"]);
		},
	);

	// oxlint-disable-next-line no-template-curly-in-string -- literal plugin variable under test
	test("substitutes ${CLAUDE_PLUGIN_ROOT} in plugin skill and command Markdown bodies (#20165)", async () => {
		// Claude Code resolves the variables anywhere in skill/command/agent bodies so plugins
		// can reference bundled scripts (the variables are not exported to the bash tool).
		const pluginPath = path.join(ctx.home, "plugins", "var-plugin");
		await writeFiles(pluginPath, {
			"skills/var-skill/SKILL.md": skillMd(
				"name: var-skill\ndescription: Uses the plugin root.",
				`Run \`python3 "${CLAUDE_ROOT}/scripts/x.py"\`.`,
			),
			"commands/var-cmd.md": `Read ${CLAUDE_ROOT}/shared/notes.md, then run ${OMP_ROOT}/scripts/y.sh.\n`,
		});
		await writeRegistry(ctx.home, { "var-plugin@test-market": pluginPath });

		const { skills } = await loadSkills({ cwd: ctx.home });
		const skill = skills.find(s => s.name === "var-skill");
		if (!skill) throw new Error("var-skill not discovered");
		expect(skill.pluginRoot).toBe(pluginPath);
		// `/skill:` expansion re-reads the body from disk; substitution must happen there too.
		expect(await loadSkillPromptBody(skill)).toBe(`Run \`python3 "${pluginPath}/scripts/x.py"\`.`);

		const commands = await loadSlashCommands({ cwd: ctx.home });
		expect(commands.find(c => c.name === "var-plugin:var-cmd")?.content).toBe(
			`Read ${pluginPath}/shared/notes.md, then run ${pluginPath}/scripts/y.sh.\n`,
		);
	});

	test.each([false, true])("plugin-root SKILL.md with absent skills/ (explicit path: %s)", async declared => {
		const pluginPath = path.join(ctx.home, "plugins", "db");
		await writeFiles(pluginPath, {
			"SKILL.md": skillMd("name: db\ndescription: Database router."),
			"reference/nested/SKILL.md": skillMd("name: nested\ndescription: Not a skill."),
			...(declared ? { ".claude-plugin/plugin.json": JSON.stringify({ skills: "./skills" }) } : {}),
		});
		await writeRegistry(ctx.home, { "db@test-market": pluginPath });

		const { skills } = await loadSkills({ cwd: ctx.home });
		expect(skills.filter(s => s.pluginRoot === pluginPath).map(s => s.name)).toEqual(declared ? [] : ["db"]);
	});

	test("flat .mcp.json shape (top-level keys are server names) registers stdio and http servers", async () => {
		const plugins: Record<string, unknown> = {
			context7: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] } },
			gitlab: { gitlab: { url: "https://gitlab.com/mcp", type: "http" } },
			mixed: { good: { command: "npx" }, bad: { description: "missing command and url" } },
		};
		const registry: Record<string, string> = {};
		for (const id in plugins) {
			const pluginPath = path.join(ctx.home, "plugins", id);
			await Bun.write(path.join(pluginPath, ".mcp.json"), JSON.stringify(plugins[id]));
			registry[`${id}@claude-plugins-official`] = pluginPath;
		}
		await writeRegistry(ctx.home, registry);

		const servers = (await loadCapability<MCPServer>("mcps", { cwd: ctx.home })).all;
		const find = (name: string) => servers.find(s => s.name === name);
		expect(find("context7:context7")).toMatchObject({ command: "npx", args: ["-y", "@upstash/context7-mcp"] });
		expect(find("gitlab:gitlab")).toMatchObject({ url: "https://gitlab.com/mcp", transport: "http" });
		expect(find("mixed:good")).toBeDefined();
		expect(find("mixed:bad")).toBeUndefined();
	});
});

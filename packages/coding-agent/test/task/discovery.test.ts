import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { disableProvider, enableProvider } from "@oh-my-pi/pi-coding-agent/capability";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { clearAgentPluginRootCache } from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-format";
import { clearClaudePluginRootsCache, injectPluginDirRoots } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import {
	clearOmpExtensionCliRoots,
	injectOmpExtensionCliRoots,
} from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import * as agentParser from "@oh-my-pi/pi-coding-agent/task/agents";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createAgentFileCache } from "@oh-my-pi/pi-coding-agent/task/discovery-cache";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

function markdown(
	name: string,
	description: string,
	body: string,
	model?: string,
	tools?: string,
	skills?: string,
): string {
	const fields = [`name: ${name}`, `description: ${description}`];
	if (model) fields.push(`model: ${model}`);
	if (tools) fields.push(`tools: ${tools}`);
	if (skills) fields.push(`skills: ${skills}`);
	return ["---", ...fields, "---", body].join("\n");
}

const OMP_AGENT_MD = markdown("omp-test-agent", "OMP-native test agent.", "You are an OMP task agent.");
const CLAUDE_AGENT_MD = markdown("cc-test-agent", "Claude Code agent.", "body", "sonnet", "Read, Grep");

async function writeAgent(root: string, name: string, body: string): Promise<void> {
	await Bun.write(path.join(root, "agents", `${name}.md`), body);
}

async function writeOmpPluginAgent(home: string): Promise<void> {
	const userPluginsRoot = path.join(home, ".omp", "plugins");
	const pluginRoot = path.join(userPluginsRoot, "node_modules", "loom");
	await Bun.write(
		path.join(pluginRoot, "package.json"),
		JSON.stringify({ name: "loom", version: "1.0.0", omp: { version: "1.0.0" } }),
	);
	await Bun.write(
		path.join(userPluginsRoot, "package.json"),
		JSON.stringify({
			name: "omp-plugins-root",
			version: "0.0.0",
			dependencies: { loom: "1.0.0" },
		}),
	);
	await writeAgent(pluginRoot, "loom-verify-spec", markdown("loom-verify-spec", "Plugin agent.", "Verify the spec."));
}

// Register an omp-installed marketplace plugin via the OMP plugin registry
// (`~/.omp/plugins/installed_plugins.json`), the path listClaudePluginRoots
// reads as origin "omp" — distinct from the node_modules path above. `manifest`
// controls the declared plugin dialect: `.omp-plugin/plugin.json` (OMP-native),
// `.claude-plugin/plugin.json` (Claude Code), `both` (OMP wins by precedence),
// or `none` (bare directory).
async function writeOmpMarketplacePlugin(
	home: string,
	options: {
		agentName: string;
		model: string;
		manifest: "omp" | "claude" | "both" | "none";
		tools?: string;
		skills?: string;
	},
): Promise<void> {
	const pluginRoot = path.join(home, "marketplace-cache", options.agentName);
	const { agentName, manifest, model, tools, skills } = options;
	await writeAgent(pluginRoot, agentName, markdown(agentName, "Plugin probe.", "body", model, tools, skills));
	for (const dialect of ["omp", "claude"]) {
		if (manifest === dialect || manifest === "both") {
			await Bun.write(
				path.join(pluginRoot, `.${dialect}-plugin`, "plugin.json"),
				JSON.stringify({ name: agentName }),
			);
		}
	}

	const registryDir = path.join(home, ".omp", "plugins");
	await Bun.write(
		path.join(registryDir, "installed_plugins.json"),
		JSON.stringify({
			version: 1,
			plugins: {
				[`${options.agentName}@my-marketplace`]: [
					{ installPath: pluginRoot, version: "1.0.0", scope: "user", enabled: true },
				],
			},
		}),
	);
}

describe("discoverAgents", () => {
	let tempHome: string;
	let projectDir: string;

	beforeEach(async () => {
		tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-task-agent-discovery-"));
		projectDir = path.join(tempHome, "project");
		await fs.mkdir(projectDir, { recursive: true });
	});

	afterEach(async () => {
		enableProvider("omp-plugins");
		clearOmpExtensionCliRoots();
		await injectPluginDirRoots(tempHome, []);
		clearClaudePluginRootsCache();
		clearAgentPluginRootCache();
		clearFsCache();
		await removeWithRetries(tempHome);
	});

	test("loads OMP agents but skips Claude Code custom agents", async () => {
		await fs.mkdir(path.join(projectDir, ".omp", "agents"), { recursive: true });
		await Bun.write(path.join(projectDir, ".omp", "agents", "omp-test-agent.md"), OMP_AGENT_MD);

		await fs.mkdir(path.join(tempHome, ".claude", "agents"), { recursive: true });
		await Bun.write(path.join(tempHome, ".claude", "agents", "user-cc-test-agent.md"), CLAUDE_AGENT_MD);
		await fs.mkdir(path.join(projectDir, ".claude", "agents"), { recursive: true });
		await Bun.write(path.join(projectDir, ".claude", "agents", "project-cc-test-agent.md"), CLAUDE_AGENT_MD);

		const { agents, projectAgentsDir } = await discoverAgents(projectDir, tempHome);
		const names = agents.map(agent => agent.name);

		expect(names).toContain("omp-test-agent");
		expect(names).not.toContain("cc-test-agent");
		expect(projectAgentsDir).toBe(path.join(projectDir, ".omp", "agents"));
	});

	test("reuses a persisted parse, but reparses a same-size edit with a restored mtime", async () => {
		const file = path.join(projectDir, "probe.md");
		const snapshot = path.join(tempHome, "cache", "agents.bin");
		const mtime = new Date("2024-01-01T00:00:00Z");
		await Bun.write(file, OMP_AGENT_MD);
		await fs.utimes(file, mtime, mtime);

		const cold = createAgentFileCache(snapshot);
		const original = await cold.load(file, "project");
		await cold.save();

		const parse = spyOn(agentParser, "parseAgent");
		try {
			const warm = createAgentFileCache(snapshot);
			expect(await warm.load(file, "project")).toEqual(original);
			expect(parse).not.toHaveBeenCalled();

			// The cache signature includes ctimeNs. The same-size edit only shows up
			// through ctime, so wait until the clock has ticked past the ctime baked
			// into the persisted signature before making the edit.
			const signedStat = await fs.stat(file, { bigint: true });
			for (let i = 0; i < 500; i++) {
				await fs.utimes(file, mtime, mtime);
				if ((await fs.stat(file, { bigint: true })).ctimeNs !== signedStat.ctimeNs) break;
				await Bun.sleep(2);
			}
			expect((await fs.stat(file, { bigint: true })).ctimeNs).not.toBe(signedStat.ctimeNs);

			await Bun.write(file, OMP_AGENT_MD.replace("You are", "You use"));
			await fs.utimes(file, mtime, mtime);
			const edited = createAgentFileCache(snapshot);
			expect((await edited.load(file, "project"))?.systemPrompt).toBe("You use an OMP task agent.");
			expect(parse).toHaveBeenCalledTimes(1);

			await Bun.write(snapshot, "not a cache");
			const corrupt = createAgentFileCache(snapshot);
			expect((await corrupt.load(file, "project"))?.systemPrompt).toBe("You use an OMP task agent.");
			expect(parse).toHaveBeenCalledTimes(2);
		} finally {
			parse.mockRestore();
		}
	});

	test("rescans additions and removals and promotes the next definition of the same name", async () => {
		const dir = path.join(projectDir, ".omp", "agents");
		const first = path.join(dir, "01-primary.md");
		await fs.mkdir(dir, { recursive: true });
		await Bun.write(first, OMP_AGENT_MD);
		await Bun.write(path.join(dir, "02-fallback.md"), OMP_AGENT_MD.replace("You are", "You were"));

		const before = await discoverAgents(projectDir, tempHome);
		expect(before.agents.find(agent => agent.name === "omp-test-agent")?.filePath).toBe(first);

		await fs.unlink(first);
		await Bun.write(path.join(dir, "03-new.md"), OMP_AGENT_MD.replace("omp-test-agent", "omp-new-agent"));
		const after = await discoverAgents(projectDir, tempHome);
		expect(after.agents.find(agent => agent.name === "omp-test-agent")?.systemPrompt).toBe(
			"You were an OMP task agent.",
		);
		expect(after.agents.some(agent => agent.name === "omp-new-agent")).toBe(true);
	});

	test.each([true, false])("discovers npm plugin agents only when omp-plugins=%s", async enabled => {
		await writeOmpPluginAgent(tempHome);
		if (!enabled) disableProvider("omp-plugins");
		const { agents } = await discoverAgents(projectDir, tempHome);
		expect(agents.some(agent => agent.name === "loom-verify-spec")).toBe(enabled);
	});

	test("loads agents from valid standard packages but not fatally invalid ones (§5.2)", async () => {
		const manifest = (name: string) =>
			JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name });
		const npmManifest = path.join(tempHome, ".omp", "plugins", "node_modules", "loom", "plugin.json");
		const marketplaceManifest = path.join(tempHome, "marketplace-cache", "market-agent", "plugin.json");
		// npm-installed extension package (listOmpExtensionRoots) and omp-installed
		// marketplace plugin (listClaudePluginRoots).
		await writeOmpPluginAgent(tempHome);
		await writeOmpMarketplacePlugin(tempHome, { agentName: "market-agent", model: "sonnet", manifest: "claude" });

		// Valid hybrid packages keep their client-specific agents.
		await fs.writeFile(npmManifest, manifest("loom"));
		await fs.writeFile(marketplaceManifest, manifest("market-agent"));
		const valid = (await discoverAgents(projectDir, tempHome)).agents.map(agent => agent.name);
		expect(valid).toContain("loom-verify-spec");
		expect(valid).toContain("market-agent");

		// The same packages with a fatally invalid manifest contribute nothing.
		await fs.writeFile(npmManifest, manifest("Bad--Name"));
		await fs.writeFile(marketplaceManifest, manifest("Bad--Name"));
		clearClaudePluginRootsCache();
		clearFsCache();
		const invalid = (await discoverAgents(projectDir, tempHome)).agents.map(agent => agent.name);
		expect(invalid).not.toContain("loom-verify-spec");
		expect(invalid).not.toContain("market-agent");
	});

	test("CLI extension agents win over project `extensions:` settings on dedup", async () => {
		// listOmpExtensionRoots returns roots in source-precedence order
		// (CLI > project settings > user settings > installed plugins). Agents
		// must honor that order so the `task` surface dedups identically to
		// the skills/hooks/tools surface in discovery/omp-plugins.ts.
		const cliExt = path.join(tempHome, "cli-ext");
		const projectExt = path.join(tempHome, "project-ext");
		await writeAgent(cliExt, "collide", markdown("collide", "from-cli", "cli body"));
		await writeAgent(projectExt, "collide", markdown("collide", "from-project-settings", "project body"));
		await Bun.write(path.join(projectDir, ".omp", "settings.json"), JSON.stringify({ extensions: [projectExt] }));
		injectOmpExtensionCliRoots([cliExt], tempHome, projectDir);

		const { agents } = await discoverAgents(projectDir, tempHome);
		const collide = agents.find(agent => agent.name === "collide");

		expect(collide?.description).toBe("from-cli");
		expect(collide?.filePath).toBe(path.join(cliExt, "agents", "collide.md"));
	});

	// An extension package keeps the OMP dialect, but Claude Code's `skills` preloads skills rather than limiting them,
	// so a package whose manifest declares the Claude format drops it as a Claude plugin root does.
	test.each([
		{ manifest: "none", expectedSkills: ["alpha", "review-*"] },
		{ manifest: "claude", expectedSkills: undefined },
	] as const)("an extension package's agent keeps `skills` unless its manifest is Claude's ($manifest)", async row => {
		const ext = path.join(tempHome, "skills-ext");
		await writeAgent(
			ext,
			"ext-probe",
			markdown("ext-probe", "Extension probe.", "body", undefined, undefined, "alpha, review-*"),
		);
		if (row.manifest === "claude") {
			await Bun.write(path.join(ext, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "skills-ext" }));
		}
		injectOmpExtensionCliRoots([ext], tempHome, projectDir);

		const { agents } = await discoverAgents(projectDir, tempHome);
		const found = agents.find(agent => agent.name === "ext-probe");
		if (!found) throw new Error("Expected extension package agent");
		expect(found.skills).toEqual(row.expectedSkills && [...row.expectedSkills]);
	});

	test("explicit-only CLI roots expose only explicitly named package agents", async () => {
		const staleExt = path.join(tempHome, "stale-ext");
		const explicitExt = path.join(tempHome, "explicit-ext");
		const settingsExt = path.join(tempHome, "settings-ext");
		for (const [root, name] of [
			[staleExt, "stale-agent"],
			[explicitExt, "explicit-agent"],
			[settingsExt, "settings-agent"],
		] as const) {
			await writeAgent(root, name, markdown(name, name, "body"));
		}
		await Bun.write(path.join(projectDir, ".omp", "settings.json"), JSON.stringify({ extensions: [settingsExt] }));
		await writeOmpPluginAgent(tempHome);

		injectOmpExtensionCliRoots([staleExt], tempHome, projectDir);
		injectOmpExtensionCliRoots([explicitExt], tempHome, projectDir, {
			mode: "explicit-only",
			replace: true,
		});

		const { agents } = await discoverAgents(projectDir, tempHome);
		const names = agents.map(agent => agent.name);

		expect(names).toContain("explicit-agent");
		for (const name of ["stale-agent", "settings-agent", "loom-verify-spec"]) expect(names).not.toContain(name);
	});

	test("discovers agents from a user-scope --plugin-dir root (#11151)", async () => {
		// `--plugin-dir` roots ride the shared plugin registry as user-scope, origin
		// "plugin-dir" entries; user-scope roots must not be dropped.
		const pluginDir = path.join(tempHome, "my-plugin");
		await writeAgent(pluginDir, "plugin-dir-agent", markdown("plugin-dir-agent", "Explicit plugin agent.", "body"));
		await injectPluginDirRoots(tempHome, [pluginDir], projectDir);

		const { agents } = await discoverAgents(projectDir, tempHome);
		const names = agents.map(agent => agent.name);

		expect(names).toContain("plugin-dir-agent");
	});

	// omp-installed marketplace plugins use their manifest dialect, not the install origin (#12028, #12031).
	// Claude Code's `skills` preloads skills rather than limiting them, so only the Claude dialect drops it.
	const requestedTools = "Read, WebFetch, TodoWrite, AskUserQuestion, MultiEdit, Agent";
	const skillsAllowlist = ["alpha", "review-*"];
	test.each([
		{ manifest: "none", expectedModel: ["@advisor", "@smol"], expectedSkills: skillsAllowlist },
		{ manifest: "both", expectedModel: ["@advisor", "@smol"], expectedSkills: skillsAllowlist },
		{
			manifest: "claude",
			expectedModel: undefined,
			expectedTools: ["read", "todo", "ask", "edit", "task"],
			spawns: "*",
			expectedSkills: undefined,
		},
		{
			manifest: "omp",
			expectedModel: ["@advisor", "@smol"],
			expectedTools: ["read", "WebFetch", "TodoWrite", "AskUserQuestion", "MultiEdit", "Agent"],
			expectedSkills: skillsAllowlist,
		},
	] as const)("applies the marketplace agent dialect for $manifest", async row => {
		enableProvider("claude-plugins");
		await writeOmpMarketplacePlugin(tempHome, {
			agentName: "probe",
			manifest: row.manifest,
			model: row.manifest === "claude" ? "sonnet" : '["@advisor", "@smol"]',
			tools: "expectedTools" in row ? requestedTools : undefined,
			skills: skillsAllowlist.join(", "),
		});
		const { agents } = await discoverAgents(projectDir, tempHome);
		const found = agents.find(agent => agent.name === "probe");
		if (!found) throw new Error("Expected marketplace agent");
		expect(found.model).toEqual(row.expectedModel && [...row.expectedModel]);
		expect(found.skills).toEqual(row.expectedSkills);
		if (row.expectedTools) {
			expect(found.tools).toEqual([...row.expectedTools]);
			expect(found.spawns).toBe("spawns" in row ? row.spawns : undefined);
		}
	});
});

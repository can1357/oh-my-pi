import { expect, test } from "bun:test";
import * as path from "node:path";
import { disableProvider } from "@oh-my-pi/pi-coding-agent/capability";
import { resolveAgentModelPatterns } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import {
	clearDiscoveryCaches,
	skillMd,
	useTempHome,
	writeFiles,
	writeRegistry,
} from "../helpers/tcodingagen30-discovery-plugins";

const ctx = useTempHome("pi-agent-disco-home-");

test("discoverAgents skips marketplace plugin agents only while claude-plugins is disabled (#1075)", async () => {
	const pluginPath = path.join(ctx.home, "plugin-cache", "code-simplifier");
	await writeFiles(pluginPath, {
		"agents/simplifier.md": skillMd(
			"name: simplifier\ndescription: A code simplifier agent\nmodel: opus",
			"Simplify.",
		),
		".claude-plugin/plugin.json": JSON.stringify({ name: "code-simplifier" }),
	});
	await writeRegistry(ctx.home, { "code-simplifier@claude-plugins-official": pluginPath });

	const agent = (await discoverAgents(ctx.home, ctx.home)).agents.find(candidate => candidate.name === "simplifier");
	expect(agent).toBeDefined();
	expect(
		resolveAgentModelPatterns({ agentModel: agent?.model, activeModelPattern: "openai-codex/gpt-5.6-sol" }),
	).toEqual(["openai-codex/gpt-5.6-sol"]);

	disableProvider("claude-plugins");
	clearDiscoveryCaches();
	expect((await discoverAgents(ctx.home, ctx.home)).agents.map(a => a.name)).not.toContain("simplifier");
});

/**
 * Regression: native user-level discovery (slash commands, skills, MCP) must resolve the user scope via
 * getAgentDir() (a profile relocates it to ~/.omp/profiles/<name>/agent), not `ctx.home`/.omp/agent,
 * which leaked the default profile's config into every profile. `os.homedir()` is mocked so that old
 * path points at the default-profile decoy below.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { mcpCapability } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import { skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import { slashCommandCapability } from "@oh-my-pi/pi-coding-agent/capability/slash-command";
import type { SourceMeta } from "@oh-my-pi/pi-coding-agent/capability/types";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { writeFiles } from "../helpers/tcodingagen30-discovery-context";

/** Writes one command, skill, and MCP server named after `tag` into an agent dir. */
function writeAgentDir(dir: string, tag: string): Promise<void> {
	return writeFiles(dir, {
		[`commands/${tag}-item.md`]: "Command.\n",
		[`skills/${tag}-item/SKILL.md`]: `---\nname: ${tag}-item\ndescription: Skill ${tag}.\n---\nBody.\n`,
		"mcp.json": JSON.stringify({ mcpServers: { [`${tag}-item`]: { command: `${tag}-cmd` } } }),
	});
}

// [capability id, file that defines the `<tag>-item` entry]
const capabilities: [string, (tag: string) => string][] = [
	[slashCommandCapability.id, tag => `commands/${tag}-item.md`],
	[skillCapability.id, tag => `skills/${tag}-item/SKILL.md`],
	[mcpCapability.id, () => "mcp.json"],
];

describe("native user-level discovery follows the active profile", () => {
	let state: SettingsTestState;
	let home: TempDir;
	let project: TempDir;
	let profile: TempDir;

	beforeEach(async () => {
		state = beginSettingsTest();
		home = TempDir.createSync("@omp-profile-iso-home-");
		project = TempDir.createSync("@omp-profile-iso-project-");
		profile = TempDir.createSync("@omp-profile-iso-agent-");
		process.env.HOME = home.path();
		vi.spyOn(os, "homedir").mockReturnValue(home.path());
		await writeAgentDir(profile.path(), "profile");
		await writeAgentDir(home.join(".omp", "agent"), "default");
		clearFsCache();
	});

	afterEach(async () => {
		restoreSettingsTestState(state);
		clearFsCache();
		await Promise.all([home.remove(), project.remove(), profile.remove()]);
	});

	for (const active of ["profile", "default"]) {
		test.each(capabilities)(`${active} agent dir: %s resolves only ${active} entries`, async (id, file) => {
			const agentDir = active === "profile" ? profile.path() : home.join(".omp", "agent");
			setAgentDir(agentDir);

			const result = await loadCapability<{ name: string; _source: SourceMeta }>(id, {
				cwd: project.path(),
				providers: ["native"],
			});

			const other = active === "profile" ? "default" : "profile";
			expect(result.items.map(entry => entry.name)).not.toContain(`${other}-item`);
			expect(result.items.find(entry => entry.name === `${active}-item`)?._source).toMatchObject({
				level: "user",
				path: path.join(agentDir, file(active)),
			});
		});
	}
});

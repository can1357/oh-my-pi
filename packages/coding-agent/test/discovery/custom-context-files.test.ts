import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { type ContextFile, contextFileCapability } from "@oh-my-pi/pi-coding-agent/capability/context-file";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeWithSettings, loadCapability, resetCapabilityForTests } from "@oh-my-pi/pi-coding-agent/discovery";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { __resetDirsFromEnvForTests, getProjectAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { writeFiles } from "../helpers/tcodingagen30-discovery-context";

/** Linked-worktree shape `vcs.git` resolves without invoking git. */
async function linkWorktree(project: string, worktreeRoot: string): Promise<void> {
	const commonDir = path.join(project, ".git");
	const gitDir = path.join(commonDir, "worktrees", path.basename(worktreeRoot));
	await Promise.all([
		Bun.write(path.join(commonDir, "HEAD"), "ref: refs/heads/main\n"),
		Bun.write(path.join(gitDir, "HEAD"), "ref: refs/heads/feature\n"),
		Bun.write(path.join(gitDir, "commondir"), `${path.relative(gitDir, commonDir)}\n`),
		Bun.write(path.join(worktreeRoot, ".git"), `gitdir: ${path.relative(worktreeRoot, gitDir)}\n`),
	]);
}

describe("contextFiles.extra", () => {
	let state: SettingsTestState;
	let home: TempDir;
	let tmp: TempDir;
	let agentDir = "";

	beforeEach(() => {
		state = beginSettingsTest();
		resetCapabilityForTests();
		home = TempDir.createSync("@omp-extra-ctx-home-");
		tmp = TempDir.createSync("@omp-extra-ctx-");
		process.env.HOME = home.path();
		process.env.USERPROFILE = home.path();
		vi.spyOn(os, "homedir").mockReturnValue(home.path());
		agentDir = home.join(".omp", "agent");
		setAgentDir(agentDir);
	});

	afterEach(async () => {
		resetCapabilityForTests();
		AgentStorage.close();
		restoreSettingsTestState(state);
		__resetDirsFromEnvForTests();
		await Promise.all([home.remove(), tmp.remove()]);
	});

	async function load(extra: string[], cwd = tmp.path(), disabledExtensions: string[] = []): Promise<ContextFile[]> {
		const overrides = { "contextFiles.extra": extra, disabledExtensions };
		initializeWithSettings(await Settings.init({ inMemory: true, cwd, overrides }));
		return (await loadCapability<ContextFile>(contextFileCapability.id, { cwd, disabledExtensions })).items;
	}

	const contents = (items: ContextFile[]) => new Map(items.map(file => [file.path, file.content]));

	const sharedAndLocal: Record<string, string> = { "AGENTS.md": "# shared\n", "AGENTS.local.md": "# personal\n" };

	// [contextFiles.extra, disabledExtensions, loaded basenames]
	test.each<[string[], string[], string[]]>([
		[["AGENTS.local.md"], [], ["AGENTS.md", "AGENTS.local.md"]],
		[[], [], ["AGENTS.md"]],
		[["AGENTS.local.md"], ["context-file:project:AGENTS.local.md"], ["AGENTS.md"]],
	])("extra %p with disabled %p loads %p", async (extra, disabled, expected) => {
		await writeFiles(tmp.path(), sharedAndLocal);

		const items = await load(extra, tmp.path(), disabled);

		expect(Object.fromEntries(items.map(file => [path.basename(file.path), file.content]))).toEqual(
			Object.fromEntries(expected.map(name => [name, sharedAndLocal[name]])),
		);
	});

	test.each<[string, RegExp]>([
		["../AGENTS.local.md", /file names, not paths/],
		["AGENTS.md", /built-in context file/],
	])("rejects %p when settings load", async (entry, error) => {
		const overrides = { "contextFiles.extra": [entry] };
		await expect(Settings.init({ inMemory: true, cwd: tmp.path(), overrides })).rejects.toThrow(error);
	});

	test("keeps a walked workspace copy and the primary checkout copy when they share a depth", async () => {
		const primary = home.join("code", "proj");
		const worktree = home.join("code", "proj-wt");
		await linkWorktree(primary, worktree);
		await writeFiles(home.join("code"), { "AGENTS.local.md": "# ws\n", "proj/AGENTS.local.md": "# primary\n" });

		const byPath = contents(await load(["AGENTS.local.md"], worktree));

		expect(byPath.get(home.join("code", "AGENTS.local.md"))).toBe("# ws\n");
		expect(byPath.get(path.join(primary, "AGENTS.local.md"))).toBe("# primary\n");
	});

	test("loads the primary checkout copy from a linked worktree without importing the primary AGENTS.md", async () => {
		const primary = tmp.join("primary");
		const worktree = tmp.join(".wt", "feature");
		await linkWorktree(primary, worktree);
		await writeFiles(tmp.path(), {
			"primary/AGENTS.md": "# primary shared\n",
			"primary/AGENTS.local.md": "# primary personal\n",
			".wt/feature/AGENTS.md": "# worktree shared\n",
		});

		const byPath = contents(await load(["AGENTS.local.md"], worktree));

		expect(byPath.get(path.join(worktree, "AGENTS.md"))).toBe("# worktree shared\n");
		expect(byPath.get(path.join(primary, "AGENTS.local.md"))).toBe("# primary personal\n");
		expect(byPath.has(path.join(primary, "AGENTS.md"))).toBe(false);
	});

	test("loads a user-agent-dir extra file without shadowing user AGENTS.md", async () => {
		await writeFiles(agentDir, { "AGENTS.md": "# user shared\n", "AGENTS.local.md": "# user personal\n" });
		await writeFiles(tmp.path(), { "AGENTS.md": "# project\n" });

		const items = await load(["AGENTS.local.md"]);
		const userLocal = items.find(file => file.path === path.join(agentDir, "AGENTS.local.md"));

		expect(userLocal?.level).toBe("user");
		expect(userLocal?.content).toBe("# user personal\n");
		expect(contents(items).get(path.join(agentDir, "AGENTS.md"))).toBe("# user shared\n");
	});

	test("a project-configured list does not read the user agent directory", async () => {
		await writeFiles(agentDir, { "secrets.md": "# user secret\n" });
		await writeFiles(tmp.path(), { "secrets.md": "# project file\n" });
		const config = path.join(getProjectAgentDir(tmp.path()), "config.yml");
		await Bun.write(config, "contextFiles:\n  extra:\n    - secrets.md\n");
		initializeWithSettings(await Settings.init({ cwd: tmp.path(), agentDir }));

		const result = await loadCapability<ContextFile>(contextFileCapability.id, { cwd: tmp.path() });

		expect(result.items.map(file => file.path)).toEqual([tmp.join("secrets.md")]);
	});
});

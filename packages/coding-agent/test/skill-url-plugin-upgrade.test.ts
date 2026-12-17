import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as discoveryHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { getActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { dispatchRpcSkillPrompt } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { cleanupTempHome } from "./helpers/temp-home-cleanup";

const SKILL = "upgrade-skill";

describe("a plugin upgrade that replaces the plugin's version directory under a running session", () => {
	let tempDir = "";
	let tempHomeDir = "";
	let originalHome: string | undefined;
	let originalAgentDirEnv: string | undefined;
	let sharedDir: string;
	let sharedAuthStorage: AuthStorage;
	let sharedModelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];
	const extraDirs: string[] = [];

	beforeAll(async () => {
		sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skill-upgrade-shared-"));
		sharedAuthStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
		sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir, "models.yml"));
	});

	afterAll(() => {
		sharedAuthStorage.close();
		removeSyncWithRetries(sharedDir);
	});

	beforeEach(() => {
		discoveryHelpers.clearClaudePluginRootsCache();
		clearFsCache();
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skill-upgrade-project-"));
		originalHome = process.env.HOME;
		originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
		tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skill-upgrade-home-"));
		process.env.HOME = tempHomeDir;
		// Discovery reads `os.homedir()` and the agent dir; left alone they scan the real user's plugins and skills.
		vi.spyOn(os, "homedir").mockReturnValue(tempHomeDir);
		setAgentDir(path.join(tempHomeDir, ".omp", "agent"));
		installPluginVersion("1.0.0");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		discoveryHelpers.clearClaudePluginRootsCache();
		clearFsCache();
		vi.restoreAllMocks();
		if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
		cleanupTempHome(() => ({ tempDir, tempHomeDir, originalHome }))();
		for (const dir of extraDirs.splice(0)) removeSyncWithRetries(dir);
		__resetDirsFromEnvForTests();
	});

	function pluginDir(version: string): string {
		return path.join(tempHomeDir, ".omp", "plugins", "cache", "plugins", `market___upgrade-plugin___${version}`);
	}

	function userRegistryPath(): string {
		return path.join(tempHomeDir, ".omp", "plugins", "installed_plugins.json");
	}

	function projectRegistryPath(projectDir = tempDir): string {
		return path.join(projectDir, ".omp", "plugins", "installed_plugins.json");
	}

	function writeSkill(dir: string, name: string, body: string): void {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: A skill.\n---\n\n${body}\n`);
	}

	function writePluginVersion(version: string, name = SKILL): void {
		const skillDir = path.join(pluginDir(version), "skills", name);
		writeSkill(skillDir, name, `Body of version ${version}.`);
		fs.writeFileSync(path.join(skillDir, "notes.md"), `Notes of version ${version}.\n`);
	}

	function registryEntry(version: string, scope: "user" | "project" = "user", installPath = pluginDir(version)) {
		return [{ scope, installPath, version }];
	}

	function writePlugins(file: string, plugins: Record<string, object>): void {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ version: 2, plugins }));
	}

	function writeRegistry(file: string, version: string, scope: "user" | "project" = "user"): void {
		writePlugins(file, { "upgrade-plugin@market": registryEntry(version, scope) });
	}

	function installPluginVersion(version: string, previous?: string): void {
		writePluginVersion(version);
		writeRegistry(userRegistryPath(), version);
		if (previous) removeSyncWithRetries(pluginDir(previous));
	}

	function otherPluginDir(): string {
		return path.join(tempHomeDir, ".omp", "plugins", "cache", "plugins", "market___other-plugin___1.0.0");
	}

	// The plugin registered first keeps the bare name; upgrades move their entry to the end.
	function writeRegistryWithCollidingPlugin(version: string, upgradedLast = false): void {
		const dir = otherPluginDir();
		writeSkill(path.join(dir, "skills", SKILL), SKILL, "Body of the other plugin.");
		const upgraded = { "upgrade-plugin@market": registryEntry(version) };
		const other = { "other-plugin@market": registryEntry("1.0.0", "user", dir) };
		writePlugins(userRegistryPath(), upgradedLast ? { ...other, ...upgraded } : { ...upgraded, ...other });
	}

	function writeProjectSkill(cwd: string, name: string, body: string): void {
		writeSkill(path.join(cwd, ".omp", "skills", name), name, body);
	}

	/** Another directory to run a session in, removed after the test. */
	function makeExtraDir(prefix: string): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		extraDirs.push(dir);
		return dir;
	}

	/** What `omp plugin uninstall` leaves on disk: the plugin unregistered and its directory deleted. */
	function uninstallPlugin(version: string): void {
		writePlugins(userRegistryPath(), {});
		removeSyncWithRetries(pluginDir(version));
	}

	function skillsSettings(): Settings {
		return Settings.isolated({
			"skills.enabled": true,
			"skills.enableClaudeProject": false,
		});
	}

	async function startSession(
		options: { skills?: AgentSession["skills"]; cwd?: string; mock?: MockModel } = {},
	): Promise<AgentSession> {
		const cwd = options.cwd ?? tempDir;
		const { mock } = options;
		if (mock) vi.spyOn(sharedModelRegistry, "getApiKey").mockResolvedValue("test-key");
		const { session } = await sdkModule.createAgentSession({
			cwd,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(cwd),
			model: mock?.model,
			modelRegistry: sharedModelRegistry,
			settings: skillsSettings(),
			...(options.skills ? { skills: [...options.skills] } : {}),
		});
		sessions.push(session);
		if (mock) vi.spyOn(session.agent, "streamFn").mockImplementation(mock.stream);
		return session;
	}

	/** The `read` tool's text for `url`, or its error message when the read fails. */
	async function readText(session: AgentSession, url = `skill://${SKILL}`): Promise<string> {
		try {
			const result = await session.getToolByName("read")!.execute(`read-${url}`, { path: url });
			return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	/** Counts process-wide cache clears, one per rediscovery pass. */
	function countRediscoveries() {
		return vi.spyOn(discoveryHelpers, "clearPluginRootsAndCaches");
	}

	function skillEntry(session: AgentSession, name = SKILL) {
		return session.skills.find(entry => entry.name === name)!;
	}

	function copiedResolver(session: AgentSession) {
		const skills = session.skills;
		const toolSession = { skills, skillRediscoveryHost: () => session.skillRediscoveryHost() };
		const handler = new SkillProtocolHandler();
		return (url = `skill://${SKILL}`) =>
			handler.resolve(parseInternalUrl(url), { skills, session: toolSession as unknown as ToolSession });
	}

	async function expectVersion(session: AgentSession, version: string): Promise<void> {
		expect(await readText(session)).toContain(`Body of version ${version}.`);
		expect(await readText(session, `skill://${SKILL}/notes.md`)).toContain(`Notes of version ${version}.`);
		expect(skillEntry(session)?.filePath.startsWith(pluginDir(version))).toBe(true);
	}

	it.each(["deleted", "retained", "observed elsewhere", "inherited"] as const)(
		"re-points a running skill list after upgrade (%s)",
		async scenario => {
			const parent = await startSession();
			const session = scenario === "inherited" ? await startSession({ skills: parent.skills }) : parent;
			expect(await readText(session)).toContain("Body of version 1.0.0.");
			installPluginVersion("2.0.0", scenario === "deleted" || scenario === "inherited" ? "1.0.0" : undefined);
			if (scenario === "observed elsewhere") await startSession({ cwd: makeExtraDir("pi-skill-upgrade-other-") });
			const rediscoveries = countRediscoveries();
			await expectVersion(session, "2.0.0");
			if (scenario === "inherited") expect(rediscoveries).toHaveBeenCalledTimes(1);
		},
	);

	it("a fixed list whose plugin was uninstalled rediscovers once, then reports the skill as unknown", async () => {
		const parent = await startSession();
		const child = await startSession({ skills: parent.skills });

		uninstallPlugin("1.0.0");
		const rediscoveries = countRediscoveries();

		for (let attempt = 0; attempt < 3; attempt++) {
			expect(await readText(child)).toContain(`Unknown skill: ${SKILL}`);
		}
		expect(child.skills.some(entry => entry.name === SKILL)).toBe(false);
		expect(rediscoveries).toHaveBeenCalledTimes(1);
	});

	it("a fixed list re-points only the skill whose file is gone and keeps the inherited skills that still exist", async () => {
		writeProjectSkill(tempDir, "kept-skill", "Parent's copy.");
		// A worktree subagent runs in another cwd; its own discovery finds a same-named project skill.
		const worktreeDir = makeExtraDir("pi-skill-upgrade-worktree-");
		writeProjectSkill(worktreeDir, "kept-skill", "Worktree's copy.");
		const parent = await startSession();
		const inherited = parent.skills.find(entry => entry.name === "kept-skill")!;
		const child = await startSession({ skills: parent.skills, cwd: worktreeDir });

		installPluginVersion("2.0.0", "1.0.0");

		expect(await readText(child)).toContain("Body of version 2.0.0.");
		expect(child.skills.find(entry => entry.name === "kept-skill")?.filePath).toBe(inherited.filePath);
		expect(await readText(child, "skill://kept-skill")).toContain("Parent's copy.");
	});

	// If this regresses, a skill a subagent's creator hid (an extension-hidden or allowlist-omitted autoload skill)
	// reappears in the subagent's prompt once a plugin upgrade re-points it.
	it("a fixed list keeps a re-pointed skill unlisted when its creator hid it", async () => {
		const parent = await startSession();
		const child = await startSession({
			skills: parent.skills.map(entry => (entry.name === SKILL ? { ...entry, hide: true } : entry)),
		});
		const listing = `- ${SKILL}: `;
		expect(parent.systemPrompt.join("\n")).toContain(listing);
		expect(child.systemPrompt.join("\n")).not.toContain(listing);

		installPluginVersion("2.0.0", "1.0.0");

		await expectVersion(child, "2.0.0");
		expect(skillEntry(child).hide).toBe(true);
		expect(child.systemPrompt.join("\n")).not.toContain(listing);
	});

	it("a fixed list re-points a skill whose file is gone only to an install of the same plugin", async () => {
		// The plugin is installed for the parent's project only; the worktree subagent's own discovery
		// cannot see it, but finds a same-named project skill with other instructions.
		writePlugins(userRegistryPath(), {});
		writeRegistry(projectRegistryPath(), "1.0.0", "project");
		const worktreeDir = makeExtraDir("pi-skill-upgrade-worktree-");
		writeProjectSkill(worktreeDir, SKILL, "Worktree's copy.");
		const parent = await startSession();
		const child = await startSession({ skills: parent.skills, cwd: worktreeDir });

		writePluginVersion("2.0.0");
		writeRegistry(projectRegistryPath(), "2.0.0", "project");
		removeSyncWithRetries(pluginDir("1.0.0"));

		const text = await readText(child);
		expect(text).not.toContain("Worktree's copy.");
		expect(text).toContain(`Unknown skill: ${SKILL}`);
		expect(child.skills.some(entry => entry.name === SKILL)).toBe(false);
	});

	// Windows reports ENOENT for a path below a regular file, so there is no "cannot be checked" case there.
	it.skipIf(process.platform === "win32")(
		"a fixed list keeps a skill whose file cannot be checked: only a missing file counts as gone",
		async () => {
			// Every stat of a path below a regular file fails with ENOTDIR, not ENOENT.
			const notADirectory = path.join(tempDir, "not-a-directory");
			fs.writeFileSync(notADirectory, "");
			const unchecked = {
				name: "unchecked-skill",
				description: "A skill whose file cannot be checked.",
				filePath: path.join(notADirectory, "SKILL.md"),
				baseDir: notADirectory,
				source: "custom:user",
			};
			const parent = await startSession();
			const child = await startSession({ skills: [...parent.skills, unchecked] });

			installPluginVersion("2.0.0", "1.0.0");

			expect(await readText(child)).toContain("Body of version 2.0.0.");
			expect(child.skills.some(entry => entry.name === "unchecked-skill")).toBe(true);
		},
	);

	it("a registry path that cannot be checked counts as absent and leaves the other registries' plugins loaded", async () => {
		// Every stat below a regular file fails with ENOTDIR, so the Claude registry cannot be checked.
		fs.writeFileSync(path.join(tempHomeDir, ".claude"), "");
		const session = await startSession();

		expect(await readText(session)).toContain("Body of version 1.0.0.");
	});

	it.each([true, false])(
		"a /skill: invocation loads the upgraded body (old directory retained=%s)",
		async retained => {
			const session = await startSession();
			const skill = skillEntry(session);
			installPluginVersion("2.0.0", retained ? undefined : "1.0.0");
			const built = await session.buildUserSkillPrompt(skill, { args: "" });
			expect(built.message).toContain("Body of version 2.0.0.");
			expect(built.details.path.startsWith(pluginDir("2.0.0"))).toBe(true);
		},
	);

	it("updates the next ordinary prompt after an external upgrade even when the previous files remain", async () => {
		const mock = createMockModel({
			responses: [{ content: ["Done."] }, { content: ["OK."] }, { content: ["Done."] }],
		});
		const session = await startSession({ mock });
		expect(session.systemPrompt.join("\n")).toContain(SKILL);
		writePluginVersion("2.0.0", "renamed-skill");
		writeRegistry(userRegistryPath(), "2.0.0");

		await session.prompt("hello");
		const advertised = mock.calls[0].context.systemPrompt?.join("\n");
		expect(advertised).toContain("renamed-skill");
		expect(advertised).not.toContain(SKILL);
		expect(skillEntry(session)).toBeUndefined();

		const refreshes = countRediscoveries();
		await session.prompt("continue");
		expect(refreshes).not.toHaveBeenCalled();

		writePlugins(userRegistryPath(), {});
		// A reload that reads the registry proposes the new skill list for the head: with a cold cache
		// it folds at once, so the prompt drops the skill the registry no longer has.
		discoveryHelpers.clearPluginRootsAndCaches();
		await session.refreshSkills();
		expect(session.systemPrompt.join("\n")).not.toContain("renamed-skill");
		await session.prompt("finish");
		expect(mock.calls[2].context.systemPrompt?.join("\n")).not.toContain("renamed-skill");
		expect(skillEntry(session, "renamed-skill")).toBeUndefined();
	});

	it("refreshes a same-version reinstall even when the registry has the same length and paths", async () => {
		const mock = createMockModel({ responses: [{ content: ["Done."] }] });
		const session = await startSession({ mock });
		const existing = skillEntry(session);
		writeSkill(existing.baseDir, "new-command", "New instructions.");
		const replacement = `${userRegistryPath()}.tmp`;
		writeRegistry(replacement, "1.0.0");
		fs.renameSync(replacement, userRegistryPath());

		await session.prompt("hello");
		const advertised = mock.calls[0].context.systemPrompt?.join("\n");
		expect(advertised).toContain("new-command");
		expect(advertised).not.toContain(SKILL);
	});

	it("picks up a first project registry without widening a fixed skill list", async () => {
		const mock = createMockModel({ responses: [{ content: ["Done."] }, { content: ["Done."] }] });
		const session = await startSession({ mock });
		const fixed = await startSession({ mock, skills: session.skills });
		writePluginVersion("2.0.0", "project-only");
		writeRegistry(projectRegistryPath(), "2.0.0", "project");

		await session.prompt("hello");
		await fixed.prompt("hello");
		expect(mock.calls[0].context.systemPrompt?.join("\n")).toContain("project-only");
		expect(mock.calls[1].context.systemPrompt?.join("\n")).not.toContain("project-only");
		expect(skillEntry(fixed).filePath).toContain("1.0.0");
	});

	it.each([false, true])(
		"picks up a new project registry above the session cwd (existing ancestor registry=%s)",
		async hasAncestorRegistry => {
			const projectDir = path.join(tempDir, "proj");
			const cwd = path.join(projectDir, "subdir");
			fs.mkdirSync(cwd, { recursive: true });
			if (hasAncestorRegistry) {
				writePluginVersion("2.0.0", "ancestor-only");
				writeRegistry(projectRegistryPath(), "2.0.0", "project");
			}

			const mock = createMockModel({ responses: [{ content: ["Done."] }] });
			const session = await startSession({ cwd, mock });
			const initial = session.systemPrompt.join("\n");
			expect(initial).not.toContain("project-only");
			if (hasAncestorRegistry) expect(initial).toContain("ancestor-only");

			writePluginVersion("3.0.0", "project-only");
			writeRegistry(projectRegistryPath(projectDir), "3.0.0", "project");

			await session.prompt("hello");
			const advertised = mock.calls[0].context.systemPrompt?.join("\n");
			expect(advertised).toContain("project-only");
			expect(advertised).not.toContain("ancestor-only");
		},
	);

	it("a /skill: invocation of a skill the upgrade dropped fails as unknown instead of reading the old version", async () => {
		const session = await startSession();
		const skill = skillEntry(session);

		// 2.0.0 renames the skill; the 1.0.0 directory stays (another scope or a retained install).
		writePluginVersion("2.0.0", "renamed-skill");
		writeRegistry(userRegistryPath(), "2.0.0");

		await expect(session.buildUserSkillPrompt(skill, { args: "" })).rejects.toThrow(`Unknown skill: ${SKILL}`);
		expect(await readText(session)).toContain(`Unknown skill: ${SKILL}`);
	});

	it.each([true, false])(
		"a dropped skill does not fall through to a same-named plugin (old directory retained=%s)",
		async retained => {
			writeRegistryWithCollidingPlugin("1.0.0");
			const session = await startSession();
			const skill = skillEntry(session);
			const resolve = copiedResolver(session);
			expect(await readText(session)).toContain("Body of version 1.0.0.");
			writePluginVersion("2.0.0", "renamed-skill");
			writeRegistryWithCollidingPlugin("2.0.0");
			if (!retained) {
				removeSyncWithRetries(pluginDir("1.0.0"));
				expect(await readText(session)).toContain(`Unknown skill: ${SKILL}`);
			}
			await expect(session.buildUserSkillPrompt(skill, { args: "" })).rejects.toThrow(`Unknown skill: ${SKILL}`);
			expect(skillEntry(session)?.filePath.startsWith(otherPluginDir())).toBe(true);
			if (retained) await expect(resolve()).rejects.toThrow(`Unknown skill: ${SKILL}`);
		},
	);

	it("an upgrade that leaves another plugin's same-named skill the bare name still serves the new version", async () => {
		writeRegistryWithCollidingPlugin("1.0.0");
		const session = await startSession();
		const skill = skillEntry(session);
		const child = await startSession({ skills: session.skills });
		// A tool session copied before the upgrade keeps the old list in `context.skills`.
		const resolve = copiedResolver(session);

		installPluginVersion("2.0.0", "1.0.0");
		writeRegistryWithCollidingPlugin("2.0.0", true);

		// The first lookup rediscovers; the second finds the session's list moved on.
		for (let attempt = 0; attempt < 2; attempt++) {
			const resource = await resolve(`skill://${SKILL}/notes.md`);
			expect(resource.content).toContain("Notes of version 2.0.0.");
		}
		// The rediscovery gave the other plugin's skill the bare name; the upgraded one is namespaced.
		expect(session.skills.find(entry => entry.name === SKILL)?.filePath.startsWith(otherPluginDir())).toBe(true);
		const built = await session.buildUserSkillPrompt(skill, { args: "" });
		expect(built.message).toContain("Body of version 2.0.0.");
		// A fixed list re-points the entry under the name it already lists, so later reads by that name keep working.
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(await readText(child)).toContain("Body of version 2.0.0.");
		}
	});

	it("a new version that gives the skill's name to another folder serves that folder, not the renamed old one", async () => {
		const session = await startSession();
		const skill = skillEntry(session);

		// 2.0.0 renames the skill in its old folder and gives its name to a skill in a new folder.
		for (const [folder, name, body] of [
			[SKILL, "renamed-skill", "Body of the renamed folder."],
			["moved-skill", SKILL, "Body of the moved skill."],
		]) {
			writeSkill(path.join(pluginDir("2.0.0"), "skills", folder), name, body);
		}
		writeRegistry(userRegistryPath(), "2.0.0");
		removeSyncWithRetries(pluginDir("1.0.0"));

		const built = await session.buildUserSkillPrompt(skill, { args: "" });
		expect(built.message).toContain("Body of the moved skill.");
	});

	it("a project-scope upgrade moves the project's session and leaves a session outside the project alone", async () => {
		// Both scopes share the 1.0.0 cache directory; the project upgrade keeps it for the user scope.
		writeRegistry(projectRegistryPath(), "1.0.0", "project");
		const projectSession = await startSession();
		const userSession = await startSession({ cwd: makeExtraDir("pi-skill-upgrade-outside-") });
		expect(await readText(projectSession)).toContain("Body of version 1.0.0.");
		expect(await readText(userSession)).toContain("Body of version 1.0.0.");

		writePluginVersion("2.0.0");
		writeRegistry(projectRegistryPath(), "2.0.0", "project");
		const rediscoveries = countRediscoveries();

		expect(await readText(projectSession)).toContain("Body of version 2.0.0.");
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(await readText(userSession)).toContain("Body of version 1.0.0.");
		}
		expect(rediscoveries).toHaveBeenCalledTimes(1);
	});

	it("a skill:// resolve whose target is deleted by an upgrade after the stale check reads the new version", async () => {
		const session = await startSession();
		const resolve = copiedResolver(session);
		expect((await resolve()).content).toContain("Body of version 1.0.0.");

		// The first superseded check answers from the registry as it was; the upgrade then publishes
		// 2.0.0 and deletes 1.0.0 before resolve reads the path that check accepted.
		const isSuperseded = discoveryHelpers.isSupersededPluginPath;
		let upgraded = false;
		vi.spyOn(discoveryHelpers, "isSupersededPluginPath").mockImplementation(async (...args) => {
			const superseded = await isSuperseded(...args);
			if (!upgraded) {
				upgraded = true;
				installPluginVersion("2.0.0", "1.0.0");
			}
			return superseded;
		});

		const resource = await resolve();
		expect(upgraded).toBe(true);
		expect(resource.content).toContain("Body of version 2.0.0.");
		expect(resource.sourcePath?.startsWith(pluginDir("2.0.0"))).toBe(true);
	});

	it("concurrent reads after the upgrade share one rediscovery", async () => {
		const session = await startSession();

		installPluginVersion("2.0.0", "1.0.0");
		const rediscoveries = countRediscoveries();

		const texts = await Promise.all(Array.from({ length: 5 }, () => readText(session)));
		for (const text of texts) expect(text).toContain("Body of version 2.0.0.");
		expect(rediscoveries).toHaveBeenCalledTimes(1);
	});

	it("a missing file inside a skill that still exists is not found without a rediscovery", async () => {
		const session = await startSession();
		const rediscoveries = countRediscoveries();

		expect(await readText(session, `skill://${SKILL}/missing.md`)).toContain("File not found");
		expect(rediscoveries).not.toHaveBeenCalled();
	});

	it.each([true, false])(
		"a new skill joins its owner without changing another published list (sole owner=%s)",
		async soleOwner => {
			const owner = await startSession();
			const published = soleOwner ? owner : await startSession({ cwd: makeExtraDir("pi-skill-other-") });
			expect(owner.skills.some(entry => entry.name === "new-skill")).toBe(false);
			expect(getActiveSkills()).toBe(published.skills);
			writeProjectSkill(tempDir, "new-skill", "Body of the new skill.");
			expect(await readText(owner, "skill://new-skill")).toContain("Body of the new skill.");
			expect(skillEntry(owner, "new-skill")?.filePath).toContain(path.join("new-skill", "SKILL.md"));
			expect(getActiveSkills()).toBe(published.skills);
		},
	);

	it("a name no skill owns rediscovers at most once per interval", async () => {
		const session = await startSession();
		const skills = session.skills;
		const rediscoveries = countRediscoveries();
		const start = Date.now();
		try {
			setSystemTime(start);
			for (let attempt = 0; attempt < 3; attempt++) {
				expect(await readText(session, "skill://no-such-skill")).toContain("Unknown skill: no-such-skill");
			}
			expect(rediscoveries).toHaveBeenCalledTimes(1);
			// A pass that found no new skill keeps the list (and the prompt built from it).
			expect(session.skills).toBe(skills);

			// Within the interval a skill created since the last pass is not seen yet; once it passes, it is.
			writeProjectSkill(tempDir, "no-such-skill", "Created after the miss.");
			setSystemTime(start + 1_999);
			expect(await readText(session, "skill://no-such-skill")).toContain("Unknown skill: no-such-skill");
			setSystemTime(start + 2_000);
			expect(await readText(session, "skill://no-such-skill")).toContain("Created after the miss.");
			expect(rediscoveries).toHaveBeenCalledTimes(2);
		} finally {
			setSystemTime();
		}
	});

	it("a miss on an unknown skill name does not rebuild the base system prompt for on-disk rule edits", async () => {
		fs.writeFileSync(path.join(tempDir, "AGENTS.md"), "Project note version one.");
		const session = await startSession();
		const basePrompt = session.baseSystemPrompt;
		expect(basePrompt.join("\n")).toContain("Project note version one.");
		fs.writeFileSync(path.join(tempDir, "AGENTS.md"), "Project note version two.");
		writeProjectSkill(tempDir, "skill-added-since-start", "Added after the session started.");
		expect(await readText(session, "skill://no-such-skill")).toContain("Unknown skill: no-such-skill");
		expect(await readText(session, "skill://skill-added-since-start")).toContain("Added after the session started.");
		expect(session.baseSystemPrompt).toEqual(basePrompt);
	});

	it("a copied list resolves a namespaced skill the holder's current list gained, and bare paths in the older skill", async () => {
		const skill = (name: string, dir: string): AgentSession["skills"][number] => ({
			name,
			description: `${name} skill.`,
			filePath: path.join(dir, "SKILL.md"),
			baseDir: dir,
			source: "project",
		});
		const firstDir = path.join(tempDir, "first", "calendar");
		const secondDir = path.join(tempDir, "second", "calendar");
		fs.mkdirSync(firstDir, { recursive: true });
		fs.mkdirSync(secondDir, { recursive: true });
		fs.writeFileSync(path.join(firstDir, "SKILL.md"), "First calendar skill.\n");
		fs.writeFileSync(path.join(firstDir, "notes.md"), "First calendar notes.\n");
		fs.writeFileSync(path.join(secondDir, "SKILL.md"), "Second calendar skill.\n");
		const bare = skill("calendar", firstDir);
		const captured = [bare];
		const current = [bare, skill("calendar/calendar", secondDir)];
		const toolSession = { skills: captured, skillRediscoveryHost: () => ({ skills: current }) };
		const context = { skills: captured, session: toolSession as unknown as ToolSession };
		const handler = new SkillProtocolHandler();

		const namespaced = await handler.resolve(parseInternalUrl("skill://calendar/calendar"), context);
		expect(namespaced.content).toContain("Second calendar skill.");
		const inside = await handler.resolve(parseInternalUrl("skill://calendar/notes.md"), context);
		expect(inside.content).toContain("First calendar notes.");
	});

	it("lookups through a copy of the skill list taken before the upgrade rediscover once", async () => {
		const session = await startSession();
		// A tool session copied before the upgrade (as a spread copy of the primary's) keeps the old
		// list in `context.skills` while its rediscovery host is the live session.
		const resolve = copiedResolver(session);

		installPluginVersion("2.0.0", "1.0.0");
		const rediscoveries = countRediscoveries();

		for (let attempt = 0; attempt < 3; attempt++) {
			const resource = await resolve();
			expect(resource.content).toContain("Body of version 2.0.0.");
		}
		expect(rediscoveries).toHaveBeenCalledTimes(1);
	});

	it("a skill entry held from before two upgrades is rediscovered, not read from the first upgrade's deleted dir", async () => {
		const session = await startSession();
		const original = skillEntry(session);

		installPluginVersion("2.0.0", "1.0.0");
		expect(await readText(session)).toContain("Body of version 2.0.0.");
		installPluginVersion("3.0.0", "2.0.0");

		const built = await session.buildUserSkillPrompt(original, { args: "" });
		expect(built.message).toContain("Body of version 3.0.0.");
		expect(built.details.path.startsWith(pluginDir("3.0.0"))).toBe(true);
	});

	it("an RPC prompt command with /skill: after the upgrade sends the new version", async () => {
		const session = await startSession();
		installPluginVersion("2.0.0", "1.0.0");

		// Only the turn is stubbed (there is no model to run): it records the message and admits it.
		const sent: Array<{ content: unknown; path: unknown }> = [];
		vi.spyOn(session, "promptCustomMessage").mockImplementation(async (message, options) => {
			const details = message.details;
			const readPath = details && typeof details === "object" && "path" in details ? details.path : undefined;
			sent.push({ content: message.content, path: readPath });
			options?.onPromptAdmitted?.();
			return true;
		});
		const results = new RpcPromptResults(
			{ isStreaming: false, hasAdmittedSubmission: false, queuedMessageCount: 0, isRunActive: false },
			() => {},
		);
		const result = await dispatchRpcSkillPrompt({
			ticket: results.begin("cmd-upgrade"),
			results,
			session,
			message: `/skill:${SKILL}`,
			streamingBehavior: undefined,
			onError: error => {
				throw error;
			},
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
		});

		expect(result).toEqual({ agentInvoked: true });
		expect(sent).toHaveLength(1);
		expect(sent[0].content).toContain("Body of version 2.0.0.");
		expect(String(sent[0].path).startsWith(pluginDir("2.0.0"))).toBe(true);
	});

	it("a subagent spawned with an autoload skill after the upgrade receives the new version", async () => {
		const parent = await startSession();
		const skill = skillEntry(parent);

		installPluginVersion("2.0.0", "1.0.0");

		// The child is a real session with the parent's list, fixed, as the executor creates it; only its
		// turn is stubbed (there is no model to run), ending at once with a successful yield.
		const child = await startSession({ skills: parent.skills });
		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		vi.spyOn(child, "subscribe").mockImplementation(listener => {
			listeners.push(listener);
			return () => listeners.splice(listeners.indexOf(listener), 1);
		});
		vi.spyOn(child, "prompt").mockImplementation(async () => {
			for (const listener of listeners) {
				listener({
					type: "tool_execution_end",
					toolCallId: "tool-1",
					toolName: "yield",
					result: { content: [{ type: "text", text: "done" }], details: { status: "success", data: {} } },
					isError: false,
				});
			}
			return true;
		});
		const sendCustomMessage = vi.spyOn(child, "sendCustomMessage").mockResolvedValue(true);
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: child,
			extensionsResult: {} as sdkModule.CreateAgentSessionResult["extensionsResult"],
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		});

		await runSubprocess({
			cwd: tempDir,
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "do work",
			index: 0,
			id: "upgrade-subagent",
			settings: skillsSettings(),
			modelRegistry: sharedModelRegistry,
			enableLsp: false,
			skills: [...parent.skills],
			autoloadSkills: [skill],
		});

		expect(sendCustomMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: expect.stringContaining("Body of version 2.0.0."),
				details: expect.objectContaining({ path: expect.stringContaining(pluginDir("2.0.0")) }),
			}),
			{ triggerTurn: false },
		);
	});
});

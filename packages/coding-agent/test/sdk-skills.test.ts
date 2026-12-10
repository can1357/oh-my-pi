import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getProjectManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { cfgSkillsCustomDirectories } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { type CreateAgentSessionOptions, createAgentSession, type Skill } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { cleanupTempHome } from "./helpers/temp-home-cleanup";

function skillsSettings(extra: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"skills.enabled": true,
		"skills.enableClaudeProject": false,
		"skills.enablePiUser": false,
		"skills.enablePiProject": true,
		...extra,
	});
}

function writeSkill(dir: string, name: string, body = "body"): void {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} test skill\n---\n${body}\n`);
}

function createExtensionSkill(packageDir: string, skillName: string): void {
	writeSkill(path.join(packageDir, "skills", skillName), skillName);
	fs.writeFileSync(
		path.join(packageDir, "package.json"),
		JSON.stringify({ name: path.basename(packageDir), omp: { extensions: ["./extension.ts"] } }),
	);
	fs.writeFileSync(path.join(packageDir, "extension.ts"), "export default function extension() {}\n");
}

const hasSkill = (skills: readonly Skill[], name: string) => skills.some(skill => skill.name === name);

describe("createAgentSession skills option", () => {
	it("loads skillPaths when skills is [] (the --no-skills case)", async () => {
		const explicitDir = path.join(os.tmpdir(), `pi-explicit-skill-${Math.random().toString(36).slice(2)}`);
		writeSkill(explicitDir, "demo-explicit", "explicit body");
		try {
			const session = await createSession({ skills: [], skillPaths: [explicitDir] });
			expect(session.skills.map(skill => skill.name)).toEqual(["demo-explicit"]);
		} finally {
			removeSyncWithRetries(explicitDir);
		}
	});

	it("lets a skillPaths skill replace a supplied skill of the same name", async () => {
		const explicitDir = path.join(os.tmpdir(), `pi-explicit-dup-${Math.random().toString(36).slice(2)}`);
		writeSkill(explicitDir, "demo-dup", "explicit body");
		try {
			const supplied: Skill = {
				name: "demo-dup",
				description: "supplied",
				filePath: "/elsewhere/SKILL.md",
				baseDir: "/elsewhere",
				source: "custom:user",
			};
			const session = await createSession({ skills: [supplied], skillPaths: [explicitDir] });
			const matches = session.skills.filter(skill => skill.name === "demo-dup");
			expect(matches).toHaveLength(1);
			expect(matches[0]!.filePath).not.toBe(supplied.filePath);
		} finally {
			removeSyncWithRetries(explicitDir);
		}
	});

	it("keeps skillPaths loaded across a reloadSkills rediscovery", async () => {
		const explicitDir = path.join(os.tmpdir(), `pi-explicit-reload-${Math.random().toString(36).slice(2)}`);
		writeSkill(explicitDir, "demo-reload", "explicit body");
		try {
			const session = await createSession({ skillPaths: [explicitDir] });
			await session.reloadSkills();
			expect(hasSkill(session.skills, "demo-reload")).toBe(true);
		} finally {
			removeSyncWithRetries(explicitDir);
		}
	});

	let tempDir: string;
	let tempHomeDir = "";
	let originalHome: string | undefined;
	// A prebuilt registry skips createAgentSession's online model refresh, which would
	// otherwise serialize the capability scans (~340ms/call vs ~24ms/call).
	let sharedDir: string;
	let sharedAuthStorage: AuthStorage;
	let sharedModelRegistry: ModelRegistry;

	beforeAll(async () => {
		sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sdk-skills-shared-"));
		sharedAuthStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
		sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir, "models.yml"));
	});

	afterAll(() => {
		sharedAuthStorage.close();
		removeSyncWithRetries(sharedDir);
	});

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-sdk-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const projectSkills = path.join(tempDir, ".omp", "skills");
		writeSkill(path.join(projectSkills, "test-skill"), "test-skill");
		const externalSkillDir = path.join(tempDir, "external-symlinked-skill");
		writeSkill(externalSkillDir, "symlinked-skill");
		fs.symlinkSync(externalSkillDir, path.join(projectSkills, "symlinked-skill-link"), "dir");
		originalHome = process.env.HOME;
		tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sdk-home-"));
		process.env.HOME = tempHomeDir;
		fs.mkdirSync(path.join(tempHomeDir, ".omp", "agent", "skills"), { recursive: true });
	});

	// Every session binds process state (discovery toggles, effects, the shared-LSP mode) until disposed.
	const sessions: AgentSession[] = [];
	async function createSession(options: Partial<CreateAgentSessionOptions> = {}): Promise<AgentSession> {
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			modelRegistry: sharedModelRegistry,
			settings: skillsSettings(),
			...options,
		});
		sessions.push(session);
		return session;
	}
	const removeTempHome = cleanupTempHome(() => ({ tempDir, tempHomeDir, originalHome }));
	let previousAgentDir: string | undefined;

	/** Points the process agent dir at the temp home, as managed skills write there. */
	function useHomeAgentDir(): string {
		previousAgentDir = getAgentDir();
		const agentDir = path.join(tempHomeDir, ".omp", "agent");
		setAgentDir(agentDir);
		return agentDir;
	}

	afterEach(async () => {
		for (const session of sessions.splice(0)) {
			if (!session.isDisposed) await session.dispose();
		}
		if (previousAgentDir) setAgentDir(previousAgentDir);
		previousAgentDir = undefined;
		removeTempHome();
	});

	it("discovers project and symlinked skills even when the user skills directory is missing", async () => {
		const userAgentDir = path.join(tempHomeDir, ".omp", "agent");
		removeSyncWithRetries(path.join(userAgentDir, "skills"));
		fs.writeFileSync(path.join(userAgentDir, "placeholder.txt"), "placeholder");

		const session = await createSession();
		expect(hasSkill(session.skills, "test-skill")).toBe(true);
		expect(hasSkill(session.skills, "symlinked-skill")).toBe(true);
	});

	it("SDK invocation root scope isolates disabled discovery and merges normal discovery", async () => {
		const explicitPackage = path.join(tempDir, "sdk-explicit-extension");
		const settingsPackage = path.join(tempDir, "sdk-settings-extension");
		const pluginsDir = path.join(tempHomeDir, ".omp", "plugins");
		createExtensionSkill(explicitPackage, "sdk-explicit-skill");
		createExtensionSkill(settingsPackage, "sdk-settings-skill");
		createExtensionSkill(path.join(pluginsDir, "node_modules", "sdk-installed-extension"), "sdk-installed-skill");
		fs.writeFileSync(
			path.join(pluginsDir, "package.json"),
			JSON.stringify({ name: "omp-plugins", dependencies: { "sdk-installed-extension": "1.0.0" } }),
		);
		const base: Partial<CreateAgentSessionOptions> = {
			agentDir: useHomeAgentDir(),
			additionalExtensionPaths: [explicitPackage],
			enableMCP: false,
			enableLsp: false,
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
		};

		const isolated = await createSession({
			...base,
			settings: skillsSettings({ extensions: [settingsPackage] }),
			disableExtensionDiscovery: true,
		});
		const isolatedNames = isolated.skills.map(skill => skill.name);
		expect(isolatedNames).toContain("sdk-explicit-skill");
		expect(isolatedNames).not.toEqual(expect.arrayContaining(["sdk-settings-skill", "sdk-installed-skill"]));
		await isolated.dispose();

		const merged = await createSession({ ...base, settings: skillsSettings({ extensions: [settingsPackage] }) });
		expect(merged.skills.map(skill => skill.name)).toEqual(
			expect.arrayContaining(["sdk-explicit-skill", "sdk-settings-skill"]),
		);
	});

	it("refreshSkills reloads project skills on an existing session", async () => {
		const session = await createSession();
		const runtimeSkillDir = path.join(tempDir, ".omp", "skills", "runtime-added-skill");
		writeSkill(runtimeSkillDir, "runtime-added-skill");
		expect(hasSkill(session.skills, "runtime-added-skill")).toBe(false);

		await session.refreshSkills();
		expect(hasSkill(session.skills, "runtime-added-skill")).toBe(true);

		removeSyncWithRetries(runtimeSkillDir);
		await session.refreshSkills();
		expect(hasSkill(session.skills, "runtime-added-skill")).toBe(false);
	});

	it("a live skills.customDirectories edit exposes the directory's skills without restart", async () => {
		const settings = skillsSettings();
		const session = await createSession({ settings });
		const customDir = path.join(tempDir, "live-custom-skills");
		writeSkill(path.join(customDir, "live-custom-skill"), "live-custom-skill");
		expect(hasSkill(session.skills, "live-custom-skill")).toBe(false);

		// Command pickers (TUI autocomplete, RPC/ACP) rebuild on this notification.
		const skillAnnounced = Promise.withResolvers<void>();
		const unsubscribe = session.subscribeCommandMetadataChanged(() => {
			if (hasSkill(session.skills, "live-custom-skill")) skillAnnounced.resolve();
		});
		cfgSkillsCustomDirectories.set(settings, [customDir]);
		await skillAnnounced.promise;
		unsubscribe();

		expect(session.systemPrompt.join("\n")).toContain("live-custom-skill");
	});

	/** Asserts `name` is registered live, readable via skill://, and kept out of the cached prompt. */
	async function expectHotRegistered(session: AgentSession, name: string, heading: string): Promise<void> {
		expect(hasSkill(session.skills, name)).toBe(true);
		expect(hasSkill(getActiveSkills(), name)).toBe(true);
		// The prompt keeps its skill list so the cache prefix survives; the next user prompt carries a notice.
		expect(session.agent.state.systemPrompt.join("\n")).not.toContain(name);
		const read = await session.getToolByName("read")!.execute("read-skill", { path: `skill://${name}` });
		expect(read.content.some(part => part.type === "text" && part.text.includes(heading))).toBe(true);
	}

	it("manage_skill hot-registers managed skills in the active session", async () => {
		const session = await createSession({
			agentDir: useHomeAgentDir(),
			settings: skillsSettings({ "autolearn.enabled": true }),
		});
		let metadataChanges = 0;
		session.subscribeCommandMetadataChanged(() => {
			metadataChanges++;
		});
		const manageSkill = session.getToolByName("manage_skill")!;
		await manageSkill.execute("manage-skill-create", {
			action: "create",
			name: "runtime-managed-skill",
			description: "Created by manage_skill during the session.",
			body: "# Runtime Managed Skill\n\nUse this immediately.",
		});
		await expectHotRegistered(session, "runtime-managed-skill", "# Runtime Managed Skill");
		expect(metadataChanges).toBe(1);

		await manageSkill.execute("manage-skill-delete", { action: "delete", name: "runtime-managed-skill" });
		expect(hasSkill(session.skills, "runtime-managed-skill")).toBe(false);
		expect(hasSkill(getActiveSkills(), "runtime-managed-skill")).toBe(false);
		expect(metadataChanges).toBe(2);
		await expect(
			session.getToolByName("read")!.execute("read-deleted", { path: "skill://runtime-managed-skill" }),
		).rejects.toThrow(/Unknown skill/);
	});

	it("does not delete a project-managed skill shadowed by an explicit skill path", async () => {
		const agentDir = useHomeAgentDir();
		const name = "explicit-shadow";
		const managedDir = path.join(getProjectManagedSkillsDir(tempDir, agentDir), name);
		const explicitDir = path.join(tempDir, "explicit-skill");
		writeSkill(managedDir, name, "managed body");
		writeSkill(explicitDir, name, "explicit body");
		const session = await createSession({
			agentDir,
			settings: skillsSettings({ "autolearn.enabled": true }),
			skillPaths: [explicitDir],
		});
		const tool = session.getToolByName("manage_skill")!;
		await expect(tool.execute("unscoped-delete", { action: "delete", name })).rejects.toThrow(
			/is not a managed skill/,
		);
		const managedFile = Bun.file(path.join(managedDir, "SKILL.md"));
		expect(await managedFile.text()).toContain("managed body");
		await tool.execute("project-delete", { action: "delete", name, scope: "project" });
		expect(await managedFile.exists()).toBe(false);
		expect(session.skills.find(skill => skill.name === name)?.filePath).toBe(path.join(explicitDir, "SKILL.md"));
	});

	it("learn hot-registers minted managed skills in the active session", async () => {
		const session = await createSession({
			agentDir: useHomeAgentDir(),
			settings: skillsSettings({ "autolearn.enabled": true, "memory.backend": "local" }),
		});
		await session.getToolByName("learn")!.execute("learn-skill-create", {
			memory: "Use learned-managed-skill immediately in the same session.",
			skill: {
				action: "create",
				name: "learned-managed-skill",
				description: "Minted by learn during the active session.",
				body: "# Learned Managed Skill\n\nAvailable immediately via skill://.",
			},
		});
		await expectHotRegistered(session, "learned-managed-skill", "# Learned Managed Skill");
	});

	it.each<[string, Skill[]]>([
		["empty (--no-skills)", []],
		[
			"explicit",
			[
				{
					name: "custom-skill",
					description: "A custom skill",
					filePath: "/fake/path/SKILL.md",
					baseDir: "/fake/path",
					source: "custom",
				},
			],
		],
	])("uses %s options.skills verbatim without discovery", async (_name, skills) => {
		const session = await createSession({ skills });
		expect(session.skills).toEqual(skills);
		expect(session.skillWarnings).toEqual([]);
	});
});

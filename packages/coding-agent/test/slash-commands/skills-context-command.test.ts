import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSkillsManualSkills } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSkillsContextCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/skills-context";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { cleanupTempHome } from "../helpers/temp-home-cleanup";

const SKILL_DIR = path.join(".omp", "skills", "test-skill");
/** Ambient user skill folders (~/.agents/skills) stay out of these counts. */
const ISOLATE_SKILLS = "skills:\n  enableAgentsUser: false\n  enableAgentsProject: false\n  enableClaudeProject: false\n";
const promptText = (session: AgentSession) => session.systemPrompt.join("\n");

/**
 * `/skills context` against a real `AgentSession`: the prompt listing, the persisted setting and
 * settings-layer precedence, not mocked call order.
 */
describe("/skills context command (real session)", () => {
	let tempDir: string;
	let tempHomeDir = "";
	let originalHome: string | undefined;
	const sharedDir = TempDir.createSync("pi-skills-context-shared-");
	const sharedAuthStorage = createInMemoryAuthStorage();
	const sharedModelRegistry = new ModelRegistry(sharedAuthStorage, sharedDir.join("models.yml"));
	let session: AgentSession | undefined;

	afterAll(() => {
		sharedAuthStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skills-context-"));
		originalHome = process.env.HOME;
		tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skills-context-home-"));
		process.env.HOME = tempHomeDir;
		fs.mkdirSync(path.join(tempHomeDir, ".omp", "agent", "skills"), { recursive: true });
		await Bun.write(
			path.join(tempDir, SKILL_DIR, "SKILL.md"),
			"---\nname: test-skill\ndescription: A test skill for the skills context toggle.\n---\n# Test Skill\n",
		);
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		cleanupTempHome(() => ({ tempDir, tempHomeDir, originalHome }))();
	});

	async function createSession(settings?: Settings): Promise<AgentSession> {
		await session?.dispose();
		({ session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			modelRegistry: sharedModelRegistry,
			settings:
				settings ??
				Settings.isolated({
					"skills.enabled": true,
					"skills.enableClaudeProject": false,
					"skills.enablePiUser": false,
					"skills.enablePiProject": true,
					"skills.enableAgentsUser": false,
					"skills.enableAgentsProject": false,
				}),
		}));
		return session;
	}

	it("off removes the skill from the prompt, keeps it loadable by name, and on lists it again", async () => {
		const s = await createSession();
		const settings = s.settings;
		expect(promptText(s)).toContain("- test-skill:");

		expect(s.skills.map(skill => skill.name)).toContain("test-skill");
		expect(s.skills).toHaveLength(1);
		const off = await runSkillsContextCommand({ session: s, settings }, "off");
		expect(off.ok).toBe(true);
		if (!off.ok) return;
		expect(off.status).toBe(
			"Skills in context: off — 0 of 1 skill listed in the current prompt; call a skill by name with /skill:<name>.",
		);
		expect(promptText(s)).not.toContain("- test-skill:");
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["*"]);
		// Still discovered and loadable on demand: only the listing is hidden.
		const hidden = s.skills.find(skill => skill.name === "test-skill");
		expect(hidden).toBeDefined();
		expect(hidden?.hide).toBe(true);

		const on = await runSkillsContextCommand({ session: s, settings }, "on");
		expect(on.ok).toBe(true);
		if (!on.ok) return;
		expect(on.status).toBe("Skills in context: on — 1 of 1 skill listed in the current prompt.");
		expect(promptText(s)).toContain("- test-skill:");
		expect(cfgSkillsManualSkills.get(settings)).toEqual([]);
	});

	it("persists across a settings reload and keeps user-written patterns", async () => {
		await Bun.write(path.join(tempDir, "config.yml"), ISOLATE_SKILLS);
		const settings = await Settings.loadIsolated({ cwd: tempDir, agentDir: tempDir });
		cfgSkillsManualSkills.set(settings, ["legacy-*"]);
		await settings.flush();
		const s = await createSession(settings);

		const off = await runSkillsContextCommand({ session: s, settings }, "off");
		expect(off.ok).toBe(true);
		await settings.flush();
		const reloaded = await Settings.loadIsolated({ cwd: tempDir, agentDir: tempDir });
		expect(cfgSkillsManualSkills.get(reloaded)).toEqual(["legacy-*", "*"]);

		const on = await runSkillsContextCommand({ session: s, settings }, "on");
		expect(on.ok).toBe(true);
		await settings.flush();
		expect(cfgSkillsManualSkills.get(await Settings.loadIsolated({ cwd: tempDir, agentDir: tempDir }))).toEqual([
			"legacy-*",
		]);
	});

	it("refuses to write when a project config supplies skills.manualSkills, leaving both files intact", async () => {
		const globalPath = path.join(tempDir, "config.yml");
		await Bun.write(globalPath, ISOLATE_SKILLS);
		await Bun.write(path.join(tempDir, ".omp", "config.yml"), "skills:\n  manualSkills:\n    - legacy-*\n");
		const settings = await Settings.loadIsolated({ cwd: tempDir, agentDir: tempDir });
		const s = await createSession(settings);
		const globalBefore = fs.readFileSync(globalPath, "utf8");
		const projectPath = path.join(tempDir, ".omp", "config.yml");
		const projectBefore = fs.readFileSync(projectPath, "utf8");
		expect(cfgSkillsManualSkills.provenance(settings)).toBe("project");

		const off = await runSkillsContextCommand({ session: s, settings }, "off");
		expect(off.ok).toBe(false);
		if (off.ok) return;
		expect(off.error).toContain("project config");
		// Nothing leaked into the user config, the project file is untouched, and the prompt is unchanged.
		expect(fs.readFileSync(globalPath, "utf8")).toBe(globalBefore);
		expect(fs.readFileSync(projectPath, "utf8")).toBe(projectBefore);
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["legacy-*"]);
		expect(promptText(s)).toContain("- test-skill:");
	});

	it("refuses to remove a project-owned '*' too", async () => {
		const globalPath = path.join(tempDir, "config.yml");
		await Bun.write(globalPath, ISOLATE_SKILLS);
		await Bun.write(path.join(tempDir, ".omp", "config.yml"), "skills:\n  manualSkills:\n    - '*'\n");
		const settings = await Settings.loadIsolated({ cwd: tempDir, agentDir: tempDir });
		const s = await createSession(settings);
		const globalBefore = fs.readFileSync(globalPath, "utf8");
		expect(promptText(s)).not.toContain("- test-skill:");

		const on = await runSkillsContextCommand({ session: s, settings }, "on");
		expect(on.ok).toBe(false);
		if (on.ok) return;
		expect(on.error).toContain("project config");
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["*"]);
		expect(fs.readFileSync(globalPath, "utf8")).toBe(globalBefore);
		expect(promptText(s)).not.toContain("- test-skill:");
	});

	it("reports the prompt's listed count, not registry eligibility (skillful off lists nothing)", async () => {
		const settings = Settings.isolated({
			"skills.enabled": true,
			"skills.enableClaudeProject": false,
			"skills.enablePiUser": false,
			"skills.enablePiProject": true,
			"skills.enableAgentsUser": false,
			"skills.enableAgentsProject": false,
			skillful: false,
		});
		const s = await createSession(settings);
		expect(s.skills.map(skill => skill.name)).toEqual(["test-skill"]);
		expect(promptText(s)).not.toContain("- test-skill:");

		const status = await runSkillsContextCommand({ session: s, settings }, "status");
		expect(status.ok).toBe(true);
		if (!status.ok) return;
		expect(status.status).toBe("Skills in context: on — 0 of 1 skill listed in the current prompt.");
	});

	it("rejects unknown modes and accepts hide/show aliases without writing", async () => {
		const s = await createSession();
		const settings = s.settings;
		const bad = await runSkillsContextCommand({ session: s, settings }, "sideways");
		expect(bad).toEqual({ ok: false, error: "Usage: /skills context [on|off|status]" });

		expect((await runSkillsContextCommand({ session: s, settings }, "hide")).ok).toBe(true);
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["*"]);
		expect((await runSkillsContextCommand({ session: s, settings }, "show")).ok).toBe(true);
		expect(cfgSkillsManualSkills.get(settings)).toEqual([]);
	});
});

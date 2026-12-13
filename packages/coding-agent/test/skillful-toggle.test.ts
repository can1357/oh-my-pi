import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { BUILTIN_MODE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-modes";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgPersonality, cfgSkillful } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskSkillListing } from "@oh-my-pi/pi-coding-agent/task/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { cleanupTempHome } from "./helpers/temp-home-cleanup";

const SKILL_DIR = path.join(".omp", "skills", "test-skill");
const userMessage = (content: string): UserMessage => ({ role: "user", content, timestamp: Date.now() });
const promptText = (s: AgentSession) => s.agent.state.systemPrompt.join("\n");
const notices = (s: AgentSession) =>
	s.agent.state.messages.filter(message => message.role === "custom" && message.customType === "skillful-notice");

describe("skillful setting and /skillful session toggle", () => {
	let tempDir: string;
	let tempHomeDir = "";
	let originalHome: string | undefined;
	const sharedDir = TempDir.createSync("pi-skillful-shared-");
	const sharedAuthStorage = createInMemoryAuthStorage();
	const sharedModelRegistry = new ModelRegistry(sharedAuthStorage, sharedDir.join("models.yml"));
	let session: AgentSession | undefined;

	afterAll(() => {
		sharedAuthStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skillful-"));
		originalHome = process.env.HOME;
		tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skillful-home-"));
		process.env.HOME = tempHomeDir;
		await Bun.write(
			path.join(tempDir, SKILL_DIR, "SKILL.md"),
			"---\nname: test-skill\ndescription: A test skill for the skillful toggle.\n---\n# Test Skill\n",
		);
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		cleanupTempHome(() => ({ tempDir, tempHomeDir, originalHome }))();
	});

	async function createSession(
		overrides: Record<string, unknown> = {},
		skills?: Skill[],
		extra: { taskDepth?: number } = {},
	): Promise<AgentSession> {
		await session?.dispose();
		({ session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(tempDir),
			modelRegistry: sharedModelRegistry,
			settings: Settings.isolated({
				"skills.enabled": true,
				"skills.enableClaudeProject": false,
				"skills.enablePiUser": false,
				"skills.enablePiProject": true,
				...overrides,
			}),
			skills,
			...extra,
		}));
		return session;
	}

	it("lists skills in the system prompt by default and omits them when skillful is false", async () => {
		const listed = await createSession();
		expect(listed.skills.some(skill => skill.name === "test-skill")).toBe(true);
		expect(promptText(listed)).toContain("- test-skill:");
		const unlisted = await createSession({ skillful: false });
		expect(unlisted.skills.some(skill => skill.name === "test-skill")).toBe(true);
		expect(promptText(unlisted)).not.toContain("- test-skill:");
	});

	it("rebuilds the system prompt when toggled on an empty transcript", async () => {
		const s = await createSession({ skillful: false });
		expect(await s.toggleSkillful()).toBe(true);
		expect(cfgSkillful.get(s.settings)).toBe(true);
		expect(promptText(s)).toContain("- test-skill:");
		expect(await s.toggleSkillful()).toBe(false);
		expect(promptText(s)).not.toContain("- test-skill:");
	});

	it("appends one hidden notice instead of rewriting the prompt when enabled mid-session", async () => {
		const s = await createSession({ skillful: false });
		s.agent.appendMessage(userMessage("earlier work"));
		const promptBefore = s.agent.state.systemPrompt;
		expect(await s.toggleSkillful()).toBe(true);
		expect(s.agent.state.systemPrompt).toBe(promptBefore);
		const [notice] = notices(s);
		expect(notice).toMatchObject({ display: false });
		const content = notice.role === "custom" ? notice.content : "";
		expect(content).toContain("- test-skill:");
		expect(content).toContain("skill://<name>");
		// First enable only: a later disable/enable cycle adds no second notice.
		await s.toggleSkillful();
		expect(await s.toggleSkillful()).toBe(true);
		expect(notices(s)).toHaveLength(1);
	});

	it("announces URI syntax without catalog rows for hidden-only skills mid-session", async () => {
		const baseDir = path.join(tempDir, SKILL_DIR);
		const filePath = path.join(baseDir, "SKILL.md");
		await Bun.write(
			filePath,
			"---\nname: test-skill\ndescription: A hidden test skill.\ndisable-model-invocation: true\n---\n# Test Skill\n",
		);
		const hidden = { name: "test-skill", description: "A hidden test skill.", filePath, baseDir, source: "test" };
		const s = await createSession({ skillful: false }, [{ ...hidden, hide: true }]);
		expect(s.skills.map(skill => skill.name)).toEqual(["test-skill"]);
		s.agent.appendMessage(userMessage("earlier work"));
		expect(await s.toggleSkillful()).toBe(true);
		const found = notices(s);
		expect(found).toHaveLength(1);
		const content = found[0].role === "custom" ? found[0].content : "";
		expect(content).toContain("skill://<name>");
		expect(content).not.toContain("- test-skill:");
	});

	it("drops an extension-hidden skill from the listing but keeps it loadable (#21279)", async () => {
		const s = await createSession();
		await s.setSkillHidden("test-skill", true);
		expect(promptText(s)).not.toContain("- test-skill:");
		expect(s.skills.some(skill => skill.name === "test-skill")).toBe(true);
		await s.setSkillHidden("test-skill", false);
		expect(promptText(s)).toContain("- test-skill:");
	});

	it("keeps an extension-hidden skill out of the mid-session skillful notice (#21279)", async () => {
		const s = await createSession({ skillful: false });
		await s.setSkillHidden("test-skill", true);
		s.agent.appendMessage(userMessage("earlier work"));
		const promptBefore = s.agent.state.systemPrompt;
		expect(await s.toggleSkillful()).toBe(true);
		expect(s.agent.state.systemPrompt).toBe(promptBefore);
		const [notice] = notices(s);
		const content = notice?.role === "custom" ? notice.content : "";
		expect(content).toContain("skill://<name>");
		expect(content).not.toContain("- test-skill:");
	});

	it("adds no notice when disabling mid-session", async () => {
		const s = await createSession();
		s.agent.appendMessage(userMessage("earlier work"));
		expect(await s.toggleSkillful()).toBe(false);
		expect(notices(s)).toEqual([]);
	});

	it("renders names-only listings and mid-session notices only for subagents when task.skillListing is names-only (#22487)", async () => {
		const main = await createSession({ "task.skillListing": "names-only" });
		expect(promptText(main)).toContain("- test-skill: A test skill for the skillful toggle.");

		const sub = await createSession({ "task.skillListing": "names-only" }, undefined, { taskDepth: 1 });
		expect(promptText(sub)).toContain("- test-skill\n");
		expect(promptText(sub)).not.toContain("A test skill for the skillful toggle.");

		const subLater = await createSession({ skillful: false, "task.skillListing": "names-only" }, undefined, {
			taskDepth: 1,
		});
		subLater.agent.appendMessage(userMessage("earlier work"));
		expect(await subLater.toggleSkillful()).toBe(true);
		const [notice] = notices(subLater);
		const content = notice?.role === "custom" ? notice.content : "";
		expect(content).toContain("skill://<name>");
		expect(content).toContain("- test-skill\n");
		expect(content).not.toContain("A test skill for the skillful toggle.");
	});

	it("skips main-session prompt rebuilds when only task.skillListing changes while rebuilding subagents (#22487)", async () => {
		const main = await createSession();
		const mainRefresh = spyOn(main, "refreshBaseSystemPrompt");
		cfgTaskSkillListing.override(main.settings, "names-only");
		await Bun.sleep(20);
		expect(mainRefresh).toHaveBeenCalledTimes(0);

		// A bulk update that includes another prompt input still rebuilds the main session once.
		cfgTaskSkillListing.override(main.settings, "full");
		cfgPersonality.override(main.settings, "pragmatic");
		await Bun.sleep(20);
		expect(mainRefresh).toHaveBeenCalledTimes(1);

		const sub = await createSession({}, undefined, { taskDepth: 1 });
		const subRefresh = spyOn(sub, "refreshBaseSystemPrompt");
		cfgTaskSkillListing.override(sub.settings, "names-only");
		await Bun.sleep(20);
		expect(subRefresh).toHaveBeenCalledTimes(1);
		expect(promptText(sub)).toContain("- test-skill\n");
		expect(promptText(sub)).not.toContain("A test skill for the skillful toggle.");
	});

	it("/skillful slash command toggles skillful and formats status", async () => {
		const s = await createSession({ skillful: true });
		const cmd = BUILTIN_MODE_SLASH_COMMANDS.find(c => c.name === "skillful")!;
		const outputs: string[] = [];
		const runtime = {
			session: s,
			settings: s.settings,
			output: async (text: string) => void outputs.push(text),
		} as unknown as SlashCommandRuntime;
		const run = async (args: string) => {
			await cmd.handle!({ name: "skillful", args, text: `/skillful ${args}` }, runtime);
			return [cfgSkillful.get(s.settings), outputs.pop()];
		};
		expect(await run("off")).toEqual([false, expect.stringContaining("disabled")]);
		expect(await run("status")).toEqual([false, expect.stringContaining("off")]);
		expect(await run("toggle")).toEqual([true, expect.stringContaining("enabled")]);
	});
});

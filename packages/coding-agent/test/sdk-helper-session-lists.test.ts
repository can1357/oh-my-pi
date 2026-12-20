import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Rule, resetActiveRulesForTests } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	rediscoverSkills,
	resetActiveSkillsForTests,
	type Skill,
	setActiveSkills,
} from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

function skill(name: string): Skill {
	return {
		name,
		description: `${name} skill`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		source: "test",
	};
}

function rule(name: string): Rule {
	return {
		name,
		path: `/rules/${name}.md`,
		content: `# ${name}`,
		description: `${name} rule`,
		_source: { provider: "test", providerName: "Test", path: `/rules/${name}.md`, level: "project" },
	};
}

/** The `skill://` and `rule://` completions of a caller that names no session, such as the TUI's autocomplete. */
async function unscoped(): Promise<{ skills: string[]; rules: string[] }> {
	return {
		skills: (await new SkillProtocolHandler().complete()).map(entry => entry.value),
		rules: (await new RuleProtocolHandler().complete()).map(entry => entry.value),
	};
}

describe("skill:// and rule:// lists beside a session that binds no process state", () => {
	const tempDirs: string[] = [];
	const live: AgentSession[] = [];
	const fromHost = { skills: ["host-skill"], rules: ["host-rule"] };
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		try {
			for (const session of live.splice(0)) await session.dispose();
			await AgentLifecycleManager.global().dispose();
		} finally {
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			vi.restoreAllMocks();
			resetActiveSkillsForTests();
			resetActiveRulesForTests();
			for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		}
	});

	/** Starts a session whose own skill and rule are `<name>-skill` and `<name>-rule`. */
	async function open(name: string, options: Partial<CreateAgentSessionOptions> = {}): Promise<AgentSession> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-helper-session-lists-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: path.join(tempDir, "agent"),
			authStorage,
			modelRegistry,
			settings: Settings.isolated(),
			sessionManager: SessionManager.inMemory(cwd),
			skills: [skill(`${name}-skill`)],
			rules: [rule(`${name}-rule`)],
			toolNames: [],
			agentId: name,
			agentDisplayName: name,
			...options,
		});
		live.push(session);
		return session;
	}

	async function end(session: AgentSession): Promise<void> {
		live.splice(live.indexOf(session), 1);
		await session.dispose();
	}

	/**
	 * Adds a skill to the project directory `session` discovers its skills in, under a name no user-level skill has, and
	 * returns that name.
	 */
	function plantSkill(session: AgentSession): string {
		const name = `planted-${Snowflake.next()}`;
		const dir = path.join(session.sessionManager.getCwd(), ".omp", "skills", name);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n`);
		return name;
	}

	// A helper the host starts for itself (`bindProcessState: false`): the agents hub's agent generator brings an empty
	// skill list, a `/security` scan discovers its own.
	it.each([
		{ helper: "brings an empty skill list", skills: [] as Skill[], gainsSkill: false },
		{ helper: "discovers its own skills", skills: undefined, gainsSkill: true },
	])("keeps the host's lists through a helper session that $helper", async ({ skills, gainsSkill }) => {
		await open("host");

		const helper = await open("helper", { bindProcessState: false, skills });
		expect(await unscoped()).toEqual(fromHost);

		await helper.proposeHeadRefresh();
		expect(await unscoped()).toEqual(fromHost);

		const planted = plantSkill(helper);
		await rediscoverSkills(helper.skillRediscoveryHost());
		// A helper that discovers its own skills picks up the one just added; a fixed list does not gain it.
		expect(helper.skills.some(entry => entry.name === planted)).toBe(gainsSkill);
		expect(await unscoped()).toEqual(fromHost);

		await end(helper);
		expect(await unscoped()).toEqual(fromHost);
	});

	it("keeps the host's lists through a session that sets only a task depth", async () => {
		await open("host");

		const nested = await open("nested", { taskDepth: 1 });
		expect(await unscoped()).toEqual(fromHost);

		await nested.proposeHeadRefresh();
		expect(await unscoped()).toEqual(fromHost);
	});

	it("does not republish from a helper session whose own skill list is the published one", async () => {
		const helper = await open("helper", { bindProcessState: false, skills: undefined });
		setActiveSkills(helper.skills);
		const published = await unscoped();

		const planted = plantSkill(helper);
		await helper.skillRediscoveryHost().rediscoverForUnknownName?.();

		// The helper adopted the new skill, but the published list stays the one it had before.
		expect(helper.skills.map(entry => entry.name)).toContain(planted);
		expect(await unscoped()).toEqual(published);
	});
});

/**
 * `manage_skill` in a subagent or a `/tan` clone checks a new name against the skills its owner published, as before
 * the process snapshot holds: it follows the owner's skill reloads both ways, and it sees a skill the owner loaded with
 * `--skill`, which the clone's own discovery does not find.
 */
import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetActiveSkillsForTests, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-subagent-skill-names-", "test/subagent-skill-names", { jobs: true });

afterEach(() => resetActiveSkillsForTests());

const cwd = () => workspace.join("home", "work");

/** Writes a project skill where the owner's discovery, and its reload, find it. */
async function writeProjectSkill(name: string): Promise<void> {
	await Bun.write(
		path.join(cwd(), ".omp", "skills", name, "SKILL.md"),
		`---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n`,
	);
}

/** The text of each `manage_skill` result in `messages`, in order. */
function manageSkillResults(messages: readonly unknown[]): string[] {
	const results: string[] = [];
	for (const message of messages) {
		if (!isRecord(message) || message.role !== "toolResult" || message.toolName !== "manage_skill") continue;
		if (!Array.isArray(message.content)) continue;
		results.push(
			message.content.map(part => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join(""),
		);
	}
	return results;
}

const createCall = (name: string) => ({
	content: [
		{
			type: "toolCall" as const,
			name: "manage_skill",
			arguments: { action: "create", name, description: `When ${name}.`, body: `# ${name}` },
		},
	],
});

/** Opens sessions on a mock model that `handler` answers, with auto-learn on. */
function sessions(handler: MockHandler) {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const model = createMockModel({ handler });
	const modelRegistry = new ModelRegistry(authStorage);
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
	const settings = quietWorkerSettings({
		"autolearn.enabled": true,
		"task.batch": true,
		"task.isolation.enabled": false,
		"todo.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
	const opened: AgentSession[] = [];
	return {
		open: async (options: Partial<CreateAgentSessionOptions>): Promise<AgentSession> => {
			const { session } = await createAgentSession({
				cwd: cwd(),
				authStorage,
				modelRegistry,
				model,
				sessionManager: SessionManager.create(cwd(), workspace.join("sessions")),
				settings,
				enableMCP: false,
				enableLsp: false,
				disableExtensionDiscovery: true,
				...options,
			});
			opened.push(session);
			return session;
		},
		close: async () => {
			for (const session of opened.reverse()) await session.dispose();
			authStorage.close();
		},
	};
}

it("checks a subagent's managed-skill names against its owner's skills after each owner reload, not its own copies", async () => {
	await writeProjectSkill("kept");
	let owner: AgentSession | undefined;
	// Before the child's first create, the owner drops `kept`, adds `added` and reloads.
	const handler: MockHandler = async context => {
		if (!(context.tools ?? []).some(tool => tool.name === "manage_skill")) return { content: ["done"] };
		const done = manageSkillResults(context.messages).length;
		if (done === 0) {
			await fs.rm(path.join(cwd(), ".omp", "skills", "kept"), { recursive: true, force: true });
			await writeProjectSkill("added");
			await owner?.refreshSkills();
			return createCall("kept");
		}
		return done === 1 ? createCall("added") : { content: ["done"] };
	};
	// The child's agent lists `kept`, so the child starts with its own copy of it, which the owner's reload leaves stale.
	mockDiscovery([
		{
			name: "learner",
			description: "Writes managed skills",
			systemPrompt: "Create the skills.",
			source: "bundled",
			tools: ["manage_skill"],
			skills: ["kept"],
		},
	]);
	const { open, close } = sessions(handler);
	try {
		owner = await open({ toolNames: ["task"] });
		const tool = owner.getToolByName("task");
		if (!tool) throw new Error("Missing task tool");
		await tool.execute("reloads", {
			context: "Create managed skills.",
			tasks: [{ agent: "learner", name: "Learner", task: "Create them." }],
		});
		await owner.asyncJobManager?.waitForAll();
		const transcript = AgentRegistry.global().get("Learner")?.sessionFile;
		if (!transcript) throw new Error("Missing the child's transcript");
		const entries = (await Bun.file(transcript).text())
			.split("\n")
			.filter(line => line.trim() !== "")
			.map(line => {
				const entry: unknown = JSON.parse(line);
				return isRecord(entry) ? entry.message : undefined;
			});
		const results = manageSkillResults(entries);

		expect(results).toHaveLength(2);
		expect(results[0]).toContain('Created managed skill "kept"');
		expect(results[1]).toContain('Cannot create managed skill "added"');
	} finally {
		await close();
	}
}, 60_000);

it("refuses a /tan clone's managed skill under a name its owner loaded with --skill, and writes nothing", async () => {
	const fromFlag: Skill = {
		name: "from-flag",
		description: "from-flag skill",
		filePath: workspace.join("elsewhere", "from-flag", "SKILL.md"),
		baseDir: workspace.join("elsewhere", "from-flag"),
		source: "custom:user",
		_source: {
			provider: "custom",
			providerName: "Custom",
			path: workspace.join("elsewhere", "from-flag", "SKILL.md"),
			level: "user",
		},
	};
	const { open, close } = sessions({ content: ["done"] });
	try {
		await open({ skills: [fromFlag], toolNames: ["read"] });
		// The identity the `/tan` controller gives its clone; the clone discovers its own skills.
		const clone = await open({
			toolNames: ["read"],
			agentId: "TanClone",
			parentTaskPrefix: "TanClone",
			tanFork: true,
		});
		const tool = clone.getToolByName("manage_skill");
		if (!tool) throw new Error("Missing manage_skill");

		const result = await tool.execute("tan", {
			action: "create",
			name: "from-flag",
			description: "When from-flag.",
			body: "# from-flag",
		});

		expect(result.content.map(part => (part.type === "text" ? part.text : "")).join("")).toContain(
			'Cannot create managed skill "from-flag"',
		);
		expect(await Bun.file(path.join(getManagedSkillsDir(), "from-flag", "SKILL.md")).exists()).toBe(false);
	} finally {
		await close();
	}
});

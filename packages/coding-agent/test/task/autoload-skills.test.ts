import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import * as skillsModule from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	sessionEvents,
	yieldEnd,
} from "../helpers/Ucodingagen10";

afterEach(() => vi.restoreAllMocks());

function childSession(prompted = () => {}) {
	const { emit, subscribe } = sessionEvents();
	const sendCustomMessage = vi.fn<AgentSession["sendCustomMessage"]>(async () => true);
	const session = {
		...childSessionDefaults(),
		subscribe,
		sendCustomMessage,
		prompt: async () => {
			prompted();
			emit(yieldEnd({ ok: true }));
			return true;
		},
	};
	mockCreateAgentSession(session as unknown as AgentSession);
	return sendCustomMessage;
}

function skillAt(root: string, name: string, description = name): Skill {
	const baseDir = path.join(root, name);
	return { name, description, baseDir, filePath: path.join(baseDir, "SKILL.md"), source: "user" };
}

function loadSkills(skills: Skill[]) {
	return runSubprocess(
		executorOptions("subagent-skills", { settings: Settings.isolated(), skills, autoloadSkills: skills }),
	);
}

it("injects all autoloaded skills silently and in order before the task prompt", async () => {
	const order: string[] = [];
	const send = childSession(() => order.push("prompt"));
	send.mockImplementation(async message => {
		if (typeof message === "string") throw new Error("Expected a custom skill message");
		order.push((message.details as { name: string }).name);
		return true;
	});
	const skills = [skillAt("/skills", "alpha"), skillAt("/skills", "beta")];
	vi.spyOn(skillsModule, "buildSkillPromptMessage").mockImplementation(async skill => ({
		message: `Content of ${skill.name}`,
		details: { name: skill.name, path: skill.filePath, lineCount: 1 },
	}));

	await loadSkills(skills);

	expect(order).toEqual(["alpha", "beta", "prompt"]);
	expect(send.mock.calls).toEqual(
		skills.map(({ name, filePath }) => [
			{
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: expect.stringContaining(`Content of ${name}`),
				display: false,
				details: { name, path: filePath },
			},
			{ triggerTurn: false },
		]),
	);
});

it("does not send a skill message without any autoloads", async () => {
	const send = childSession();
	await loadSkills([]);
	expect(send).not.toHaveBeenCalled();
});

it("delivers a skill added after the parent session's skill list was loaded", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-late-skill-"));
	try {
		const baseDir = path.join(root, "late-skill");
		const filePath = path.join(baseDir, "SKILL.md");
		await fs.mkdir(baseDir);
		await Bun.write(filePath, "---\nname: late-skill\ndescription: Added after startup.\n---\n\nLate skill body.\n");
		const lateSkill: Skill = {
			name: "late-skill",
			description: "Added after startup.",
			filePath,
			baseDir,
			source: "user",
		};

		let parentSkills: Skill[] = [];
		const refreshSkills = vi.fn(async () => {
			parentSkills = [lateSkill];
		});
		const parent = {
			cwd: root,
			hasUI: false,
			settings: Settings.isolated({ "task.isolation.enabled": false }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionAgents: () => [],
			getPlanModeState: () => undefined,
			get skills() {
				return parentSkills;
			},
			refreshSkills,
			// Without a session registry the executor discovers <agentDir>/agent.db and builds one over models.db.
			modelRegistry: new ModelRegistry(createInMemoryAuthStorage(), undefined, { cacheDbPath: ":memory:" }),
		} as unknown as ToolSession;

		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "late-agent",
					description: "Autoloads a late skill",
					systemPrompt: "test",
					source: "project",
					autoloadSkills: ["late-skill"],
				},
			],
			projectAgentsDir: null,
		});
		const send = childSession();

		await runStructuredSubagent({
			session: parent,
			invocationKind: "task",
			assignment: "do work",
			agent: "late-agent",
		});

		expect(refreshSkills).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: expect.stringContaining("Late skill body."),
			}),
			{ triggerTurn: false },
		);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

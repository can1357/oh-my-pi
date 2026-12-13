import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { deleteManagedSkill, writeManagedSkill } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgTaskSkillListing } from "@oh-my-pi/pi-coding-agent/task/settings";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";
import { restoreEnvValue } from "./helpers/settings-test-state";

const SKILL = "pickup-watch";
const wireMessages = (body: string): Array<{ role: string; content: unknown }> => JSON.parse(body).messages;
const systemPrompt = (body: string) => JSON.stringify(wireMessages(body).filter(message => message.role === "system"));
/** Non-system messages that mention the skill: the notice, and nothing else in these tests. */
const noticeCount = (body: string) =>
	wireMessages(body).filter(message => message.role !== "system" && JSON.stringify(message.content).includes(SKILL))
		.length;

describe("auto-learn skill notice", () => {
	let kit: LeanSessionKit;
	let cwd: string;
	let originalAgentDir: string;
	let originalClaudeConfigDir: string | undefined;
	let requests: string[];
	const turns = () => requests.filter(body => body.includes('"messages"'));

	beforeEach(() => {
		// Keep the developer's own skills out of discovery: only the managed skill under the fake home exists.
		originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
		delete process.env.CLAUDE_CONFIG_DIR;
		delete Bun.env.CLAUDE_CONFIG_DIR;
		originalAgentDir = getAgentDir();
		kit = new LeanSessionKit("omp-skill-notice-", { keys: ["venice"] });
		cwd = kit.dir.join("work");
		fs.mkdirSync(cwd);
		spyOn(os, "homedir").mockReturnValue(kit.dir.path());
		setAgentDir(kit.dir.join(".omp", "agent"));
		requests = captureFetchBodies();
	});

	afterEach(async () => {
		await kit[Symbol.asyncDispose]();
		vi.restoreAllMocks();
		restoreEnvValue("CLAUDE_CONFIG_DIR", originalClaudeConfigDir);
		setAgentDir(originalAgentDir);
	});

	const startSession = (
		sessionManager = SessionManager.inMemory(cwd),
		toolNames?: string[],
		extra: { taskDepth?: number; settings?: Record<string, unknown> } = {},
	) =>
		kit.start({
			cwd,
			agentDir: getAgentDir(),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "autolearn.enabled": true, ...extra.settings }),
			model: getBundledModel("venice", "deepseek-v4-1-flash"),
			skills: undefined,
			...(toolNames ? { toolNames } : {}),
			...(extra.taskDepth !== undefined ? { taskDepth: extra.taskDepth } : {}),
		});

	async function writeSkill(session: AgentSession, action = "create", description = "Poll Apple store pickup") {
		await session.getToolByName("manage_skill")!.execute(`call-${action}`, {
			action,
			name: SKILL,
			description,
			body: "# Pickup watch\n\nPoll the endpoint.",
		});
	}

	/** first turn → create the skill → second turn. */
	async function learnBetweenTurns(session: AgentSession) {
		await session.sendUserMessage("first");
		await writeSkill(session);
		await session.sendUserMessage("second");
	}

	it("announces a changed description of a skill the model already knows", async () => {
		const session = await startSession();
		await learnBetweenTurns(session);
		await writeSkill(session, "update", "Watch Apple store stock and file a deploy ticket");
		await session.sendUserMessage("third");

		const third = turns()[2]!;
		expect(noticeCount(third)).toBe(2);
		expect(JSON.stringify(wireMessages(third).at(-2)?.content)).toContain("file a deploy ticket");
	});

	it("announces an extension-hidden skill only once it is shown again (#21279)", async () => {
		const session = await startSession();
		await session.setSkillHidden(SKILL, true);
		await learnBetweenTurns(session);
		await session.setSkillHidden(SKILL, false);
		await session.sendUserMessage("third");

		const [first, second, third] = turns() as [string, string, string];
		expect(noticeCount(second)).toBe(0);
		expect(noticeCount(third)).toBe(1);
		expect(systemPrompt(second)).toBe(systemPrompt(first));
		expect(systemPrompt(third)).toBe(systemPrompt(first));
	});

	it("does not tell the model a skill it knows is gone when an extension hides it (#21279)", async () => {
		const session = await startSession();
		await learnBetweenTurns(session);
		await session.setSkillHidden(SKILL, true);
		await session.sendUserMessage("third");

		const [, second, third] = turns() as [string, string, string];
		expect(noticeCount(second)).toBe(1);
		// Only the earlier announcement mentions it: no "No longer available" notice was added.
		expect(noticeCount(third)).toBe(1);
	});

	it("sends no notice when no active tool can read skill://", async () => {
		const session = await startSession(undefined, ["edit"]);
		expect(session.getActiveToolNames()).toContain("manage_skill");
		await learnBetweenTurns(session);
		expect(noticeCount(turns()[1]!)).toBe(0);
	});

	it("keeps the system prompt byte-identical and announces once, even across an unrelated rebuild", async () => {
		const session = await startSession();
		await learnBetweenTurns(session);
		await session.refreshBaseSystemPrompt();
		await session.sendUserMessage("third");

		const [first, second, third] = turns() as [string, string, string];
		expect(systemPrompt(first)).not.toContain(SKILL);
		expect(systemPrompt(second)).toBe(systemPrompt(first));
		expect(systemPrompt(third)).toBe(systemPrompt(first));
		expect(noticeCount(second)).toBe(1);
		// Delivered once: the third request replays that notice, it does not add another.
		expect(noticeCount(third)).toBe(1);
	});

	it("does not announce the skill again after a resume", async () => {
		const sessionManager = SessionManager.create(cwd, kit.dir.join("sessions"));
		const session = await startSession(sessionManager);
		await learnBetweenTurns(session);
		await session.dispose();

		const resumed = await startSession(await SessionManager.open(sessionManager.getSessionFile()!));
		await resumed.sendUserMessage("third");

		const third = turns()[2]!;
		// A resume rebuilds the prompt from disk, so the skill is listed there now (one cache miss, by design).
		expect(systemPrompt(third)).toContain(SKILL);
		expect(noticeCount(third)).toBe(1);
	});

	it("omits descriptions and skips description-only updates for subagents under task.skillListing=names-only (#22487)", async () => {
		const session = await startSession(undefined, undefined, {
			taskDepth: 1,
			settings: { "task.skillListing": "names-only" },
		});
		await session.sendUserMessage("first");
		await writeManagedSkill({
			action: "create",
			name: SKILL,
			description: "Poll Apple store pickup",
			body: "# Pickup watch\n\nPoll.",
			origin: { generator: "manage_skill", project: cwd },
		});
		await session.reloadSkills();
		await session.sendUserMessage("second");
		const second = turns()[1]!;
		const addedNotice = JSON.stringify(wireMessages(second).at(-2)?.content);
		expect(noticeCount(second)).toBe(1);
		expect(addedNotice).toContain(`- ${SKILL}`);
		expect(addedNotice).not.toContain("Poll Apple store pickup");

		await writeManagedSkill({
			action: "update",
			name: SKILL,
			description: "Watch Apple store stock and file a deploy ticket",
			body: "# Pickup watch\n\nPoll.",
			origin: { generator: "manage_skill", project: cwd },
		});
		await session.reloadSkills();
		await session.sendUserMessage("third");
		const third = turns()[2]!;
		expect(noticeCount(third)).toBe(1);
		expect(JSON.stringify(wireMessages(third))).not.toContain("file a deploy ticket");

		await session.setSkillHidden(SKILL, true);
		await session.sendUserMessage("fourth");
		expect(noticeCount(turns()[3]!)).toBe(1);

		await session.setSkillHidden(SKILL, false);
		await deleteManagedSkill(SKILL);
		await session.reloadSkills();
		await session.sendUserMessage("fifth");
		const fifth = turns()[4]!;
		expect(noticeCount(fifth)).toBe(2);
		expect(JSON.stringify(wireMessages(fifth).at(-2)?.content)).toContain("No longer available:");
	});

	it("delivers the missing description once when switching back to full after a names-only addition (#22487)", async () => {
		const session = await startSession(undefined, undefined, {
			taskDepth: 1,
			settings: { "task.skillListing": "names-only" },
		});
		await session.sendUserMessage("first");
		await writeManagedSkill({
			action: "create",
			name: SKILL,
			description: "Poll Apple store pickup",
			body: "# Pickup watch\n\nPoll.",
			origin: { generator: "manage_skill", project: cwd },
		});
		await session.reloadSkills();
		await session.sendUserMessage("second");
		const second = turns()[1]!;
		expect(noticeCount(second)).toBe(1);
		expect(JSON.stringify(wireMessages(second).at(-2)?.content)).not.toContain("Poll Apple store pickup");

		// Switch back to full without editing the skill: the description was never delivered yet, so it is sent once.
		cfgTaskSkillListing.override(session.settings, "full");
		await Bun.sleep(20);
		await session.sendUserMessage("third");
		const third = turns()[2]!;
		expect(noticeCount(third)).toBe(2);
		expect(JSON.stringify(wireMessages(third).at(-2)?.content)).toContain("Poll Apple store pickup");

		// Next turn must not repeat the description notice, and deletion still reports removal.
		await session.sendUserMessage("fourth");
		expect(noticeCount(turns()[3]!)).toBe(2);

		await deleteManagedSkill(SKILL);
		await session.reloadSkills();
		await session.sendUserMessage("fifth");
		const fifth = turns()[4]!;
		expect(noticeCount(fifth)).toBe(3);
		expect(JSON.stringify(wireMessages(fifth).at(-2)?.content)).toContain("No longer available:");
	});
});

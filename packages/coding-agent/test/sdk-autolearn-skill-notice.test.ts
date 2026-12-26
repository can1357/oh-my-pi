import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { restoreEnvValue } from "./helpers/settings-test-state";

const SKILL = "pickup-watch";
const wireMessages = (body: string): Array<{ role: string; content: unknown }> => JSON.parse(body).messages;
const systemPrompt = (body: string) => JSON.stringify(wireMessages(body).filter(message => message.role === "system"));
/** Non-system messages that mention the skill: the notice, and nothing else in these tests. */
const noticeCount = (body: string) =>
	wireMessages(body).filter(message => message.role !== "system" && JSON.stringify(message.content).includes(SKILL))
		.length;

/**
 * Answers every `fetch` with an "ok" completion whose usage reads the prompt cache, so the session's
 * cache stays warm and a mid-session skill change is announced instead of rewriting the system prompt.
 */
function captureCachedFetchBodies(): string[] {
	const bodies: string[] = [];
	const chunk = {
		choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
		usage: {
			prompt_tokens: 101,
			completion_tokens: 1,
			total_tokens: 102,
			prompt_tokens_details: { cached_tokens: 100 },
		},
	};
	spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((_input, init) => {
			bodies.push(String(init?.body ?? ""));
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		}),
	);
	return bodies;
}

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
		requests = captureCachedFetchBodies();
	});

	afterEach(async () => {
		await kit[Symbol.asyncDispose]();
		vi.restoreAllMocks();
		restoreEnvValue("CLAUDE_CONFIG_DIR", originalClaudeConfigDir);
		setAgentDir(originalAgentDir);
	});

	const startSession = (sessionManager = SessionManager.inMemory(cwd), toolNames?: string[]) =>
		kit.start({
			cwd,
			agentDir: getAgentDir(),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "autolearn.enabled": true }),
			model: getBundledModel("venice", "deepseek-v4-1-flash"),
			skills: undefined,
			...(toolNames ? { toolNames } : {}),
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
		await session.proposeHeadRefresh();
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

		const [first, , third] = turns() as [string, string, string];
		// The cache is still warm, so the resume keeps the persisted head: the skill stays out of the prompt
		// and the earlier notice is replayed, not repeated.
		expect(systemPrompt(third)).toBe(systemPrompt(first));
		expect(noticeCount(third)).toBe(1);
	});
});

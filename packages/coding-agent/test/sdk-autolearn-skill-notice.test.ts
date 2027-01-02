import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SkillVisibilitySnapshot } from "@oh-my-pi/pi-coding-agent/session/session-tools";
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

/** Same warm-cache mock for Anthropic Messages API requests (used by models that carry tool changes). */
function captureCachedAnthropicFetchBodies(): string[] {
	const bodies: string[] = [];
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_test",
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	const sse = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((_input, init) => {
			bodies.push(requestBodyText(init) ?? "");
			return new Response(sse, { headers: { "content-type": "text/event-stream" } });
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
		kit = new LeanSessionKit("omp-skill-notice-", { keys: ["venice", "anthropic"] });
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

	const startSession = (
		sessionManager = SessionManager.inMemory(cwd),
		toolNames?: string[],
		model = getBundledModel("venice", "deepseek-v4-1-flash"),
		extra?: { initialSkillVisibility?: SkillVisibilitySnapshot; settings?: Record<string, unknown> },
	) =>
		kit.start({
			cwd,
			agentDir: getAgentDir(),
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"autolearn.enabled": true,
				...extra?.settings,
			}),
			model,
			skills: undefined,
			...(toolNames ? { toolNames } : {}),
			...(extra?.initialSkillVisibility ? { initialSkillVisibility: extra.initialSkillVisibility } : {}),
		});

	async function writeSkill(session: AgentSession, action = "create", description = "Poll Apple store pickup") {
		await session.getToolByName("manage_skill")!.execute(`call-${action}`, {
			action,
			name: SKILL,
			description,
			body: "# Pickup watch\n\nPoll the endpoint.",
		});
	}

	/** Writes (or rewrites) the managed skill file directly, as an edit on disk rather than a tool call. */
	async function writeSkillFile(description = "Poll Apple store pickup", name = SKILL) {
		const dir = kit.dir.join(".omp", "agent", "managed-skills", name);
		fs.mkdirSync(dir, { recursive: true });
		await Bun.write(
			path.join(dir, "SKILL.md"),
			`---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n\nPoll the endpoint.\n`,
		);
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

	// A skill listed in turn 1's persisted prompt, changed on disk before a resume, must be
	// reconciled by the notice even while the warm cache keeps the old prompt bytes.

	it("announces a skill listed in the prompt that was deleted before a resume", async () => {
		const sessionManager = SessionManager.create(cwd, kit.dir.join("sessions"));
		const session = await startSession(sessionManager);
		await writeSkillFile();
		await session.refreshSkills();
		await session.sendUserMessage("first");
		await session.forceHeadFold();
		await session.sendUserMessage("second");
		const first = turns()[0]!;
		expect(systemPrompt(first)).toContain(SKILL);
		await session.dispose();

		fs.rmSync(kit.dir.join(".omp", "agent", "managed-skills", SKILL), { recursive: true, force: true });
		const resumed = await startSession(await SessionManager.open(sessionManager.getSessionFile()!));
		await resumed.sendUserMessage("third");

		const third = turns()[2]!;
		expect(systemPrompt(third)).toBe(systemPrompt(first));
		expect(noticeCount(third)).toBe(1);
	});

	it("announces a skill added on disk before a resume", async () => {
		const sessionManager = SessionManager.create(cwd, kit.dir.join("sessions"));
		const session = await startSession(sessionManager);
		await session.sendUserMessage("first");
		await session.dispose();

		await writeSkillFile();
		const resumed = await startSession(await SessionManager.open(sessionManager.getSessionFile()!));
		await resumed.sendUserMessage("second");

		const [first, second] = turns() as [string, string];
		expect(systemPrompt(first)).not.toContain(SKILL);
		expect(systemPrompt(second)).toBe(systemPrompt(first));
		expect(noticeCount(second)).toBe(1);
	});

	it("announces an edited description of a skill listed in the prompt before a resume", async () => {
		const sessionManager = SessionManager.create(cwd, kit.dir.join("sessions"));
		const session = await startSession(sessionManager);
		await writeSkillFile();
		await session.refreshSkills();
		await session.sendUserMessage("first");
		await session.forceHeadFold();
		await session.sendUserMessage("second");
		const first = turns()[0]!;
		expect(systemPrompt(first)).toContain(SKILL);
		await session.dispose();

		await writeSkillFile("Watch Apple store stock and file a deploy ticket");
		const resumed = await startSession(await SessionManager.open(sessionManager.getSessionFile()!));
		await resumed.sendUserMessage("third");

		const third = turns()[2]!;
		expect(systemPrompt(third)).toBe(systemPrompt(first));
		expect(noticeCount(third)).toBe(1);
		expect(JSON.stringify(wireMessages(third).at(-2)?.content)).toContain("file a deploy ticket");
	});

	it("diffs against the resumed session's persisted head, not the outgoing session, on switchSession", async () => {
		const sessionsDir = kit.dir.join("sessions");
		// Open the outgoing session before the skill exists so its cached list is stale.
		const source = await startSession(SessionManager.create(cwd, sessionsDir));
		await source.sendUserMessage("outgoing");

		await writeSkillFile();
		const targetManager = SessionManager.create(cwd, sessionsDir);
		const target = await startSession(targetManager);
		await target.sendUserMessage("first");
		const targetFile = targetManager.getSessionFile()!;
		await target.dispose();

		await source.switchSession(targetFile);
		await source.sendUserMessage("resumed turn");

		const [, targetFirst, resumed] = turns() as [string, string, string];
		// The resumed session's prompt still lists the skill, and switchSession must rescan
		// disk so it does not withdraw the skill because the outgoing session lacked it.
		expect(systemPrompt(targetFirst)).toContain(SKILL);
		expect(noticeCount(resumed)).toBe(0);
	});

	it("does not announce a deleted skill as available when switching onto a session without it", async () => {
		const sessionsDir = kit.dir.join("sessions");
		await writeSkillFile();
		// Open the outgoing session while the skill exists so its cached list is stale.
		const source = await startSession(SessionManager.create(cwd, sessionsDir));
		await source.sendUserMessage("outgoing");

		fs.rmSync(kit.dir.join(".omp", "agent", "managed-skills", SKILL), { recursive: true, force: true });
		const targetManager = SessionManager.create(cwd, sessionsDir);
		const target = await startSession(targetManager);
		await target.sendUserMessage("first");
		const targetFile = targetManager.getSessionFile()!;
		await target.dispose();

		await source.switchSession(targetFile);
		await source.sendUserMessage("resumed turn");

		const [, targetFirst, resumed] = turns() as [string, string, string];
		expect(systemPrompt(targetFirst)).not.toContain(SKILL);
		expect(noticeCount(resumed)).toBe(0);
	});

	it("announces a skill listed in the persisted head that was deleted before a switchSession", async () => {
		const sessionsDir = kit.dir.join("sessions");
		const targetManager = SessionManager.create(cwd, sessionsDir);
		const target = await startSession(targetManager);
		await writeSkillFile();
		await target.refreshSkills();
		await target.sendUserMessage("first");
		await target.forceHeadFold();
		await target.sendUserMessage("second");
		const targetFile = targetManager.getSessionFile()!;
		await target.dispose();

		fs.rmSync(kit.dir.join(".omp", "agent", "managed-skills", SKILL), { recursive: true, force: true });
		// A file-backed source: switchSession reads the target from the source's storage.
		const source = await startSession(SessionManager.create(cwd, sessionsDir));
		await source.sendUserMessage("outgoing");
		await source.switchSession(targetFile);
		await source.sendUserMessage("resumed turn");

		const [first, , , second] = turns() as [string, string, string, string];
		expect(systemPrompt(first)).toContain(SKILL);
		expect(noticeCount(second)).toBe(1);
	});

	/** Starts on claude-opus-5-5 with `read`, then drops `read` via a carried tool change and resumes with `read`. */
	async function saveAfterToolChangeAndResume(
		deleteBeforeResume: boolean,
	): Promise<{ first: string; resumed: string }> {
		const previousProxy = Bun.env.PI_PROXY_ANTHROPIC;
		Bun.env.PI_PROXY_ANTHROPIC = "http://proxy.example.test:8080";
		__resetProxyCache();
		try {
			const bodies = captureCachedAnthropicFetchBodies();
			const opus = getBundledModel("anthropic", "claude-opus-5-5")!;
			await writeSkillFile();
			const sessionManager = SessionManager.create(cwd, kit.dir.join("sessions"));
			const session = await startSession(sessionManager, ["read", "edit"], opus);
			await session.sendUserMessage("first");
			await session.setActiveToolsByName(["edit"]);
			await session.sendUserMessage("second");
			const sessionFile = sessionManager.getSessionFile()!;
			await session.dispose();

			if (deleteBeforeResume) {
				fs.rmSync(kit.dir.join(".omp", "agent", "managed-skills", SKILL), { recursive: true, force: true });
			}
			const resumedSession = await startSession(await SessionManager.open(sessionFile), ["read", "edit"], opus);
			await resumedSession.sendUserMessage("third");
			await resumedSession.dispose();

			const anthropicTurns = bodies.filter(body => body.includes('"messages"'));
			return { first: anthropicTurns[0]!, resumed: anthropicTurns[2]! };
		} finally {
			restoreEnvValue("PI_PROXY_ANTHROPIC", previousProxy);
			__resetProxyCache();
		}
	}

	it("keeps the persisted skill listing across a carried tool change when the skill is deleted", async () => {
		const { first, resumed } = await saveAfterToolChangeAndResume(true);
		expect(JSON.stringify(JSON.parse(first).system)).toContain(SKILL);
		expect(noticeCount(resumed)).toBe(1);
	});

	it("keeps the persisted skill listing across a carried tool change when the skill is unchanged", async () => {
		const { first, resumed } = await saveAfterToolChangeAndResume(false);
		expect(JSON.stringify(JSON.parse(first).system)).toContain(SKILL);
		expect(noticeCount(resumed)).toBe(0);
	});

	it("preserves parked hidden skills across a warm revive into a cold fold (#22610)", async () => {
		const sessionManager = SessionManager.create(cwd, kit.dir.join("sessions"));
		const sessionFile = sessionManager.getSessionFile()!;
		await writeSkillFile();
		const firstSession = await startSession(sessionManager, undefined, undefined, {
			initialSkillVisibility: { hiddenNames: new Set([SKILL]), promptHiddenNames: new Set([SKILL]) },
		});
		await firstSession.sendUserMessage("first");
		const snap1 = firstSession.snapshotSkillVisibility();
		expect(snap1?.promptHiddenNames.has(SKILL)).toBe(true);
		await firstSession.dispose();

		const warmSession = await startSession(await SessionManager.open(sessionFile), undefined, undefined, {
			initialSkillVisibility: snap1,
		});
		await warmSession.sendUserMessage("second");
		const snap2 = warmSession.snapshotSkillVisibility();
		expect(snap2?.promptHiddenNames.has(SKILL)).toBe(true);
		await warmSession.dispose();

		const coldSession = await startSession(await SessionManager.open(sessionFile), undefined, undefined, {
			initialSkillVisibility: snap2,
		});
		await coldSession.forceHeadFold();
		await coldSession.sendUserMessage("third");
		await coldSession.dispose();

		const [first, second, third] = turns() as [string, string, string];
		expect(systemPrompt(first)).not.toContain(SKILL);
		expect(systemPrompt(second)).toBe(systemPrompt(first));
		expect(noticeCount(second)).toBe(0);
		expect(systemPrompt(third)).not.toContain(SKILL);
		expect(noticeCount(third)).toBe(0);
	});

	it("does not duplicate the skill listing after resuming with skillful off and enabling it", async () => {
		const sessionManager = SessionManager.create(cwd, kit.dir.join("sessions"));
		const sessionFile = sessionManager.getSessionFile()!;
		await writeSkillFile();
		const firstSession = await startSession(sessionManager, undefined, undefined, {
			settings: { skillful: false },
		});
		await firstSession.sendUserMessage("first");
		await firstSession.dispose();

		const resumed = await startSession(await SessionManager.open(sessionFile), undefined, undefined, {
			settings: { skillful: false },
		});
		await resumed.setSkillful(true);
		await resumed.sendUserMessage("second");
		await resumed.dispose();

		const [first, second] = turns() as [string, string];
		expect(systemPrompt(first)).not.toContain(SKILL);
		expect(systemPrompt(second)).toBe(systemPrompt(first));
		expect(noticeCount(second)).toBe(1);
	});
});

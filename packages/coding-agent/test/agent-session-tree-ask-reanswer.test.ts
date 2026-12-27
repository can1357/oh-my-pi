/**
 * `/tree` re-answer for a past `ask` toolResult (issue #5642): a probe hands back the original form
 * (`reopenAsk`) without moving the leaf, and `reanswerAskResult` branches a new sibling toolResult.
 * Only callers opting in via `allowAskReopen` get this; everyone else keeps the plain leaf move (#5895).
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, AgentBusyError, type AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ASK_CONSENT_ENTRY, type AskToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/ask";

const TEST_MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const ASK_ID = "ask-call-1";
const READ_ID = "read-call-1";
const ORIGINAL_HTML = `<form>
  <fieldset>
    <legend>Which deploy target?</legend>
    <label><input type="radio" name="deploy_target" value="staging" checked> staging</label>
    <label><input type="radio" name="deploy_target" value="production"> production</label>
  </fieldset>
</form>`;

type ToolCallSpec = [id: string, name: string, args: Record<string, unknown>];
type SeedOptions = { calls?: ToolCallSpec[]; between?: (sm: SessionManager) => void; reply?: boolean };

const ASK_CALL: ToolCallSpec = [ASK_ID, "ask", { html: ORIGINAL_HTML }];
const READ_CALL: ToolCallSpec = [READ_ID, "read", { path: "config.txt" }];
const sessions: AgentSession[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) await session.dispose();
});

function createTestSession(options: { extensionRunner?: ExtensionRunner; obfuscator?: SecretObfuscator } = {}) {
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: TEST_MODEL, systemPrompt: ["test"], tools: [] },
		}),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: {} as never,
		...options,
	});
	sessions.push(session);
	return { session, sm: session.sessionManager };
}

function userMsg(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

function assistantMsg(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic",
		model: "test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

function toolCallMsg(...calls: ToolCallSpec[]) {
	return {
		...assistantMsg(""),
		content: calls.map(([id, name, args]) => ({ type: "toolCall" as const, id, name, arguments: args })),
		stopReason: "toolUse" as const,
	};
}

function toolResultMsg(toolCallId: string, toolName: string, text: string, details?: unknown) {
	return {
		role: "toolResult" as const,
		toolCallId,
		toolName,
		content: [{ type: "text" as const, text }],
		details,
		isError: false,
		timestamp: Date.now(),
	};
}

function answer(target: string): AgentToolResult<AskToolDetails> {
	return {
		content: [{ type: "text", text: `User answers:\n{\n  "deploy_target": "${target}"\n}` }],
		details: { answers: [{ name: "deploy_target", question: "Which deploy target?", answer: target }] },
	};
}

/** user -> assistant(toolCalls) -> [between] -> ask toolResult (staging) -> [assistant reply]. */
function seedAsk(sm: SessionManager, { calls = [ASK_CALL], between, reply = true }: SeedOptions = {}) {
	sm.appendMessage(userMsg("please deploy"));
	const askCallEntryId = sm.appendMessage(toolCallMsg(...calls));
	between?.(sm);
	const tr1Id = sm.appendMessage(toolResultMsg(ASK_ID, "ask", "User selected: staging", answer("staging").details));
	const a2Id = reply ? sm.appendMessage(assistantMsg("deploying to staging")) : undefined;
	return { askCallEntryId, tr1Id, a2Id };
}

function seedRead(sm: SessionManager): string {
	sm.appendMessage(userMsg("read the config"));
	sm.appendMessage(toolCallMsg(READ_CALL));
	const tr1Id = sm.appendMessage(toolResultMsg(READ_ID, "read", "file body"));
	sm.appendMessage(assistantMsg("done reading"));
	return tr1Id;
}

describe("AgentSession tree navigation onto an ask toolResult", () => {
	it.each<[string, SeedOptions]>([
		["is the toolResult's direct parent", {}],
		// One assistant turn can emit another tool call first; its toolResult becomes the ask result's parent.
		[
			"precedes a sibling tool's result",
			{ calls: [READ_CALL, ASK_CALL], between: sm => sm.appendMessage(toolResultMsg(READ_ID, "read", "file body")) },
		],
		// Real sessions persist a `custom` tool_execution_start entry before every toolResult.
		[
			"precedes a tool_execution_start entry",
			{ between: sm => sm.appendCustomEntry("tool_execution_start", { toolCallId: ASK_ID, toolName: "ask" }) },
		],
	])("hands back reopenAsk without moving the leaf when the ask toolCall %s", async (_, seed) => {
		const { session, sm } = createTestSession();
		const { tr1Id } = seedAsk(sm, seed);
		const leafBeforeProbe = sm.getLeafId();

		const result = await session.navigateTree(tr1Id, { allowAskReopen: true });

		expect(result).toMatchObject({ cancelled: false, reopenAsk: { toolCallId: ASK_ID, html: ORIGINAL_HTML } });
		expect(result.askReanswerCommitted).toBeFalsy();
		expect(sm.getLeafId()).toBe(leafBeforeProbe);
	});

	it.each([
		["after a follow-up reply", true],
		// The user interrupted right after answering: the `targetId === oldLeafId` no-op must not swallow the protocol.
		["when the ask result is the current leaf", false],
	])("branches a re-answer as a new sibling and resumes only on request %s", async (_, reply) => {
		const { session, sm } = createTestSession();
		const { askCallEntryId, tr1Id, a2Id } = seedAsk(sm, { reply });
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue(undefined);
		const leafBeforeProbe = sm.getLeafId();

		const probe = await session.navigateTree(tr1Id, { allowAskReopen: true });
		expect(probe.reopenAsk?.html).toBe(ORIGINAL_HTML);
		expect(sm.getLeafId()).toBe(leafBeforeProbe);

		const result = await session.navigateTree(tr1Id, {
			allowAskReopen: true,
			reanswerAskResult: answer("production"),
		});

		expect(result).toMatchObject({ cancelled: false, askReanswerCommitted: true });
		const newLeafId = sm.getLeafId()!;
		expect(newLeafId).not.toBe(tr1Id);
		// The answer's own consent record sits between the call and the result, as after a live `ask`.
		const newResult = sm.getEntry(newLeafId)!;
		expect(newResult).toMatchObject({
			type: "message",
			message: { role: "toolResult", toolCallId: ASK_ID, toolName: "ask", ...answer("production") },
		});
		expect(sm.getEntry(newResult.parentId!)).toMatchObject({
			type: "custom",
			customType: ASK_CONSENT_ENTRY,
			parentId: askCallEntryId,
			data: { toolCallId: ASK_ID, answers: answer("production").details!.answers },
		});
		expect(sm.getEntry(tr1Id)).toMatchObject({
			type: "message",
			parentId: askCallEntryId,
			message: { role: "toolResult", details: answer("staging").details },
		});
		expect(sm.getChildren(askCallEntryId).map(e => e.id)).toEqual(
			expect.arrayContaining([tr1Id, newResult.parentId!]),
		);
		if (a2Id) expect(sm.getEntry(a2Id)?.parentId).toBe(tr1Id);

		// navigateTree only reports the commit; the caller resumes after rebuilding its transcript (#6483).
		await session.waitForIdle();
		expect(continueSpy).not.toHaveBeenCalled();
		expect(session.messages.at(-1)?.role).toBe("toolResult");
		session.resumeAfterAskReanswer();
		await session.waitForIdle();
		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	it.each<[string, (sm: SessionManager) => string, { allowAskReopen?: boolean }]>([
		["a non-ask toolResult", seedRead, { allowAskReopen: true }],
		// Neither form `html` nor a legacy `questions[]` entry with its question text.
		[
			"an ask whose arguments can't be recovered",
			sm => seedAsk(sm, { calls: [[ASK_ID, "ask", { questions: [{ id: "deploy_target" }] }]] }).tr1Id,
			{ allowAskReopen: true },
		],
		// Extensions, hooks, ACP and session-extension actions never handle reopenAsk.
		["an ask for a caller without allowAskReopen", sm => seedAsk(sm).tr1Id, {}],
	])("moves the leaf directly onto %s", async (_, seed, options) => {
		const { session, sm } = createTestSession();
		const targetId = seed(sm);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue(undefined);

		const result = await session.navigateTree(targetId, options);

		expect(result.cancelled).toBe(false);
		expect(result.reopenAsk).toBeUndefined();
		expect(result.editorText).toBeUndefined();
		expect(result.askReanswerCommitted).toBeFalsy();
		expect(sm.getLeafId()).toBe(targetId);
		await session.waitForIdle();
		expect(continueSpy).not.toHaveBeenCalled();
	});

	it.each<[string, SeedOptions]>([
		["with no recorded consent", {}],
		[
			"behind its recorded consent",
			{
				between: sm => {
					sm.appendCustomEntry("tool_execution_start", { toolCallId: ASK_ID, toolName: "ask" });
					sm.appendCustomEntry(ASK_CONSENT_ENTRY, {
						toolCallId: ASK_ID,
						answers: answer("staging").details!.answers,
					});
				},
			},
		],
	])("lands an off-branch pick of the ask call on the newest answer, the first one %s", async (_, seed) => {
		const { session, sm } = createTestSession();
		const { askCallEntryId, tr1Id } = seedAsk(sm, seed);
		const root = sm.getEntry(askCallEntryId)!.parentId!;
		const reanswer = async (targetId: string, target: string) => {
			await session.navigateTree(targetId, { allowAskReopen: true, reanswerAskResult: answer(target) });
			return sm.getLeafId()!;
		};
		const pickOffBranch = async () => {
			sm.branch(root);
			sm.appendMessage(assistantMsg("another branch"));
			await session.navigateTree(askCallEntryId);
			return sm.getLeafId();
		};

		const second = await reanswer(tr1Id, "production");
		expect(await pickOffBranch()).toBe(second);
		await reanswer(tr1Id, "canary");
		// Answering an older answer again still makes the newest one.
		const newest = await reanswer(second, "preview");
		expect(await pickOffBranch()).toBe(newest);
	});

	it("summarizes the abandoned branch, including the replaced answer, on a re-answer completion", async () => {
		const capturedEntryIds: string[][] = [];
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session_before_tree"),
			emit: vi.fn(async (event: { type: string; preparation?: { entriesToSummarize: Array<{ id: string }> } }) => {
				if (event.type !== "session_before_tree" || !event.preparation) return undefined;
				capturedEntryIds.push(event.preparation.entriesToSummarize.map(e => e.id));
				// Stub summary skips the model-backed summarizer.
				return { summary: { summary: "stub summary" } };
			}),
		} as unknown as ExtensionRunner;
		const { session, sm } = createTestSession({ extensionRunner });
		const { askCallEntryId, tr1Id } = seedAsk(sm);

		await session.navigateTree(tr1Id, { allowAskReopen: true });
		const result = await session.navigateTree(tr1Id, {
			allowAskReopen: true,
			summarize: true,
			reanswerAskResult: answer("production"),
		});

		expect(result.cancelled).toBe(false);
		expect(result.summaryEntry).toBeDefined();
		// The staging answer is neither on the new leaf's path nor the branch point; omitting it loses that choice.
		expect(capturedEntryIds).toHaveLength(1);
		expect(capturedEntryIds[0]).toContain(tr1Id);
		expect(capturedEntryIds[0]).not.toContain(askCallEntryId);
	});

	it("keeps recovered ask arguments masked when secret obfuscation is active", async () => {
		const SECRET = "SUPER_SECRET_TOKEN_12345";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }]);
		const plainQuestion = `Deploy using token ${SECRET}?`;
		const obfuscatedQuestion = obfuscator.obfuscate(plainQuestion);
		expect(obfuscatedQuestion).not.toContain(SECRET);
		const { session, sm } = createTestSession({ obfuscator });
		// A replacer function: the `$$…$$` placeholder would read as `$` escapes in a replacement string.
		const html = ORIGINAL_HTML.replace("Which deploy target?", () => obfuscatedQuestion);
		const { tr1Id } = seedAsk(sm, { calls: [[ASK_ID, "ask", { html }]] });

		const result = await session.navigateTree(tr1Id, { allowAskReopen: true });

		// Secrets stay masked on every surface; only tool execution sees plaintext.
		expect(result.reopenAsk?.html).toBe(html);
		expect(result.reopenAsk?.html).not.toContain(SECRET);
	});

	it("coalesces concurrent continuation sources instead of calling a busy agent", async () => {
		const { session } = createTestSession();
		const releaseContinue = Promise.withResolvers<void>();
		const continueStarted = Promise.withResolvers<void>();
		let continueInFlight = false;
		const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			if (continueInFlight) throw new AgentBusyError();
			continueInFlight = true;
			continueStarted.resolve();
			await releaseContinue.promise;
			continueInFlight = false;
		});

		session.resumeAfterAskReanswer();
		session.resumeAfterAskReanswer();
		await continueStarted.promise;
		releaseContinue.resolve();
		await session.waitForIdle();

		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	it("starts a fresh continue for work queued while a scheduled continuation settles", async () => {
		// A continuation scheduled during the settle drain must not coalesce onto the finished attempt.
		const { session } = createTestSession();
		let calls = 0;
		vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			calls++;
			if (calls > 1) return session.agent.replaceQueues([], []);
			// The turn ended with a steer stranded past its final queue poll.
			session.agent.steer({
				role: "user",
				content: "stranded",
				steering: true,
				attribution: "user",
				timestamp: Date.now(),
			});
		});

		session.resumeAfterAskReanswer();
		await session.waitForIdle();

		expect(calls).toBe(2);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});
});

/**
 * Regression: the per-turn supersede/useless prune pass rewrote the live context without persisting it, so
 * fork/resume rebuilt a divergent prefix and cold-missed the prompt cache. A from-disk rebuild must match live state.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AdvisorOutputQuarantinedError, AdvisorRuntime } from "@oh-my-pi/pi-coding-agent/advisor/runtime";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { VIBE_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { logger } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, harnessDir, sonnet } from "./helpers/t-agent-session-7";
import { userMsg as user } from "./utilities";

const BIG_CALL_ID = "call-big-useless";
const BIG_TEXT = "match line\n".repeat(20000);
const ADVISOR_REPLY = "ADVISOR_REPLY_SENTINEL";
const FIRST_PROMPT = "Investigate every module of the project.";
const model = sonnet();
const assistantMessage = (content: AssistantMessage["content"]): AssistantMessage => ({
	...createAssistantMessage(""),
	content,
	model: model.id,
	stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
});
const say = (text: string) => assistantMessage([{ type: "text", text }]);

function toolResult(toolCallId: string, toolName: string, text: string, useless = false): ToolResultMessage {
	const content = [{ type: "text" as const, text }];
	return { role: "toolResult", toolCallId, toolName, content, isError: false, useless, timestamp: Date.now() };
}

const grepCall = (id: string, pattern: string) =>
	assistantMessage([{ type: "toolCall", id, name: "grep", arguments: { pattern } }]);

/** A prune-elided copy of a tool result, as the rebuild produces it. */
const pruned = (message: AgentMessage) =>
	({ ...message, content: [{ type: "text", text: USELESS_NOTICE }], prunedAt: Date.now() }) as AgentMessage;

function resultText(messages: AgentMessage[]): string | undefined {
	const message = messages.find(candidate => candidate.role === "toolResult" && candidate.toolCallId === BIG_CALL_ID);
	const block = message?.role === "toolResult" ? message.content.find(part => part.type === "text") : undefined;
	return block?.type === "text" ? block.text : undefined;
}

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
});

/**
 * Session whose only prune candidate is a big useless result inside the cache-warm window.
 * `seed` appends more history behind it before the session starts.
 */
function setup(options: { seed?: (sessionManager: SessionManager) => void } = {}) {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	[
		user(FIRST_PROMPT),
		grepCall(BIG_CALL_ID, "TODO"),
		toolResult(BIG_CALL_ID, "grep", BIG_TEXT, true),
		say("Nothing relevant found; moving on."),
	].forEach(message => sessionManager.appendMessage(message));
	options.seed?.(sessionManager);
	const advisorModel = createMockModel({ provider: "anthropic", handler: { content: [ADVISOR_REPLY] } });
	const { session } = createTestSession({
		sessionManager,
		messages: [],
		mock: { provider: "anthropic", handler: { content: ["Primary step done."] } },
		settings: { "compaction.dropUseless": true, "compaction.supersedeReads": true },
		config: {
			advisorStreamFn: advisorModel.stream,
			// Enough for `#withEvalStateContext` to append its synthetic message once history holds an `eval` call.
			evalToolSession: { cwd: harnessDir().path(), getEvalSessionId: () => "prune-eval" } as unknown as ToolSession,
		},
	});
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	return { session, sessionManager, advisorModel };
}

/** Commits a turn outside the agent loop (no advisor review); its agent end runs the prune pass. */
async function commitTurn(session: AgentSession, messages: AgentMessage[] = [say("Continuing.")]) {
	for (const message of messages) session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages });
	await session.waitForIdle();
}

/** Counts advisor context resets caused by a changed delivered prefix during `run`. */
async function prefixResets(run: () => Promise<void>): Promise<number> {
	const debug = vi.spyOn(logger, "debug");
	await run();
	return debug.mock.calls.filter(
		([message, details]) =>
			message === "advisor context reset" && JSON.stringify(details).includes("delivered-prefix-changed"),
	).length;
}

/** An AdvisorRuntime over a stub agent whose transcript is `snapshotMessages()`. */
function runtimeOver(snapshotMessages: () => AgentMessage[], prompt = async (_input: unknown) => {}) {
	const agent = { prompt, abort: () => {}, reset: () => {}, state: { messages: [] } };
	return new AdvisorRuntime(agent, { snapshotMessages }, 0);
}

describe("AgentSession per-turn prune persistence", () => {
	it("persists the pruned rewrite so a from-disk rebuild matches the live context", async () => {
		const { session, sessionManager } = setup();
		await commitTurn(session);
		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);

		await sessionManager.flush();
		const reloaded = await SessionManager.open(sessionManager.getSessionFile()!, harnessDir().path());
		expect(resultText(reloaded.buildSessionContext().messages)).toBe(USELESS_NOTICE);
	});

	it("keeps Vibe active across a prune without restoring its directive after exit or reload", async () => {
		const { session, sessionManager } = setup();
		session.setVibeModeState({ enabled: true });
		await session.prompt("Delegate the next step.");
		await session.waitForIdle();

		const isVibe = (m: AgentMessage) => m.role === "custom" && m.customType === VIBE_MODE_CONTEXT_MESSAGE_TYPE;
		const live = session.agent.state.messages;
		expect(resultText(live)).toBe(USELESS_NOTICE);
		const directive = live.findIndex(isVibe);
		expect(directive).toBeGreaterThan(live.findIndex(m => m.role === "toolResult"));
		expect(directive + 1).toBe(live.findLastIndex(m => m.role === "user"));
		expect(sessionManager.buildSessionContext().messages.some(isVibe)).toBe(false);
		session.setVibeModeState(undefined);
		expect(session.agent.state.messages.some(isVibe)).toBe(false);
	});

	it("prunes a result behind an OpenAI remote compaction that the active model reads instead of replaying", async () => {
		const { session } = setup({
			seed: sessionManager => {
				const keptId = sessionManager.appendMessage(user("After the grep."));
				const compactionItem = { type: "compaction", encrypted_content: "opaque-native-state" };
				sessionManager.appendCompaction("Remote compaction placeholder", "Remote compaction", keptId, 10_000, {
					method: "remote",
					preserveData: {
						openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
					},
				});
			},
		});
		// Claude reads the raw history behind the compaction it cannot replay.
		expect(resultText(session.agent.state.messages)).toBe(BIG_TEXT);

		await commitTurn(session);

		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);
	});

	it("settles the run and restores the result when persisting the prune fails", async () => {
		const { session, sessionManager } = setup();
		const rewrite = vi.spyOn(sessionManager, "rewriteEntries").mockRejectedValueOnce(new Error("rewrite failed"));
		const settles: string[] = [];
		const notices: string[] = [];
		session.subscribeRunState(state => settles.push(state));
		session.subscribe(event => {
			if (event.type === "agent_end" || event.type === "agent_pause") settles.push(event.type);
			if (event.type === "notice") notices.push(event.message);
		});
		await commitTurn(session);

		// The run reports idle and publishes one agent_end, so the UI stops its working indicator.
		expect(rewrite).toHaveBeenCalledTimes(1);
		expect(settles).toEqual(["running", "idle", "agent_end"]);
		expect(notices.some(message => message.includes("rewrite failed"))).toBe(true);
		// The blanked result was restored: live context matches durable history.
		expect(resultText(session.agent.state.messages)).toBe(BIG_TEXT);
		const entry = sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "toolResult");
		expect(entry).toMatchObject({ message: { content: [{ type: "text", text: BIG_TEXT }], prunedAt: undefined } });
	});

	/** Advisor enabled; `reviewedTurn` runs a real primary turn (advisor delta + prune pass). */
	function advisorSetup() {
		const harness = setup();
		harness.session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(harness.session.setAdvisorEnabled(true)).toBe(true);
		const reviewedTurn = async (text: string) => {
			await harness.session.agent.prompt(text);
			await harness.session.waitForIdle();
			expect(await harness.session.waitForAdvisorCatchup(2_000)).toBe(true);
		};
		/** The advisor kept its own history and was not re-sent (or re-primed with) the transcript. */
		const expectIncrementalReview = async (text: string) => {
			expect(await prefixResets(() => reviewedTurn(text))).toBe(0);
			const request = JSON.stringify(harness.advisorModel.calls.at(-1)?.context.messages);
			expect(request).toContain(ADVISOR_REPLY);
			expect(request).not.toContain(FIRST_PROMPT);
		};
		return { ...harness, reviewedTurn, expectIncrementalReview };
	}

	// Context rebuilds hand the advisor equal clones; the comparison falls through to the pruned content's fingerprint.
	it.each([false, true])("reviews the step after a prune incrementally (equal clone: %p)", async clone => {
		const { session, reviewedTurn, expectIncrementalReview } = advisorSetup();
		await reviewedTurn("turn one");
		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);
		if (clone) session.agent.replaceMessages(structuredClone(session.agent.state.messages));
		await expectIncrementalReview("turn two");
	});

	it("keeps the advisor's context across two prunes while the eval state message keeps its slot", async () => {
		const { session, reviewedTurn, expectIncrementalReview } = advisorSetup();
		// An `eval` call makes the next display rebuild append an `eval-state-context` snapshot at the tail.
		await commitTurn(session, [
			assistantMessage([{ type: "toolCall", id: "call-eval", name: "eval", arguments: { code: "1 + 1" } }]),
			toolResult("call-eval", "eval", "2"),
			say("Evaluated."),
		]);
		const evalSlots = () =>
			session.agent.state.messages.flatMap((message, index) =>
				message.role === "custom" && message.customType === "eval-state-context" ? [index] : [],
			);
		const slot = session.agent.state.messages.length - 1;
		expect(evalSlots()).toEqual([slot]);
		await reviewedTurn("turn one");

		// Second prune: the persisted snapshot stays where it was sent; no copy moves to the tail.
		await commitTurn(session, [
			grepCall("call-big-2", "FIXME"),
			toolResult("call-big-2", "grep", "other line\n".repeat(20000), true),
			say("Nothing there either."),
		]);
		expect(evalSlots()).toEqual([slot]);
		await expectIncrementalReview("turn two");
	});

	it("still resets when a delivered message the prune did not elide was replaced", async () => {
		const messages: AgentMessage[] = [user("one"), toolResult("call-a", "read", "file body"), user("two")];
		const runtime = runtimeOver(() => messages);
		runtime.onTurnEnd(messages);
		await runtime.waitForCatchup(1_000, 1);
		// The prune elides the result while an unrelated rewrite replaced another delivered message.
		messages[1] = pruned(messages[1]);
		messages[2] = user("two, edited");
		runtime.rebaseDeliveredPrefix("prune-tool-outputs");
		messages.push(user("next step"));

		const resets = await prefixResets(async () => {
			runtime.onTurnEnd(messages);
			await runtime.waitForCatchup(1_000, 1);
		});
		expect(resets).toBe(1);
		runtime.dispose();
	});

	it("re-primes a quarantined review from the pruned transcript, not the pre-prune snapshot", async () => {
		const firstPrompt = Promise.withResolvers<void>();
		const firstPromptStarted = Promise.withResolvers<void>();
		const replay = Promise.withResolvers<string>();
		const result = toolResult("call-big", "grep", "match line\n".repeat(30).trimEnd());
		let current: AgentMessage[] = [user("one"), grepCall("call-big", "TODO"), result];
		let promptCalls = 0;
		// The live session swaps in a new array on every rebuild; mirror that.
		const snapshot = () => current;
		const runtime = runtimeOver(snapshot, async input => {
			if (++promptCalls > 1) return replay.resolve(JSON.stringify(input));
			firstPromptStarted.resolve();
			await firstPrompt.promise;
		});
		runtime.onTurnEnd(current);
		await firstPromptStarted.promise;
		// Queued while the first review still runs, so the quarantine re-primes.
		current = [...current, user("two")];
		runtime.onTurnEnd(current);
		// The prune rebuilds the transcript into a fresh array with the result elided.
		current = current.map(message => (message.role === "toolResult" ? pruned(message) : message));
		runtime.rebaseDeliveredPrefix("prune-tool-outputs");

		firstPrompt.reject(new AdvisorOutputQuarantinedError("quarantined"));
		const replayed = await replay.promise;
		expect(replayed).toContain("⇒ ok · 1 line");
		expect(replayed).not.toContain("30 lines");
		runtime.dispose();
	});
});

/**
 * Regression: the per-turn supersede/useless prune pass rewrote the live context without persisting it, so
 * fork/resume rebuilt a divergent prefix and cold-missed the prompt cache. A from-disk rebuild must match live state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type AgentMessage, RESCUE_SHAKE_CONFIG } from "@oh-my-pi/pi-agent-core";
import { USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AdvisorOutputQuarantinedError, AdvisorRuntime } from "@oh-my-pi/pi-coding-agent/advisor/runtime";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { logger, withTimeout } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { COLLECT_DEADLINE_MS, collected } from "./helpers/gc";
import { createTestSession, disposeTestSessions, harnessDir, onDispose, sonnet } from "./helpers/t-agent-session-7";
import { userMsg as user } from "./utilities";

/** Bound on one idle drain, journal rewrite, session transition, or fixture release on this small session file. */
const SETTLE_TIMEOUT_MS = 5_000;
/**
 * Bound on `AgentSession.dispose()`, whose own drains stop after 5 s (post-prompt tasks), 3 s (auto-learn
 * capture), 3 s (owned tabs, computer sessions and MCP, in parallel) and 5 s (the run settling).
 */
const DISPOSE_TIMEOUT_MS = 20_000;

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

/** Session whose only prune candidate is a big useless result inside the cache-warm window. */
function setup() {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	[
		user(FIRST_PROMPT),
		grepCall(BIG_CALL_ID, "TODO"),
		toolResult(BIG_CALL_ID, "grep", BIG_TEXT, true),
		say("Nothing relevant found; moving on."),
	].forEach(message => sessionManager.appendMessage(message));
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

	/**
	 * The stale pass keeps the calls the latest compaction summarized away
	 * across turns. Once the session rewrites one of them in place, the next
	 * pass must pair the kept result with the call as rewritten: a stale call
	 * keys the result by the file it no longer shows, and a newer read of that
	 * file blanks it. Once the conversation ends, the session must let go of
	 * the entries it looked those calls up in.
	 */
	describe("across a compaction boundary", () => {
		const fileBody = "export const value = 1;\n".repeat(200);
		let session: AgentSession;
		let sessionManager: SessionManager;

		beforeEach(() => {
			({ session, sessionManager } = setup());
		});

		function readCall(toolCallId: string, path: string): AssistantMessage {
			return assistantMessage([{ type: "toolCall", id: toolCallId, name: "read", arguments: { path } }]);
		}

		function readResult(toolCallId: string): ToolResultMessage {
			return toolResult(toolCallId, "read", fileBody);
		}

		/** Appends a compaction that keeps a read's result and summarizes away its call, and adopts the new context. */
		function compactAwayReadCall(): { callEntryId: string; keptId: string } {
			const callEntryId = sessionManager.appendMessage(readCall("call-kept", "src/a.ts"));
			const keptId = sessionManager.appendMessage(readResult("call-kept"));
			sessionManager.appendCompaction("Read src/a.ts.", undefined, keptId, 10_000);
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			return { callEntryId, keptId };
		}

		/** Commits a turn outside the agent loop, within SETTLE_TIMEOUT_MS; its agent end runs the stale pass. */
		function settleTurn(messages: AgentMessage[]): Promise<void> {
			return withTimeout(
				commitTurn(session, messages),
				SETTLE_TIMEOUT_MS,
				"Timed out waiting for the stale pass to settle",
			);
		}

		// Two turns and a journal rewrite, each bounded by SETTLE_TIMEOUT_MS (5 s): 20 s covers them.
		it("pairs a kept read with its summarized-away call as the session rewrote it", async () => {
			const { callEntryId, keptId } = compactAwayReadCall();
			// Nothing reads src/a.ts again yet: the stale pass pairs the kept result with that call and keeps it.
			await settleTurn([say("Read it.")]);

			// The session rewrites that call in place to read src/b.ts; then src/a.ts is read again.
			const callEntry = sessionManager.getEntry(callEntryId);
			if (callEntry?.type !== "message") throw new Error("Expected the kept read's call entry");
			callEntry.message = readCall("call-kept", "src/b.ts");
			await withTimeout(sessionManager.rewriteEntries(), SETTLE_TIMEOUT_MS, "Timed out rewriting the journal");
			await settleTurn([readCall("call-newer", "src/a.ts"), readResult("call-newer"), say("Read it again.")]);

			// The kept result shows src/b.ts, so the newer read of src/a.ts leaves it in context.
			const kept = sessionManager.getEntry(keptId);
			const keptMsg = kept?.type === "message" ? kept.message : undefined;
			expect(keptMsg).toMatchObject({ content: [{ type: "text", text: fileBody }] });
			expect(keptMsg && "prunedAt" in keptMsg ? keptMsg.prunedAt : undefined).toBeUndefined();
		}, 20_000);

		describe("after a native compaction that ran across /clear", () => {
			/**
			 * Appends `/clear`, a read of src/a.ts, then a native compaction that began before `/clear`: it kept no
			 * entry and summarized the history through `snapshotId`, an entry before `/clear`, so the prompt still
			 * sends every entry after that one, the read between `/clear` and the compaction included. Adopts the
			 * new context and returns that read's result.
			 */
			function compactAcrossClear(snapshotId: string): string {
				sessionManager.appendResetBoundary();
				sessionManager.appendMessage(readCall("call-live", "src/a.ts"));
				const liveId = sessionManager.appendMessage(readResult("call-live"));
				sessionManager.appendCompaction("Investigated the project.", undefined, "", 10_000, {
					providerReplayThroughEntryId: snapshotId,
					preserveData: {
						anthropicCompaction: {
							provider: "anthropic",
							content: "Investigated the project.",
							signature: "sig",
						},
					},
				});
				session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
				if (!liveToolResultSent("call-live"))
					throw new Error("Expected the prompt to send the read made after /clear");
				return liveId;
			}

			/** The last entry before `/clear`: the compaction then keeps nothing from before it. */
			function lastSeededEntryId(): string {
				const leafId = sessionManager.getLeafId();
				if (!leafId) throw new Error("Expected the seeded history before /clear");
				return leafId;
			}

			function liveToolResultSent(toolCallId: string): boolean {
				return session.agent.state.messages.some(
					message => message.role === "toolResult" && message.toolCallId === toolCallId,
				);
			}

			function storedToolResult(id: string): ToolResultMessage {
				const entry = sessionManager.getEntry(id);
				if (entry?.type !== "message" || entry.message.role !== "toolResult") {
					throw new Error(`Expected tool result entry ${id}`);
				}
				return entry.message;
			}

			// One turn, bounded by SETTLE_TIMEOUT_MS (5 s): 10 s covers it.
			it("prunes the read made after /clear once a newer read supersedes it", async () => {
				const liveId = compactAcrossClear(lastSeededEntryId());

				await settleTurn([readCall("call-newer", "src/a.ts"), readResult("call-newer"), say("Read it again.")]);

				// The prompt sends that read, and the newer one supersedes it.
				expect(storedToolResult(liveId).prunedAt).toBeDefined();
			}, 10_000);

			// One shake, bounded by SETTLE_TIMEOUT_MS (5 s): 10 s covers it.
			it("lets shake elide the read made after /clear", async () => {
				const liveId = compactAcrossClear(lastSeededEntryId());

				const result = await withTimeout(
					session.shake("elide", { config: RESCUE_SHAKE_CONFIG }),
					SETTLE_TIMEOUT_MS,
					"Timed out on shake",
				);

				expect(result.toolResultsDropped).toBe(1);
				expect(storedToolResult(liveId).content).not.toEqual([{ type: "text", text: fileBody }]);
			}, 10_000);

			// One turn, bounded by SETTLE_TIMEOUT_MS (5 s): 10 s covers it.
			it("prunes the useless result the compaction kept from before /clear", async () => {
				// The snapshot is the seeded prompt, so the seeded grep call and its useless result are kept.
				const branch = sessionManager.getBranch();
				const prompt = branch.find(entry => entry.type === "message" && entry.message.role === "user");
				const grep = branch.find(
					entry =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === BIG_CALL_ID,
				);
				if (!prompt || !grep) throw new Error("Expected the seeded prompt and grep result");
				compactAcrossClear(prompt.id);
				if (!liveToolResultSent(BIG_CALL_ID)) throw new Error("Expected the prompt to send the kept grep result");

				await settleTurn([say("Moving on.")]);

				expect(storedToolResult(grep.id).prunedAt).toBeDefined();
				expect(storedToolResult(grep.id).content).toEqual([{ type: "text", text: USELESS_NOTICE }]);
			}, 10_000);
		});

		describe("when the conversation ends", () => {
			/** Kept out of the test body so no strong local binding outlives the capture. */
			function weakRefToEntry(id: string): WeakRef<object> {
				const entry = sessionManager.getEntry(id);
				if (!entry) throw new Error(`Expected entry ${id} on the branch`);
				return new WeakRef(entry);
			}

			/**
			 * Compacts away a kept read's call and commits a turn, whose stale pass looks that call up
			 * before the boundary; returns the call's entry, observed weakly.
			 */
			async function lookUpSummarizedAwayCall(): Promise<WeakRef<object>> {
				const { callEntryId } = compactAwayReadCall();
				await settleTurn([say("Read it.")]);
				return weakRefToEntry(callEntryId);
			}

			/** A saved session in the same directory, for this one to resume in its place. */
			async function savedOtherSession(): Promise<string> {
				const manager = SessionManager.create(harnessDir().path(), harnessDir().join("other-sessions"));
				onDispose(() =>
					withTimeout(manager.close(), SETTLE_TIMEOUT_MS, "Timed out closing the other session's manager"),
				);
				manager.appendMessage({ role: "user", content: "Another conversation.", timestamp: Date.now() });
				await withTimeout(manager.ensureOnDisk(), SETTLE_TIMEOUT_MS, "Timed out saving the other session");
				const file = manager.getSessionFile();
				if (!file) throw new Error("Expected the other session's file");
				await withTimeout(manager.close(), SETTLE_TIMEOUT_MS, "Timed out closing the other session");
				return file;
			}

			/**
			 * Each way a conversation ends whose session lets go of the summarized-away entries, resolving
			 * whether it went through. `/clear` and a `/btw` branch keep those entries on the session's tree.
			 */
			const endings: Array<[name: string, end: () => Promise<boolean>]> = [
				["/new", () => session.newSession()],
				["a resume of another session", async () => session.switchSession(await savedOtherSession())],
				[
					"a branch from the first prompt",
					async () => {
						const branch = sessionManager.getBranch();
						const prompt = branch.find(entry => entry.type === "message" && entry.message.role === "user");
						if (!prompt) throw new Error("Expected the seeded prompt");
						return !(await session.branch(prompt.id)).cancelled;
					},
				],
				[
					"dispose",
					async () => {
						await session.dispose();
						return true;
					},
				],
			];

			for (const [name, end] of endings) {
				// A turn (SETTLE_TIMEOUT_MS, 5 s), the ending (DISPOSE_TIMEOUT_MS, 20 s), then collection
				// (COLLECT_DEADLINE_MS, 15 s): 45 s covers them.
				it(`releases the summarized-away call the stale pass looked up on ${name}`, async () => {
					const call = await lookUpSummarizedAwayCall();

					const ended = await withTimeout(end(), DISPOSE_TIMEOUT_MS, `Timed out ending the conversation: ${name}`);
					expect(ended).toBe(true);

					// Checked right after the ending, before a later pass could replace what the session cached.
					expect(await collected(call, COLLECT_DEADLINE_MS)).toBe(true);
				}, 45_000);
			}

			// A turn (SETTLE_TIMEOUT_MS, 5 s), the failed `/new` (DISPOSE_TIMEOUT_MS, 20 s), then collection
			// (COLLECT_DEADLINE_MS, 15 s): 45 s covers them.
			it("releases the summarized-away call the stale pass looked up when /new fails to save its new journal", async () => {
				const call = await lookUpSummarizedAwayCall();
				const failure = new Error("injected journal write failure");
				const ensureOnDisk = vi.spyOn(sessionManager, "ensureOnDisk").mockRejectedValue(failure);
				let outcome: unknown;
				try {
					outcome = await withTimeout(
						session.newSession().then(
							() => "started",
							(error: unknown) => error,
						),
						DISPOSE_TIMEOUT_MS,
						"Timed out on /new",
					);
				} finally {
					ensureOnDisk.mockRestore();
				}

				// The manager dropped the old conversation, then failed to write the new journal.
				expect(outcome).toBe(failure);
				expect(sessionManager.getBranch()).toEqual([]);
				expect(await collected(call, COLLECT_DEADLINE_MS)).toBe(true);
			}, 45_000);

			// Two turns and `/clear` between them, each within SETTLE_TIMEOUT_MS (5 s): 20 s covers them.
			it("leaves the history before /clear out of the passes after it", async () => {
				const { keptId } = compactAwayReadCall();
				await settleTurn([say("Read it.")]);
				const reset = await withTimeout(session.resetSessionContext(), SETTLE_TIMEOUT_MS, "Timed out on /clear");
				expect(reset).toBeDefined();

				// src/a.ts is read again after `/clear`. The kept read before it no longer reaches the prompt, and
				// the compaction before `/clear` bounds nothing after it, so the newer read leaves the kept one alone.
				await settleTurn([readCall("call-newer", "src/a.ts"), readResult("call-newer"), say("Read it again.")]);

				const kept = sessionManager.getEntry(keptId);
				const keptMsg = kept?.type === "message" ? kept.message : undefined;
				expect(keptMsg).toMatchObject({ content: [{ type: "text", text: fileBody }] });
				expect(keptMsg && "prunedAt" in keptMsg ? keptMsg.prunedAt : undefined).toBeUndefined();
			}, 20_000);
		});
	});
});

/**
 * Regression: the per-turn supersede/useless prune pass rewrote the live context without persisting it, so
 * fork/resume rebuilt a divergent prefix and cold-missed the prompt cache. A from-disk rebuild must match live state.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AdvisorOutputQuarantinedError, AdvisorRuntime } from "@oh-my-pi/pi-coding-agent/advisor/runtime";
import { runAnonymizeCommand } from "@oh-my-pi/pi-coding-agent/cli/anonymize-cli";
import { TRANSCRIPT_READ_CAP } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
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

function resultText(messages: readonly AgentMessage[], toolCallId = BIG_CALL_ID): string | undefined {
	const message = messages.find(candidate => candidate.role === "toolResult" && candidate.toolCallId === toolCallId);
	const block = message?.role === "toolResult" ? message.content.find(part => part.type === "text") : undefined;
	return block?.type === "text" ? block.text : undefined;
}

/**
 * File storage that counts the bytes the session layer hands it — whole-body
 * publishes plus appended lines — and can fail one append, the way a full or
 * read-only disk refuses a write.
 */
class InstrumentedFileSessionStorage extends FileSessionStorage {
	bytesWritten = 0;
	/** The next appended line containing this text throws instead of landing. */
	failNextAppendContaining: string | undefined;

	override writeTextSync(filePath: string, content: string, options?: SessionStorageWriteOptions): void {
		this.bytesWritten += Buffer.byteLength(content, "utf8");
		super.writeTextSync(filePath, content, options);
	}

	override writeTextAtomic(filePath: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		this.bytesWritten += Buffer.byteLength(content, "utf8");
		return super.writeTextAtomic(filePath, content, options);
	}

	override openWriter(
		filePath: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	): SessionStorageWriter {
		const writer = super.openWriter(filePath, options);
		const admit = (line: string): void => {
			const marker = this.failNextAppendContaining;
			if (marker !== undefined && line.includes(marker)) {
				this.failNextAppendContaining = undefined;
				throw new Error("injected append failure");
			}
			this.bytesWritten += Buffer.byteLength(line, "utf8");
		};
		return {
			append: line => {
				admit(line);
				return writer.append(line);
			},
			appendSync: line => {
				admit(line);
				if (!writer.appendSync) throw new Error("file writer lost appendSync");
				writer.appendSync(line);
			},
			flush: () => writer.flush(),
			flushSync: () => writer.flushSync?.(),
			isOpen: () => writer.isOpen(),
			close: () => writer.close(),
			getError: () => writer.getError(),
		};
	}
}

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
});

/** Session whose only prune candidate is a big useless result inside the cache-warm window. */
function setup() {
	const storage = new InstrumentedFileSessionStorage();
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path(), storage);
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
	return { session, sessionManager, storage, advisorModel };
}

/** Appends `messages` to the session file and rebuilds the live context from it. */
function appendHistory(
	session: AgentSession,
	sessionManager: SessionManager,
	messages: Parameters<SessionManager["appendMessage"]>[0][],
): void {
	for (const message of messages) sessionManager.appendMessage(message);
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
}

/** Commits a turn outside the agent loop (no advisor review); its agent end runs the prune pass. */
async function commitTurn(session: AgentSession, messages: AgentMessage[] = [say("Continuing.")]) {
	for (const message of messages) session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages });
	await session.waitForIdle();
}

/** Text of a tool result in a fresh session rebuilt from the file, as resume sees it. */
async function rebuiltResultText(sessionManager: SessionManager, toolCallId = BIG_CALL_ID) {
	const reloaded = await SessionManager.open(sessionManager.getSessionFile()!, harnessDir().path());
	return resultText(reloaded.buildSessionContext().messages, toolCallId);
}

/**
 * Text of the seeded tool result as each reader that loads the whole session file sees it: resume, `/fork`/`/tan`,
 * `history://` for a parked agent, the subagent transcript collector (HTML export, `/dump`, subagent restore) reading
 * the same file as a subagent transcript, and `omp anonymize`, whose redaction marker keeps only the text's length.
 */
async function wholeFileReaderTexts(sessionManager: SessionManager): Promise<Record<string, string | undefined>> {
	const sessionFile = sessionManager.getSessionFile()!;
	const forked = await SessionManager.forkFrom(
		sessionFile,
		harnessDir().path(),
		harnessDir().join("fork"),
		undefined,
		{ copyArtifacts: false, suppressBreadcrumb: true },
	);
	fs.mkdirSync(harnessDir().join("export", "parent"), { recursive: true });
	fs.copyFileSync(sessionFile, harnessDir().join("export", "parent", "Helper.jsonl"));
	const subSession = (await collectSubSessions(harnessDir().join("export", "parent.jsonl"))).Helper;
	if (!subSession) throw new Error("Expected the copied session as an exported subagent transcript");
	const exported = subSession.entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
	// `omp anonymize` refuses an output directory inside the session's own directory.
	using anonymizeOut = TempDir.createSync("@pi-prune-anonymize-");
	await runAnonymizeCommand({ session: sessionFile, out: anonymizeOut.join("out") });
	const anonymized = fs.readFileSync(anonymizeOut.join("out", "session.jsonl"), "utf8");
	return {
		resume: await rebuiltResultText(sessionManager),
		fork: resultText(forked.buildSessionContext().messages),
		readOnly: resultText(await loadSessionMessagesReadOnly(sessionFile)),
		subSession: resultText(exported),
		anonymize: anonymized.includes(`: ${BIG_TEXT.length} chars`)
			? BIG_TEXT
			: anonymized.includes(`: ${USELESS_NOTICE.length} chars, 1 line]`)
				? USELESS_NOTICE
				: undefined,
	};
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
	it("persists the prune so every whole-file reader rebuilds the live context", async () => {
		const { session, sessionManager } = setup();
		const revisionBefore = sessionManager.bodyRevision;
		await commitTurn(session);
		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);
		// The in-place update is announced, so readers that mirror entries (a thread's session publisher) resend
		// them instead of appending only the record.
		expect(sessionManager.bodyRevision).toBeGreaterThan(revisionBefore);

		// Every reader of the persisted file rebuilds the same content: a divergent fork/resume prefix cold-misses
		// the provider cache, and a parked agent's `history://` or its exported transcript would show the stale output.
		await sessionManager.flush();
		expect(await wholeFileReaderTexts(sessionManager)).toEqual({
			resume: USELESS_NOTICE,
			fork: USELESS_NOTICE,
			readOnly: USELESS_NOTICE,
			subSession: USELESS_NOTICE,
			anonymize: USELESS_NOTICE,
		});
	});

	it("persists a prune in bytes that do not grow with the transcript", async () => {
		// Regression: the pass republished the whole session file for every prune, so a small tool call on a long
		// session wrote the entire transcript again.
		const { session, sessionManager, storage } = setup();
		const lateCallId = "call-late-useless";
		appendHistory(session, sessionManager, [
			...[0, 1, 2, 3].flatMap(i => [user(`history line ${i}\n`.repeat(50_000)), say(`Noted part ${i}.`)]),
			// The turn's only prune candidate sits in the cache-warm tail.
			grepCall(lateCallId, "FIXME"),
			toolResult(lateCallId, "grep", "late match\n".repeat(20000), true),
		]);
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile()!;
		expect(fs.statSync(sessionFile).size).toBeGreaterThan(2 * 1024 * 1024);

		storage.bytesWritten = 0;
		await commitTurn(session);
		await sessionManager.flush();

		expect(resultText(session.agent.state.messages, lateCallId)).toBe(USELESS_NOTICE);
		// The turn wrote its own entries and the prune record. A whole-file publish writes at least the file it
		// publishes (the pre-turn transcript is no bound: that publish drops the pruned body).
		expect(storage.bytesWritten).toBeGreaterThan(0);
		expect(storage.bytesWritten).toBeLessThan(fs.statSync(sessionFile).size);
		expect(await rebuiltResultText(sessionManager, lateCallId)).toBe(USELESS_NOTICE);
	});

	it("settles the run and lands the prune durably after its write fails", async () => {
		const { session, sessionManager, storage } = setup();
		storage.failNextAppendContaining = "tool_result_prune";
		const persistenceErrors: string[] = [];
		const runStates: string[] = [];
		const settles: string[] = [];
		sessionManager.onPersistenceError(error => persistenceErrors.push(error.message));
		session.subscribeRunState(state => runStates.push(state));
		session.subscribe(event => {
			if (event.type === "agent_end" || event.type === "agent_pause") settles.push(event.type);
		});
		await commitTurn(session);

		// The run reports idle and publishes one agent_end, so the UI stops its working indicator, and the failed
		// write reaches the persistence-error surface.
		expect(runStates).toEqual(["running", "idle"]);
		expect(settles).toEqual(["agent_end"]);
		expect(persistenceErrors).toEqual(["injected append failure"]);
		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);

		// The next entry recovers the store, and the file then rebuilds to the live (pruned) context.
		sessionManager.appendCustomEntry("prune-persistence-probe");
		await sessionManager.flush();
		expect(await rebuiltResultText(sessionManager)).toBe(USELESS_NOTICE);
	});

	it("replays every prune record on resume, not only the first", async () => {
		const { session, sessionManager } = setup();
		await commitTurn(session);
		const secondCallId = "call-second-useless";
		appendHistory(session, sessionManager, [
			grepCall(secondCallId, "XXX"),
			toolResult(secondCallId, "grep", "second match\n".repeat(20000), true),
		]);
		await commitTurn(session);
		await sessionManager.flush();

		const records = fs
			.readFileSync(sessionManager.getSessionFile()!, "utf8")
			.split("\n")
			.filter(line => line.includes('"customType":"tool_result_prune"'));
		expect(records).toHaveLength(2);
		expect(await rebuiltResultText(sessionManager)).toBe(USELESS_NOTICE);
		expect(await rebuiltResultText(sessionManager, secondCallId)).toBe(USELESS_NOTICE);
	});

	it("writes a pruned result too long for the collab transcript fetch inline", async () => {
		// Regression: the record landed after the pruned result's original line. A collab guest fetches the file in
		// TRANSCRIPT_READ_CAP-byte windows and stops at a longer line, so a cold guest never reached the record. Each
		// block stays under the per-string persistence limit; their number makes the line long.
		const { session, sessionManager } = setup();
		const longCallId = "call-long-useless";
		appendHistory(session, sessionManager, [
			assistantMessage([{ type: "toolCall", id: longCallId, name: "mcp_search", arguments: { query: "LONG" } }]),
			{
				...toolResult(longCallId, "mcp_search", "", true),
				content: Array.from({ length: 11 }, (_, block) => ({
					type: "text" as const,
					text: `block ${block}\n${"long match\n".repeat(36_000)}`,
				})),
			},
		]);
		await sessionManager.flush();
		const longestLineBytes = (): number =>
			Math.max(
				...fs
					.readFileSync(sessionManager.getSessionFile()!, "utf8")
					.split("\n")
					.map(line => Buffer.byteLength(line, "utf8") + 1),
			);
		expect(longestLineBytes()).toBeGreaterThan(TRANSCRIPT_READ_CAP);

		await commitTurn(session);
		await sessionManager.flush();

		expect(resultText(session.agent.state.messages, longCallId)).toBe(USELESS_NOTICE);
		expect(longestLineBytes()).toBeLessThanOrEqual(TRANSCRIPT_READ_CAP);
		expect(await rebuiltResultText(sessionManager, longCallId)).toBe(USELESS_NOTICE);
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

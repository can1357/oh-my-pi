import { afterEach, expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { AdvisorRuntime } from "@oh-my-pi/pi-coding-agent/advisor/runtime";
import type { AdvisorConfig } from "@oh-my-pi/pi-coding-agent/advisor/advisor-config-types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ReplacedDraftMarker } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SyncEndPhase } from "@oh-my-pi/pi-coding-agent/session/sync-end-gate";
import { RemoteAgentSession, SessionHostClient } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import {
	SessionBridgeClient,
	type SessionBridgeProtocol,
	type SessionEntriesDelta,
	type SessionHostProtocol,
	type SessionOpened,
	type SessionViewState,
} from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { SessionPublisher } from "@oh-my-pi/pi-coding-agent/thread/session-publisher";
import { createTestRegistry, disposeTestSessions, harnessDir, onDispose, sonnet } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const REWRITE_MARKER = "The user has NOT seen that reply";

function advise(id: string, note: string, severity: "nit" | "concern" | "blocker") {
	return { content: [{ type: "toolCall" as const, id, name: "advise", arguments: { note, severity } }] };
}

function syncEndSession(options: {
	primary: MockModelOptions;
	advisor: MockModelOptions;
	settings?: Record<string, unknown>;
	sessionManager?: SessionManager;
	advisorConfigs?: AdvisorConfig[];
	side?: MockModelOptions;
}) {
	const primaryMock = createMockModel(options.primary);
	const advisorMock = createMockModel(options.advisor);
	const step = {
		name: "step",
		label: "step",
		description: "step",
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "STEP_RESULT" }] }),
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: sonnet(), systemPrompt: ["sync end"], tools: [step] },
		convertToLlm,
		streamFn: primaryMock.stream,
	});
	const settings = Settings.isolated({
		"advisor.syncBacklog": "off",
		"advisor.syncEnd": "on",
		...options.settings,
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const sessionManager = options.sessionManager ?? SessionManager.inMemory();
	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: createTestRegistry().modelRegistry,
		advisorStreamFn: advisorMock.stream,
		advisorConfigs: options.advisorConfigs,
		sideStreamFn: options.side && createMockModel(options.side).stream,
	});
	onDispose(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const phases: (SyncEndPhase | undefined)[] = [];
	session.onSyncEnd(update => phases.push(update.phase));
	/** Assistant replies every listener saw end. */
	const shownReplies: AssistantMessage[] = [];
	session.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "assistant") shownReplies.push(event.message);
	});
	const contexts = () => primaryMock.calls.map(call => JSON.stringify(call.context.messages));
	const replies = () =>
		agent.state.messages.filter((m): m is AssistantMessage => m.role === "assistant" && m.stopReason === "stop");
	const cards = () => agent.state.messages.filter(m => m.role === "custom" && m.customType === "advisor");
	return { session, agent, sessionManager, primaryMock, advisorMock, phases, shownReplies, contexts, replies, cards };
}

async function run(session: AgentSession, text: string): Promise<void> {
	await session.prompt(text);
	await session.waitForIdle();
}

function folded(messages: AgentMessage[], draft: AssistantMessage): boolean | undefined {
	const shown = messages.find(m => m.role === "assistant" && m.timestamp === draft.timestamp);
	return shown && (shown as AgentMessage & ReplacedDraftMarker).replacedDraft === true;
}

it("leaves the final reply and late advice alone when sync end is off", async () => {
	const { session, phases, contexts } = syncEndSession({
		settings: { "advisor.syncEnd": "off" },
		primary: { responses: [{ content: ["draft answer"] }, { content: ["follow-up answer"] }] },
		advisor: { responses: [advise("a1", "LATE_CONCERN", "concern")], handler: { content: [] } },
	});
	await run(session, "answer");
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
	await session.waitForIdle();

	expect(phases).toEqual([]);
	// Today's behavior: the late concern wakes the agent after its reply, without the rewrite request.
	expect(contexts()).toHaveLength(2);
	expect(contexts()[1]).toContain("LATE_CONCERN");
	expect(contexts()[1]).not.toContain(REWRITE_MARKER);
});

it("shows a reply the review found nothing wrong with, once, with its note as a card", async () => {
	const { session, sessionManager, phases, shownReplies, contexts, replies, cards } = syncEndSession({
		primary: { responses: [{ content: ["clean answer"] }] },
		advisor: { responses: [advise("a1", "tiny style nit", "nit")], handler: { content: [] } },
	});
	await run(session, "answer");

	expect(phases).toEqual(["writing", "reviewing", undefined]);
	expect(contexts()).toHaveLength(1);
	// Listeners saw the held reply end once, after its review; the session saved it once.
	const [reply] = replies();
	expect(shownReplies).toEqual([reply!]);
	const saved = sessionManager.getBranch().filter(e => e.type === "message" && e.message === reply);
	expect(saved).toHaveLength(1);
	expect(cards().map(card => JSON.stringify(card))).toEqual([expect.stringContaining("tiny style nit")]);
});

it("replaces a draft the review found wrong with exactly one rewrite", async () => {
	const { session, sessionManager, phases, shownReplies, contexts, replies, advisorMock } = syncEndSession({
		primary: { responses: [{ content: ["draft answer"] }, { content: ["revised answer"] }] },
		advisor: { responses: [advise("a1", "WRONG_CLAIM", "concern")], handler: { content: [] } },
	});
	await run(session, "answer");
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

	expect(phases).toEqual(["writing", "reviewing", "revising", undefined]);
	expect(contexts()).toHaveLength(2);
	expect(contexts()[1]).toContain(REWRITE_MARKER);
	expect(contexts()[1]).toContain("WRONG_CLAIM");
	const [draft, revised] = replies();
	// No listener saw the draft as a reply; the rewrite was not reviewed again.
	expect(shownReplies).toEqual([revised!]);
	expect(advisorMock.calls).toHaveLength(1);
	// The draft is saved as a replaced draft, ahead of the rewrite.
	const branch = sessionManager.getBranch();
	const draftAt = branch.findIndex(e => e.type === "replaced_draft" && e.message === draft);
	const revisedAt = branch.findIndex(e => e.type === "message" && e.message === revised);
	expect(draftAt).toBeGreaterThanOrEqual(0);
	expect(revisedAt).toBeGreaterThan(draftAt);
	expect(branch.some(e => e.type === "message" && e.message === draft)).toBe(false);
});

it("shows the reply at the cap, and the cancelled review's late blocker never wakes the agent", async () => {
	const { session, phases, contexts, cards } = syncEndSession({
		settings: { "advisor.syncTimeoutMs": 100 },
		primary: { responses: [{ content: ["held answer"] }], handler: { content: ["unexpected"] } },
		advisor: { responses: [{ ...advise("a1", "LATE_NOTE", "blocker"), delayMs: 300 }], handler: { content: [] } },
	});
	const started = Date.now();
	await run(session, "answer");
	expect(Date.now() - started).toBeLessThan(290);
	// Real time, not fake timers: the advisor runtime's caps and the mock's delays both run on the
	// platform clock. The cancelled review would have answered by now; its note must still not arrive.
	await Bun.sleep(400);
	await session.waitForIdle();

	expect(phases).toEqual(["writing", "reviewing", undefined]);
	expect(contexts()).toHaveLength(1);
	expect(JSON.stringify(cards())).not.toContain("LATE_NOTE");
});

it("judges each participant by its own deadline: a bounded advisor's late blocker does not count", async () => {
	const { session, phases, contexts, cards } = syncEndSession({
		primary: { responses: [{ content: ["held answer"] }], handler: { content: ["unexpected"] } },
		advisor: {
			handler: context =>
				(context.systemPrompt ?? []).join("\n").includes("BOUNDED_ADVISOR")
					? { ...advise("a1", "LATE_BLOCKER", "blocker"), delayMs: 300 }
					: { content: [], delayMs: 600 },
		},
		advisorConfigs: [
			{ name: "bounded", instructions: "BOUNDED_ADVISOR", syncEnd: "on", syncTimeoutMs: 100 },
			{ name: "patient", instructions: "PATIENT_ADVISOR", syncEnd: "strict" },
		],
	});
	const started = Date.now();
	await run(session, "answer");
	// The strict advisor was waited for; the bounded one was cut off long before.
	expect(Date.now() - started).toBeGreaterThanOrEqual(550);
	// Real time, as above: give a leaked note from the bounded advisor time to land.
	await Bun.sleep(200);
	await session.waitForIdle();

	expect(phases).toEqual(["writing", "reviewing", undefined]);
	expect(contexts()).toHaveLength(1);
	expect(JSON.stringify(cards())).not.toContain("LATE_BLOCKER");
});

it("folds a lagging review into the held reply's single review", async () => {
	const { session, phases, advisorMock } = syncEndSession({
		primary: {
			responses: [
				{ content: [{ type: "toolCall", id: "step-1", name: "step", arguments: {} }] },
				{ content: ["final answer"] },
			],
		},
		// The step's review is still running when the reply finishes.
		advisor: { responses: [{ content: [], delayMs: 5_000 }], handler: { content: [] } },
	});
	const started = Date.now();
	await run(session, "run a step then answer");
	expect(Date.now() - started).toBeLessThan(4_000);

	expect(phases.at(-2)).toBe("reviewing");
	expect(phases.at(-1)).toBeUndefined();
	// The cancelled step review and the final reply went out as one review.
	expect(advisorMock.calls).toHaveLength(2);
	const merged = JSON.stringify(advisorMock.calls[1]!.context.messages);
	expect(merged).toContain("STEP_RESULT");
	expect(merged).toContain("final answer");
});

it.each(["on", "strict"] as const)(
	"reviews the final reply queued while a superseded review awaits context maintenance (syncEnd: %s)",
	async syncEnd => {
		// The step's review stalls in context maintenance until the final reply is held: superseding it
		// must not fold the final reply's review into the cancelled batch.
		const maintenance = Promise.withResolvers<void>();
		const deferred = new WeakSet<AdvisorRuntime>();
		const onTurnEnd = AdvisorRuntime.prototype.onTurnEnd;
		const spy = spyOn(AdvisorRuntime.prototype, "onTurnEnd").mockImplementation(function (
			this: AdvisorRuntime,
			...args: Parameters<AdvisorRuntime["onTurnEnd"]>
		) {
			const host = this["host"];
			const maintain = host.maintainContext?.bind(host);
			if (maintain && !deferred.has(this)) {
				deferred.add(this);
				host.maintainContext = async (incoming, signal) => {
					await maintenance.promise;
					return maintain(incoming, signal);
				};
			}
			return onTurnEnd.apply(this, args);
		});
		onDispose(() => spy.mockRestore());
		const { session, phases, contexts, advisorMock } = syncEndSession({
			settings: { "advisor.syncEnd": syncEnd },
			primary: {
				responses: [
					{ content: [{ type: "toolCall", id: "step-1", name: "step", arguments: {} }] },
					{ content: ["final answer"] },
					{ content: ["revised answer"] },
				],
			},
			advisor: {
				handler: context =>
					JSON.stringify(context.messages).includes("final answer")
						? advise("a1", "FINAL_BLOCKER", "blocker")
						: { content: [] },
			},
		});
		// The held reply's boundary supersedes and dispatches synchronously after this phase change, before
		// the stalled maintenance resumes.
		session.onSyncEnd(update => {
			if (update.phase === "reviewing") maintenance.resolve();
		});
		await run(session, "run a step then answer");

		// One review covered the cancelled step review and the final reply; its blocker asked for the rewrite.
		expect(advisorMock.calls).toHaveLength(1);
		const reviewed = JSON.stringify(advisorMock.calls[0]!.context.messages);
		expect(reviewed).toContain("STEP_RESULT");
		expect(reviewed).toContain("final answer");
		expect(phases).toContain("revising");
		expect(contexts()).toHaveLength(3);
		expect(contexts()[2]).toContain(REWRITE_MARKER);
		expect(contexts()[2]).toContain("FINAL_BLOCKER");
	},
);

it("shows the reply as written when the user queues input during its review", async () => {
	const { session, phases, contexts, shownReplies, replies } = syncEndSession({
		primary: { responses: [{ content: ["held answer"] }, { content: ["answer to the follow-up"] }] },
		// Only a review of the held reply alone is slow and objects; one that also covers the
		// follow-up (the cancelled review folded into it) is clean.
		advisor: {
			handler: context =>
				JSON.stringify(context.messages).includes("answer to the follow-up")
					? { content: [] }
					: { ...advise("a1", "SLOW_BLOCKER", "blocker"), delayMs: 2_000 },
		},
	});
	const reviewing = Promise.withResolvers<void>();
	session.onSyncEnd(update => {
		if (update.phase === "reviewing") reviewing.resolve();
	});
	const started = Date.now();
	const prompted = session.prompt("answer");
	await reviewing.promise;
	await session.steer("one more thing");
	await prompted;
	await session.waitForIdle();
	expect(Date.now() - started).toBeLessThan(1_500);

	expect(phases).not.toContain("revising");
	expect(shownReplies[0]).toBe(replies()[0]);
	expect(contexts().join("\n")).not.toContain(REWRITE_MARKER);
});

it("shows the reply on queued input while a non-participant's strict backlog wait still holds the primary", async () => {
	const { session, shownReplies, replies, contexts } = syncEndSession({
		primary: { responses: [{ content: ["held answer"] }, { content: ["answer to the follow-up"] }] },
		advisor: {
			handler: context => {
				if ((context.systemPrompt ?? []).join("\n").includes("CATCH_UP_ADVISOR"))
					return { content: [], delayMs: 800 };
				return JSON.stringify(context.messages).includes("answer to the follow-up")
					? { content: [] }
					: { ...advise("a1", "SLOW_BLOCKER", "blocker"), delayMs: 2_000 };
			},
		},
		advisorConfigs: [
			{ name: "reviewer", instructions: "REPLY_REVIEWER", syncEnd: "on" },
			{ name: "catch-up", instructions: "CATCH_UP_ADVISOR", syncEnd: "off", syncBacklog: "strict" },
		],
	});
	const reviewing = Promise.withResolvers<void>();
	const shown = Promise.withResolvers<number>();
	session.onSyncEnd(update => {
		if (update.phase === "reviewing") reviewing.resolve();
		else if (update.phase === undefined) shown.resolve(Date.now());
	});
	const prompted = session.prompt("answer");
	await reviewing.promise;
	const steeredAt = Date.now();
	await session.steer("one more thing");
	// Shown on the steer, not after the catch-up advisor's 800 ms review.
	expect((await shown.promise) - steeredAt).toBeLessThan(400);
	expect(shownReplies[0]).toBe(replies()[0]);
	await prompted;
	await session.waitForIdle();
	expect(contexts().join("\n")).not.toContain(REWRITE_MARKER);
});

it("does not send the rewrite for review in a headless drain", async () => {
	const { session, advisorMock } = syncEndSession({
		primary: { responses: [{ content: ["draft answer"] }, { content: ["revised answer"] }] },
		advisor: { responses: [advise("a1", "WRONG_CLAIM", "concern")], handler: { content: [] } },
	});
	await run(session, "answer");
	session.prepareForHeadlessAdvisorDrain();
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

	// Print mode's drain: only the draft's review reached the advisor.
	expect(advisorMock.calls).toHaveLength(1);
});

it("keeps a held reply out of side requests such as /btw until the user sees it", async () => {
	const sideContexts: string[] = [];
	const { session } = syncEndSession({
		primary: { responses: [{ content: ["HELD_DRAFT"] }] },
		advisor: { responses: [{ ...advise("a1", "tiny nit", "nit"), delayMs: 300 }], handler: { content: [] } },
		side: {
			handler: context => {
				sideContexts.push(JSON.stringify(context.messages));
				return { content: ["side reply"] };
			},
		},
	});
	const reviewing = Promise.withResolvers<void>();
	session.onSyncEnd(update => {
		if (update.phase === "reviewing") reviewing.resolve();
	});
	const prompted = run(session, "answer");
	await reviewing.promise;
	await session.runEphemeralTurn({ promptText: "btw, how is it going?" });
	await prompted;
	await session.runEphemeralTurn({ promptText: "btw, and now?" });

	// A side reply the user reads cannot quote the held draft; once shown, the reply is context.
	expect(sideContexts).toHaveLength(2);
	expect(sideContexts[0]).not.toContain("HELD_DRAFT");
	expect(sideContexts[1]).toContain("HELD_DRAFT");
});

it("folds the replaced draft while its rewrite runs, after resume, and only on branches holding a later reply", async () => {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	let revisingTranscript: AgentMessage[] | undefined;
	const { session, replies } = syncEndSession({
		sessionManager,
		primary: { responses: [{ content: ["draft answer"] }, { content: ["revised answer"] }] },
		advisor: { responses: [advise("a1", "WRONG_CLAIM", "blocker")], handler: { content: [] } },
	});
	session.onSyncEnd(update => {
		// A rebuild while the rewrite runs: the draft is saved after messages already ending.
		if (update.phase === "revising") {
			void sessionManager.flush().then(() => {
				revisingTranscript = session.buildTranscriptSessionContext().messages;
			});
		}
	});
	await run(session, "answer");
	const [draft, revised] = replies();
	expect(revisingTranscript && folded(revisingTranscript, draft!)).toBe(true);

	const branch = sessionManager.getBranch();
	const draftEntry = branch.find(e => e.type === "replaced_draft")!;
	const requestEntry = branch.find(e => e.type === "custom_message" && e.customType === "advisor")!;
	const revisedEntry = branch.find(e => e.type === "message" && e.message === revised)!;
	const leaf = sessionManager.getLeafId()!;
	await sessionManager.flush();

	const reopened = await SessionManager.open(sessionManager.getSessionFile()!);
	const view = () => folded(reopened.buildSessionContext({ transcript: true }).messages, draft!);
	expect(view()).toBe(true);
	// `/tree`: before the rewrite the draft is the reply it was; from the rewrite on it is folded.
	reopened.branch(draftEntry.id);
	expect(view()).toBe(false);
	reopened.branch(requestEntry.id);
	expect(view()).toBe(false);
	reopened.branch(revisedEntry.id);
	expect(view()).toBe(true);
	reopened.branch(leaf);
	expect(view()).toBe(true);
	// The model always reads the draft as the assistant turn it was.
	expect(
		reopened.buildSessionContext().messages.some(m => m.role === "assistant" && m.timestamp === draft!.timestamp),
	).toBe(true);
});

it("shows the draft before input the user interrupts its rewrite with, live as on rebuild and resume", async () => {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	const rewriting = Promise.withResolvers<void>();
	const { session } = syncEndSession({
		sessionManager,
		primary: {
			responses: [
				{ content: ["draft answer"] },
				() => {
					rewriting.resolve();
					// Never elapses: the interrupt aborts the rewrite mid-stream.
					return { content: ["unfinished rewrite"], delayMs: 60_000 };
				},
				{ content: ["answer to the new request"] },
			],
		},
		advisor: { responses: [advise("a1", "WRONG_CLAIM", "blocker")], handler: { content: [] } },
	});
	/** The user messages and replies of `messages`, as text, without folded drafts. */
	const conversation = (messages: AgentMessage[]): string[] =>
		messages.flatMap(message => {
			if ((message as AgentMessage & ReplacedDraftMarker).replacedDraft) return [];
			if (message.role !== "user" && (message.role !== "assistant" || message.stopReason !== "stop")) return [];
			if (typeof message.content === "string") return [message.content];
			return [message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("")];
		});
	/** Every user message and reply, as listeners saw it end. */
	const live: AgentMessage[] = [];
	session.subscribe(event => {
		if (event.type === "message_end") live.push(event.message);
	});
	const prompted = session.prompt("answer");
	await rewriting.promise;
	await session.steer("a new request");
	await session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
	await prompted;
	await session.waitForIdle();

	// The rewrite never completed: the draft is the reply to the first request, shown once, in place.
	const expected = ["answer", "draft answer", "a new request", "answer to the new request"];
	expect(conversation(live)).toEqual(expected);
	expect(session.syncEndPhase).toBeUndefined();
	expect(session.revisingDraftTimestamp).toBeUndefined();
	await sessionManager.flush();
	expect(conversation(session.buildTranscriptSessionContext().messages)).toEqual(expected);
	const reopened = await SessionManager.open(sessionManager.getSessionFile()!);
	expect(conversation(reopened.buildSessionContext({ transcript: true }).messages)).toEqual(expected);
});

it("keeps the draft folded in a worker-hosted session's mirror rebuilt while its rewrite runs", async () => {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	const { session, replies } = syncEndSession({
		sessionManager,
		primary: { responses: [{ content: ["draft answer"] }, { content: ["revised answer"] }] },
		advisor: { responses: [advise("a1", "WRONG_CLAIM", "blocker")], handler: { content: [] } },
	});
	// The worker's publisher posting to main's mirror, with every notification crossing as on the wire.
	let mirror: RemoteAgentSession | undefined;
	const bridge: RemoteObject<SessionBridgeProtocol> = {
		id: 1,
		call: () => Promise.reject(new Error("unexpected call")),
		callSync: (() => []) as RemoteObject<SessionBridgeProtocol>["callSync"],
		notify: (method, ...args) => {
			if (method === "opened") {
				const opened = args[0] as SessionOpened;
				mirror = new RemoteAgentSession({
					key: opened.key,
					home: "w1",
					agentId: opened.agentId,
					host: new SessionHostClient({} as RemoteObject<SessionHostProtocol>),
					state: opened.state,
					messages: opened.messages,
				});
				return;
			}
			// Every other notification leads with the session key.
			const [, ...wire] = structuredClone(args) as unknown[];
			if (method === "view") mirror!.applyView(...(wire as Parameters<RemoteAgentSession["applyView"]>));
			else if (method === "viewPatch") mirror!.applyViewPatch(wire[0] as Partial<SessionViewState>);
			else if (method === "entries") mirror!.applyEntries(wire[0] as SessionEntriesDelta);
		},
	};
	const publisher = new SessionPublisher(session, new SessionBridgeClient(bridge));
	publisher.watch(true);
	let revisingTranscript: AgentMessage[] | undefined;
	session.onSyncEnd(update => {
		// Main rebuilds the focused subagent's transcript while the worker's rewrite runs.
		if (update.phase === "revising") {
			void sessionManager.flush().then(() => {
				revisingTranscript = mirror!.buildTranscriptSessionContext().messages;
			});
		}
	});
	await run(session, "answer");
	const [draft] = replies();
	expect(revisingTranscript && folded(revisingTranscript, draft!)).toBe(true);
});

it("caps a numeric syncBacklog wait at advisor.syncTimeoutMs, 30 s by default", async () => {
	const timed = async (settings: Record<string, unknown>): Promise<number> => {
		const { session } = syncEndSession({
			settings: { "advisor.syncEnd": "off", "advisor.syncBacklog": "1", ...settings },
			primary: { responses: [{ content: ["answer"] }] },
			advisor: { responses: [{ content: [], delayMs: 600 }], handler: { content: [] } },
		});
		const started = Date.now();
		await run(session, "answer");
		return Date.now() - started;
	};
	// The default cap outlasts the review; an override cuts the wait short.
	expect(await timed({})).toBeGreaterThanOrEqual(550);
	expect(await timed({ "advisor.syncTimeoutMs": 100 })).toBeLessThan(450);
});

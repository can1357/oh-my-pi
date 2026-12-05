import { afterEach, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { toWireEvent } from "@oh-my-pi/pi-coding-agent/session/loop-end-wire";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ReplacedDraftMarker } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SyncEndPhase, SyncEndUpdate } from "@oh-my-pi/pi-coding-agent/session/sync-end-gate";
import { createTestRegistry, disposeTestSessions, harnessDir, onDispose, sonnet } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

function advise(id: string, note: string, severity: "nit" | "concern" | "blocker") {
	return { content: [{ type: "toolCall" as const, id, name: "advise", arguments: { note, severity } }] };
}

/**
 * The primary's stream: the mock, except calls listed in `stalls` (1-based), which stream their
 * text and then wait for the abort, as a provider mid-reply does.
 */
function primaryStream(mock: MockModel, stalls: Map<number, string>) {
	let call = 0;
	return (model: Model, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream => {
		const text = stalls.get(++call);
		if (text === undefined) return mock.stream(model, context, options);
		const stream = new AssistantMessageEventStream();
		const partial: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial });
		stream.push({ type: "text_start", contentIndex: 0, partial });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial });
		const aborted = () =>
			stream.push({
				type: "error",
				reason: "aborted",
				error: { ...partial, stopReason: "aborted", errorMessage: "aborted" },
			});
		if (options?.signal?.aborted) aborted();
		else options?.signal?.addEventListener("abort", aborted, { once: true });
		return stream;
	};
}

function gateSession(options: {
	primary: MockModelOptions;
	advisor: MockModelOptions;
	stalls?: Map<number, string>;
	settings?: Record<string, unknown>;
	sessionManager?: SessionManager;
}) {
	const primaryMock = createMockModel(options.primary);
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: sonnet(), systemPrompt: ["sync end"], tools: [] },
		convertToLlm,
		streamFn: primaryStream(primaryMock, options.stalls ?? new Map()),
	});
	const settings = Settings.isolated({ "advisor.syncBacklog": "off", "advisor.syncEnd": "on", ...options.settings });
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const sessionManager = options.sessionManager ?? SessionManager.inMemory();
	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: createTestRegistry().modelRegistry,
		advisorStreamFn: createMockModel(options.advisor).stream,
	});
	onDispose(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	/** Everything a subscriber received: what RPC, `--mode json` and collab forward. */
	const events: AgentSessionEvent[] = [];
	session.subscribe(event => {
		events.push(event);
	});
	const phases: (SyncEndPhase | undefined)[] = [];
	const phase = (wanted: SyncEndPhase | undefined) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		session.onSyncEnd(update => {
			if (update.phase === wanted) resolve();
		});
		return promise;
	};
	session.onSyncEnd(update => phases.push(update.phase));
	/** The wire payloads RPC, print JSON and the collab host send for those events. */
	const wire = () => JSON.stringify(events.map(toWireEvent));
	const shownReplies = () =>
		events.flatMap(event =>
			event.type === "message_end" && event.message.role === "assistant" ? [event.message] : [],
		);
	return { session, agent, sessionManager, events, phases, phase, wire, shownReplies };
}

const textOf = (message: AgentMessage) =>
	message.role === "assistant" ? message.content.flatMap(b => (b.type === "text" ? [b.text] : [])).join("") : "";

/** Resolves once the agent streams an assistant reply (the stalled call's text). */
function streaming(agent: Agent): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const unsubscribe = agent.subscribe(event => {
		if (event.type === "message_update" && event.message.role === "assistant") {
			unsubscribe();
			resolve();
		}
	});
	return promise;
}

async function reopened(sessionManager: SessionManager) {
	await sessionManager.flush();
	return SessionManager.open(sessionManager.getSessionFile()!);
}

it("sends no listener a replaced draft: not in turn_end, agent_pause or agent_end", async () => {
	const { session, wire, events, shownReplies } = gateSession({
		primary: { responses: [{ content: ["DRAFT_TEXT"] }, { content: ["revised answer"] }] },
		advisor: { responses: [advise("a1", "WRONG_CLAIM", "concern")], handler: { content: [] } },
	});
	await session.prompt("answer");
	await session.waitForIdle();

	expect(shownReplies().map(textOf)).toEqual(["revised answer"]);
	expect(wire()).not.toContain("DRAFT_TEXT");
	// Every turn end a listener got follows its own message's end.
	const ended = new Set<number>();
	for (const event of events) {
		if (event.type === "message_end") ended.add(event.message.timestamp);
		if (event.type === "turn_end") expect(ended.has(event.message.timestamp)).toBe(true);
	}
	// The model still reads the draft.
	expect(session.messages.map(textOf)).toContain("DRAFT_TEXT");
});

it("keeps a reply under review out of turn_end and get_messages until it shows", async () => {
	const { session, agent, events, phase } = gateSession({
		primary: { responses: [{ content: ["HELD_TEXT"] }] },
		advisor: { responses: [{ ...advise("a1", "tiny nit", "nit"), delayMs: 300 }], handler: { content: [] } },
	});
	const reviewing = phase("reviewing");
	const prompted = session.prompt("answer");
	await reviewing;
	expect(JSON.stringify(events.map(toWireEvent))).not.toContain("HELD_TEXT");
	// RPC `get_messages` reads `shownMessages`; the model context already holds the reply.
	expect(session.shownMessages.map(textOf)).not.toContain("HELD_TEXT");
	expect(agent.state.messages.map(textOf)).toContain("HELD_TEXT");
	await prompted;
	await session.waitForIdle();
	expect(events.some(event => event.type === "turn_end" && textOf(event.message) === "HELD_TEXT")).toBe(true);
	expect(session.shownMessages.map(textOf)).toContain("HELD_TEXT");
});

it("keeps an interrupted review's reply in the journal", async () => {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	const { session, phase, shownReplies } = gateSession({
		sessionManager,
		primary: { responses: [{ content: ["HELD_TEXT"] }] },
		advisor: { responses: [{ ...advise("a1", "LATE", "blocker"), delayMs: 2_000 }], handler: { content: [] } },
	});
	const reviewing = phase("reviewing");
	const prompted = session.prompt("answer");
	await reviewing;
	await session.abort();
	await prompted;
	await session.waitForIdle();

	expect(shownReplies().map(textOf)).toEqual(["HELD_TEXT"]);
	const reloaded = (await reopened(sessionManager)).buildSessionContext({ transcript: true }).messages;
	expect(reloaded.map(textOf)).toContain("HELD_TEXT");
});

it("shows nothing of a streaming held reply on focus rebuild, and drops it at /new", async () => {
	const { session, agent, events } = gateSession({
		primary: { responses: [{ content: ["fresh answer"] }] },
		advisor: { handler: { content: [] } },
		stalls: new Map([[1, "OLD_PARTIAL"]]),
	});
	const streamed = streaming(agent);
	const prompted = session.prompt("answer").catch(() => {});
	await streamed;
	expect(session.syncEndPhase).toBe("writing");
	expect(agent.state.streamMessage).not.toBeNull();
	// The view rebuild reads this, not the agent's raw stream.
	expect(session.shownStreamMessage).toBeNull();
	await session.newSession();
	await prompted;
	const from = events.length;
	await session.prompt("again");
	await session.waitForIdle();

	const after = JSON.stringify(events.slice(from).map(toWireEvent));
	expect(after).not.toContain("OLD_PARTIAL");
	expect(after).toContain("fresh answer");
	expect(JSON.stringify(events.map(toWireEvent))).not.toContain("OLD_PARTIAL");
});

for (const [name, setup] of [
	[
		"an interrupt during the rewrite",
		{ stalls: new Map([[2, "REWRITE_PARTIAL"]]), responses: [{ content: ["DRAFT_TEXT"] }] },
	],
	[
		"a rewrite that errors",
		{
			stalls: new Map<number, string>(),
			responses: [{ content: ["DRAFT_TEXT"] }, { stopReason: "error" as const, errorMessage: "boom" }],
		},
	],
] as const) {
	it(`shows the draft as written after ${name}, live and on reload`, async () => {
		const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
		const { session, agent, events, phase, shownReplies } = gateSession({
			sessionManager,
			primary: { responses: [...setup.responses], handler: { content: ["unexpected"] } },
			advisor: { responses: [advise("a1", "WRONG_CLAIM", "blocker")], handler: { content: [] } },
			stalls: new Map(setup.stalls),
			settings: { "retry.enabled": false },
		});
		/** Gate updates, each with how many events listeners had received by then. */
		const updates: { update: SyncEndUpdate; at: number }[] = [];
		session.onSyncEnd(update => updates.push({ update, at: events.length }));
		const revising = phase("revising");
		const prompted = session.prompt("answer").catch(() => {});
		await revising;
		if (setup.stalls.size > 0) {
			await streaming(agent);
			await session.abort();
		}
		await prompted;
		await session.waitForIdle();

		expect(shownReplies().map(textOf)).toContain("DRAFT_TEXT");
		// The TUI unfolds the row it drew for the replaced draft when the draft's replayed start
		// names it: same timestamp, after the gate left the revising phase.
		const replaced = updates.find(({ update }) => update.replacedDraft)?.update.replacedDraft;
		expect(replaced).toBeDefined();
		const draftStart = events.findIndex(
			event =>
				event.type === "message_start" &&
				event.message.role === "assistant" &&
				event.message.timestamp === replaced!.timestamp,
		);
		expect(draftStart).toBeGreaterThanOrEqual(0);
		const phaseEnded = updates.findLast(({ update }) => update.phase === undefined);
		expect(phaseEnded!.at).toBeLessThanOrEqual(draftStart);
		const transcript = (await reopened(sessionManager)).buildSessionContext({ transcript: true }).messages;
		const draft = transcript.find(message => textOf(message) === "DRAFT_TEXT") as AgentMessage & ReplacedDraftMarker;
		expect(draft).toBeDefined();
		expect(draft.replacedDraft).toBeUndefined();
	});
}

it("keeps a replaced draft a draft when a ready mid-run compaction lands on its turn", async () => {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	const { session } = gateSession({
		sessionManager,
		// The draft streams slowly enough for the background handoff to be ready at its turn's end.
		primary: { responses: [{ content: ["DRAFT_TEXT"], delayMs: 300 }, { content: ["revised answer"] }] },
		advisor: { responses: [advise("a1", "WRONG_CLAIM", "blocker")], handler: { content: [] } },
		settings: { "compaction.enabled": true, "compaction.autoContinue": false, "compaction.keepRecentTokens": 1 },
	});
	sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "seed" }], timestamp: 1 });
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "seed response" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 16,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 24,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 2,
	});
	const handoff = vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue");

	const prompted = session.prompt("answer");
	await Bun.sleep(0);
	expect(session.isStreaming).toBe(true);
	const compacted = session.compact(undefined, { mode: "handoff" });
	await prompted;
	await compacted;
	await session.waitForIdle();
	expect(handoff).toHaveBeenCalledTimes(1);

	const entries = sessionManager.getEntries();
	const textEntries = (text: string) =>
		entries.filter(
			entry => (entry.type === "message" || entry.type === "replaced_draft") && textOf(entry.message) === text,
		);
	// The compaction applied at the draft's turn end, before the rewrite: the mid-run path ran.
	const compaction = entries.findIndex(entry => entry.type === "compaction");
	const rewrite = entries.indexOf(textEntries("revised answer")[0]!);
	expect(compaction).toBeGreaterThan(-1);
	expect(compaction).toBeLessThan(rewrite);
	// Saved once, as the draft: never again as an ordinary reply.
	expect(textEntries("DRAFT_TEXT").map(entry => entry.type)).toEqual(["replaced_draft"]);
});

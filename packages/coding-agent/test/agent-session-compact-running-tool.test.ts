import { afterEach, expect, it, vi } from "bun:test";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import * as maintenanceModule from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, type SessionOptions, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";

const CALL_ID = "toolu_running";
const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());

/** Start a turn whose only tool call runs until `settle` resolves. */
async function startTool(name: string, settle: (signal?: AbortSignal) => Promise<void>, options: SessionOptions = {}) {
	const started = Promise.withResolvers<void>();
	const tool = stubTool(name, async (_id, _params, signal) => {
		started.resolve();
		await settle(signal);
		return { content: [{ type: "text", text: `${name} settled` }] };
	});
	const created = h.create({
		tools: [tool],
		toolRegistry: new Map([[name, tool]]),
		mock: {
			responses: [{ content: [{ type: "toolCall", id: CALL_ID, name, arguments: {} }] }],
			handler: { content: ["done"] },
		},
		...options,
	});
	const prompt = created.session.prompt(`run ${name}`);
	await started.promise;
	return { ...created, prompt };
}

/** A running tool that settles when the turn is aborted, like `wait` on a long job, in an on-disk session. */
async function startAbortableTool(toolName = "wait") {
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	const extensionRunner = await h.extensions(pi => {
		pi.on("session_before_compact", async event => ({
			compaction: {
				summary: "compacted",
				shortSummary: undefined,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: {},
			},
		}));
	}, sessionManager);
	const settings = { "compaction.keepRecentTokens": 1, "compaction.autoContinue": false };
	const { session, prompt } = await startTool(
		toolName,
		signal => {
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			return aborted.promise;
		},
		{ settings, sessionManager, extensionRunner },
	);
	const sessionFile = sessionManager.getSessionFile()!;
	/** Roles of the old session file's entries carrying the running call, read back from disk. */
	const persisted = async () => {
		await prompt;
		await sessionManager.flush();
		const reopened = await SessionManager.open(sessionFile, h.dir.join("sessions"));
		return reopened.getEntries().flatMap(entry => {
			if (entry.type !== "message") return [];
			const { message } = entry;
			if (message.role === "toolResult") return message.toolCallId === CALL_ID ? ["toolResult"] : [];
			if (message.role !== "assistant") return [];
			return message.content.some(block => block.type === "toolCall" && block.id === CALL_ID) ? ["assistant"] : [];
		});
	};
	return { session, sessionManager, sessionFile, persisted };
}

it("keeps the interrupted tool's result when /compact aborts it", async () => {
	const { session, sessionManager, persisted } = await startAbortableTool();
	await session.compact();
	expect(await persisted()).toEqual(["assistant", "toolResult"]);
	expect(sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
});

it("does not record a rewind the interrupted turn never applied", async () => {
	const { session, persisted } = await startAbortableTool("rewind");
	await session.compact();
	expect(await persisted()).toEqual(["assistant"]);
});

it("keeps the interrupted tool's result in the old session on /new and on a session switch", async () => {
	const fresh = await startAbortableTool();
	await fresh.session.newSession();
	expect(await fresh.persisted()).toEqual(["assistant", "toolResult"]);
	expect(fresh.sessionManager.getSessionFile()).not.toBe(fresh.sessionFile);

	const target = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	target.appendMessage({ role: "user", content: "other session", timestamp: Date.now() });
	await target.flush();
	const switched = await startAbortableTool();
	await switched.session.switchSession(target.getSessionFile()!);
	expect(await switched.persisted()).toEqual(["assistant", "toolResult"]);
	expect(switched.sessionManager.getSessionFile()).toBe(target.getSessionFile());
});

/**
 * An idle on-disk session after one turn; a `session_before_compact` hook supplies every compaction summary and first
 * runs `hooks.beforeSummary`. `experimental` turns on experimental context management with the tools it requires.
 */
async function compactableSession({ experimental = false } = {}) {
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	const hooks: { beforeSummary?: () => void } = {};
	let summaries = 0;
	const extensionRunner = await h.extensions(pi => {
		pi.on("session_before_compact", async event => {
			hooks.beforeSummary?.();
			summaries++;
			return {
				compaction: {
					summary: "compacted",
					shortSummary: undefined,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			};
		});
	}, sessionManager);
	const tools = experimental ? ["context_notes", "new_context", "read", "grep"].map(name => stubTool(name)) : [];
	const { session } = h.create({
		settings: {
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.experimentalContextManagement": experimental,
		},
		tools,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		sessionManager,
		extensionRunner,
	});
	await session.prompt("first request");
	return { session, sessionManager, hooks, summaries: () => summaries };
}

/** Emits 50 replies in one job: saves run one after another, so most are still queued when the next step starts. */
function emitBurst(session: AgentSession): void {
	for (let row = 1; row <= 50; row++) {
		const message = assistantMessage(sonnet(), [{ type: "text", text: `burst row ${row}` }]);
		session.agent.emitExternalEvent({ type: "message_end", message });
	}
}

/** Runs `cancel` inside the save of the burst's last row, after that row is in the session. */
function cancelOnLastRowSave(sessionManager: SessionManager, cancel: () => void): void {
	const appendMessage = sessionManager.appendMessage.bind(sessionManager);
	vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
		const id = appendMessage(message);
		if ("content" in message && JSON.stringify(message.content).includes("burst row 50")) cancel();
		return id;
	});
}

/**
 * Counts the queued-save landings that sessions created after this call start and finish. The session keeps its
 * landing private, so this wraps the one in the host it hands to `SessionMaintenance`.
 */
function watchLandings(): { started: number; finished: number } {
	const landings = { started: 0, finished: 0 };
	const RealMaintenance = maintenanceModule.SessionMaintenance;
	// bun:test types the implementation of a spied class as `never`, hence the cast below.
	vi.spyOn(maintenanceModule, "SessionMaintenance").mockImplementation(function (
		host: maintenanceModule.SessionMaintenanceHost,
	) {
		return new RealMaintenance({
			...host,
			landQueuedMessageSaves: async () => {
				landings.started++;
				await host.landQueuedMessageSaves();
				landings.finished++;
			},
		});
	} as never);
	return landings;
}

/** The branch positions of the burst's last row and of the compaction entry, -1 when absent. */
function lastRowAndCompaction(sessionManager: SessionManager): { lastRow: number; compaction: number } {
	const branch = sessionManager.getBranch();
	return {
		lastRow: branch.findIndex(
			entry =>
				entry.type === "message" &&
				"content" in entry.message &&
				JSON.stringify(entry.message.content).includes("burst row 50"),
		),
		compaction: branch.findIndex(entry => entry.type === "compaction"),
	};
}

// Failure mode: saves still queued when /compact commits land after the compaction entry: the live context lacks those
// messages, and a resumed session replays them after the summary.
it("lands the saves still queued at /compact before the compaction entry", async () => {
	const { session, sessionManager } = await compactableSession();
	emitBurst(session);
	await session.compact();
	await session.settleInFlightMessagePersistence();
	await sessionManager.flush();

	const resumed = await SessionManager.open(sessionManager.getSessionFile()!, h.dir.join("sessions"));
	try {
		const [live, persisted] = [session.agent.state.messages, resumed.buildSessionContext().messages].map(messages =>
			messages.map(message => `${message.role} ${JSON.stringify("content" in message ? message.content : "")}`),
		);
		expect(live).toEqual(persisted);
		// Agreement alone also holds when the queued saves are dropped from both; the last one must be in the file.
		const lastRow = resumed
			.getBranch()
			.filter(
				entry =>
					entry.type === "message" &&
					"content" in entry.message &&
					JSON.stringify(entry.message.content).includes("burst row 50"),
			);
		expect(lastRow).toHaveLength(1);
	} finally {
		await resumed.close();
	}
});

// Failure mode: a cancel that lands while /compact waits for the queued saves still appended the compaction entry,
// rebuilt the live context and reported success.
it("leaves no compaction when /compact is cancelled while it lands the queued saves", async () => {
	const landings = watchLandings();
	const { session, sessionManager, summaries } = await compactableSession();
	const liveBefore = [...session.agent.state.messages];
	const controller = new AbortController();
	let summariesAtCancel = 0;
	let landingsAtCancel: typeof landings | undefined;
	cancelOnLastRowSave(sessionManager, () => {
		summariesAtCancel = summaries();
		landingsAtCancel = { ...landings };
		controller.abort();
	});
	const completed = vi.fn();
	emitBurst(session);
	const outcome = await session.compact(undefined, { signal: controller.signal, onComplete: completed }).then(
		() => "completed",
		(error: unknown) => error,
	);

	// The cancel came after the hook had produced the summary, while the compaction's only landing still waited for the
	// saves. A cancel before that landing is caught by the checks whichever side of them the landing sits on.
	expect(summariesAtCancel).toBe(1);
	expect(landingsAtCancel).toEqual({ started: 1, finished: 0 });
	expect(landings).toEqual({ started: 1, finished: 1 });
	expect(outcome).toBeInstanceOf(CompactionCancelledError);
	expect(completed).not.toHaveBeenCalled();
	expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
	// Not rebuilt: the live context still starts with the turn it had and holds no compaction summary.
	expect(session.agent.state.messages.slice(0, liveBefore.length)).toEqual(liveBefore);
	expect(session.agent.state.messages.filter(message => message.role === "compactionSummary")).toEqual([]);
});

// Failure mode: a cancel that lands while automatic compaction waits for the queued saves still appended the
// compaction entry, rebuilt the live context and reported a result.
it("leaves no compaction when automatic compaction is cancelled while it lands the queued saves", async () => {
	const landings = watchLandings();
	const { session, sessionManager, hooks } = await compactableSession();
	const liveBefore = [...session.agent.state.messages];
	const ends: AgentSessionEvent[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_end") ends.push(event);
	});
	let landingsAtCancel: typeof landings | undefined;
	cancelOnLastRowSave(sessionManager, () => {
		landingsAtCancel = { ...landings };
		session.abortCompaction();
	});
	// Automatic compaction stays connected; a burst drawn while its hook answers is still queued when it commits.
	hooks.beforeSummary = () => emitBurst(session);
	await session.runIdleCompaction({ methods: ["soft"] });

	expect(landingsAtCancel).toEqual({ started: 1, finished: 0 });
	expect(landings).toEqual({ started: 1, finished: 1 });
	expect(ends).toEqual([expect.objectContaining({ aborted: true, result: undefined })]);
	expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
	expect(session.agent.state.messages.slice(0, liveBefore.length)).toEqual(liveBefore);
	expect(session.agent.state.messages.filter(message => message.role === "compactionSummary")).toEqual([]);
});

// Failure mode: in experimental context mode, a save still queued when /compact started landed after the leaf the
// rollover was prepared from and read as a branch rewrite, so /compact reported a cancel nobody had asked for.
it("rolls the context over when /compact starts with saves still queued in experimental context mode", async () => {
	const { session, sessionManager } = await compactableSession({ experimental: true });
	emitBurst(session);
	const outcome = await session.compact().then(
		result => result,
		(error: unknown) => error,
	);

	expect(outcome).not.toBeInstanceOf(CompactionCancelledError);
	expect(outcome).toMatchObject({ details: { kind: "experimental-context-rollover" } });

	const { lastRow, compaction } = lastRowAndCompaction(sessionManager);
	expect(lastRow).toBeGreaterThanOrEqual(0);
	expect(compaction).toBeGreaterThan(lastRow);
});

// Failure mode: the same queued saves made the automatic experimental rollover skip itself.
it("rolls the context over when automatic compaction starts with saves still queued in experimental context mode", async () => {
	const { session, sessionManager } = await compactableSession({ experimental: true });
	const ends: AgentSessionEvent[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_end") ends.push(event);
	});
	emitBurst(session);
	await session.runIdleCompaction();

	expect(ends).toEqual([
		expect.objectContaining({
			aborted: false,
			result: expect.objectContaining({
				details: expect.objectContaining({ kind: "experimental-context-rollover" }),
			}),
		}),
	]);
	const { lastRow, compaction } = lastRowAndCompaction(sessionManager);
	expect(lastRow).toBeGreaterThanOrEqual(0);
	expect(compaction).toBeGreaterThan(lastRow);
});

/**
 * Regression (#18450): a tool that settles inside dispose's bounded run drain must still reach
 * session subscribers as `tool_execution_end`; one that outlives the drain must not be forwarded.
 */
async function startUncancellableTool() {
	// Ignores abort and settles only when released, like a client-bridge read.
	const release = Promise.withResolvers<void>();
	const started = await startTool("read", () => release.promise);
	started.prompt.catch(() => {});
	const forwardedEnds: string[] = [];
	started.session.subscribe(event => {
		if (event.type === "tool_execution_end") forwardedEnds.push(event.toolCallId);
	});
	return { ...started, release: () => release.resolve(), forwardedEnds };
}

it("delivers the terminal tool event when the tool settles during dispose's bounded drain", async () => {
	const { session, agent, release, forwardedEnds, prompt } = await startUncancellableTool();
	// Detaching the provider interceptor is the first step of the bounded run drain; settle the
	// tool exactly there, after every earlier teardown stage.
	const setInterceptor = agent.setProviderResponseInterceptor.bind(agent);
	vi.spyOn(agent, "setProviderResponseInterceptor").mockImplementation(interceptor => {
		setInterceptor(interceptor);
		if (interceptor === undefined && session.isDisposed) release();
	});

	await session.dispose();
	await prompt.catch(() => {});
	expect(forwardedEnds).toEqual([CALL_ID]);
});

it("does not forward a tool end that lands after dispose's drain deadline", async () => {
	const { session, agent, release, forwardedEnds, prompt } = await startUncancellableTool();

	await session.dispose({ drainTimeoutMs: 20 });
	release();
	await agent.waitForIdle();
	await prompt.catch(() => {});
	expect(forwardedEnds).toEqual([]);
});

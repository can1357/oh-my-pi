import { afterEach, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	CompactionCancelledError,
	type CompactionResult,
	DEFAULT_COMPACTION_SETTINGS,
	prepareCompaction,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionBeforeCompactEvent } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { CompactionMethod } from "@oh-my-pi/pi-coding-agent/session/compaction";
import {
	cfgCompactionEnabled,
	cfgCompactionExperimentalContextManagement,
	cfgCompactionMethodOrder,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import * as maintenanceModule from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, type SessionOptions, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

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

/** What the hooks of {@link compactableSession} do: run before the summary, hold the start event, shape the result. */
interface CompactionHooks {
	beforeSummary?: (event: SessionBeforeCompactEvent) => void;
	onAutoStart?: () => Promise<void>;
	compaction?: Partial<CompactionResult>;
}

/**
 * An idle on-disk session after one turn. A `session_before_compact` hook supplies every compaction summary, merged
 * with `hooks.compaction`, and first runs `hooks.beforeSummary`; an `auto_compaction_start` handler awaits
 * `hooks.onAutoStart`. `experimental` turns on experimental context management with the tools it requires; `settings`
 * and `mock` go to the session as given.
 */
async function compactableSession({
	experimental = false,
	settings = {},
	mock,
}: { experimental?: boolean; settings?: Record<string, unknown>; mock?: SessionOptions["mock"] } = {}) {
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	const hooks: CompactionHooks = {};
	let summaries = 0;
	const extensionRunner = await h.extensions(pi => {
		pi.on("session_before_compact", async event => {
			hooks.beforeSummary?.(event);
			summaries++;
			return {
				compaction: {
					summary: "compacted",
					shortSummary: undefined,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
					...hooks.compaction,
				},
			};
		});
		pi.on("auto_compaction_start", async () => {
			await hooks.onAutoStart?.();
		});
	}, sessionManager);
	const tools = experimental ? ["context_notes", "new_context", "read", "grep"].map(name => stubTool(name)) : [];
	const { session } = h.create({
		settings: {
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
			"compaction.experimentalContextManagement": experimental,
			...settings,
		},
		tools,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		sessionManager,
		extensionRunner,
		mock,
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

// Failure mode: a custom message among the queued saves counts as a change to the branch, so the automatic
// experimental rollover skips itself.
it("rolls the context over when a custom message is among the saves still queued in experimental context mode", async () => {
	const { session, sessionManager } = await compactableSession({ experimental: true });
	const ends: AgentSessionEvent[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_end") ends.push(event);
	});
	emitBurst(session);
	session.agent.emitExternalEvent({
		type: "message_end",
		message: { role: "custom", customType: "note", content: "queued aside", display: false, timestamp: Date.now() },
	});
	await session.runIdleCompaction();

	expect(ends).toEqual([
		expect.objectContaining({
			aborted: false,
			result: expect.objectContaining({
				details: expect.objectContaining({ kind: "experimental-context-rollover" }),
			}),
		}),
	]);
	const branch = sessionManager.getBranch();
	const aside = branch.findIndex(entry => entry.type === "custom_message" && entry.customType === "note");
	expect(aside).toBeGreaterThanOrEqual(0);
	expect(branch.findIndex(entry => entry.type === "compaction")).toBeGreaterThan(aside);
	expect(session.agent.state.messages.filter(message => message.role === "custom")).toEqual([
		expect.objectContaining({ customType: "note", content: "queued aside" }),
	]);
});

// Failure mode: a custom message that another writer appends while a rollover runs counts as a change to the branch,
// so the rollover skips or cancels although nobody cancelled it.
it("rolls the context over and keeps an extension's custom message sent while the automatic rollover starts", async () => {
	const { session, sessionManager, hooks } = await compactableSession({ experimental: true });
	const ends: AgentSessionEvent[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_end") ends.push(event);
	});
	hooks.onAutoStart = async () => {
		await session.sendCustomMessage(
			{ customType: "extension-note", content: "foreign note", display: true },
			{ deliverAs: "nextTurn" },
		);
	};
	await session.runIdleCompaction();

	expect(ends).toEqual([
		expect.objectContaining({
			aborted: false,
			result: expect.objectContaining({
				details: expect.objectContaining({ kind: "experimental-context-rollover" }),
			}),
		}),
	]);
	const branch = sessionManager.getBranch();
	const note = branch.findIndex(entry => entry.type === "custom_message" && entry.customType === "extension-note");
	expect(note).toBeGreaterThanOrEqual(0);
	expect(branch.findIndex(entry => entry.type === "compaction")).toBeGreaterThan(note);
	expect(session.agent.state.messages.filter(message => message.role === "custom")).toEqual([
		expect.objectContaining({ customType: "extension-note", content: "foreign note" }),
	]);
});

it("rolls the context over and keeps a custom message appended while /compact's rollover hook runs", async () => {
	const { session, sessionManager, hooks } = await compactableSession({ experimental: true });
	hooks.beforeSummary = () => {
		sessionManager.appendCustomMessageEntry("extension-note", "foreign note", true);
	};
	const outcome = await session.compact().then(
		result => result,
		(error: unknown) => error,
	);

	expect(outcome).toMatchObject({ details: { kind: "experimental-context-rollover" } });
	const branch = sessionManager.getBranch();
	const note = branch.findIndex(entry => entry.type === "custom_message" && entry.customType === "extension-note");
	expect(note).toBeGreaterThanOrEqual(0);
	expect(branch.findIndex(entry => entry.type === "compaction")).toBeGreaterThan(note);
	expect(session.agent.state.messages.filter(message => message.role === "custom")).toEqual([
		expect.objectContaining({ customType: "extension-note", content: "foreign note" }),
	]);
});

const noTailResults: { shape: string; compaction: Partial<CompactionResult> }[] = [
	{ shape: "no kept tail", compaction: { firstKeptEntryId: "" } },
	{
		shape: "an Anthropic payload but a kept tail off the branch",
		compaction: {
			firstKeptEntryId: "entry-not-on-the-branch",
			preserveData: { anthropicCompaction: { provider: "anthropic", content: "compacted", signature: "signature" } },
		},
	},
	{
		shape: "an Anthropic payload that replay rejects and no kept tail",
		compaction: { firstKeptEntryId: "", preserveData: { anthropicCompaction: {} } },
	},
	{
		shape: "an OpenAI replacement history that replay rejects",
		compaction: { firstKeptEntryId: "", preserveData: { openaiRemoteCompaction: {} } },
	},
];

// Failure mode: a hook summary that keeps no tail on the branch and is not a whole-history result starts the rebuilt
// context at the compaction entry, so the messages that land while the rollover runs drop out of the context.
it.each(noTailResults)(
	"skips the automatic rollover when its hook returns $shape and messages land while it runs",
	async ({ compaction }) => {
		const { session, sessionManager, hooks } = await compactableSession({ experimental: true });
		hooks.compaction = compaction;
		const ends: AgentSessionEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") ends.push(event);
		});
		emitBurst(session);
		await session.runIdleCompaction();

		expect(ends).toEqual([expect.objectContaining({ aborted: false, skipped: true, result: undefined })]);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
		const kept = session.agent.state.messages.filter(message =>
			JSON.stringify("content" in message ? message.content : "").includes("burst row "),
		);
		expect(kept).toHaveLength(50);
	},
);

it("cancels /compact's rollover when its hook keeps no tail and a message lands while it runs", async () => {
	const { session, sessionManager, hooks } = await compactableSession({ experimental: true });
	hooks.compaction = { firstKeptEntryId: "" };
	hooks.beforeSummary = () => {
		sessionManager.appendMessage(assistantMessage(sonnet(), [{ type: "text", text: "reply landed in the window" }]));
	};
	const outcome = await session.compact().then(
		result => result,
		(error: unknown) => error,
	);

	expect(outcome).toBeInstanceOf(CompactionCancelledError);
	expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
	expect(sessionManager.buildSessionContext().messages.at(-1)).toMatchObject({
		content: [{ type: "text", text: "reply landed in the window" }],
	});
});

const DISCARDED = "Conversation changed while compacting; discarded the summary";

/** The copies of the burst's last row among `messages`. */
function lastBurstRow(messages: readonly AgentMessage[]): AgentMessage[] {
	return messages.filter(message =>
		JSON.stringify("content" in message ? message.content : "").includes("burst row 50"),
	);
}

/** Starts idle automatic compaction whose hook emits the burst while it runs. */
function startAutomaticCompaction(session: AgentSession, hooks: CompactionHooks): Promise<unknown> {
	hooks.beforeSummary = () => emitBurst(session);
	return session.runIdleCompaction({ methods: ["soft"] });
}

/**
 * Runs `start` on a {@link compactableSession} whose hook returns `compaction`. Returns the session, the start's
 * rejection as `{ name, message }` (`undefined` when it resolves), the `auto_compaction_end` events, the compaction
 * entries, and the copies of the burst's last row in the context a resumed session builds.
 */
async function runNoTailStart(
	start: (session: AgentSession, hooks: CompactionHooks) => Promise<unknown>,
	compaction: Partial<CompactionResult>,
) {
	const { session, sessionManager, hooks } = await compactableSession();
	hooks.compaction = compaction;
	const ends: unknown[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_end") ends.push(event);
	});
	const outcome = await start(session, hooks).then(
		() => undefined,
		(error: Error) => ({ name: error.name, message: error.message }),
	);
	await session.settleInFlightMessagePersistence();
	await sessionManager.flush();
	const compactions = sessionManager.getEntries().filter(entry => entry.type === "compaction");
	const resumed = await SessionManager.open(sessionManager.getSessionFile()!, h.dir.join("sessions"));
	try {
		return {
			session,
			outcome,
			ends,
			compactions,
			resumedLastRow: lastBurstRow(resumed.buildSessionContext().messages),
		};
	} finally {
		await resumed.close();
	}
}

const noTailStarts: {
	path: string;
	start: (session: AgentSession, hooks: CompactionHooks) => Promise<unknown>;
	/** The error the start rejects with, `undefined` when it resolves. */
	rejection: { name: string; message: string } | undefined;
	autoEnds: unknown[];
}[] = [
	{
		path: "/compact",
		start: session => {
			emitBurst(session);
			return session.compact();
		},
		rejection: { name: "CompactionCancelledError", message: DISCARDED },
		autoEnds: [],
	},
	{
		path: "background /compact handoff",
		start: session => {
			emitBurst(session);
			return session.compact(undefined, { mode: "handoff" });
		},
		rejection: { name: "Error", message: DISCARDED },
		autoEnds: [],
	},
	{
		path: "automatic compaction",
		start: startAutomaticCompaction,
		rejection: undefined,
		autoEnds: [
			expect.objectContaining({ aborted: false, skipped: true, result: undefined, errorMessage: DISCARDED }),
		],
	},
];

// Failure mode: a summary that keeps no tail on the branch and is not a whole-history result is committed after the
// saves still queued at its commit have landed in front of it, so they drop out of the context a resumed session
// builds.
it.each(noTailStarts)(
	"keeps nothing when $path's hook keeps no tail, says why, and the resumed context has the last queued save",
	async ({ start, rejection, autoEnds }) => {
		const { outcome, ends, compactions, resumedLastRow } = await runNoTailStart(start, { firstKeptEntryId: "" });

		expect(outcome).toEqual(rejection);
		expect(ends).toEqual(autoEnds);
		expect(compactions).toEqual([]);
		expect(resumedLastRow).toHaveLength(1);
	},
);

const invalidNativePayloads: { payload: string; preserveData: Record<string, unknown> }[] = [
	{ payload: "an Anthropic payload that replay rejects", preserveData: { anthropicCompaction: {} } },
	{ payload: "an OpenAI replacement history that replay rejects", preserveData: { openaiRemoteCompaction: {} } },
];

// Failure mode: a native payload that the context rebuild rejects passes for a whole-history result, so the compaction
// commits it with a replay boundary the rebuild ignores, and the saves that landed while it ran drop out of the live
// and the resumed context.
it.each(invalidNativePayloads)(
	"keeps nothing when automatic compaction's hook returns $payload and no kept tail, as for any result without one",
	async ({ preserveData }) => {
		const { session, outcome, ends, compactions, resumedLastRow } = await runNoTailStart(startAutomaticCompaction, {
			firstKeptEntryId: "",
			preserveData,
		});

		expect(outcome).toBeUndefined();
		expect(ends).toEqual([
			expect.objectContaining({ aborted: false, skipped: true, result: undefined, errorMessage: DISCARDED }),
		]);
		expect(compactions).toEqual([]);
		expect(resumedLastRow).toHaveLength(1);
		expect(lastBurstRow(session.agent.state.messages)).toHaveLength(1);
	},
);

const OVERFLOW_ERROR = "prompt is too long: 250000 tokens > 200000 maximum";

/**
 * A {@link compactableSession} whose next prompt overflows and whose overflow retry answers "answer after the
 * retry". During each of its first `landings` runs, the hook saves one reply; every hook summary keeps no tail and
 * names how many landed replies its branch held. `prepare` runs before the overflowing prompt. `rolloverTools` adds
 * the tools experimental context management needs; the mode itself stays off.
 */
async function overflowWithLandings(
	landings: number,
	prepare?: (session: AgentSession) => void,
	{ rolloverTools = false } = {},
) {
	const model = sonnet();
	const created = await compactableSession({
		experimental: rolloverTools,
		settings: {
			"compaction.methodOrder": ["soft"],
			"contextPromotion.enabled": false,
			"compaction.experimentalContextManagement": false,
		},
		mock: {
			provider: model.provider,
			id: model.id,
			responses: [
				{ content: ["Done"] },
				{ stopReason: "error", errorMessage: OVERFLOW_ERROR, usage: { input: 250_000 } },
			],
			handler: { content: ["answer after the retry"] },
		},
	});
	const { session, hooks } = created;
	let runs = 0;
	hooks.beforeSummary = event => {
		runs++;
		const seen = event.branchEntries.filter(
			entry => entry.type === "message" && JSON.stringify(entry.message).includes("landed in hook run"),
		).length;
		hooks.compaction = { firstKeptEntryId: "", summary: `landed replies summarized: ${seen}` };
		if (runs > landings) return;
		const reply = assistantMessage(sonnet(), [{ type: "text", text: `reply landed in hook run ${runs}` }]);
		session.agent.emitExternalEvent({ type: "message_end", message: reply });
	};
	const ends: AgentSessionEvent[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_end") ends.push(event);
	});
	prepare?.(session);
	await session.prompt("second request");
	await session.waitForIdle();
	await session.settleInFlightMessagePersistence();
	return { ...created, ends };
}

/** How many entries of the session hold `text`. */
function entriesHolding(sessionManager: SessionManager, text: string): number {
	return sessionManager.getEntries().filter(entry => JSON.stringify(entry).includes(text)).length;
}

// Failure mode: an overflow retry whose hook keeps no tail skips when a save lands while the hook runs, so the turn
// is never retried and the overflow error stays.
it("prepares an overflow retry's compaction again when a save lands while its hook runs, then retries", async () => {
	const { session, sessionManager, ends } = await overflowWithLandings(1);

	expect(ends).toEqual([
		expect.objectContaining({ result: undefined, errorMessage: `${DISCARDED}; preparing the compaction again.` }),
		expect.objectContaining({
			aborted: false,
			willRetry: true,
			result: expect.objectContaining({ summary: "landed replies summarized: 1" }),
		}),
	]);
	expect(
		sessionManager
			.getBranch()
			.filter(entry => entry.type === "compaction")
			.map(entry => entry.summary),
	).toEqual(["landed replies summarized: 1"]);
	expect(entriesHolding(sessionManager, "reply landed in hook run 1")).toBe(1);
	expect(session.agent.state.messages.at(-1)).toMatchObject({
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: "answer after the retry" }],
	});
});

it("fails the overflow recovery with the reason when a save lands during both hook runs", async () => {
	const { session, sessionManager, ends } = await overflowWithLandings(2);

	expect(ends).toEqual([
		expect.objectContaining({ result: undefined, errorMessage: `${DISCARDED}; preparing the compaction again.` }),
		expect.objectContaining({
			aborted: false,
			willRetry: false,
			result: undefined,
			errorMessage: `Context overflow recovery failed: ${DISCARDED}`,
		}),
	]);
	expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
	expect(entriesHolding(sessionManager, "reply landed in hook run 1")).toBe(1);
	expect(entriesHolding(sessionManager, "reply landed in hook run 2")).toBe(1);
	expect(session.agent.state.messages.at(-1)).toMatchObject({
		role: "assistant",
		stopReason: "error",
		errorMessage: OVERFLOW_ERROR,
	});
});

// Failure mode: a cancel issued while the recovery says it prepares the compaction again aborts only the first pass's
// controller; the second pass installs its own, commits its summary and retries the turn.
it("cancels an overflow recovery when abortCompaction() runs as it says it prepares the compaction again", async () => {
	const { session, sessionManager, ends } = await overflowWithLandings(1, target => {
		target.subscribe(event => {
			if (event.type === "auto_compaction_end" && event.errorMessage?.endsWith("preparing the compaction again.")) {
				target.abortCompaction();
			}
		});
	});

	expect(ends).toEqual([
		expect.objectContaining({ result: undefined, errorMessage: `${DISCARDED}; preparing the compaction again.` }),
		expect.objectContaining({ aborted: true, willRetry: false, result: undefined }),
	]);
	expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
	expect(session.agent.state.messages.at(-1)).toMatchObject({
		role: "assistant",
		stopReason: "error",
		errorMessage: OVERFLOW_ERROR,
	});
});

const notStartedAgain: { cause: string; rolloverTools?: boolean; change: (settings: Settings) => void }[] = [
	{ cause: "compaction is turned off", change: settings => cfgCompactionEnabled.override(settings, false) },
	{
		cause: "experimental context management is turned on",
		rolloverTools: true,
		change: settings => cfgCompactionExperimentalContextManagement.override(settings, true),
	},
	{
		cause: "no configured method can recover an overflow",
		change: settings => cfgCompactionMethodOrder.override(settings, ["handoff"]),
	},
];

// Failure mode: the pass that prepares again returns before its start, so the "preparing again" end is the last event
// of the compaction and a client waiting for the end that follows it waits forever.
it.each(notStartedAgain)(
	"ends an overflow recovery that cannot prepare again because $cause meanwhile",
	async ({ rolloverTools, change }) => {
		let starts = 0;
		const { session, sessionManager, ends } = await overflowWithLandings(
			1,
			target => {
				target.subscribe(event => {
					if (event.type === "auto_compaction_start") starts++;
					if (
						event.type === "auto_compaction_end" &&
						event.errorMessage?.endsWith("preparing the compaction again.")
					) {
						change(target.settings);
					}
				});
			},
			{ rolloverTools },
		);

		expect(starts).toBe(1);
		expect(ends).toEqual([
			expect.objectContaining({ result: undefined, errorMessage: `${DISCARDED}; preparing the compaction again.` }),
			expect.objectContaining({
				aborted: false,
				willRetry: false,
				result: undefined,
				errorMessage: `Context overflow recovery failed: ${DISCARDED}; the compaction did not start again`,
			}),
		]);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: OVERFLOW_ERROR,
		});
	},
);

const HELD = "typed while the recovery compacts";

// Failure mode: input typed while an overflow recovery prepares its compaction again is sent at the "preparing again"
// end without a way to queue behind the running turn, so the user sees "Failed to send queued message", or it is
// still held after a failed recovery and never reaches the model.
it.each([
	{ mode: "steer", outcome: "commits", landings: 1 },
	{ mode: "steer", outcome: "fails", landings: 2 },
	{ mode: "followUp", outcome: "commits", landings: 1 },
	{ mode: "followUp", outcome: "fails", landings: 2 },
] as const)(
	"delivers $mode input held during an overflow recovery after its last end when the second preparation $outcome",
	async ({ mode, landings }) => {
		const errors: string[] = [];
		const order: string[] = [];
		const flushes: Promise<void>[] = [];
		let held = (): unknown[] => [];
		const { session, sessionManager } = await overflowWithLandings(landings, target => {
			const ui = createInteractiveModeContext({
				session: target,
				sessionManager: target.sessionManager,
				skillCommands: new Map(),
				fileSlashCommands: new Set<string>(),
				isKnownSlashCommand: () => false,
				recordLocalSubmission: () => () => {},
				withLocalSubmission: async <T>(_text: string, fn: () => Promise<T>) => fn(),
				showError: (message: string) => {
					errors.push(message);
				},
			});
			held = () => ui.compactionQueuedMessages;
			const helpers = new UiHelpers(ui);
			let typed = false;
			// The interactive mode holds what is typed while compacting and flushes it on every end with that end's
			// `willRetry` (`EventController`'s auto-compaction end handler).
			target.subscribe(event => {
				if (event.type === "auto_compaction_start" && !typed && target.isCompacting) {
					typed = true;
					helpers.queueCompactionMessage(HELD, mode);
				}
				if (event.type === "auto_compaction_end") {
					order.push("end");
					flushes.push(helpers.flushCompactionQueue({ willRetry: event.willRetry }));
				}
				if (
					event.type === "message_end" &&
					event.message.role === "user" &&
					JSON.stringify(event.message).includes(HELD)
				) {
					order.push("held input");
				}
			});
		});
		await Promise.all(flushes);
		await session.waitForIdle();
		await session.settleInFlightMessagePersistence();

		expect(errors).toEqual([]);
		expect(held()).toEqual([]);
		expect(order).toEqual(["end", "end", "held input"]);
		expect(entriesHolding(sessionManager, HELD)).toBe(1);
		expect(session.agent.state.messages.slice(-2)).toMatchObject([
			{ role: "user", content: [{ type: "text", text: HELD }] },
			{ role: "assistant", stopReason: "stop" },
		]);
	},
);

const idleStarts: { path: string; experimental: boolean; methods?: CompactionMethod[] }[] = [
	{ path: "automatic experimental rollover", experimental: true },
	{ path: "automatic summary", experimental: false, methods: ["soft"] },
	{ path: "automatic shake", experimental: false, methods: ["shake"] },
	{ path: "automatic smolscan", experimental: false, methods: ["smolscan"] },
];

// Failure mode: a pass that awaits anything before it installs its controller lets a cancel issued right after the
// synchronous call that starts it find nothing to abort, and the pass commits.
it.each(idleStarts)(
	"cancels the $path when abortCompaction() follows runIdleCompaction() at once",
	async ({ experimental, methods }) => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
		const { session, sessionManager } = await compactableSession({ experimental });
		const liveBefore = [...session.agent.state.messages];
		const ends: AgentSessionEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") ends.push(event);
		});
		const pass = session.runIdleCompaction({ methods });
		session.abortCompaction();
		await pass;

		expect(ends).toEqual([expect.objectContaining({ aborted: true, result: undefined })]);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
		expect(session.agent.state.messages.slice(0, liveBefore.length)).toEqual(liveBefore);
		expect(session.agent.state.messages.filter(message => message.role === "compactionSummary")).toEqual([]);
	},
);

const manualStarts: { path: string; experimental: boolean; mode?: CompactionMethod }[] = [
	{ path: "manual summary", experimental: false },
	{ path: "manual experimental rollover", experimental: true },
	{ path: "background handoff", experimental: false, mode: "handoff" },
];

it.each(manualStarts)(
	"cancels the $path when abortCompaction() follows compact() at once",
	async ({ experimental, mode }) => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
		const { session, sessionManager } = await compactableSession({ experimental });
		const liveBefore = [...session.agent.state.messages];
		const completed = vi.fn();
		const pass = session.compact(undefined, { mode, onComplete: completed }).then(
			() => "completed",
			(error: unknown) => error,
		);
		session.abortCompaction();

		expect(await pass).toBeInstanceOf(CompactionCancelledError);
		expect(completed).not.toHaveBeenCalled();
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
		expect(session.agent.state.messages.slice(0, liveBefore.length)).toEqual(liveBefore);
		expect(session.agent.state.messages.filter(message => message.role === "compactionSummary")).toEqual([]);
	},
);

const startEventChanges: {
	change: string;
	run: (session: AgentSession, sessionManager: SessionManager) => Promise<unknown>;
}[] = [
	{ change: "/clear", run: session => session.resetSessionContext() },
	{
		change: "a tree navigation",
		run: (session, sessionManager) => {
			const request = sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && entry.message.role === "user");
			if (!request) throw new Error("Expected the first request on the branch");
			return session.navigateTree(request.id);
		},
	},
];

// Failure mode: a rollover that measures branch changes from a leaf read after its start event takes a navigation made
// while that event's handlers run as its starting point, and rolls over on the branch the navigation just left. A /clear
// in that gap also rotates the session id the rollover compares, so that check skips it as well.
it.each(startEventChanges)(
	"skips the automatic experimental rollover when $change happens while its start is handled",
	async ({ run }) => {
		const { session, sessionManager, hooks } = await compactableSession({ experimental: true });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		hooks.onAutoStart = () => {
			started.resolve();
			return release.promise;
		};
		const ends: AgentSessionEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") ends.push(event);
		});
		const pass = session.runIdleCompaction();
		await started.promise;
		await run(session, sessionManager);
		release.resolve();
		await pass;

		expect(ends).toEqual([expect.objectContaining({ aborted: false, skipped: true, result: undefined })]);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
	},
);

// Failure mode: a rollover whose hook returns a native summary of the whole history it was sent, with no kept tail,
// drops the saves that land after its preparation from the live and the resumed context, and the next compaction
// does not send them.
it("keeps the saves landed after the preparation when a rollover's hook summarizes the whole history", async () => {
	const { session, sessionManager, hooks } = await compactableSession({ experimental: true });
	hooks.compaction = {
		firstKeptEntryId: "",
		preserveData: { anthropicCompaction: { provider: "anthropic", content: "compacted", signature: "signature" } },
	};
	const preparedLeafId = sessionManager.getBranch().at(-1)?.id;
	emitBurst(session);
	await session.runIdleCompaction();
	await sessionManager.flush();

	const inFile = sessionManager
		.getEntries()
		.filter(entry => entry.type === "message" && JSON.stringify(entry.message).includes("burst row "));
	expect(inFile).toHaveLength(50);
	const burstRows = (messages: AgentMessage[]) =>
		messages.flatMap(message => {
			const text = JSON.stringify("content" in message ? message.content : "");
			return /burst row (\d+)"/.exec(text)?.slice(1) ?? [];
		});
	const allRows = Array.from({ length: 50 }, (_, index) => `${index + 1}`);
	const resumed = await SessionManager.open(sessionManager.getSessionFile()!, h.dir.join("sessions"));
	try {
		for (const messages of [session.agent.state.messages, resumed.buildSessionContext().messages]) {
			expect(burstRows(messages)).toEqual(allRows);
		}
	} finally {
		await resumed.close();
	}
	const next = prepareCompaction(
		sessionManager.getBranch(),
		{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
		session.model!,
		session.agent.tokenizer,
	);
	const nextMessages = next ? [...next.messagesToSummarize, ...next.turnPrefixMessages, ...next.recentMessages] : [];
	expect(nextMessages).toHaveLength(50);
	expect(burstRows(nextMessages)).toEqual(allRows);
	expect(sessionManager.getLatestCompaction()?.providerReplayThroughEntryId).toBe(preparedLeafId);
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

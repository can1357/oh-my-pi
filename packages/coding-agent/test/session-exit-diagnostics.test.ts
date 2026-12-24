import { afterEach, describe, expect, it } from "bun:test";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import { createSessionTeardown } from "@oh-my-pi/pi-coding-agent/modes/session-teardown";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	collectPendingToolCalls,
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	describePendingToolCalls,
	hasRestorableTurn,
	restoreTerminatedBashJobs,
	SESSION_EXIT_CUSTOM_TYPE,
	sessionExitFollowsLastMessage,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";

const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../src/session/session-manager.ts");
const ARGS = { command: "bun run check:ts" };
const PENDING = { toolCallId: "toolu_repro", toolName: "bash", args: ARGS };

const pendingAssistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "toolCall", id: "toolu_repro", name: "bash", arguments: ARGS }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "mock",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: Date.now(),
};

const toolResult = (toolCallId: string, toolName: string, text: string, isError = false) => ({
	role: "toolResult" as const,
	toolCallId,
	toolName,
	content: [{ type: "text" as const, text }],
	isError,
	timestamp: Date.now(),
});

function appendExit(sm: SessionManager, kind = "process_exit", extra: Record<string, unknown> = {}) {
	sm.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
		reason: kind === "normal" ? "manual exit" : "exit",
		kind,
		recordedAt: "2026-07-11T02:20:08.800Z",
		...extra,
	});
}

/** In-memory session with a user turn followed by `assistant` (omit with `null`). */
function turn(assistant: AssistantMessage | null = pendingAssistant): SessionManager {
	const sm = SessionManager.inMemory();
	sm.appendMessage({ role: "user", content: "inspect the file", timestamp: Date.now() });
	if (assistant) sm.appendMessage(assistant);
	return sm;
}

/** Fail if a diagnostic asks for any payload older than the supplied root-first suffix. */
function* newestTailOnly(tail: readonly SessionEntry[]): IterableIterator<SessionEntry> {
	for (let index = tail.length - 1; index >= 0; index--) yield tail[index]!;
	throw new Error("Diagnostic iterated an old tool-result payload");
}

describe("session exit diagnostics", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function setup(prefix: string): Promise<{ dir: TempDir; modelRegistry: ModelRegistry }> {
		const dir = TempDir.createSync(prefix);
		tempDir = dir;
		authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		return { dir, modelRegistry: new ModelRegistry(authStorage) };
	}

	function createSession(sessionManager: SessionManager, modelRegistry: ModelRegistry): Agent {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		return agent;
	}

	async function startPendingTool(agent: Agent): Promise<void> {
		agent.emitExternalEvent({ type: "message_end", message: pendingAssistant });
		await Promise.resolve();
		agent.emitExternalEvent({
			type: "tool_execution_start",
			toolCallId: "toolu_repro",
			toolName: "bash",
			args: ARGS,
		});
		await Promise.resolve();
	}

	/** dispose() releases the in-memory transcript, so exit markers are read back from disk. */
	async function readPersistedExit(sessionManager: SessionManager, dir: TempDir): Promise<unknown> {
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const reopened = await SessionManager.open(sessionFile, dir.path());
		const exitEntry = reopened
			.getEntries()
			.find(entry => entry.type === "custom" && entry.customType === SESSION_EXIT_CUSTOM_TYPE);
		await reopened.close();
		if (exitEntry?.type !== "custom") throw new Error("Expected session exit marker");
		return exitEntry.data;
	}

	it("records a durable tool start marker and shutdown diagnostic before a pending result exists", async () => {
		const { dir, modelRegistry } = await setup("pi-session-exit-");
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		await startPendingTool(createSession(sessionManager, modelRegistry));

		const marker = sessionManager
			.getEntries()
			.find(entry => entry.type === "custom" && entry.customType === TOOL_EXECUTION_START_CUSTOM_TYPE);
		if (marker?.type !== "custom") throw new Error("Expected tool execution start marker");
		expect(marker.data).toMatchObject(PENDING);
		expect(collectPendingToolCalls(sessionManager.getBranch())).toMatchObject([PENDING]);
		expect(describePendingToolCalls(sessionManager.getBranch())).toContain("bun run check:ts");

		await session!.dispose();
		session = undefined;
		expect(await readPersistedExit(sessionManager, dir)).toMatchObject({
			reason: "dispose",
			kind: "normal",
			pendingToolCalls: [PENDING],
		});
	});

	it("signal teardown persists the postmortem reason, not the generic dispose", async () => {
		const { dir, modelRegistry } = await setup("pi-session-exit-signal-");
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		await startPendingTool(createSession(sessionManager, modelRegistry));
		const activeSession = session!;

		// Mirror InteractiveMode.init(): the postmortem "session-teardown" callback runs first on
		// SIGTERM and calls dispose(); without reason threading the exit entry would say "dispose".
		const teardown = createSessionTeardown({
			getDraftText: () => "",
			beginDispose: () => activeSession.beginDispose(),
			saveDraft: async () => {},
			disposeSession: reason => activeSession.dispose({ reason }),
		});
		await teardown(postmortem.Reason.SIGTERM);
		session = undefined;

		expect(await readPersistedExit(sessionManager, dir)).toMatchObject({ reason: "sigterm", kind: "signal" });
	});

	it("does not materialize an empty session just to write an exit marker", async () => {
		const { dir, modelRegistry } = await setup("pi-empty-session-exit-");
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persistent session file path");
		createSession(sessionManager, modelRegistry);

		await session!.dispose();
		session = undefined;

		expect(fs.existsSync(sessionFile)).toBe(false);
		expect(
			sessionManager
				.getEntries()
				.some(entry => entry.type === "custom" && entry.customType === SESSION_EXIT_CUSTOM_TYPE),
		).toBe(false);
	});

	it("does not fork a session another live process owns when this process only loaded it", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const { dir, modelRegistry } = await setup("pi-unowned-session-exit-");
		const creator = SessionManager.create(dir.path(), dir.path());
		creator.appendMessage({ role: "user", content: "inspect the file", timestamp: Date.now() });
		creator.appendMessage({ ...pendingAssistant, content: [{ type: "text", text: "done" }], stopReason: "stop" });
		await creator.flush();
		const sessionFile = creator.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		await creator.close();

		// Another live omp process writes the session, so it holds the ownership lease.
		const ownerScript = dir.join("owner.ts");
		await Bun.write(
			ownerScript,
			[
				`import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};`,
				"const manager = await SessionManager.open(process.argv[2], undefined, undefined, { suppressBreadcrumb: true });",
				'manager.appendMessage({ role: "user", content: "owner turn", timestamp: Date.now() });',
				"await manager.flush();",
				'process.stdout.write("ready\\n");',
				"for await (const _ of console) {}",
				"await manager.close();",
			].join("\n"),
		);
		// The live `process.env`, so the owner meets this process's session-owner leases.
		const owner = Bun.spawn([process.execPath, ownerScript, sessionFile], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: process.env,
		});
		try {
			const { value } = await owner.stdout.getReader().read();
			expect(new TextDecoder().decode(value)).toBe("ready\n");

			// This process only loads the session to read its history, then exits.
			const sessionManager = await SessionManager.open(sessionFile, dir.path(), undefined, {
				suppressBreadcrumb: true,
			});
			createSession(sessionManager, modelRegistry);
			await session!.dispose();
			session = undefined;

			expect(sessionManager.getSessionFile()).toBe(sessionFile);
			expect(fs.readdirSync(dir.path()).filter(name => name.endsWith(".jsonl"))).toEqual([
				path.basename(sessionFile),
			]);
		} finally {
			owner.stdin.end();
			await owner.exited;
		}
	}, 30_000);

	it("tracks assistant tool calls as pending regardless of stopReason until the result is recorded", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage({ ...pendingAssistant, stopReason: "stop" });
		expect(collectPendingToolCalls(sm.getBranch())).toMatchObject([PENDING]);
		expect(describePendingToolCalls(sm.getBranch())).toContain("bun run check:ts");

		sm.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, { ...PENDING, startedAt: new Date().toISOString() });
		sm.appendMessage(toolResult("toolu_repro", "bash", "ok"));
		expect(collectPendingToolCalls(sm.getBranch())).toEqual([]);
		expect(describePendingToolCalls(sm.getBranch())).toBeUndefined();
	});

	it("does not restore pending tool calls, exits, or background bash jobs from before /clear", async () => {
		const sm = turn();
		sm.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, PENDING);
		sm.appendMessage({
			...toolResult("toolu_bg", "bash", "started"),
			details: { async: { type: "bash", jobId: "bg-clear", state: "running" } },
		});
		appendExit(sm);
		sm.appendResetBoundary();
		expect(sessionExitFollowsLastMessage(sm.getBranch())).toBe(false);
		appendExit(sm);

		const cleared = sm.getBranch();
		expect(hasRestorableTurn(cleared)).toBe(false);
		expect(describePendingToolCalls(cleared)).toBeUndefined();
		expect(createInterruptedToolResults(cleared, "fork")).toEqual([]);
		expect(createInterruptedTurnAbortMessage(cleared)).toBeUndefined();

		const manager = new AsyncJobManager({});
		try {
			restoreTerminatedBashJobs(cleared, manager, "main");
			expect(manager.getJob("bg-clear")).toBeUndefined();
		} finally {
			await manager.dispose();
		}

		sm.appendMessage({ role: "user", content: "new request", timestamp: Date.now() });
		expect(hasRestorableTurn(sm.getBranch())).toBe(true);
	});

	it("ignores a message-form eval snapshot alone after /clear, while restoring a post-clear custom prompt", () => {
		const sm = turn({
			...pendingAssistant,
			content: [{ type: "text", text: "done" }],
			stopReason: "stop",
		});
		const evalSnapshot = () => ({
			role: "custom" as const,
			customType: EVAL_STATE_CONTEXT_TYPE,
			content: "eval snapshot",
			display: false,
			timestamp: Date.now(),
		});
		const resetId = sm.appendResetBoundary();
		sm.appendMessage(evalSnapshot());
		appendExit(sm, "signal");

		const cleared = sm.getBranch();
		const { api, provider, model } = pendingAssistant;
		expect(hasRestorableTurn(cleared)).toBe(false);
		expect(createInterruptedTurnAbortMessage(cleared, { api, provider, model })).toBeUndefined();

		sm.branch(resetId);
		sm.appendCustomMessageEntry("extension-trigger", "resume after clear", false);
		sm.appendMessage(evalSnapshot());
		appendExit(sm, "signal");
		expect(hasRestorableTurn(sm.getBranch())).toBe(true);
	});

	it("matches interrupted-turn diagnostics for root-first arrays, generators and newest-first branches", () => {
		const sessionManager = SessionManager.inMemory();
		const fallback = { api: pendingAssistant.api, provider: "selected-provider", model: "selected-model" };
		const assertParity = () => {
			for (const model of [undefined, fallback]) {
				const expected = createInterruptedTurnAbortMessage(sessionManager.getBranch(), model);
				expect(createInterruptedTurnAbortMessage(sessionManager.iterateBranch(), model)).toEqual(expected);
				expect(
					createInterruptedTurnAbortMessage(
						sessionManager.iterateBranch(undefined, { newestFirst: true }),
						model,
						{ newestFirst: true },
					),
				).toEqual(expected);
			}
		};
		assertParity();
		sessionManager.appendMessage({ role: "user", content: "first prompt", timestamp: 1 });
		assertParity();
		sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "exit",
			kind: "process_exit",
			recordedAt: "2026-07-11T02:20:08.800Z",
		});
		assertParity(); // First-turn fallback, or no model yet.
		sessionManager.appendMessage(pendingAssistant);
		assertParity(); // The exit is now older than the tail.
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "toolu_repro",
			toolName: "bash",
			content: [{ type: "text", text: "partial result" }],
			isError: false,
			timestamp: 2,
		});
		sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "signal",
			kind: "signal",
			recordedAt: "2026-07-11T02:20:09.800Z",
		});
		assertParity(); // Previous assistant metadata wins over the fallback.
		sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { kind: "invalid" });
		assertParity(); // A malformed newer marker does not supersede a valid exit.
		sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "dispose",
			kind: "normal",
			recordedAt: "2026-07-11T02:20:10.800Z",
			pendingToolCalls: "malformed",
		});
		assertParity();
		sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "dispose",
			kind: "normal",
			recordedAt: "2026-07-11T02:20:11.800Z",
			pendingToolCalls: [{ toolCallId: "toolu_repro", toolName: "bash" }],
		});
		assertParity();
		for (const stopReason of ["stop", "error", "aborted"] as const) {
			sessionManager.appendMessage({ ...pendingAssistant, stopReason });
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "toolu_repro",
				toolName: "bash",
				content: [{ type: "text", text: "result" }],
				isError: true,
				timestamp: 3,
			});
			sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
				reason: "exit",
				kind: "process_exit",
				recordedAt: "2026-07-11T02:20:12.800Z",
			});
			assertParity();
		}
		sessionManager.appendMessage({ ...pendingAssistant, content: [{ type: "text", text: "done" }] });
		assertParity();
		sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "fatal",
			kind: "fatal",
			recordedAt: "2026-07-11T02:20:13.800Z",
		});
		assertParity(); // An abnormal exit cannot reopen a terminal assistant tail.
	});

	it("matches assumed-exit recovery for newest-first tails without a following exit", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(pendingAssistant);
		sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "dispose",
			kind: "normal",
			recordedAt: "2026-07-11T02:20:08.800Z",
		});
		sessionManager.appendMessage({ role: "user", content: "new turn", timestamp: 2 });
		const before = Date.now();
		const expected = createInterruptedTurnAbortMessage(sessionManager.getBranch(), undefined, { assumeExit: true });
		const recovered = createInterruptedTurnAbortMessage(
			sessionManager.iterateBranch(undefined, { newestFirst: true }),
			undefined,
			{ assumeExit: true, newestFirst: true },
		);
		expect(expected).toBeDefined();
		expect(recovered).toEqual({ ...expected!, timestamp: expect.any(Number) });
		expect(recovered!.timestamp).toBeGreaterThanOrEqual(before);
		expect(recovered!.timestamp).toBeLessThanOrEqual(Date.now());
	});

	it("stops interrupted-turn scans once the newest exit, tail and model are sufficient", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(pendingAssistant);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "toolu_repro",
			toolName: "bash",
			content: [{ type: "text", text: "partial result" }],
			isError: false,
			timestamp: 2,
		});
		sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "signal",
			kind: "signal",
			recordedAt: "2026-07-11T02:20:08.800Z",
		});
		const tail = sessionManager.getBranch();
		expect(createInterruptedTurnAbortMessage(newestTailOnly(tail), undefined, { newestFirst: true })).toEqual(
			createInterruptedTurnAbortMessage(tail),
		);

		sessionManager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "dispose",
			kind: "normal",
			recordedAt: "2026-07-11T02:20:09.800Z",
		});
		// A clean exit needs neither the last tool result nor any older assistant.
		expect(
			createInterruptedTurnAbortMessage(newestTailOnly(sessionManager.getBranch().slice(-1)), undefined, {
				newestFirst: true,
			}),
		).toBeUndefined();
		for (const message of [
			{ ...pendingAssistant, content: [{ type: "text" as const, text: "done" }] },
			{ role: "user" as const, content: "new turn", timestamp: 3 },
		]) {
			sessionManager.appendMessage(message);
			// No exit follows this tail, so older exits and model payloads are irrelevant.
			expect(
				createInterruptedTurnAbortMessage(newestTailOnly(sessionManager.getBranch().slice(-1)), undefined, {
					newestFirst: true,
				}),
			).toBeUndefined();
		}
	});

	it("preserves pending-call marker, result and insertion order when scanning newest-first", () => {
		const sessionManager = SessionManager.inMemory();
		const assertParity = () => {
			const branch = sessionManager.getBranch();
			const expected = collectPendingToolCalls(branch);
			expect(collectPendingToolCalls(sessionManager.iterateBranch())).toEqual(expected);
			expect(
				collectPendingToolCalls(sessionManager.iterateBranch(undefined, { newestFirst: true }), {
					newestFirst: true,
				}),
			).toEqual(expected);
			expect(
				describePendingToolCalls(sessionManager.iterateBranch(undefined, { newestFirst: true }), {
					newestFirst: true,
				}),
			).toEqual(describePendingToolCalls(branch));
		};
		sessionManager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId: "orphan",
			toolName: "read",
			args: { path: "old.txt" },
			startedAt: "2026-07-11T02:20:00.000Z",
		});
		assertParity(); // Marker-only legacy branches have no assistant boundary.
		sessionManager.appendMessage(pendingAssistant);
		const assistantTailStart = sessionManager.getBranch().length - 1;
		assertParity(); // The new assistant clears older pending markers.
		for (const toolCallId of ["toolu_repro", "extra", "toolu_repro"]) {
			sessionManager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
				toolCallId,
				toolName: "bash",
				args: { command: "marker summary" },
				intent: `run ${toolCallId}`,
				startedAt: "2026-07-11T02:20:01.000Z",
			});
			assertParity();
		}
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "toolu_repro",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 2,
		});
		sessionManager.appendMessage({ role: "user", content: "continue", timestamp: 3 });
		assertParity(); // User messages do not clear pending calls.
		const tail = sessionManager.getBranch().slice(assistantTailStart);
		expect(collectPendingToolCalls(newestTailOnly(tail), { newestFirst: true })).toEqual(
			collectPendingToolCalls(tail),
		);
		expect(describePendingToolCalls(newestTailOnly(tail), { newestFirst: true })).toEqual(
			describePendingToolCalls(tail),
		);
		sessionManager.appendMessage({ ...pendingAssistant, content: [{ type: "text", text: "done" }] });
		assertParity();
		expect(
			describePendingToolCalls(newestTailOnly(sessionManager.getBranch().slice(-1)), { newestFirst: true }),
		).toBeUndefined();
	});

	it("reconstructs an abnormal process-exit tail as one terminal aborted assistant message", () => {
		const sm = turn();
		sm.appendMessage(toolResult("toolu_repro", "bash", "partial result stays in history"));
		appendExit(sm);

		const recovered = createInterruptedTurnAbortMessage(sm.getBranch());
		expect(recovered).toMatchObject({
			role: "assistant",
			content: [],
			api: pendingAssistant.api,
			provider: pendingAssistant.provider,
			model: pendingAssistant.model,
			stopReason: "aborted",
		});
		expect(recovered?.errorMessage).toContain("process exited");

		sm.appendMessage(recovered!);
		expect(createInterruptedTurnAbortMessage(sm.getBranch())).toBeUndefined();
		expect(
			sm
				.buildSessionContext()
				.messages.some(
					message =>
						message.role === "toolResult" &&
						message.content.some(part => part.type === "text" && part.text === "partial result stays in history"),
				),
		).toBe(true);
	});

	it("closes a turn cut off without an exit record only when --restore assumes the exit, until a normal exit follows", () => {
		const sm = turn();
		// SIGKILL or power loss: no session_exit was written.
		const crashed = sm.getBranch();
		expect(createInterruptedTurnAbortMessage(crashed)).toBeUndefined();
		expect(hasRestorableTurn(crashed)).toBe(true);

		const closed = createInterruptedTurnAbortMessage(crashed, undefined, { assumeExit: true });
		expect(closed).toMatchObject({ role: "assistant", stopReason: "aborted", model: pendingAssistant.model });
		for (const result of createInterruptedToolResults(crashed)) sm.appendMessage(result);
		sm.appendMessage(closed!);
		expect(createInterruptedTurnAbortMessage(sm.getBranch(), undefined, { assumeExit: true })).toBeUndefined();
		// Closed but never retried: a later restore still goes on with it…
		expect(hasRestorableTurn(sm.getBranch())).toBe(true);
		// …unless the user quit normally after seeing it interrupted.
		appendExit(sm, "normal");
		expect(hasRestorableTurn(sm.getBranch())).toBe(false);
	});

	it.each([
		["a process exit with stopReason toolUse", turn(), "process_exit", {}],
		["a process exit with stopReason stop", turn({ ...pendingAssistant, stopReason: "stop" }), "process_exit", {}],
		["a normal exit reporting pending tool calls", turn(), "normal", { pendingToolCalls: [PENDING] }],
	])("reconstructs an interrupted tool-call tail after %s", (_label, sm, kind, extra) => {
		appendExit(sm, kind, extra);
		expect(createInterruptedTurnAbortMessage(sm.getBranch())).toMatchObject({
			role: "assistant",
			stopReason: "aborted",
		});
	});

	it("treats a command the user ran as no turn: after an answer it leaves nothing to restore, mid-turn the turn goes on", () => {
		const userCommand = {
			role: "bashExecution" as const,
			command: "omp update",
			output: "updated",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: Date.now(),
		};
		// `!omp update` after a finished answer, then `/restart` (a process exit): nothing to rerun.
		const answered = turn({ ...pendingAssistant, content: [{ type: "text", text: "done" }], stopReason: "stop" });
		answered.appendMessage(userCommand);
		appendExit(answered);
		expect(createInterruptedTurnAbortMessage(answered.getBranch())).toBeUndefined();
		expect(hasRestorableTurn(answered.getBranch())).toBe(false);

		// Run while a tool call was still unanswered: that turn is still the one cut off.
		const midTurn = turn();
		midTurn.appendMessage(userCommand);
		appendExit(midTurn);
		expect(createInterruptedTurnAbortMessage(midTurn.getBranch())).toMatchObject({ stopReason: "aborted" });
		expect(hasRestorableTurn(midTurn.getBranch())).toBe(true);
	});

	it("reconstructs a first user-message tail with selected model metadata", () => {
		const sm = turn(null);
		appendExit(sm);
		const { api, provider, model } = pendingAssistant;
		expect(createInterruptedTurnAbortMessage(sm.getBranch(), { api, provider, model })).toMatchObject({
			role: "assistant",
			api,
			provider,
			model,
			stopReason: "aborted",
		});
	});

	it("keeps an interrupted ask question in resumed model context without replaying completed calls", () => {
		const question = {
			html: '<form><p>Deploy now?</p><label><input type="radio" name="deploy" value="yes" checked> Yes</label></form>',
		};
		const sm = turn({
			...pendingAssistant,
			content: [
				{ type: "toolCall", id: "toolu_done", name: "read", arguments: { path: "deploy.md" } },
				{ type: "toolCall", id: "toolu_ask", name: "ask", arguments: question },
			],
		});
		sm.appendMessage(toolResult("toolu_done", "read", "Deployment instructions"));
		sm.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId: "toolu_ask",
			toolName: "ask",
			startedAt: "2026-09-30T00:00:00.000Z",
		});
		appendExit(sm);

		const branch = sm.getBranch();
		const aborted = createInterruptedTurnAbortMessage(branch);
		for (const result of createInterruptedToolResults(branch)) sm.appendMessage(result);
		sm.appendMessage(aborted!);
		const context = sm.buildSessionContext().messages;
		expect(context).toContainEqual(
			expect.objectContaining({
				role: "assistant",
				content: expect.arrayContaining([
					expect.objectContaining({ type: "toolCall", id: "toolu_ask", arguments: question }),
				]),
			}),
		);
		expect(context.filter(message => message.role === "toolResult" && message.toolCallId === "toolu_ask")).toEqual([
			expect.objectContaining({
				isError: true,
				content: [expect.objectContaining({ text: expect.stringContaining("outcome is unknown") })],
			}),
		]);
		expect(
			context.filter(message => message.role === "toolResult" && message.toolCallId === "toolu_done"),
		).toHaveLength(1);
		expect(createInterruptedTurnAbortMessage(sm.getBranch())).toBeUndefined();
	});

	it("does not reconstruct clean, completed, superseded, already-closed, or malformed exits", () => {
		const normalExit = turn();
		appendExit(normalExit, "normal", { reason: "dispose" });

		const malformedPending = turn();
		appendExit(malformedPending, "normal", { pendingToolCalls: "not an array" });

		const completedTurn = turn({
			...pendingAssistant,
			content: [{ type: "text", text: "done" }],
			stopReason: "stop",
		});
		appendExit(completedTurn);

		const closedBySyntheticResults = turn({ ...pendingAssistant, stopReason: "error" });
		closedBySyntheticResults.appendMessage(
			toolResult("toolu_repro", "bash", "Tool execution stopped after model failure.", true),
		);
		appendExit(closedBySyntheticResults);

		const supersededExit = turn();
		appendExit(supersededExit);
		supersededExit.appendMessage({ role: "user", content: "new turn", timestamp: Date.now() });

		for (const sm of [normalExit, malformedPending, completedTurn, closedBySyntheticResults, supersededExit]) {
			expect(createInterruptedTurnAbortMessage(sm.getBranch())).toBeUndefined();
		}
	});
});

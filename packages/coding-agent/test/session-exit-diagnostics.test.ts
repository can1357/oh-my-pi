import { afterEach, describe, expect, it, vi } from "bun:test";
import { IsolatedDaemon, waitFor } from "./fixtures/daemon-harness";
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
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { closeDaemonClient, daemonClient } from "../src/daemon/client";
import { localLeaseBinding } from "../src/session/lease-client";
import { SESSION_LEASES_KIND } from "../src/session/move-control";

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

	async function persistedReaderSession() {
		const { dir, modelRegistry } = await setup("pi-reader-session-exit-");
		const creator = SessionManager.create(dir.path(), dir.path());
		try {
			creator.appendMessage({ role: "user", content: "inspect the file", timestamp: Date.now() });
			creator.appendMessage({ ...pendingAssistant, content: [{ type: "text", text: "done" }], stopReason: "stop" });
			await creator.flush();
		} finally {
			await creator.close();
		}
		const file = creator.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		return { dir, modelRegistry, file, id: creator.getSessionId() };
	}

	it("reserves a free session against peer claims until the reader writes its exit marker in place", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const { dir, modelRegistry, file } = await persistedReaderSession();
		const peer = await daemonClient();
		const storage = new FileSessionStorage();
		const reader = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		try {
			createSession(reader, modelRegistry);
			const id = reader.getSessionId();
			const profile = getSessionsDir();
			const lease = { profile, key: `session:${id}` };
			expect(await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [id] })).toEqual([false]);
			expect(reader.isOwnedElsewhere()).toBe(false);
			const granted = await peer.call<boolean>(SESSION_LEASES_KIND, "claim", lease);
			if (granted) await peer.call(SESSION_LEASES_KIND, "release", lease);
			expect(granted).toBe(false);
		} finally {
			if (session) await session.dispose();
			else await reader.close();
			session = undefined;
		}

		expect(reader.getSessionFile()).toBe(file);
		expect(storage.listFilesSync(dir.path(), "*.jsonl")).toEqual([file]);
		expect(await readPersistedExit(reader, dir)).toMatchObject({ reason: "dispose" });
	}, 30_000);

	function checkOwnershipWithStalledClaim(reader: SessionManager): boolean {
		const wait = vi.spyOn(Atomics, "wait").mockReturnValueOnce("timed-out");
		try {
			const ownedElsewhere = reader.isOwnedElsewhere();
			expect(wait).toHaveBeenCalled();
			return ownedElsewhere;
		} finally {
			wait.mockRestore();
		}
	}

	it("skips the reader exit marker when its first claim times out on a peer-owned session", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const { dir, modelRegistry, file, id } = await persistedReaderSession();
		const original = fs.readFileSync(file);
		const peer = await daemonClient();
		const lease = { profile: getSessionsDir(), key: `session:${id}` };
		expect(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", lease)).toBe(true);
		try {
			const storage = new FileSessionStorage();
			const reader = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			let readerExit = false;
			let ownedElsewhere: boolean;
			try {
				reader.onEntryAppended = entry => {
					if (entry.type === "custom" && entry.customType === SESSION_EXIT_CUSTOM_TYPE) readerExit = true;
				};
				createSession(reader, modelRegistry);
				ownedElsewhere = checkOwnershipWithStalledClaim(reader);
			} finally {
				if (session) await session.dispose();
				else await reader.close();
				session = undefined;
			}
			expect(ownedElsewhere).toBe(true);
			expect(readerExit).toBe(false);
			expect(fs.readFileSync(file)).toEqual(original);
			expect(storage.listFilesSync(dir.path(), "*.jsonl")).toEqual([file]);
		} finally {
			await peer.call(SESSION_LEASES_KIND, "release", lease);
		}
	}, 30_000);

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

	it("saves the writer's exit marker in a continuation after a peer takes the session, while a reader writes none", async () => {
		await using daemon = await IsolatedDaemon.running();
		const { dir, modelRegistry } = await setup("pi-session-peer-exit-");
		const storage = new FileSessionStorage();
		const writer = SessionManager.create(dir.path(), dir.path(), storage);
		await startPendingTool(createSession(writer, modelRegistry));
		const writerSession = session!;
		await writer.flush();
		const file = writer.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		const id = writer.getSessionId();
		const original = fs.readFileSync(file, "utf8");
		const writerReasons: string[] = [];
		writer.onPersistenceNotice(notice => writerReasons.push(notice.reason));

		process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
		await closeDaemonClient();
		await waitFor(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			const binding = localLeaseBinding(getSessionsDir(), `session:${id}`);
			return binding === "offline" || binding === "lost";
		}, "writer lease disconnection");

		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		const lease = { profile: getSessionsDir(), key: `session:${id}` };
		expect(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", lease)).toBe(true);
		try {
			const reader = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			let readerExit = false;
			reader.onEntryAppended = entry => {
				if (entry.type === "custom" && entry.customType === SESSION_EXIT_CUSTOM_TYPE) readerExit = true;
			};
			createSession(reader, modelRegistry);
			expect(collectPendingToolCalls(reader.getBranch())).toMatchObject([PENDING]);
			expect(reader.isOwnedElsewhere()).toBe(true);
			await session!.dispose();
			session = undefined;
			expect(readerExit).toBe(false);
			expect(storage.listFilesSync(dir.path(), "*.jsonl")).toEqual([file]);
			expect(fs.readFileSync(file, "utf8")).toBe(original);
			await writerSession.dispose();
			const continuation = writer.getSessionFile();
			expect(continuation).not.toBe(file);
			if (!continuation) throw new Error("Expected continuation session file");
			expect(path.dirname(continuation)).toBe(path.dirname(file));
			expect(fs.readFileSync(file, "utf8")).toBe(original);
			expect(writerReasons).toEqual(["lease-lost"]);
			expect(await readPersistedExit(writer, dir)).toMatchObject({
				reason: "dispose",
				pendingToolCalls: [PENDING],
			});
		} finally {
			await peer.call(SESSION_LEASES_KIND, "release", lease);
			await writerSession.dispose();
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

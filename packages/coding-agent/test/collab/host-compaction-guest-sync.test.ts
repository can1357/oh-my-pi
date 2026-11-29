/**
 * Contract: after the host compacts, a joined guest's replicated model context
 * must collapse behind the compaction summary exactly as the host's does —
 * appending the compaction entry alone leaves the guest holding the stale
 * pre-compaction transcript (issue #9781).
 *
 * A real host `SessionManager` broadcasts live entries through `CollabHost`; a
 * real guest `CollabGuestLink` (backed by a real `AgentSession`) applies them.
 * The in-memory relay (see ./helpers/in-memory-relay) runs the real socket,
 * host, and guest unchanged, so the full welcome → snapshot → live-entry path
 * is exercised.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as os from "node:os";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { refreshDirsFromEnv, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

/** Minimal host `InteractiveModeContext`: only the members `CollabHost` reads. */
function makeHostContext(manager: SessionManager): InteractiveModeContext {
	return {
		settings: Settings.isolated(),
		sessionManager: manager,
		session: {
			isStreaming: false,
			isAborting: false,
			queuedMessageCount: 0,
			sessionName: "host session",
			model: undefined,
			thinkingLevel: undefined,
			subscribe: () => () => {},
			emitNotice: () => {},
			promptCustomMessage: () => Promise.resolve(),
			abort: () => Promise.resolve(),
		},
		eventBus: undefined,
		statusLine: {
			setCollabStatus: () => {},
			facts: () => ({ context: { tokens: 0, window: 0, percent: null } }),
		},
		showStatus: () => {},
		collabHost: undefined,
	} as unknown as InteractiveModeContext;
}

interface GuestHarness {
	guest: CollabGuestLink;
	session: AgentSession;
	dispose: () => Promise<void>;
}

/**
 * Real guest: a live `AgentSession` + `SessionManager` behind a `CollabGuestLink`.
 * Every UI touchpoint the join/finalize/apply path calls is a no-op double; the
 * session and manager are real so `session.messages` reflects the replicated
 * (and rebuilt-on-compaction) model context.
 */
function makeGuestHarness(model: Model, modelRegistry: ModelRegistry): GuestHarness {
	const tempDir = TempDir.createSync("@pi-collab-guest-sync-");
	const manager = SessionManager.create(tempDir.path(), tempDir.path());
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
	});
	const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry });

	const ctx = {
		settings: Settings.isolated(),
		sessionManager: manager,
		session,
		clearTransientSessionUi: () => {},
		clearWorking: () => false,
		ensureWorkingRow: () => {},
		updatePendingMessagesDisplay: () => {},
		compactionQueuedMessages: [],
		streamingMessage: undefined,
		pendingTools: new Map(),
		statusLine: {
			setCollabStatus: () => {},
			markActivityStart: () => {},
			markActivityEnd: () => {},
			facts: () => ({ context: { tokens: 0, window: 0, percent: null } }),
			resetActiveTime: () => {},
			refresh: () => {},
		},
		chatContainer: { clear: () => {}, disposeChildren: () => {} },
		resetObserverRegistry: () => {},
		syncRunningSubagentBadge: () => {},
		setCollabGuest: (guest: InteractiveModeContext["collabGuest"]) => {
			Object.assign(ctx, { collabGuest: guest });
		},
		renderInitialMessages: () => Promise.resolve(),
		reloadTodos: () => Promise.resolve(),
		showStatus: () => {},
		showError: () => {},
		eventController: {
			dispatchSessionEvent: () => Promise.resolve(),
			takeDisplaceableComponents: () => [],
			resetTranscriptAnchors: () => {},
		},
		eventBus: undefined,
		collabGuest: undefined,
		handleResumeSession: () => Promise.resolve(),
	} as unknown as InteractiveModeContext;

	const guest = new CollabGuestLink(ctx);
	return {
		guest,
		session,
		dispose: async () => {
			await guest.leave("test cleanup").catch(() => {});
			await session.dispose().catch(() => {});
			await tempDir.remove().catch(() => {});
		},
	};
}

// Frames traverse the real CollabSocket, whose AES-GCM seal/open run on
// WebCrypto — genuine async that resolves on the event loop, not on a clock
// this test controls, so fake timers cannot drive it. Poll event-loop ticks
// until the awaited state lands, bounded by wall time rather than a tick
// count: under a loaded parallel test run 500 zero-delay yields can elapse
// before the WebCrypto work is ever scheduled.
async function settleFrames(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(1);
	}
	if (!predicate()) throw new Error("condition not met while settling collab frames");
}

// The guest writes its replica under getConfigRootDir(); redirect the config
// root to a temp HOME so the test never touches the real ~/.omp.
let homedirSpy: Mock<typeof os.homedir> | undefined;
let homeDir: TempDir | undefined;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let model: Model;

beforeAll(() => {
	homeDir = TempDir.createSync("@pi-collab-guest-home-");
	homedirSpy = spyOn(os, "homedir").mockReturnValue(homeDir.path());
	refreshDirsFromEnv();
	installInMemoryRelay();
	authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("expected bundled anthropic model");
	model = bundled;
});

/** Run every step in order, each even when one before it throws; then throw the failures together. */
async function runEach(steps: readonly (() => unknown)[]): Promise<void> {
	const failures: unknown[] = [];
	for (const step of steps) {
		try {
			await step();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length > 0) throw new AggregateError(failures, "collab test cleanup failed");
}

afterAll(async () => {
	await runEach([
		() => uninstallInMemoryRelay(),
		() => authStorage?.close(),
		() => homedirSpy?.mockRestore(),
		() => refreshDirsFromEnv(),
		// A temporary directory that fails to go stays, as each guest harness leaves its own.
		() => homeDir?.remove().catch(() => {}),
	]);
});

/** Stops a host and disposes a guest harness after each test, newest first. */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	await runEach(cleanups.splice(0).reverse());
});

describe("collab host compaction → guest sync (#9781)", () => {
	it("collapses the guest's model context behind the summary after the host compacts", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		hostManager.appendMessage(createAssistantMessage("reply"));
		const keptId = hostManager.appendMessage({ role: "user", content: "keep", timestamp: Date.now() });

		const host = new CollabHost(makeHostContext(hostManager));
		await host.start("ws://localhost:8788");
		cleanups.push(() => host.stop("test done"));

		const harness = makeGuestHarness(model, modelRegistry);
		cleanups.push(harness.dispose);

		await harness.guest.join(host.link);

		// Snapshot replicated the full pre-compaction transcript.
		await settleFrames(() => harness.session.messages.length === 3);
		expect(
			harness.session.messages.map(m => ("content" in m && typeof m.content === "string" ? m.content : m.role)),
		).toEqual(["first", "assistant", "keep"]);

		// Host compacts: everything before `keptId` collapses behind the summary.
		hostManager.appendCompaction("SUMMARY", undefined, keptId, 100);

		await settleFrames(() => harness.session.messages[0]?.role === "compactionSummary");
		const compacted = harness.session.messages;
		expect(compacted).toHaveLength(2);
		expect(compacted[0]).toMatchObject({ role: "compactionSummary", summary: "SUMMARY" });
		expect(compacted[1]).toMatchObject({ role: "user", content: "keep" });
		// The stale pre-compaction turns are gone.
		expect(compacted.some(m => "content" in m && (m.content === "first" || m.content === "reply"))).toBe(false);

		// A live message after compaction builds on the compacted base, not the
		// stale full history.
		hostManager.appendMessage({ role: "user", content: "after", timestamp: Date.now() });
		await settleFrames(() => harness.session.messages.length === 3);
		const withFollowup = harness.session.messages;
		expect(withFollowup[0]?.role).toBe("compactionSummary");
		expect(withFollowup.at(-1)).toMatchObject({ role: "user", content: "after" });
	});
});

describe("collab guest replica identity", () => {
	it("gives the replica its own session id, kept across a resync, so a guest never contends for the host's lease", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		hostManager.appendMessage(createAssistantMessage("reply"));
		const keptId = hostManager.appendMessage({ role: "user", content: "keep", timestamp: Date.now() });
		const host = new CollabHost(makeHostContext(hostManager));
		await host.start("ws://localhost:8788");
		cleanups.push(() => host.stop("test done"));
		const harness = makeGuestHarness(model, modelRegistry);
		cleanups.push(harness.dispose);

		await harness.guest.join(host.link);
		await settleFrames(() => harness.session.messages.length === 3);

		// The lease is keyed by session id: sharing the host's id would make a
		// guest on the host's machine displace the host (or be displaced).
		const replica = harness.session.sessionManager;
		const replicaId = replica.getSessionId();
		expect(replicaId).not.toBe(hostManager.getSessionId());
		expect(replica.getHeader()?.parentSession).toBe(hostManager.getSessionId());
		// `omp gc` probes this lease: an idle joined guest's replica is live.
		const leaseFree = () => {
			const probe = tryAcquireSessionLease(replicaId);
			probe?.release();
			return probe !== null;
		};
		expect(leaseFree()).toBe(false);

		// A host compaction resyncs the replica. A new id there would hand the
		// lease off and leave the replica briefly unowned.
		hostManager.appendCompaction("SUMMARY", undefined, keptId, 100);
		await settleFrames(() => harness.session.messages[0]?.role === "compactionSummary");
		expect(harness.session.sessionManager.getSessionId()).toBe(replicaId);
		expect(leaseFree()).toBe(false);
	});
});

/** A result of the `read` call {@link appendToolTurn} makes. */
function readResult(text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 3,
	};
}

/**
 * One tool turn as `AgentSession` writes it: the user's request, the call, the
 * `tool_execution_start` record (which the host never sends), the result, the
 * reply. Returns the tool result's id.
 */
function appendToolTurn(manager: SessionManager): string {
	manager.appendMessage({ role: "user", content: "read a.txt", timestamp: 1 });
	const call: AssistantMessage = {
		...createAssistantMessage(""),
		content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.txt" } }],
		stopReason: "toolUse",
	};
	manager.appendMessage(call);
	manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
		toolCallId: "call-1",
		toolName: "read",
		startedAt: new Date(0).toISOString(),
	});
	const toolId = manager.appendMessage(readResult("heavy tool output"));
	manager.appendMessage(createAssistantMessage("done"));
	return toolId;
}

/** What a model context holds of each message: its role and its content. */
const contextView = (messages: readonly AgentMessage[]) =>
	messages.map(message => ({ role: message.role, ...("content" in message && { content: message.content }) }));

/** Wait for the guest to hold `lastId`, then check its model context is the host's. */
async function expectHostContext(harness: GuestHarness, hostManager: SessionManager, lastId: string): Promise<void> {
	await settleFrames(() => harness.session.sessionManager.getEntry(lastId) !== undefined);
	const hostContext = contextView(hostManager.buildSessionContext().messages);
	expect(hostContext.map(message => message.role)).toEqual([
		"user",
		"user",
		"assistant",
		"toolResult",
		"assistant",
		"user",
	]);
	expect(contextView(harness.session.messages)).toEqual(hostContext);
	expect(contextView(harness.session.buildDisplaySessionContext().messages)).toEqual(hostContext);
}

describe("collab host → guest: entries linked past entries guests never receive", () => {
	// The guest's replica session is built by walking its parent links: a link
	// to an entry the replica lacks would end the walk there and drop the
	// history above it.
	it("keeps the whole context of a tool turn the host appends live", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const host = new CollabHost(makeHostContext(hostManager));
		cleanups.push(() => host.stop("test done"));
		await host.start("ws://localhost:8788");
		const harness = makeGuestHarness(model, modelRegistry);
		cleanups.push(harness.dispose);
		await harness.guest.join(host.link);
		await settleFrames(() => harness.session.messages.length === 1);

		appendToolTurn(hostManager);
		const lastId = hostManager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		await expectHostContext(harness, hostManager, lastId);
	});

	// The welcome snapshot holds the entries the host sends, each with the parent
	// its session gives it: the replica the guest resumes walks the same links.
	it("gives a joining guest the whole context of a session whose tool result's parent the host never sends", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		appendToolTurn(hostManager);
		const lastId = hostManager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		const host = new CollabHost(makeHostContext(hostManager));
		cleanups.push(() => host.stop("test done"));
		await host.start("ws://localhost:8788");
		const harness = makeGuestHarness(model, modelRegistry);
		cleanups.push(harness.dispose);
		await harness.guest.join(host.link);
		await expectHostContext(harness, hostManager, lastId);
	});

	// A compaction makes the guest build its model context again by walking
	// the replica's parent links back to the first kept entry.
	it("keeps the kept tool turn in the guest's context when the host compacts after it", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const host = new CollabHost(makeHostContext(hostManager));
		cleanups.push(() => host.stop("test done"));
		await host.start("ws://localhost:8788");
		const harness = makeGuestHarness(model, modelRegistry);
		cleanups.push(harness.dispose);
		await harness.guest.join(host.link);
		await settleFrames(() => harness.session.messages.length === 1);

		const keptId = hostManager.appendMessage({ role: "user", content: "keep", timestamp: 1 });
		appendToolTurn(hostManager);
		hostManager.appendCompaction("SUMMARY", undefined, keptId, 100);
		const lastId = hostManager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		await settleFrames(() => harness.session.sessionManager.getEntry(lastId) !== undefined);

		const hostContext = contextView(hostManager.buildSessionContext().messages);
		expect(hostContext.map(message => message.role)).toEqual([
			"compactionSummary",
			"user",
			"user",
			"assistant",
			"toolResult",
			"assistant",
			"user",
		]);
		expect(contextView(harness.session.messages)).toEqual(hostContext);
	});

	// A `/tree` move appends on another branch: answering an `ask` again puts a
	// second result under the call's `tool_execution_start` record and resumes
	// from it. The guest gets the host's branch, with one result for the call.
	it("gives a joining guest the host's branch after a tree move answers a tool call again", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const toolStartId = hostManager.getEntry(appendToolTurn(hostManager))?.parentId;
		if (!toolStartId) throw new Error("Expected the tool result's parent");
		const answerId = hostManager.appendMessageToBranch(readResult("answered again"), toolStartId, {
			preserveActiveLeaf: false,
		});
		hostManager.branch(answerId);
		const lastId = hostManager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		const host = new CollabHost(makeHostContext(hostManager));
		cleanups.push(() => host.stop("test done"));
		await host.start("ws://localhost:8788");
		const harness = makeGuestHarness(model, modelRegistry);
		cleanups.push(harness.dispose);
		await harness.guest.join(host.link);
		await settleFrames(() => harness.session.sessionManager.getEntry(lastId) !== undefined);

		const hostContext = contextView(hostManager.buildSessionContext().messages);
		expect(hostContext.map(message => message.role)).toEqual(["user", "user", "assistant", "toolResult", "user"]);
		expect(contextView(harness.session.messages)).toEqual(hostContext);
	});

	// `/clear` writes a boundary guests never receive, and the host's context
	// starts after it: a joining guest's starts there too, without the
	// conversation the host cleared.
	it("gives a joining guest only the conversation after the host's /clear", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "before clear", timestamp: 0 });
		hostManager.appendMessage(createAssistantMessage("old reply"));
		hostManager.appendResetBoundary();
		const lastId = hostManager.appendMessage({ role: "user", content: "after clear", timestamp: 1 });
		const host = new CollabHost(makeHostContext(hostManager));
		cleanups.push(() => host.stop("test done"));
		await host.start("ws://localhost:8788");
		const harness = makeGuestHarness(model, modelRegistry);
		cleanups.push(harness.dispose);
		await harness.guest.join(host.link);
		await settleFrames(() => harness.session.sessionManager.getEntry(lastId) !== undefined);

		const hostContext = contextView(hostManager.buildSessionContext().messages);
		expect(hostContext).toEqual([{ role: "user", content: "after clear" }]);
		expect(contextView(harness.session.messages)).toEqual(hostContext);
	});

	// A corrupt file can hold a parent cycle, at which every walk of the host's
	// stops. The case sets no timeout of its own: a walk that loops runs
	// synchronously, so no timer can end it; the runner's process timeout does.
	it("gives a joining guest the message under a parent cycle of entries guests never receive", async () => {
		const hostManager = SessionManager.inMemory();
		const timestamp = new Date(0).toISOString();
		hostManager.ingestReplicatedEntry({ type: "custom", customType: "corrupt", id: "c1", parentId: "c2", timestamp });
		hostManager.ingestReplicatedEntry({ type: "custom", customType: "corrupt", id: "c2", parentId: "c1", timestamp });
		hostManager.ingestReplicatedEntry({
			type: "message",
			id: "m1",
			parentId: "c1",
			timestamp,
			message: { role: "user", content: "under the cycle", timestamp: 0 },
		});
		const host = new CollabHost(makeHostContext(hostManager));
		cleanups.push(() => host.stop("test done"));
		await host.start("ws://localhost:8788");
		const harness = makeGuestHarness(model, modelRegistry);
		cleanups.push(harness.dispose);
		await harness.guest.join(host.link);
		await settleFrames(() => harness.session.sessionManager.getEntry("m1") !== undefined);

		expect(contextView(harness.session.messages)).toEqual([{ role: "user", content: "under the cycle" }]);
	});
});

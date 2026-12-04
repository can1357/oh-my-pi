/**
 * `branch()`, `branchFromBtw()`, and entry `fork(entryId)` replace the session's transcript. They commit at their
 * last idle check (before the flushes for `/btw`) and the commit ends when the agent holds the new messages (or
 * right before `session_branch` handlers under `skipConversationRestore`). In that window, no new run on the
 * four fenced paths (`prompt()`, `promptCustomMessage()`, compaction auto-continue, hidden next-turn drain)
 * may claim the Agent.
 *
 * Work bound to the transcript being replaced (submitted or scheduled before the branch moves the generation) is
 * dropped through its existing report; work submitted after the move waits for the window to end and runs on the
 * new transcript. Outside the window each transcript is current as on upstream main.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { heapStats } from "bun:jsc";
import {
	Agent,
	AgentBusyError,
	type AgentMessage,
	type AgentPromptOptions,
	type AgentTool,
} from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, ImageContent } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import * as memoryResolve from "@oh-my-pi/pi-coding-agent/memory-backend/resolve";
import * as planHandoff from "@oh-my-pi/pi-coding-agent/plan-mode/plan-handoff";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { computeNonMessageTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import {
	convertToLlm,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { messageTexts, stubTool, toolCallResponse, writeLocalUrl } from "./helpers/agent-session-8";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import {
	createExtensionSession,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	holdApiKey,
	sonnet,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";
import { createPrefixBindingModel } from "./helpers/Ucodingagen19";
import { assistantMsg } from "./utilities";

const LATE = "Typed while the branch replaces the transcript";
const HOOK_TEXT = "Sent by a hook of the branch";
const DEFERRED = "Deferred while the branch replaces the transcript";
const SUMMARY = "Summary of the transcript the branch replaces";
const QUEUED = "Queued while the branch replaces the transcript";
const AFTER = "Typed after the branch returned";
const CUSTOM = "Direct custom prompt waiting at the branch";
const FROM_REBUILD = "Sent from the system-prompt rebuild";
const EDGE_WAITERS = ["plain prompt", "custom prompt", "hidden turn", "queue-only steer"] as const;
type EdgeWaiter = (typeof EDGE_WAITERS)[number];

/** A 1x1 PNG so a prompt carrying an image has real image data to normalize. */
const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

type Transition = "branch" | "branchFromBtw";

/**
 * How long a row keeps its window open after sending the work it watches. With no fix, each fenced path claims
 * the Agent well inside this span and ends the watch immediately at that claim.
 */
const WINDOW_WATCH_MS = 750;

/** Bound for every wait on a signal the session must produce; reaching it fails the row instead of hanging. */
const WINDOW_BOUND_MS = 10_000;

/** Settle `promise` to its rejection reason, or undefined. */
const rejection = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(error: unknown) => error,
	);

/** Waits for a signal the session must produce under a deadline so a stuck path fails with context. */
async function reached(signal: Promise<unknown>, what: string, timeoutMs = WINDOW_BOUND_MS): Promise<void> {
	await withTimeout(signal, timeoutMs, `Timed out waiting for ${what}`);
}

/** A hold that keeps a branch inside its commit window until the row lets it go on. */
interface CommitWindow {
	/** Resolves once the branch has reached the hold, so the window is open. */
	readonly reached: Promise<void>;
	/** True from the hold until the agent holds the new messages (or `close()` is called on an early exit). */
	isOpen: () => boolean;
	/** True once `replaceMessagesFromSessionContext` ran for the held branch. */
	wasInstalled: () => boolean;
	/** Let the branch go on; the window itself ends at the install, not here. */
	release: () => void;
	/** Explicitly marks the window closed on paths that exit without calling `replaceMessagesFromSessionContext`. */
	close: () => void;
}

/** Every hold a row installed, released by the shared `afterEach` so a failed row leaves no branch waiting. */
const holds: Array<() => void> = [];

/** Whether each hold of this row keeps its window open; read by the claim and request records. */
const openWindows: Array<() => boolean> = [];
const finishWindowsAtInstall: Array<() => void> = [];

/** Successful claims, including those made outside the window. */
const claims: string[] = [];

/** Every claim of an Agent that actually took the Agent while a commit window was open. */
const claimsInWindow: string[] = [];

/** True while any hold of this row keeps a commit window open. */
function windowOpen(): boolean {
	return openWindows.some(open => open());
}

/** Taken before any spy replaces them so multiple holds in one row still call the real code. */
const realDrain = SessionAdvisors.prototype.drainAndDetachRecorders;
const realMemoryReset = SessionMemory.prototype.resetContextForNewTranscript;
const realInstall = AgentSession.prototype.replaceMessagesFromSessionContext;
const realSecretsLoad = SessionSecrets.prototype.load;

/** `Agent.prompt`'s implementation signature; it accepts the arguments of every overload. */
type AgentPromptSignature = (
	this: Agent,
	input: string | AgentMessage | AgentMessage[],
	imagesOrOptions?: ImageContent[] | AgentPromptOptions,
	options?: AgentPromptOptions,
) => Promise<void>;

interface WindowGate {
	readonly reached: Promise<void>;
	readonly released: Promise<void>;
	enter: () => void;
	release: () => void;
	close: () => void;
	isOpen: () => boolean;
	wasInstalled: () => boolean;
}

/** The gate and open-state tracker shared by every commit-window hold. */
function windowGate(afterInstall?: () => void): WindowGate {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let open = false;
	let releasedFlag = false;
	let installed = false;
	const release = (): void => {
		releasedFlag = true;
		released.resolve();
	};
	holds.push(release);
	openWindows.push(() => open);
	finishWindowsAtInstall.push(() => {
		// A nested transition can install while the branch this gate belongs to is still held.
		if (open && releasedFlag) {
			installed = true;
			open = false;
			afterInstall?.();
		}
	});
	return {
		reached: reached.promise,
		released: released.promise,
		enter: () => {
			open = true;
			reached.resolve();
		},
		release,
		close: () => {
			open = false;
		},
		isOpen: () => open,
		wasInstalled: () => installed,
	};
}

/**
 * Holds the branch in its advisor recorder drain (after the commit point and before the prompt generation moves),
 * then calls the real drain.
 */
function holdDrainWindow(options?: { whileHeld?: () => Promise<void>; stopAfterDrain: Error }): CommitWindow {
	const gate = windowGate();
	vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async function (
		this: SessionAdvisors,
	) {
		gate.enter();
		if (options?.whileHeld) await options.whileHeld();
		await gate.released;
		await realDrain.call(this);
		if (options) {
			gate.close();
			throw options.stopAfterDrain;
		}
	});
	return {
		reached: gate.reached,
		isOpen: gate.isOpen,
		wasInstalled: gate.wasInstalled,
		release: gate.release,
		close: gate.close,
	};
}

/** Runs a requested transition inside the held branch's transition scope, not behind it in the queue. */
function holdDrainForNestedTransition() {
	const requested = Promise.withResolvers<(() => Promise<unknown>) | undefined>();
	const result = Promise.withResolvers<unknown>();
	const stopped = new Error("Stop the outer branch after the nested transition");
	holds.push(() => requested.resolve(undefined));
	const window = holdDrainWindow({
		whileHeld: async () => {
			const start = await requested.promise;
			if (start) result.resolve(start().catch((error: unknown) => error));
		},
		stopAfterDrain: stopped,
	});
	return {
		window,
		stopped,
		run: (start: () => Promise<unknown>) => {
			requested.resolve(start);
			return result.promise;
		},
	};
}

/** Holds `/btw` in its session flush, after its last idle check, then calls the real flush. */
function holdBtwFlush(manager: SessionManager): CommitWindow {
	const gate = windowGate();
	const flush = manager.flush.bind(manager);
	vi.spyOn(manager, "flush").mockImplementationOnce(async () => {
		gate.enter();
		await gate.released;
		await flush();
	});
	return gate;
}

/** Holds the recorder drain of a `/btw` branch that will refuse at its next leaf check. */
function holdLeafRefusalWindow(): CommitWindow {
	const gate = windowGate();
	vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async function (
		this: SessionAdvisors,
	) {
		gate.enter();
		await gate.released;
		await realDrain.call(this);
		gate.close();
	});
	return gate;
}

/** Holds the first-entry branch after its manager switched files, but before the call returns to the branch. */
function holdFirstEntryMove(manager: SessionManager) {
	const moved = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	holds.push(resume.resolve);
	const newSession = manager.newSession.bind(manager);
	vi.spyOn(manager, "newSession").mockImplementationOnce(async options => {
		const file = await newSession(options);
		moved.resolve();
		await resume.promise;
		return file;
	});
	return { reached: moved.promise, release: resume.resolve };
}

/** Stops the first-entry branch after the generation bump, before its manager can swap session IDs. */
function holdBeforeFirstEntryMove(manager: SessionManager) {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	holds.push(resume.resolve);
	const newSession = manager.newSession.bind(manager);
	vi.spyOn(manager, "newSession").mockImplementationOnce(async options => {
		entered.resolve();
		await resume.promise;
		return newSession(options);
	});
	return { reached: entered.promise, release: resume.resolve };
}

/** Lets the real loader finish, holding only the first submission's return from admission. */
function holdOneDeferredAdmission(session: AgentSession) {
	const loaded = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	holds.push(resume.resolve);
	session.setDeferredExtensionLoader(async () => {});
	const load = session.loadDeferredExtensions.bind(session);
	vi.spyOn(session, "loadDeferredExtensions").mockImplementationOnce(async () => {
		await load();
		loaded.resolve();
		await resume.promise;
	});
	return { reached: loaded.promise, release: resume.resolve };
}

/** Holds a branch in its secret reload, after its manager switched files and before the branch records the switch. */
function holdSecretReload() {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	holds.push(resume.resolve);
	vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (
		this: SessionSecrets,
		...args: Parameters<SessionSecrets["load"]>
	) {
		entered.resolve();
		await resume.promise;
		return realSecretsLoad.apply(this, args);
	});
	return { reached: entered.promise, release: resume.resolve };
}

/**
 * Holds the branch between its move of the prompt generation and the install of the new messages (in the memory
 * reset that runs after the new session file is created), then calls the real reset.
 */
function holdAfterMove(afterInstall?: () => void): CommitWindow {
	const gate = windowGate(afterInstall);
	vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async function (
		this: SessionMemory,
	) {
		gate.enter();
		await gate.released;
		return realMemoryReset.call(this);
	});
	return {
		reached: gate.reached,
		isOpen: gate.isOpen,
		wasInstalled: gate.wasInstalled,
		release: gate.release,
		close: gate.close,
	};
}

/** A window that is never open, for rows that observe behavior outside a commit window. */
const noWindow: CommitWindow = {
	reached: Promise.resolve(),
	isOpen: () => false,
	wasInstalled: () => false,
	release: () => {},
	close: () => {},
};

/** One model request, with the state of the commit window when it started. */
interface WindowRequest {
	texts: string[];
	inWindow: boolean;
	systemPrompt: string[];
}

/** A model that records every request with the state of the commit window at the moment of the call. */
interface RecordingModel {
	readonly requests: WindowRequest[];
	inWindow: () => WindowRequest[];
	readonly firstInWindow: Promise<WindowRequest>;
	readonly first: Promise<WindowRequest>;
	texts: () => string[][];
	answer: (context: Context) => MockResponse;
	readonly options: Pick<TestSessionOptions, "mock">;
}

/** Builds {@link RecordingModel}; each answer is taken from `replies` in order, the last one repeating. */
function recordingModel(window: CommitWindow, replies: readonly string[] = ["Late done"]): RecordingModel {
	const requests: WindowRequest[] = [];
	const first = Promise.withResolvers<WindowRequest>();
	const firstInWindow = Promise.withResolvers<WindowRequest>();
	const answer = (context: Context): MockResponse => {
		const request = {
			texts: messageTexts(context.messages),
			inWindow: window.isOpen(),
			systemPrompt: [...(context.systemPrompt ?? [])],
		};
		requests.push(request);
		first.resolve(request);
		if (request.inWindow) firstInWindow.resolve(request);
		return { content: [replies[requests.length - 1] ?? replies.at(-1) ?? "Late done"] };
	};
	return {
		requests,
		inWindow: () => requests.filter(request => request.inWindow),
		first: first.promise,
		firstInWindow: firstInWindow.promise,
		texts: () => requests.map(request => request.texts),
		answer,
		options: { mock: { handler: answer } },
	};
}

/** Keeps the window open while watched work has a chance to claim the Agent; ends immediately on a window request. */
async function watchWindow(model: RecordingModel): Promise<void> {
	await Promise.race([model.firstInWindow, Bun.sleep(WINDOW_WATCH_MS)]);
}

/** Checks inside the window that no new run claimed the Agent or reached the model. */
function expectNoRunInWindow(session: AgentSession, model: RecordingModel): void {
	expect(claimsInWindow).toEqual([]);
	expect(model.inWindow()).toEqual([]);
	expect(session.agent.state.isStreaming).toBe(false);
}

/** Re-checks the claim and request records after the branch has settled. */
function expectNoClaimsInWindow(model: RecordingModel): void {
	expect(claimsInWindow).toEqual([]);
	expect(model.inWindow()).toEqual([]);
}

/** A session file on disk holding the user requests "Retained" then "Abandoned". */
async function seededSessionFile(): Promise<{ manager: SessionManager; retained: string; abandoned: string }> {
	const manager = SessionManager.create(harnessDir().path(), harnessDir().path());
	const retained = manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
	const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
	await reached(manager.ensureOnDisk(), "the seeded session file to reach disk");
	return { manager, retained, abandoned };
}

/** Starts `branch` (keeping history before "Abandoned") or `branchFromBtw` (promoting a side Q&A onto it). */
function startTransition(transition: Transition, session: AgentSession, abandoned: string): Promise<unknown> {
	return transition === "branch"
		? session.branch(abandoned)
		: session.branchFromBtw(
				"Side question",
				assistantMsg("Side answer"),
				abandoned,
				session.sessionManager.getSessionId(),
			);
}

/** The transcript each transition leaves behind, with `sent` appended. */
function newTranscript(transition: Transition, ...sent: string[]): string[] {
	return transition === "branch"
		? ["Retained", ...sent]
		: ["Retained", "Abandoned", "Side question", "Side answer", ...sent];
}

/** The text of each answer the agent holds. */
function answerTexts(session: AgentSession): string[] {
	return messageTexts(session.messages.filter((message): message is AssistantMessage => message.role === "assistant"));
}

/** The text of the session file at `file`. */
async function sessionFileText(file: string | undefined): Promise<string> {
	if (!file) throw new Error("Expected a persisted session file");
	return await Bun.file(file).text();
}

/** The text of every session file the harness holds. */
async function sessionFilesText(): Promise<string> {
	const texts: string[] = [];
	for await (const file of new Bun.Glob("*.jsonl").scan({ cwd: harnessDir().path(), absolute: true })) {
		texts.push(await Bun.file(file).text());
	}
	return texts.join("\n");
}

/** A session file on disk for a switch to land on. */
async function targetSessionFile(): Promise<string> {
	const target = SessionManager.create(harnessDir().path(), harnessDir().path());
	target.appendMessage({ role: "user", content: "Target", timestamp: 3 });
	await target.ensureOnDisk();
	const file = target.getSessionFile();
	if (!file) throw new Error("Expected a target session file");
	await target.close();
	return file;
}

/** Seeds a turn on a session configured to auto-continue after a threshold compaction. */
async function autoCompactingSession(manager: SessionManager, window: CommitWindow, extension?: ExtensionFactory) {
	const model = recordingModel(window, ["First done", "Continued"]);
	const options: TestSessionOptions = {
		sessionManager: manager,
		model: { ...sonnet(), contextWindow: 200_000, maxTokens: 64_000 },
		settings: {
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.autoContinue": true,
			"compaction.methodOrder": ["soft"],
			"todo.enabled": false,
			"todo.reminders": false,
		},
		agent: { convertToLlm },
		...model.options,
	};
	const { session, modelRegistry } = extension
		? await createExtensionSession(extension, options)
		: createTestSession(options);
	await reached(session.prompt("First turn"), "the first turn to finish before compaction");
	await reached(session.waitForIdle(), "the first turn's writes to settle");
	session.setGoalModeState({
		enabled: true,
		mode: "active",
		goal: {
			id: "branch-window-auto-continue",
			objective: "finish the work",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		},
	});
	return { session, model, modelRegistry };
}

/** Runs the real threshold compaction and holds its summary result while the caller positions the branch. */
async function holdAutoCompaction(session: AgentSession) {
	const compacted = Promise.withResolvers<boolean>();
	session.subscribe(event => {
		if (event.type === "auto_compaction_end") compacted.resolve(event.aborted);
	});
	const summarizing = Promise.withResolvers<void>();
	const summarized = Promise.withResolvers<void>();
	holds.push(summarized.resolve);
	vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
		summarizing.resolve();
		await summarized.promise;
		return {
			summary: SUMMARY,
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		};
	});
	const highUsage = {
		...createAssistantMessage("Done."),
		usage: { ...createAssistantMessage("").usage, input: 190_000, output: 1_000, totalTokens: 191_000 },
	};
	session.agent.emitExternalEvent({ type: "message_end", message: highUsage });
	session.agent.emitExternalEvent({ type: "agent_end", messages: [highUsage] });
	await reached(summarizing.promise, "auto-compaction to reach its summary call");
	return { finishSummary: summarized.resolve, compacted: compacted.promise };
}

async function summarizingSession(manager: SessionManager, window: CommitWindow) {
	const fixture = await autoCompactingSession(manager, window);
	const summary = await holdAutoCompaction(fixture.session);
	return { ...fixture, ...summary };
}

function holdCancellingBranchHook() {
	const entered = Promise.withResolvers<void>();
	const leave = Promise.withResolvers<void>();
	holds.push(leave.resolve);
	const extension: ExtensionFactory = api =>
		api.on("session_before_branch", async () => {
			entered.resolve();
			await leave.promise;
			return { cancel: true };
		});
	return { reached: entered.promise, release: leave.resolve, extension };
}

/** Queues a hidden next-turn message whose post-prompt task starts a turn through `#promptWithMessage`. */
function queueDeferredProbe(session: AgentSession, content = DEFERRED): void {
	session.queueDeferredMessage({
		role: "custom",
		customType: "deferred-probe",
		content,
		display: false,
		timestamp: Date.now(),
	});
}

/** Observes the next turn's API-key lookup without stopping or changing it. */
function nextKeyLookup(modelRegistry: ModelRegistry): Promise<void> {
	const lookingUp = Promise.withResolvers<void>();
	const getKey = modelRegistry.getApiKey.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce((...args) => {
		lookingUp.resolve();
		return getKey(...args);
	});
	return lookingUp.promise;
}

/** Holds just one setup key lookup so a different turn can keep preparing. */
function holdNextKeyLookup(modelRegistry: ModelRegistry) {
	const lookup = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	holds.push(gate.resolve);
	const getKey = modelRegistry.getApiKey.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async (...args) => {
		lookup.resolve();
		await reached(gate.promise, "the held key lookup to be released");
		return getKey(...args);
	});
	return { reached: lookup.promise, release: gate.resolve };
}

/** Holds a hidden drain's key lookup after the drain takes its batch, then lets setup fail. */
function holdMissingKey(modelRegistry: ModelRegistry) {
	const lookup = Promise.withResolvers<void>();
	const missing = Promise.withResolvers<void>();
	holds.push(missing.resolve);
	vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
		lookup.resolve();
		await missing.promise;
		return undefined;
	});
	return { reached: lookup.promise, fail: missing.resolve };
}

/** Lets one missing-key failure unwind while the other drains are still held at their lookups. */
async function failKeyAndUnwind(fail: () => void, what: string): Promise<void> {
	fail();
	const nextTask = Promise.withResolvers<void>();
	setImmediate(nextTask.resolve);
	await reached(nextTask.promise, what);
}

/** Queues the session-owned turn first so it takes its own input before the client starts setup. */
async function parkHiddenTurn(
	session: AgentSession,
	model: RecordingModel,
	modelRegistry: ModelRegistry,
): Promise<void> {
	const lookup = nextKeyLookup(modelRegistry);
	queueDeferredProbe(session);
	await reached(lookup, "the hidden drain to reach API key setup with its own batch");
	await watchWindow(model);
	expectNoRunInWindow(session, model);
	expect(session.isStreaming).toBe(true);
}

async function parkEdgeWaiter(kind: EdgeWaiter, session: AgentSession, model: RecordingModel, registry: ModelRegistry) {
	if (kind === "hidden turn") {
		await parkHiddenTurn(session, model, registry);
		return { outcome: rejection(session.waitForIdle()), text: DEFERRED };
	}
	const onPromptDropped = vi.fn();
	if (kind === "queue-only steer") {
		const preparing = Promise.withResolvers<void>();
		const normalize = imageLoading.normalizeModelContextImages;
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce((images, options) => {
			preparing.resolve();
			return normalize(images, options);
		});
		const onPromptQueued = vi.fn();
		const outcome = session
			.promptCustomMessage(
				{
					customType: "collab-prompt",
					content: [
						{ type: "text", text: QUEUED },
						{ type: "image", data: PIXEL_PNG, mimeType: "image/png" },
					],
					display: true,
					attribution: "user",
				},
				{ queueOnly: true, streamingBehavior: "steer", onPromptDropped, onPromptQueued },
			)
			.catch((error: unknown) => error);
		await reached(preparing.promise, "the queue-only steer to prepare its image");
		await watchWindow(model);
		expect(onPromptQueued).not.toHaveBeenCalled();
		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(session.hasAdmittedSubmission).toBe(true);
		expectNoRunInWindow(session, model);
		return { outcome, text: QUEUED, onPromptDropped };
	}
	const lookup = nextKeyLookup(registry);
	const text = kind === "plain prompt" ? LATE : CUSTOM;
	const prompt =
		kind === "plain prompt"
			? session.prompt(text, { throwOnDrop: true, onPromptDropped })
			: session.promptCustomMessage(
					{ customType: "collab-prompt", content: text, display: true, attribution: "user" },
					{ onPromptDropped },
				);
	const outcome = prompt.catch((error: unknown) => error);
	await reached(lookup, `the ${kind} to reach API key setup`);
	await watchWindow(model);
	expectNoRunInWindow(session, model);
	expect(session.isStreaming).toBe(true);
	return { outcome, text, onPromptDropped };
}

function expectEdgeTurnOnOldTranscript(kind: EdgeWaiter, model: RecordingModel, text: string): void {
	expect(claims).toEqual([kind === "queue-only steer" ? "continue" : "prompt"]);
	expect(model.requests).toHaveLength(1);
	const old = ["Retained", "Abandoned"];
	if (kind === "queue-only steer") {
		expect(model.texts()[0]?.slice(0, 2)).toEqual(old);
		expect(model.texts()[0]).toEqual(expect.arrayContaining([expect.stringContaining(text)]));
	} else {
		expect(model.texts()).toEqual([[...old, expect.stringContaining(text)]]);
	}
}

/** A user message for starting a raw Agent run when exercising busy retries. */
function userAgentMessage(text: string): AgentMessage {
	return { role: "user", content: [{ type: "text", text }], attribution: "user", timestamp: Date.now() };
}

/** Holds the provider's response for a prompt and exposes the messages it received. */
function holdReply(model: RecordingModel, text: string) {
	const streaming = Promise.withResolvers<Context["messages"]>();
	const reply = Promise.withResolvers<void>();
	holds.push(reply.resolve);
	return {
		reached: streaming.promise,
		release: reply.resolve,
		mock: {
			handler: async (context: Context) => {
				const response = model.answer(context);
				if (messageTexts(context.messages).at(-1) === text) {
					streaming.resolve(context.messages);
					await reply.promise;
				}
				return response;
			},
		},
	};
}

/** Observes the last setup step, after the real claim or branch wait has started. */
function observeClaimPreparation(observe: (messages: AgentMessage[]) => void): void {
	const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
	vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
		this: TurnRecovery,
		...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
	) {
		const result = claim.apply(this, args);
		observe(args[0]);
		return result;
	});
}

/**
 * Resolves to `"parked"` once a claim starts to wait at its branch gate. The real gate still answers and waits;
 * only its `wait` is observed.
 */
function observeGateWait(): Promise<"parked"> {
	const parked = Promise.withResolvers<"parked">();
	const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
	vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
		this: TurnRecovery,
		...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
	) {
		const gate = args[2];
		if (gate) {
			args[2] = {
				check: () => gate.check(),
				wait: () => {
					const waiting = gate.wait();
					parked.resolve("parked");
					return waiting;
				},
			};
		}
		return claim.apply(this, args);
	});
	return parked.promise;
}

/**
 * Records a claim only when `Agent.prompt` or `Agent.continue` actually takes the Agent: the call turned
 * `isStreaming` from false to true, or resolved without throwing (excluding an empty `queuedOnly` no-op). Calls
 * that throw (such as `AgentBusyError`) are not claims. The call's own promise is returned and only observed on a
 * side branch, so a refusal reaches the caller in the same microtask turn as it would without the spy.
 */
function recordClaim(agent: Agent, via: string, call: () => Promise<void>, queuedOnlyEmpty = false): Promise<void> {
	const wasStreaming = agent.state.isStreaming;
	const openAtStart = windowOpen();
	const result = call();
	const tookStreaming = !wasStreaming && agent.state.isStreaming;
	let recorded = false;
	const record = (): void => {
		if (recorded) return;
		recorded = true;
		claims.push(via);
		if (openAtStart) claimsInWindow.push(via);
	};
	if (tookStreaming) record();
	void result.then(
		() => {
			if (!wasStreaming && !queuedOnlyEmpty) record();
		},
		() => {},
	);
	return result;
}

/**
 * A session whose `rebuildSystemPrompt` callback, once armed, sends one prompt of `kind` and awaits it before it
 * returns, as a callback that asks the agent something while the prompt is rebuilt would. `sent` settles to that
 * prompt's result, or to its rejection reason.
 */
function sessionPromptingFromRebuild(
	manager: SessionManager,
	model: RecordingModel,
	kind: "plain prompt" | "custom prompt",
	throwOnDrop = false,
) {
	const sent = Promise.withResolvers<unknown>();
	const onPromptDropped = vi.fn();
	let armed = false;
	const rebuildSystemPrompt = async () => {
		if (armed) {
			armed = false;
			const { session } = fixture;
			const prompt =
				kind === "plain prompt"
					? session.prompt(FROM_REBUILD, { throwOnDrop, onPromptDropped })
					: session.promptCustomMessage(
							{ customType: "collab-prompt", content: FROM_REBUILD, display: true, attribution: "user" },
							{ throwOnDrop, onPromptDropped },
						);
			sent.resolve(await prompt.catch((error: unknown) => error));
		}
		return { systemPrompt: ["Test"] };
	};
	const fixture = createTestSession({
		sessionManager: manager,
		agent: { convertToLlm },
		config: { rebuildSystemPrompt },
		...model.options,
	});
	const dropped: string[] = [];
	fixture.session.setPromptDropped(prompt => dropped.push(prompt.text));
	const arm = (): void => {
		armed = true;
	};
	/** Arms the callback as the next memory reset starts, and makes that reset rebuild the system prompt. */
	const armAtMemoryReset = (): void => {
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async function (
			this: SessionMemory,
		) {
			// A memory promotion on the transcript being replaced: the reset puts the base prompt back and rebuilds it.
			this.capturePromotionSnapshot(fixture.session.baseSystemPrompt);
			arm();
			return realMemoryReset.call(this);
		});
	};
	return { ...fixture, sent: sent.promise, onPromptDropped, dropped, arm, armAtMemoryReset };
}

beforeEach(() => {
	claims.length = 0;
	vi.spyOn(AgentSession.prototype, "replaceMessagesFromSessionContext").mockImplementation(function (
		this: AgentSession,
		messages: AgentMessage[],
	) {
		realInstall.call(this, messages);
		for (const install of finishWindowsAtInstall) install();
	});
	claimsInWindow.length = 0;
	const realPrompt = Agent.prototype.prompt as AgentPromptSignature;
	const realContinue = Agent.prototype.continue;
	const prompt: AgentPromptSignature = function (input, imagesOrOptions, options) {
		return recordClaim(this, "prompt", () => realPrompt.call(this, input, imagesOrOptions, options));
	};
	vi.spyOn(Agent.prototype, "prompt").mockImplementation(prompt);
	vi.spyOn(Agent.prototype, "continue").mockImplementation(function (
		this: Agent,
		signal?: AbortSignal,
		options?: { queuedOnly?: boolean },
	) {
		const queuedOnlyEmpty = options?.queuedOnly === true && !this.hasQueuedMessages();
		return recordClaim(this, "continue", () => realContinue.call(this, signal, options), queuedOnlyEmpty);
	});
});

afterEach(async () => {
	for (const release of holds.splice(0)) release();
	openWindows.length = 0;
	finishWindowsAtInstall.length = 0;
	vi.restoreAllMocks();
	await disposeTestSessions();
});

describe("AgentSession: the branch commit window fences the four paths", () => {
	it.each(["branch", "branchFromBtw"] as const)(
		"%s: a plain prompt sent while the branch drains its recorders claims no run and is handed back",
		async transition => {
			const { manager, abandoned } = await seededSessionFile();
			const window = holdDrainWindow();
			const model = recordingModel(window);
			const { session } = createTestSession({ sessionManager: manager, ...model.options });
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			const previousSessionFile = session.sessionFile;
			const transitioned = rejection(startTransition(transition, session, abandoned));
			await reached(window.reached, "the branch to reach its recorder drain");

			const late = rejection(session.prompt(LATE, { throwOnDrop: true }));
			await watchWindow(model);
			expectNoRunInWindow(session, model);
			expect(session.hasAdmittedSubmission).toBe(true);
			window.release();

			await reached(transitioned, "the branch to settle");
			await reached(late, "the dropped prompt to settle");
			await reached(session.waitForIdle(), "the session to go idle");

			expectNoClaimsInWindow(model);
			expect(await transitioned).toBeUndefined();
			expect(model.requests).toEqual([]);
			expect(answerTexts(session)).not.toContain("Late done");
			expect(dropped).toContain(LATE);
			expect(await late).toBeInstanceOf(PromptDroppedError);
			await manager.flush();
			expect(await sessionFileText(previousSessionFile)).not.toContain(LATE);
			expect(await sessionFileText(session.sessionFile)).not.toContain(LATE);
		},
		30_000,
	);

	it("branchFromBtw: a plain prompt sent during the session flush is handed back without a claim", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const modelWindow = holdBtwFlush(manager);
		const model = recordingModel(modelWindow);
		const { session } = createTestSession({ sessionManager: manager, ...model.options });
		const previousFile = session.sessionFile;
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const btw = rejection(startTransition("branchFromBtw", session, abandoned));
		await reached(modelWindow.reached, "/btw to flush after its last idle check");

		const late = rejection(session.prompt(LATE, { throwOnDrop: true }));
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		modelWindow.release();

		await reached(btw, "/btw to install the branch");
		await reached(late, "the prompt sent during the flush to settle");
		await reached(session.waitForIdle(), "the session to go idle");
		expectNoClaimsInWindow(model);
		expect(await btw).toBeUndefined();
		expect(await late).toBeInstanceOf(PromptDroppedError);
		expect(dropped).toEqual([LATE]);
		expect(model.requests).toEqual([]);
		await reached(manager.flush(), "the new file to flush");
		expect(await sessionFileText(previousFile)).not.toContain(LATE);
		expect(await sessionFileText(session.sessionFile)).not.toContain(LATE);
	}, 30_000);

	it.each(["branch", "branchFromBtw"] as const)(
		"%s: a plain prompt sent after the move and before the install runs on the new transcript",
		async transition => {
			const { manager, abandoned } = await seededSessionFile();
			const window = holdAfterMove();
			const model = recordingModel(window);
			const { session } = createTestSession({ sessionManager: manager, ...model.options });
			const transitioned = rejection(startTransition(transition, session, abandoned));
			await reached(window.reached, "the branch to pass its move of the prompt generation");

			const late = rejection(session.prompt(LATE));
			await watchWindow(model);
			expectNoRunInWindow(session, model);
			window.release();

			await reached(transitioned, "the branch to settle");
			await reached(late, "the prompt sent after the move to settle");
			await reached(session.waitForIdle(), "the session to go idle");

			expectNoClaimsInWindow(model);
			expect(await transitioned).toBeUndefined();
			expect(await late).toBeUndefined();
			expect(model.texts()).toEqual([newTranscript(transition, LATE)]);
			await manager.flush();
			expect(await sessionFileText(session.sessionFile)).toContain(LATE);
		},
		30_000,
	);

	it.each(["branch", "branchFromBtw"] as const)(
		"%s: a custom prompt sent while the branch drains its recorders claims no run and returns false",
		async transition => {
			const { manager, abandoned } = await seededSessionFile();
			const window = holdDrainWindow();
			const model = recordingModel(window);
			const { session } = createTestSession({ sessionManager: manager, ...model.options });
			const previousSessionFile = session.sessionFile;
			const transitioned = rejection(startTransition(transition, session, abandoned));
			await reached(window.reached, "the branch to reach its recorder drain");

			const sent = session.promptCustomMessage({
				customType: "collab-prompt",
				content: LATE,
				display: true,
				attribution: "user",
			});
			const sendError = rejection(sent);
			await watchWindow(model);
			expectNoRunInWindow(session, model);
			window.release();

			await reached(transitioned, "the branch to settle");
			await reached(sendError, "the dropped custom prompt to settle");
			await reached(session.waitForIdle(), "the session to go idle");

			expectNoClaimsInWindow(model);
			expect(await transitioned).toBeUndefined();
			expect(await sendError).toBeUndefined();
			expect(model.requests).toEqual([]);
			expect(answerTexts(session)).not.toContain("Late done");
			expect(await sent).toBe(false);
			await manager.flush();
			expect(await sessionFileText(previousSessionFile)).not.toContain("collab-prompt");
			expect(await sessionFileText(session.sessionFile)).not.toContain("collab-prompt");
		},
		30_000,
	);

	it.each(["branch", "branchFromBtw"] as const)(
		"%s: a prompt sent before the branch whose setup ends in the drain window is handed back",
		async transition => {
			const { manager, abandoned } = await seededSessionFile();
			const window = holdDrainWindow();
			const model = recordingModel(window);
			const { session, modelRegistry } = createTestSession({ sessionManager: manager, ...model.options });
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			const previousSessionFile = session.sessionFile;
			let releaseSetup: () => void;
			let late: Promise<unknown>;
			if (transition === "branch") {
				// For `branch`, hold setup at the API key from before the branch starts.
				const apiKey = holdApiKey(modelRegistry);
				late = rejection(session.prompt(LATE, { throwOnDrop: true }));
				await reached(apiKey.reached, "the prompt setup to reach its API key");
				releaseSetup = apiKey.release;
			} else {
				// For `branchFromBtw`, hold at deferred admission (before `#beginInFlight`) so `/btw`'s idle check passes.
				const loading = Promise.withResolvers<void>();
				const finishLoading = Promise.withResolvers<void>();
				session.setDeferredExtensionLoader(async () => {
					loading.resolve();
					await finishLoading.promise;
				});
				late = rejection(session.prompt(LATE, { throwOnDrop: true }));
				await reached(loading.promise, "the prompt admission to reach deferred extension loading");
				releaseSetup = finishLoading.resolve;
			}

			const transitioned = rejection(startTransition(transition, session, abandoned));
			await reached(window.reached, "the branch to reach its recorder drain");

			releaseSetup();
			await watchWindow(model);
			expectNoRunInWindow(session, model);
			window.release();

			await reached(transitioned, "the branch to settle");
			await reached(late, "the prompt to settle");
			await reached(session.waitForIdle(), "the session to go idle");

			expectNoClaimsInWindow(model);
			expect(await transitioned).toBeUndefined();
			expect(await late).toBeInstanceOf(PromptDroppedError);
			expect(model.requests).toEqual([]);
			expect(answerTexts(session)).not.toContain("Late done");
			expect(dropped).toContain(LATE);
			await manager.flush();
			expect(await sessionFileText(previousSessionFile)).not.toContain(LATE);
			expect(await sessionFileText(session.sessionFile)).not.toContain(LATE);
		},
		30_000,
	);

	it("branch: a hidden next-turn message queued in the drain window claims no run and starts no turn", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window, ["Deferred done"]);
		const { session } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			...model.options,
		});
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");

		queueDeferredProbe(session);
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(transitioned, "the branch to settle");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(model.requests).toEqual([]);
		expect(answerTexts(session)).not.toContain("Deferred done");
		expect(JSON.stringify(session.messages)).not.toContain(DEFERRED);
		await manager.flush();
		expect(await sessionFilesText()).not.toContain(DEFERRED);
	}, 30_000);

	it("branch: a compaction auto-continue that comes due in the drain window claims no run and starts no turn", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const { session, model, finishSummary, compacted } = await summarizingSession(manager, window);
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");

		finishSummary();
		await reached(compacted, "the held compaction to finish inside the window");
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(transitioned, "the branch to settle");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(model.requests).toHaveLength(1);
		expect(answerTexts(session)).not.toContain("Continued");
	}, 30_000);
});

describe("AgentSession: queueOnly custom prompts, admission, reservation, retries, and carry-over", () => {
	it("branch: a queueOnly custom prompt from before the move whose admission ends after the window returns false", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window, ["Queued done"]);
		const { session } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			...model.options,
		});
		const previousSessionFile = session.sessionFile;
		const loading = Promise.withResolvers<void>();
		const finishLoading = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(async () => {
			loading.resolve();
			await finishLoading.promise;
		});

		const sent = session.promptCustomMessage(
			{ customType: "collab-prompt", content: LATE, display: true, attribution: "user" },
			{ queueOnly: true, streamingBehavior: "steer" },
		);
		const sendError = rejection(sent);
		await reached(loading.promise, "the queueOnly prompt admission to reach deferred extension loading");

		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(transitioned, "the branch to settle");
		// Admission finishes only after the commit window has ended and the new transcript is installed.
		finishLoading.resolve();
		await reached(sendError, "the queueOnly prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(await sendError).toBeUndefined();
		expect(await sent).toBe(false);
		expect(model.requests).toEqual([]);
		expect(JSON.stringify(session.agent.peekSteeringQueue())).not.toContain(LATE);
		expect(JSON.stringify(session.messages)).not.toContain(LATE);
		await manager.flush();
		expect(await sessionFileText(previousSessionFile)).not.toContain("collab-prompt");
		expect(await sessionFileText(session.sessionFile)).not.toContain("collab-prompt");
	}, 30_000);

	it("branch: a queue-only aside held in admission keeps its normal routing after the move", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const { session } = createTestSession({ sessionManager: manager });
		const loading = Promise.withResolvers<void>();
		const loaded = Promise.withResolvers<void>();
		holds.push(loaded.resolve);
		session.setDeferredExtensionLoader(async () => {
			loading.resolve();
			await loaded.promise;
		});
		const onPromptAdmitted = vi.fn();
		const onPromptDropped = vi.fn();
		const aside = session.promptCustomMessage(
			{ customType: "aside-probe", content: LATE, display: false, attribution: "agent" },
			{ queueOnly: true, streamingBehavior: "aside", onPromptAdmitted, onPromptDropped },
		);
		const sendError = rejection(aside);
		await reached(loading.promise, "the aside to enter deferred admission");
		const branch = session.branch(abandoned);
		await reached(branch, "the branch to install");
		expect((await branch).cancelled).toBe(false);
		loaded.resolve();

		await reached(sendError, "the aside to settle after the branch");
		expect(await sendError).toBeUndefined();
		expect(await aside).toBe(true);
		expect(onPromptDropped).not.toHaveBeenCalled();
		expect(onPromptAdmitted).toHaveBeenCalledTimes(1);
		await reached(session.waitForIdle(), "the session to go idle");
	}, 30_000);

	it("branch: a queueOnly custom prompt whose image normalization crosses the move is handed back at enqueue", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window, ["Queued done"]);
		const { session } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			...model.options,
		});
		const previousSessionFile = session.sessionFile;
		const normalizing = Promise.withResolvers<void>();
		const finishNormalizing = Promise.withResolvers<void>();
		let held = false;
		const normalize = imageLoading.normalizeModelContextImages;
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (images, options) => {
			if (!held) {
				held = true;
				normalizing.resolve();
				await finishNormalizing.promise;
			}
			return normalize(images, options);
		});

		const sent = session.promptCustomMessage(
			{
				customType: "collab-prompt",
				content: [
					{ type: "text", text: LATE },
					{ type: "image", data: PIXEL_PNG, mimeType: "image/png" },
				],
				display: true,
				attribution: "user",
			},
			{ queueOnly: true, streamingBehavior: "steer" },
		);
		const sendError = rejection(sent);
		await reached(normalizing.promise, "the queueOnly prompt to reach image normalization");

		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(transitioned, "the branch to settle");
		finishNormalizing.resolve();
		await reached(sendError, "the queueOnly prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(await sendError).toBeUndefined();
		expect(await sent).toBe(false);
		expect(JSON.stringify(session.agent.peekSteeringQueue())).not.toContain(LATE);
		expect(JSON.stringify(session.agent.peekFollowUpQueue())).not.toContain(LATE);
		expect(model.requests).toEqual([]);
		expect(JSON.stringify(session.messages)).not.toContain(LATE);
		await manager.flush();
		expect(await sessionFileText(previousSessionFile)).not.toContain("collab-prompt");
		expect(await sessionFileText(session.sessionFile)).not.toContain("collab-prompt");
	}, 30_000);

	it("branch: a queueOnly custom prompt sent after the move is queued for the first run after the window", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdAfterMove();
		const model = recordingModel(window, ["Queued done"]);
		const { session } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			...model.options,
		});
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to pass its move of the prompt generation");

		const onPromptQueued = vi.fn();
		const sent = session.promptCustomMessage(
			{ customType: "collab-prompt", content: QUEUED, display: true, attribution: "user" },
			{ queueOnly: true, streamingBehavior: "steer", onPromptQueued },
		);
		const sendError = rejection(sent);
		await watchWindow(model);
		expect(onPromptQueued).not.toHaveBeenCalled();
		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(transitioned, "the branch to settle");
		await reached(sendError, "the queueOnly prompt to enqueue");
		await reached(model.first, "the queued prompt to run after the window");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(await sendError).toBeUndefined();
		expect(await sent).toBe(true);
		expect(onPromptQueued).toHaveBeenCalledTimes(1);
		expect(model.requests).toHaveLength(1);
		expect(model.texts()[0]).not.toContain("Abandoned");
		expect(model.texts()[0]?.[0]).toBe("Retained");
		expect(model.texts()[0]?.some(text => text.includes(QUEUED))).toBe(true);
		await manager.flush();
		expect(await sessionFileText(session.sessionFile)).toContain(QUEUED);
	}, 30_000);

	it("branch: a plain prompt whose admission waits on loadDeferredExtensions() across the move is dropped", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window, ["Late done"]);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, ...model.options });
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const previousSessionFile = session.sessionFile;
		const loading = Promise.withResolvers<void>();
		const finishLoading = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(async () => {
			loading.resolve();
			await finishLoading.promise;
		});

		const late = rejection(session.prompt(LATE, { throwOnDrop: true }));
		await reached(loading.promise, "the prompt admission to reach deferred extension loading");

		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(transitioned, "the branch to settle");
		finishLoading.resolve();
		await reached(late, "the prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(model.requests).toEqual([]);
		expect(answerTexts(session)).not.toContain("Late done");
		expect(dropped).toContain(LATE);
		expect(await late).toBeInstanceOf(PromptDroppedError);
		await manager.flush();
		expect(await sessionFileText(previousSessionFile)).not.toContain(LATE);
		expect(await sessionFileText(session.sessionFile)).not.toContain(LATE);
	}, 30_000);

	it.each(["branch", "branchFromBtw"] as const)(
		"%s: a steering custom prompt from before the move that leaves admission during the secret reload is not queued",
		async transition => {
			const { manager, abandoned } = await seededSessionFile();
			const liveText = "A run that streams across the branch";
			const model = recordingModel(noWindow, ["Live done"]);
			const live = holdReply(model, liveText);
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				mock: live.mock,
			});
			const previousId = manager.getSessionId();
			let running: Promise<unknown> | undefined;
			if (transition === "branch") {
				// An ordinary branch leaves a run streaming.
				running = rejection(session.prompt(liveText));
				await reached(live.reached, "the live run to reach the model before the branch");
			}
			const admission = holdOneDeferredAdmission(session);
			const onPromptDropped = vi.fn();
			const sent = session.promptCustomMessage(
				{ customType: "collab-prompt", content: CUSTOM, display: true, attribution: "user" },
				{ streamingBehavior: "steer", onPromptDropped },
			);
			const sendError = rejection(sent);
			await reached(admission.reached, "the custom prompt to wait in admission before the branch");

			const reload = holdSecretReload();
			const transitioned = rejection(startTransition(transition, session, abandoned));
			await reached(reload.reached, "the branch to reload secrets after its manager switched files");
			expect(manager.getSessionId()).not.toBe(previousId);
			if (transition === "branchFromBtw") {
				// `/btw` refuses a busy session, so no run is live when it starts. A prompt sent after the move keeps
				// the session streaming while it waits at the closed barrier.
				const lookup = nextKeyLookup(modelRegistry);
				running = rejection(session.prompt(LATE));
				await reached(lookup, "the prompt sent after the move to reach its API key setup");
			}
			expect(session.isStreaming).toBe(true);

			// Admission ends while the branch is still reloading secrets for the session it switched to.
			admission.release();
			await reached(sendError, "the custom prompt to settle during the secret reload");
			expect(JSON.stringify(session.agent.peekSteeringQueue())).not.toContain(CUSTOM);
			reload.release();
			live.release();

			await reached(transitioned, "the branch to settle");
			if (running) await reached(running, "the streaming run to settle");
			await reached(session.waitForIdle(), "the session to go idle");

			expect(await transitioned).toBeUndefined();
			expect(await sendError).toBeUndefined();
			expect(await sent).toBe(false);
			expect(onPromptDropped).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(model.texts())).not.toContain(CUSTOM);
		},
		30_000,
	);

	it.each([
		{ transition: "branch", throwOnDrop: false, outcome: "resolves false" },
		{ transition: "branchFromBtw", throwOnDrop: false, outcome: "resolves false" },
		{ transition: "branch", throwOnDrop: true, outcome: "rejects with throwOnDrop" },
		{ transition: "branchFromBtw", throwOnDrop: true, outcome: "rejects with throwOnDrop" },
	] as const)(
		"$transition: dropping a prompt during follow-up preparation $outcome",
		async ({ transition, throwOnDrop }) => {
			const { manager, abandoned } = await seededSessionFile();
			const model = recordingModel(noWindow);
			const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, ...model.options });
			const previousId = manager.getSessionId();
			const followUps = ["Finish the unsent follow-up"];
			const reported = vi.fn();
			const onPromptDropped = vi.fn();
			session.setPromptDropped(reported);

			const preparing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			holds.push(release.resolve);
			const normalize = imageLoading.normalizeModelContextImages;
			const normalization = vi
				.spyOn(imageLoading, "normalizeModelContextImages")
				.mockImplementationOnce(async (images, options) => {
					preparing.resolve();
					await reached(release.promise, "the text follow-up preparation to resume");
					return normalize(images, options);
				});

			const sent = session.prompt(LATE, { followUps, onPromptDropped, ...(throwOnDrop ? { throwOnDrop } : {}) });
			const error = rejection(sent);
			await reached(preparing.promise, "the prompt to prepare its text follow-up before dispatch");
			expect(normalization.mock.calls[0]?.[0]).toBeUndefined();
			expect(reported).not.toHaveBeenCalled();
			expect(claims).toEqual([]);

			await reached(
				startTransition(transition, session, abandoned),
				"the branch to finish replacing the transcript",
			);
			expect(manager.getSessionId()).not.toBe(previousId);
			release.resolve();
			await reached(error, "the prompt to settle after the branch");
			await reached(session.waitForIdle(), "the session to return to idle");

			expect(reported.mock.calls).toEqual([[expect.objectContaining({ text: LATE, followUps })]]);
			expect(claims).toEqual([]);
			expect(model.requests).toEqual([]);
			expect(session.getQueuedMessages().followUp).toEqual([]);
			if (throwOnDrop) {
				expect(await error).toBeInstanceOf(PromptDroppedError);
			} else {
				expect(await error).toBeUndefined();
				expect(await sent).toBe(false);
				expect(onPromptDropped).toHaveBeenCalledTimes(1);
			}
		},
		30_000,
	);

	it.each(["before", "after"] as const)(
		"branch: a second client is busy while a prompt from %s the move waits",
		async when => {
			const { manager, abandoned } = await seededSessionFile();
			const window = when === "before" ? holdDrainWindow() : holdAfterMove();
			const model = recordingModel(window);
			const prepared: string[] = [];
			const { session } = await createExtensionSession(
				api => {
					api.on("before_agent_start", event => {
						prepared.push(event.prompt);
						return { systemPrompt: [`Policy for ${event.prompt}`] };
					});
				},
				{ sessionManager: manager, ...model.options },
			);
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to hold its commit window");

			const first = rejection(session.prompt(LATE, { throwOnDrop: true }));
			await watchWindow(model);
			expectNoRunInWindow(session, model);
			expect(session.isStreaming).toBe(true);
			expect(prepared).toEqual([LATE]);
			const second = rejection(session.prompt(AFTER));
			await reached(second, "the second prompt to be refused while the first waits");
			expect(await second).toBeInstanceOf(AgentBusyError);
			expectNoRunInWindow(session, model);
			expect(prepared).toEqual([LATE]);
			window.release();

			await reached(branched, "the branch to settle");
			await reached(first, "the first prompt to settle");
			await reached(session.waitForIdle(), "the session to go idle");
			expectNoClaimsInWindow(model);
			expect(await branched).toBeUndefined();
			if (when === "before") {
				expect(await first).toBeInstanceOf(PromptDroppedError);
				expect(dropped).toEqual([LATE]);
				expect(model.requests).toEqual([]);
			} else {
				expect(await first).toBeUndefined();
				expect(dropped).toEqual([]);
				expect(model.texts()).toEqual([["Retained", LATE]]);
				expect(model.requests[0]?.systemPrompt).toEqual([`Policy for ${LATE}`]);
			}
		},
		30_000,
	);

	it("branch: a second branch whose commit barrier closed before the attempted claim lets no fenced run start", async () => {
		const { manager, retained, abandoned } = await seededSessionFile();
		const midText = "Run started after the first install";
		const raw = Promise.withResolvers<unknown>();
		const first = holdAfterMove(() => raw.resolve(rejection(session.agent.prompt(userAgentMessage(midText)))));
		const model = recordingModel({ ...first, isOpen: windowOpen });
		const live = holdReply(model, midText);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, mock: live.mock });
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const branched = rejection(session.branch(abandoned));
		await reached(first.reached, "the first branch to pass its move of the prompt generation");

		// This prompt belongs to the first branch's new transcript. It reaches its claim fence before the install.
		const late = rejection(session.prompt(LATE, { throwOnDrop: true }));
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		expect(session.isStreaming).toBe(true);

		// A real run takes the Agent at the first install. The woken prompt has to wait out that run
		// before trying its claim again, giving the next branch time to close its own barrier.
		const retrying = Promise.withResolvers<void>();
		const waitForIdle = session.agent.waitForIdle.bind(session.agent);
		const waitSpy = vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(() => {
			retrying.resolve();
			return waitForIdle();
		});
		first.release();
		await reached(branched, "the first branch to settle");
		await reached(live.reached, "the independent run to start after the first install");
		await reached(retrying.promise, "the woken prompt to reach its claim retry");
		waitSpy.mockRestore();

		const second = holdDrainWindow();
		// The prompt is already past its wait at the first barrier.
		const rebranched = rejection(session.branch(retained));
		await reached(second.reached, "the second branch to reach its recorder drain");

		live.release();
		await reached(raw.promise, "the independent run to finish in the second window");
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		second.release();

		await reached(rebranched, "the second branch to settle");
		await reached(late, "the prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await branched).toBeUndefined();
		expect(await rebranched).toBeUndefined();
		expect(await late).toBeInstanceOf(PromptDroppedError);
		expect(dropped).toContain(LATE);
		expect(model.requests).toHaveLength(1);
		expect(model.texts()[0]).toContain(midText);
	}, 30_000);

	it("branch: a barrier closing during a busy retry of the prompt claim in turn-recovery.ts lets no run through", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window, ["Live done", "Late done"]);
		const streaming = Promise.withResolvers<void>();
		const endLive = Promise.withResolvers<void>();
		let first = true;
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			mock: {
				handler: async (context: Context) => {
					const response = model.answer(context);
					if (first) {
						first = false;
						streaming.resolve();
						await endLive.promise;
					}
					return response;
				},
			},
		});
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));

		// Hold `prompt(LATE)` inside `#promptWithMessage` at its API key, past `#dispatchPrompt`'s busy checks.
		const apiKey = holdApiKey(modelRegistry);
		const late = rejection(session.prompt(LATE, { throwOnDrop: true }));
		await reached(apiKey.reached, "the prompt setup to reach its API key");

		// Start a live Agent run so `promptAgentWithIdleRetry` gets `AgentBusyError` and enters its retry wait.
		const liveRun = rejection(session.agent.prompt(userAgentMessage("Live run")));
		await reached(streaming.promise, "the live run to reach the model");
		const inRetryWait = Promise.withResolvers<void>();
		const agentWaitForIdle = session.agent.waitForIdle.bind(session.agent);
		vi.spyOn(session.agent, "waitForIdle").mockImplementation(() => {
			inRetryWait.resolve();
			return agentWaitForIdle();
		});
		apiKey.release();
		await reached(inRetryWait.promise, "promptAgentWithIdleRetry to enter its busy retry wait");

		// Close the branch commit barrier while the prompt claim is parked in its busy retry wait.
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");
		endLive.resolve();
		await reached(liveRun, "the live run to end");
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(transitioned, "the branch to settle");
		await reached(late, "the prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(await late).toBeInstanceOf(PromptDroppedError);
		expect(dropped).toContain(LATE);
		expect(model.requests).toHaveLength(1);
		expect(model.texts()[0]).toContain("Live run");
		await manager.flush();
		expect(await sessionFilesText()).not.toContain(LATE);
	}, 30_000);

	it.each([
		{ title: "branch: abort drops a prompt retrying its claim after waiting at the window", abort: true },
		{ title: "branch: waiting at the window does not spend a prompt's busy-retry limit", abort: false },
	])(
		"$title",
		async ({ abort }) => {
			const { manager, abandoned } = await seededSessionFile();
			const window = holdAfterMove();
			const model = recordingModel(window);
			const liveText = "A separate run holding the Agent";
			const live = holdReply(model, liveText);
			const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, mock: live.mock });
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			const parked = observeGateWait();
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to move without installing");

			let skippedMs = 0;
			const now = Date.now.bind(Date);
			if (!abort) vi.spyOn(Date, "now").mockImplementation(() => now() + skippedMs);
			const client = rejection(session.prompt(LATE, { throwOnDrop: true }));
			const atGate = Promise.race([parked, client]);
			await reached(atGate, "the client to park at its claim fence");
			expect(await atGate).toBe("parked");
			expect(window.isOpen()).toBe(true);
			expectNoRunInWindow(session, model);
			expect(claims).toEqual([]);
			expect(session.isStreaming).toBe(true);
			// Advance only after the retry helper starts waiting at the fence, without waiting in real time.
			if (!abort) skippedMs = 31_000;

			const running = rejection(session.agent.prompt(userAgentMessage(liveText)));
			await reached(live.reached, "the independent run to occupy the Agent");
			expect(model.texts().at(-1)).toContain(liveText);
			const waiting = Promise.withResolvers<"waiting">();
			const waitForIdle = session.agent.waitForIdle.bind(session.agent);
			const waitSpy = vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(() => {
				waiting.resolve("waiting");
				return waitForIdle();
			});
			window.release();
			await reached(branched, "the branch to install while the independent run is live");
			expect(await branched).toBeUndefined();
			expect(window.wasInstalled()).toBe(true);
			const retry = Promise.race([waiting.promise, client]);
			await reached(retry, "the client to wait behind the live run instead of failing");
			expect(await retry).toBe("waiting");
			waitSpy.mockRestore();
			expect(model.requests).toHaveLength(1);
			expect(session.agent.state.isStreaming).toBe(true);

			const aborted = abort ? rejection(session.abort()) : undefined;
			live.release();
			if (aborted) {
				await reached(aborted, "the abort to settle");
				expect(await aborted).toBeUndefined();
			}
			await reached(running, "the independent run to finish");
			await reached(client, "the fenced client to settle");
			await reached(session.waitForIdle(), "the session to go idle");
			if (abort) {
				expect(model.requests).toHaveLength(1);
				expect(await client).toBeInstanceOf(PromptDroppedError);
				expect(dropped).toEqual([LATE]);
				expect(claims).toEqual(["prompt"]);
			} else {
				expect(await client).toBeUndefined();
				expect(dropped).toEqual([]);
				expect(model.requests).toHaveLength(2);
				expect(model.texts()[1]?.at(-1)).toBe(LATE);
				expect(claims).toEqual(["prompt", "prompt"]);
			}
		},
		30_000,
	);

	it("branch: a wait at the barrier does not refill time already spent on a busy Agent", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const firstText = "The run that spends the retry budget";
		const secondText = "The run that is still busy when the window reopens";
		const first = holdReply(model, firstText);
		const second = holdReply(model, secondText);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			mock: {
				handler: (context: Context) =>
					(messageTexts(context.messages).at(-1) === firstText ? first : second).mock.handler(context),
			},
		});
		const parked = observeGateWait();
		let elapsed = 0;
		const now = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => now() + elapsed);
		const key = holdApiKey(modelRegistry);
		const client = rejection(session.prompt(LATE));
		await reached(key.reached, "the client to enter setup before the Agent becomes busy");
		const runningFirst = rejection(session.agent.prompt(userAgentMessage(firstText)));
		await reached(first.reached, "the first direct run to occupy the Agent");

		// Register the next owner ahead of the client's idle retry, so it takes the Agent first.
		const runningSecond = rejection(
			session.agent.waitForIdle().then(() => session.agent.prompt(userAgentMessage(secondText))),
		);
		const firstRetry = Promise.withResolvers<void>();
		const waitForIdle = session.agent.waitForIdle.bind(session.agent);
		const waitSpy = vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(() => {
			firstRetry.resolve();
			return waitForIdle();
		});
		key.release();
		await reached(firstRetry.promise, "the client to wait on its first busy refusal");
		waitSpy.mockRestore();
		expect(model.texts().map(texts => texts.at(-1))).toEqual([firstText]);
		elapsed = 31_000;

		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to stop before moving");
		first.release();
		await reached(runningFirst, "the first run to yield");
		await reached(second.reached, "the second direct run to be live before the barrier opens");
		const timeout = "Timed out waiting for prior agent run to finish before prompting.";
		const atBarrier = Promise.race([parked, client]);
		await reached(atBarrier, "the busy retry to park at the branch");
		expect(await atBarrier).toBe("parked");
		const waitingAgain = Promise.withResolvers<{ message: string }>();
		const retrySpy = vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(() => {
			waitingAgain.resolve({ message: "The client started a second idle wait" });
			return waitForIdle();
		});
		window.release();
		const retried = Promise.race([client, waitingAgain.promise]);
		await reached(retried, "the client to retry its busy claim without a fresh budget");
		expect(await retried).toMatchObject({ message: timeout });
		retrySpy.mockRestore();
		await reached(branched, "the branch to throw without moving");
		expect(await branched).toBe(failure);
		expect(session.agent.state.isStreaming).toBe(true);
		expect(await client).toMatchObject({ message: timeout });
		second.release();
		await reached(runningSecond, "the second direct run to finish");
		await reached(session.waitForIdle(), "the session to go idle");
		expect(model.texts().map(texts => texts.at(-1))).toEqual([firstText, secondText]);
		expect(claims).toEqual(["prompt", "prompt"]);
	}, 30_000);

	it("branch: a hidden next-turn message from before the move is not carried by the next prompt into the new file", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window, ["After done"]);
		const { session } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			...model.options,
		});
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");

		queueDeferredProbe(session);
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(transitioned, "the branch to settle");
		await reached(session.waitForIdle(), "the session to go idle");
		await reached(session.prompt(AFTER), "the next prompt to run");
		await reached(session.waitForIdle(), "the session to go idle after the next prompt");
		await manager.flush();

		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(model.texts()).toEqual([["Retained", AFTER]]);
		expect(JSON.stringify(model.texts())).not.toContain(DEFERRED);
		expect(await sessionFilesText()).not.toContain(DEFERRED);
	}, 30_000);
});

describe("AgentSession: interleavings at the branch window", () => {
	it("branch: a claim counts the installed transcript and its prompt once", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdAfterMove();
		const model = recordingModel(window);
		const reply = holdReply(model, LATE);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			mock: reply.mock,
		});

		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to move without installing");
		const key = holdNextKeyLookup(modelRegistry);
		const client = rejection(session.prompt(LATE, { throwOnDrop: true }));
		await reached(key.reached, "the prompt to reach setup with the branch held");

		window.release();
		await reached(branched, "the branch to install the new transcript");
		expect(await branched).toBeUndefined();
		expect(window.wasInstalled()).toBe(true);
		key.release();

		await reached(reply.reached, "the prompt to reach the provider");
		expect(model.texts()).toEqual([["Retained", LATE]]);
		const { tokenizer } = session.agent;
		const expected =
			computeNonMessageTokens(session, tokenizer, session.settings.revision) +
			tokenizer.countMessages(await reply.reached);
		expect(session.getContextUsage()?.tokens).toBe(expected);

		reply.release();
		await reached(client, "the prompt to finish");
		expect(await client).toBeUndefined();
	}, 30_000);

	it("an ordinary prompt counts its history and prompt once while waiting for the provider", async () => {
		const model = recordingModel(noWindow);
		const reply = holdReply(model, LATE);
		const { session } = createTestSession({
			agent: { convertToLlm },
			messages: [userAgentMessage("Retained")],
			mock: reply.mock,
		});

		const client = rejection(session.prompt(LATE, { throwOnDrop: true }));
		await reached(reply.reached, "the ordinary prompt to reach the provider");
		expect(model.texts()).toEqual([["Retained", LATE]]);
		const { tokenizer } = session.agent;
		const expected =
			computeNonMessageTokens(session, tokenizer, session.settings.revision) +
			tokenizer.countMessages(await reply.reached);
		expect(session.getContextUsage()?.tokens).toBe(expected);

		reply.release();
		await reached(client, "the ordinary prompt to finish");
		expect(await client).toBeUndefined();
	}, 30_000);

	it.each(["plain", "custom"] as const)(
		"branch: a stale %s prompt is handed back while another client is in setup",
		async kind => {
			const { manager, abandoned } = await seededSessionFile();
			const window = holdDrainWindow();
			const model = recordingModel(window);
			const { session, modelRegistry } = createTestSession({ sessionManager: manager, ...model.options });
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));

			const admission = holdOneDeferredAdmission(session);
			const late =
				kind === "plain"
					? session.prompt(LATE, { throwOnDrop: true })
					: session.promptCustomMessage({
							customType: "collab-prompt",
							content: LATE,
							display: true,
							attribution: "user",
						});
			const lateError = rejection(late);
			await reached(admission.reached, "the stale prompt to wait in deferred admission");

			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to reach the recorder drain");
			window.release();
			await reached(branched, "the branch to install the new transcript");
			expect(await branched).toBeUndefined();

			const apiKey = holdApiKey(modelRegistry);
			const fresh = rejection(session.prompt(AFTER));
			await reached(apiKey.reached, "the new client prompt to enter API key setup");
			expect(session.isStreaming).toBe(true);
			admission.release();
			await reached(lateError, "the stale prompt to be handed back while the new prompt stays in setup");
			if (kind === "plain") {
				expect(await lateError).toBeInstanceOf(PromptDroppedError);
				expect(dropped).toEqual([LATE]);
			} else {
				expect(await lateError).toBeUndefined();
				expect(await late).toBe(false);
			}
			expect(model.requests).toEqual([]);

			apiKey.release();
			await reached(fresh, "the new prompt to finish on the new transcript");
			await reached(session.waitForIdle(), "the session to go idle");
			expectNoClaimsInWindow(model);
			expect(await fresh).toBeUndefined();
			expect(model.texts()).toEqual([["Retained", AFTER]]);
			await reached(manager.flush(), "the session to flush");
			expect(await sessionFilesText()).not.toContain(LATE);
		},
		30_000,
	);

	it("branch: a hidden turn preparing beside a parked prompt cannot replace its system prompt", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdAfterMove();
		const model = recordingModel(window);
		const plainSetup = Promise.withResolvers<void>();
		const hiddenSetup = Promise.withResolvers<void>();
		const plainPolicy = ["Policy for the client turn"];
		const hiddenPolicy = ["Policy for the hidden turn"];
		const { session } = await createExtensionSession(
			api => {
				api.on("before_agent_start", event => {
					if (event.prompt === LATE) {
						plainSetup.resolve();
						return { systemPrompt: plainPolicy };
					}
					if (event.prompt === DEFERRED) {
						hiddenSetup.resolve();
						return { systemPrompt: hiddenPolicy };
					}
				});
			},
			{ sessionManager: manager, agent: { convertToLlm }, ...model.options },
		);
		const parked = observeGateWait();
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to move without installing");
		const plain = rejection(session.prompt(LATE));
		await reached(plainSetup.promise, "the client hook to prepare its override");
		const atGate = Promise.race([parked, plain]);
		await reached(atGate, "the client to park at its claim fence");
		expect(await atGate).toBe("parked");
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		expect(claims).toEqual([]);
		expect(session.isStreaming).toBe(true);

		// The hidden turn reaches setup even while the client holds a reservation.
		queueDeferredProbe(session);
		await reached(hiddenSetup.promise, "the hidden turn's hook to prepare a different override");
		await watchWindow(model);
		expect(window.isOpen()).toBe(true);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(branched, "the branch to install");
		await reached(plain, "the client turn to finish");
		await reached(session.waitForIdle(), "both turns to settle");
		expect(await branched).toBeUndefined();
		expect(await plain).toBeUndefined();
		expectNoClaimsInWindow(model);
		expect(model.requests[0]?.texts.at(-1)).toBe(LATE);
		expect(model.requests[0]?.systemPrompt).toEqual(plainPolicy);
	}, 30_000);

	it("branch: late hidden setup cannot change the policy of a client that already claimed", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdAfterMove();
		const model = recordingModel(window);
		const clientPolicy = ["Policy for the client before its first request"];
		const hiddenPolicy = ["Policy for the hidden turn after the client claims"];
		const preparingClient = Promise.withResolvers<void>();
		const preparingHidden = Promise.withResolvers<void>();
		const finishHiddenSetup = Promise.withResolvers<void>();
		const beforeClientRequest = Promise.withResolvers<boolean>();
		const sendClientRequest = Promise.withResolvers<void>();
		holds.push(finishHiddenSetup.resolve, sendClientRequest.resolve);
		const { session } = await createExtensionSession(
			api => {
				api.on("before_agent_start", async event => {
					if (event.prompt === LATE) {
						preparingClient.resolve();
						return { systemPrompt: clientPolicy };
					}
					if (event.prompt === DEFERRED) {
						preparingHidden.resolve();
						await finishHiddenSetup.promise;
						return { systemPrompt: hiddenPolicy };
					}
				});
			},
			{ sessionManager: manager, agent: { convertToLlm }, ...model.options },
		);
		let first = true;
		session.agent.addBeforeModelCallHook(async () => {
			if (!first) return;
			first = false;
			// Holds the first request only when the client claimed after the install; a claim inside the window fails.
			const held = !window.isOpen();
			beforeClientRequest.resolve(held);
			if (held) await sendClientRequest.promise;
		});
		const hiddenReadyToClaim = Promise.withResolvers<void>();
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			const result = claim.apply(this, args);
			if (args[0].some(message => message.role === "custom" && message.content === DEFERRED)) {
				hiddenReadyToClaim.resolve();
			}
			return result;
		});

		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to move without installing");
		const client = rejection(session.prompt(LATE));
		await reached(preparingClient.promise, "the client hook to return its policy");
		await watchWindow(model);
		queueDeferredProbe(session);
		await reached(preparingHidden.promise, "the hidden turn to stop inside its setup hook");
		expect(window.isOpen()).toBe(true);
		window.release();

		await reached(branched, "the branch to install");
		await reached(beforeClientRequest.promise, "the client to claim and reach its first request boundary");
		expect(await branched).toBeUndefined();
		expect(window.wasInstalled()).toBe(true);
		expect(await beforeClientRequest.promise).toBe(true);
		expect(claimsInWindow).toEqual([]);
		expect(session.agent.state.isStreaming).toBe(true);
		expect(claims).toEqual(["prompt"]);
		expect(model.requests).toEqual([]);
		finishHiddenSetup.resolve();
		await reached(hiddenReadyToClaim.promise, "the hidden turn to finish setup and attempt its claim");
		expect(model.requests).toEqual([]);
		sendClientRequest.resolve();

		await reached(client, "the client to finish");
		await reached(session.waitForIdle(), "the hidden turn and client to settle");
		expect(await client).toBeUndefined();
		expect(model.requests[0]?.texts.at(-1)).toBe(LATE);
		expect(model.requests[0]?.systemPrompt).toEqual(clientPolicy);
	}, 30_000);

	it.each(["plain", "custom"] as const)(
		"branch to the first entry: a stale %s admission drops while a fresh client is in setup",
		async kind => {
			const { manager, retained } = await seededSessionFile();
			const window = holdDrainWindow();
			const move = holdFirstEntryMove(manager);
			const model = recordingModel(window);
			const { session, modelRegistry } = createTestSession({ sessionManager: manager, ...model.options });
			const previousId = manager.getSessionId();
			const admission = holdOneDeferredAdmission(session);
			const onPromptDropped = vi.fn();
			const late =
				kind === "plain"
					? session.prompt(LATE, { throwOnDrop: true, onPromptDropped })
					: session.promptCustomMessage(
							{ customType: "collab-prompt", content: LATE, display: true, attribution: "user" },
							{ onPromptDropped },
						);
			const lateError = rejection(late);
			await reached(admission.reached, "the old prompt to hold its admission");

			const branched = rejection(session.branch(retained));
			await reached(window.reached, "the branch to reach its recorder drain");
			window.release();
			await reached(move.reached, "the manager to switch files without returning");
			expect(manager.getSessionId()).not.toBe(previousId);
			expect(window.wasInstalled()).toBe(false);

			const key = holdApiKey(modelRegistry);
			const fresh = rejection(session.prompt(AFTER));
			await reached(key.reached, "the fresh prompt to hold its key lookup after the manager moves");
			expect(session.isStreaming).toBe(true);
			expectNoRunInWindow(session, model);
			admission.release();
			await reached(lateError, "the old admission to resolve before the manager call returns");
			if (kind === "plain") {
				expect(await lateError).toBeInstanceOf(PromptDroppedError);
			} else {
				expect(await lateError).toBeUndefined();
				expect(await late).toBe(false);
			}
			expect(onPromptDropped).toHaveBeenCalledTimes(1);
			expect(window.isOpen()).toBe(true);
			expectNoRunInWindow(session, model);
			move.release();

			await reached(branched, "the branch to install");
			key.release();
			await reached(fresh, "the fresh prompt to run");
			await reached(session.waitForIdle(), "the session to go idle");
			expect(await branched).toBeUndefined();
			expect(await fresh).toBeUndefined();
			expectNoClaimsInWindow(model);
			expect(model.texts()).toEqual([[AFTER]]);
		},
		30_000,
	);

	it("branch: a stale text-only custom prompt with aside intent drops before setup when idle", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const model = recordingModel(noWindow);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			settings: { "retry.modelFallback": false },
			...model.options,
		});
		const admission = holdOneDeferredAdmission(session);
		const onPromptDropped = vi.fn();
		const stale = session.promptCustomMessage(
			{ customType: "collab-prompt", content: LATE, display: true, attribution: "user" },
			{ streamingBehavior: "aside", onPromptDropped },
		);
		const error = rejection(stale);
		await reached(admission.reached, "the old custom prompt to stop in admission");
		const branched = session.branch(abandoned);
		await reached(branched, "the branch to install");
		expect((await branched).cancelled).toBe(false);
		expect(session.isStreaming).toBe(false);
		expect(model.requests).toEqual([]);

		const key = vi.spyOn(modelRegistry, "getApiKey").mockResolvedValueOnce(undefined);
		admission.release();
		await reached(error, "the stale admission to settle without entering setup");
		expect(await error).toBeUndefined();
		expect(await stale).toBe(false);
		expect(onPromptDropped).toHaveBeenCalledTimes(1);
		expect(key).not.toHaveBeenCalled();
		expect(claims).toEqual([]);
		expect(model.requests).toEqual([]);
	}, 30_000);

	it.each(["after the move", "before a refused switch"] as const)(
		"branch: a hidden batch whose setup fails %s still rides the next prompt",
		async when => {
			const { manager, abandoned } = await seededSessionFile();
			const failure = new Error("Recorder drain failed before the session switch");
			const afterMove = when === "after the move";
			const window = afterMove ? holdAfterMove() : holdDrainWindow({ stopAfterDrain: failure });
			const model = recordingModel(window);
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				settings: { "retry.modelFallback": false },
				...model.options,
			});
			const previousId = manager.getSessionId();
			const missingKey = Promise.withResolvers<void>();
			vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
				missingKey.resolve();
				return undefined;
			});
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to stop before install");
			expect(manager.getSessionId() !== previousId).toBe(afterMove);

			queueDeferredProbe(session);
			await reached(missingKey.promise, "the hidden drain to take the batch and find no key");
			await reached(session.waitForIdle(), "the failed hidden drain to settle before the branch resumes");
			expect(window.isOpen()).toBe(true);
			expectNoRunInWindow(session, model);
			expect(model.requests).toEqual([]);
			window.release();

			await reached(branched, "the branch to settle");
			expect(await branched).toBe(afterMove ? undefined : failure);
			await reached(session.prompt(AFTER), "the next explicit prompt to run");
			await reached(session.waitForIdle(), "the next turn to settle");
			expectNoClaimsInWindow(model);
			const transcript = afterMove ? ["Retained"] : ["Retained", "Abandoned"];
			expect(model.texts()).toEqual([[...transcript, AFTER, expect.stringContaining(DEFERRED)]]);
		},
		30_000,
	);

	it("branch: rewind clears a failed batch even when the held branch later throws", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			settings: { "retry.modelFallback": false },
			...model.options,
		});
		const oldId = manager.getSessionId();
		const key = holdMissingKey(modelRegistry);
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain without moving");
		queueDeferredProbe(session);
		await reached(key.reached, "the hidden drain to take its batch and ask for a key");
		key.fail();
		await reached(session.waitForIdle(), "the failed hidden drain to settle before rewind");
		expectNoRunInWindow(session, model);
		expect(window.isOpen()).toBe(true);

		await reached(session.abortForRewind(), "rewind to clear pending input before the branch returns");
		expect(window.isOpen()).toBe(true);
		expect(manager.getSessionId()).toBe(oldId);
		window.release();
		await reached(branched, "the held recorder drain to throw");
		expect(await branched).toBe(failure);
		expect(manager.getSessionId()).toBe(oldId);

		await reached(session.prompt(AFTER), "the next explicit prompt to run after rewind");
		await reached(session.waitForIdle(), "the next turn to settle");
		expectNoClaimsInWindow(model);
		expect(model.texts()).toEqual([["Retained", "Abandoned", AFTER]]);
	}, 30_000);

	it("branch: leaving plan mode removes its context from a held failed batch", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			settings: { "retry.modelFallback": false },
			...model.options,
		});
		const oldId = manager.getSessionId();
		const planContext = "Read-only directive from the old plan mode";
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const key = holdMissingKey(modelRegistry);
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain without moving");
		expect(session.getPlanModeState()?.enabled).toBe(true);
		session.queueDeferredMessage({
			role: "custom",
			customType: PLAN_MODE_CONTEXT_MESSAGE_TYPE,
			content: planContext,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		});
		await reached(key.reached, "the hidden drain to take the plan context and ask for a key");
		key.fail();
		await reached(session.waitForIdle(), "the failed hidden drain to settle before plan mode ends");
		expectNoRunInWindow(session, model);
		expect(window.isOpen()).toBe(true);
		session.setPlanModeState(undefined);
		expect(session.getPlanModeState()).toBeUndefined();
		window.release();

		await reached(branched, "the branch to throw without moving");
		expect(await branched).toBe(failure);
		expect(manager.getSessionId()).toBe(oldId);
		await reached(session.prompt(AFTER), "the next explicit prompt to run outside plan mode");
		await reached(session.waitForIdle(), "the next turn to settle");
		expectNoClaimsInWindow(model);
		expect(model.texts()).toEqual([["Retained", "Abandoned", AFTER]]);
	}, 30_000);

	it("branch: two failed hidden batches are restored in reverse failure order when the branch throws", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			settings: { "retry.modelFallback": false },
			...model.options,
		});
		const firstText = "First failed hidden batch";
		const secondText = "Second failed hidden batch";
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to stop at its recorder drain");
		const firstKey = holdMissingKey(modelRegistry);
		queueDeferredProbe(session, firstText);
		await reached(firstKey.reached, "the first drain to take only the first batch");
		const secondKey = holdMissingKey(modelRegistry);
		queueDeferredProbe(session, secondText);
		await reached(secondKey.reached, "the second drain to take only the second batch");

		firstKey.fail();
		// Cross a task boundary so the first failure unwinds before the second key lookup fails.
		const nextTask = Promise.withResolvers<void>();
		setImmediate(nextTask.resolve);
		await reached(nextTask.promise, "the first failure to unwind");
		secondKey.fail();
		await reached(session.waitForIdle(), "both failed drains to settle before the branch returns");
		expect(window.isOpen()).toBe(true);
		expectNoRunInWindow(session, model);
		window.release();
		await reached(branched, "the branch to throw instead of switching");
		expect(await branched).toBe(failure);

		await reached(session.prompt(AFTER), "the next explicit prompt to carry both batches");
		await reached(session.waitForIdle(), "the next turn to settle");
		expectNoClaimsInWindow(model);
		expect(model.texts()).toEqual([["Retained", "Abandoned", AFTER, secondText, firstText]]);
	}, 30_000);

	it("branch: a corrected todo retry clears both aliases of a restored reminder", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"retry.modelFallback": false,
			"todo.reminders": false,
			"tools.commands": false,
		});
		const todo = new TodoTool({
			cwd: manager.getCwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			getTodoPhases: () => session.getTodoPhases(),
			setTodoPhases: next => session.setTodoPhases(next),
		});
		const failedArgs = { op: "append", phase: "Build" };
		const correctedArgs = { ...failedArgs, items: ["Add tests"] };
		const retryId = "corrected-todo-retry";
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			settings,
			tools: [todo as unknown as AgentTool],
			mock: {
				handler: context => {
					const answer = model.answer(context);
					return model.requests.length === 1 ? toolCallResponse("todo", correctedArgs, retryId) : answer;
				},
			},
		});
		session.setTodoPhases([{ name: "Build", tasks: [{ content: "Write code", status: "in_progress" }] }]);
		const reminderText = "Correct the earlier todo append by supplying items";
		const reminder = {
			role: "custom" as const,
			customType: "todo-error-reminder",
			content: reminderText,
			display: false,
			details: { toolName: "todo", attemptedOp: failedArgs.op, attemptedArgs: failedArgs },
			timestamp: Date.now(),
		};
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to stop at its recorder drain");
		const firstKey = holdMissingKey(modelRegistry);
		session.queueDeferredMessage(reminder);
		await reached(firstKey.reached, "the first drain to take the reminder");
		const secondKey = holdMissingKey(modelRegistry);
		session.queueDeferredMessage(reminder);
		await reached(secondKey.reached, "the second drain to take the same reminder object");
		firstKey.fail();
		secondKey.fail();
		await reached(session.waitForIdle(), "both failed drains to put back their reminders");
		expect(window.isOpen()).toBe(true);
		expectNoRunInWindow(session, model);
		window.release();
		await reached(branched, "the branch to throw instead of switching");
		expect(await branched).toBe(failure);

		const wake = "Retry the todo operation with the missing items";
		const sent = session.sendCustomMessage(
			{ customType: "retry-wake", content: wake, attribution: "agent", display: false },
			{ triggerTurn: true },
		);
		await reached(sent, "the agent-attributed wake to run the corrected todo call");
		expect(await sent).toBe(true);
		await reached(session.waitForIdle(), "the retry and its tool result to settle");
		expect(model.requests).toHaveLength(2);
		expect(model.texts()[0]?.at(-1)).toBe(wake);
		expect(model.texts().flat()).not.toContain(reminderText);
		expect(session.messages).toContainEqual(
			expect.objectContaining({ role: "toolResult", toolCallId: retryId, isError: false }),
		);

		await reached(session.prompt(AFTER), "the next explicit prompt to run after the corrected retry");
		await reached(session.waitForIdle(), "the next explicit turn to settle");
		expect(model.requests).toHaveLength(3);
		expect(model.texts()[2]).toContain(AFTER);
		expect(model.texts()[2]).not.toContain(reminderText);
	}, 30_000);

	it("branch: a failed hidden drain restores getter-backed message content", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			settings: { "retry.modelFallback": false },
			...model.options,
		});
		const text = "Hidden content supplied through a getter";
		class GetterBackedMessage {
			readonly role = "custom";
			readonly customType = "deferred-probe";
			readonly display = false;
			readonly timestamp = Date.now();

			get content(): string {
				return text;
			}
		}
		const message = new GetterBackedMessage();
		expect(Object.hasOwn(message, "content")).toBe(false);
		expect(message.content).toBe(text);
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to stop at its recorder drain");
		const key = holdMissingKey(modelRegistry);
		session.queueDeferredMessage(message);
		await reached(key.reached, "the hidden drain to reach its key lookup");
		key.fail();
		await reached(session.waitForIdle(), "the failed drain to restore its message");
		expect(window.isOpen()).toBe(true);
		expectNoRunInWindow(session, model);
		window.release();
		await reached(branched, "the branch to throw instead of switching");
		expect(await branched).toBe(failure);

		await reached(session.prompt(AFTER), "the next explicit prompt to take the restored message");
		await reached(session.waitForIdle(), "the next explicit turn to settle");
		expect(model.requests).toHaveLength(1);
		expect(model.texts()[0]).toContain(AFTER);
		expect(model.texts()[0]).toContain(text);
	}, 30_000);

	it.each([
		{
			title: "branch: sequential failed hidden drains keep the earlier batch first when the branch throws",
			failAfterReopen: false,
		},
		{
			title: "branch: a hidden drain failing after reopen restores its batch after the earlier one",
			failAfterReopen: true,
		},
	])(
		"$title",
		async ({ failAfterReopen }) => {
			const { manager, abandoned } = await seededSessionFile();
			const failure = new Error("Recorder drain failed before the session switch");
			const window = holdDrainWindow({ stopAfterDrain: failure });
			const model = recordingModel(window);
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				settings: { "retry.modelFallback": false },
				...model.options,
			});
			const firstText = "Earlier failed hidden batch";
			const secondText = "Later failed hidden batch";
			const oldId = manager.getSessionId();
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to stop at its recorder drain");

			const firstKey = holdMissingKey(modelRegistry);
			queueDeferredProbe(session, firstText);
			await reached(firstKey.reached, "the first drain to take its batch and ask for a key");
			firstKey.fail();
			await reached(session.waitForIdle(), "the first drain to fail and settle while the branch is held");
			expect(window.isOpen()).toBe(true);
			expectNoRunInWindow(session, model);

			const secondKey = holdMissingKey(modelRegistry);
			queueDeferredProbe(session, secondText);
			await reached(secondKey.reached, "the second drain to take its batch before the branch reopens");
			expect(window.isOpen()).toBe(true);
			expectNoRunInWindow(session, model);
			if (!failAfterReopen) {
				secondKey.fail();
				await reached(session.waitForIdle(), "the second drain to settle before the branch reopens");
				expectNoRunInWindow(session, model);
			}
			window.release();
			await reached(branched, "the branch to throw without moving");
			expect(await branched).toBe(failure);
			expect(manager.getSessionId()).toBe(oldId);
			expect(window.isOpen()).toBe(false);
			if (failAfterReopen) {
				expect(session.isStreaming).toBe(true);
				secondKey.fail();
				await reached(session.waitForIdle(), "the second drain to settle after the branch reopens");
			}

			await reached(session.prompt(AFTER), "the next explicit prompt to carry the restored batches");
			await reached(session.waitForIdle(), "the next turn to settle");
			expectNoClaimsInWindow(model);
			expect(model.texts()).toEqual([["Retained", "Abandoned", AFTER, firstText, secondText]]);
		},
		30_000,
	);

	it.each([
		{ action: "starting a new session", resume: false },
		{ action: "switching to another session", resume: true },
	])(
		"without a branch: $action releases retired approved plans",
		async ({ resume }) => {
			// The window spies record call arguments, including the plan body. These rows need no window recorder.
			vi.restoreAllMocks();
			const { session, sessionManager, mock } = createTestSession({
				sessionManager: "persisted",
				model: { ...sonnet(), contextWindow: 32_000_000 },
				agent: { convertToLlm },
				mock: { handler: { content: ["Done"] } },
			});
			const warmTarget = resume ? await targetSessionFile() : undefined;
			const measuredTarget = resume ? await targetSessionFile() : undefined;
			const replaceTranscript = async (target?: string) => {
				const previousId = sessionManager.getSessionId();
				const replaced = target ? session.switchSession(target, { keepModel: true }) : session.newSession();
				await reached(replaced, "the transcript to be replaced");
				expect(await replaced).toBe(true);
				expect(sessionManager.getSessionId()).not.toBe(previousId);
				if (target) {
					expect(session.sessionFile).toBe(target);
					expect(session.messages).toContainEqual(expect.objectContaining({ role: "user", content: "Target" }));
					expect(session.messages).not.toContainEqual(
						expect.objectContaining({ customType: "plan-mode-reference" }),
					);
				} else {
					expect(session.messages).toEqual([]);
				}
			};
			const liveHeapBytes = async () => {
				const nextTask = Promise.withResolvers<void>();
				setImmediate(nextTask.resolve);
				await reached(nextTask.promise, "the settled turn to release its temporary references");
				Bun.gc(true);
				return heapStats().heapSize;
			};
			const mib = 1024 * 1024;
			const planBytes = 8 * mib;
			const marker = "Plan to retire with this transcript";
			const planWasSent = () =>
				mock.calls[0]?.context.messages.some(
					message =>
						Array.isArray(message.content) &&
						message.content.some(
							block => block.type === "text" && block.text.length >= planBytes && block.text.includes(marker),
						),
				);
			const refreshTranscriptViews = async () => {
				// Existing prompt diagnostics remember their last transcript until the next reply.
				await reached(session.prompt("Check that this transcript is ready."), "the new transcript to run a prompt");
				await reached(session.waitForIdle(), "the new transcript's prompt to settle");
				expect(mock.calls).toHaveLength(1);
				expect(planWasSent()).toBe(false);
				mock.calls.length = 0;
			};

			// Warm the provider and the transition without approving a plan before taking the baseline.
			await reached(session.prompt("Warm up this session."), "the warm-up prompt to run");
			await reached(session.waitForIdle(), "the warm-up turn to settle");
			expect(mock.calls).toHaveLength(1);
			mock.calls.length = 0;
			await replaceTranscript(warmTarget);
			await refreshTranscriptViews();
			const before = await liveHeapBytes();

			const deliverPlan = async () => {
				const planUrl = "local://approved-plan.md";
				const line = "Carry out the approved work and check the result.\n";
				const body = line.repeat(Math.ceil(planBytes / line.length));
				writeLocalUrl(sessionManager, planUrl, `# Approved Plan\n\n${marker}\n${body}`);
				session.setPlanReferencePath(planUrl);
				await reached(session.prompt("Follow the approved plan."), "the approved plan to reach the provider");
				await reached(session.waitForIdle(), "the plan's turn and transcript writes to settle");
				expect(mock.calls).toHaveLength(1);
				expect(planWasSent()).toBe(true);
				// The mock records provider context; it must not keep the plan alive itself.
				mock.calls.length = 0;
			};
			await deliverPlan();
			await replaceTranscript(measuredTarget);
			await refreshTranscriptViews();
			// Sample before another approval can release the plan for reasons unrelated to the transition.
			const retained = (await liveHeapBytes()) - before;
			expect(retained).toBeLessThan(4 * mib);
		},
		30_000,
	);

	it("a hidden batch that fails setup without a branch goes back in order, ahead of later input", async () => {
		const { manager } = await seededSessionFile();
		const model = recordingModel(noWindow);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			settings: { "retry.modelFallback": false },
			...model.options,
		});
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		const hidden = (content: string) => ({
			customType: "deferred-probe",
			content,
			display: false,
			attribution: "agent" as const,
		});
		const batch = ["First hidden batch item", "Second hidden batch item"];
		for (const item of batch) {
			// The client bridge defers agent-initiated turns, so each item only joins the hidden queue.
			const sent = session.sendCustomMessage(hidden(item), { deliverAs: "nextTurn", triggerTurn: true });
			expect(await sent).toBe(false);
		}
		expect(claims).toEqual([]);

		const key = holdMissingKey(modelRegistry);
		queueDeferredProbe(session);
		await reached(key.reached, "the hidden drain to take the batch before failing its key lookup");
		expect(session.isStreaming).toBe(true);
		const duringSetup = "Queued while the hidden drain sets up";
		expect(await session.sendCustomMessage(hidden(duringSetup), { deliverAs: "nextTurn" })).toBe(false);
		key.fail();
		await reached(session.waitForIdle(), "the failed drain to settle");
		expect(claims).toEqual([]);

		await reached(session.prompt(AFTER), "the next prompt to carry the restored batch");
		await reached(session.waitForIdle(), "the turn to settle");
		expect(model.texts()).toEqual([["Retained", "Abandoned", AFTER, ...batch, DEFERRED, duringSetup]]);
	}, 30_000);

	it("branch: three overlapping failed drains preserve their queue order after reopen", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			settings: { "retry.modelFallback": false },
			...model.options,
		});
		const firstText = "First drain held until the third takes input";
		const secondText = "Second drain failed before the third takes input";
		const thirdText = "Third drain failed after reopen";
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to stop before moving");
		const firstKey = holdMissingKey(modelRegistry);
		queueDeferredProbe(session, firstText);
		await reached(firstKey.reached, "the first drain to take its input");
		const secondKey = holdMissingKey(modelRegistry);
		queueDeferredProbe(session, secondText);
		await reached(secondKey.reached, "the second drain to take its input");
		await failKeyAndUnwind(secondKey.fail, "the second drain to restore or hold its batch");
		const thirdKey = holdMissingKey(modelRegistry);
		queueDeferredProbe(session, thirdText);
		await reached(thirdKey.reached, "the third drain to take its input after the second failed");
		await failKeyAndUnwind(firstKey.fail, "the first drain to fail after the third takes its batch");
		expect(window.isOpen()).toBe(true);
		expectNoRunInWindow(session, model);

		window.release();
		await reached(branched, "the branch to throw without moving");
		expect(await branched).toBe(failure);
		expect(window.isOpen()).toBe(false);
		expect(session.isStreaming).toBe(true);
		thirdKey.fail();
		await reached(session.waitForIdle(), "the third drain to fail after the branch reopens");
		await reached(session.prompt(AFTER), "the next prompt to carry the three failed batches");
		await reached(session.waitForIdle(), "the turn to settle");
		expectNoClaimsInWindow(model);
		expect(model.texts()).toEqual([["Retained", "Abandoned", AFTER, secondText, thirdText, firstText]]);
	}, 30_000);

	it.each([
		{
			title: "branch to the first entry: a reused hidden message keeps its fresh occurrence",
			overlap: false,
		},
		{
			title: "branch to the first entry: an older drain failing first cannot discard a fresh use of its object",
			overlap: true,
		},
	])(
		"$title",
		async ({ overlap }) => {
			const { manager, retained } = await seededSessionFile();
			const window = holdDrainWindow();
			const move = holdBeforeFirstEntryMove(manager);
			const model = recordingModel(window);
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				settings: { "retry.modelFallback": false },
				...model.options,
			});
			const oldId = manager.getSessionId();
			const text = "The same hidden message queued for both transcripts";
			const message = {
				role: "custom" as const,
				customType: "deferred-probe",
				content: text,
				display: false,
				timestamp: Date.now(),
			};
			const branched = rejection(session.branch(retained));
			await reached(window.reached, "the branch to stop before its generation moves");
			const oldKey = holdMissingKey(modelRegistry);
			session.queueDeferredMessage(message);
			await reached(oldKey.reached, "the old hidden drain to take the message");
			if (!overlap) {
				oldKey.fail();
				await reached(session.waitForIdle(), "the old drain to fail before the generation moves");
			}
			expectNoRunInWindow(session, model);
			window.release();

			await reached(move.reached, "the generation to move while the manager still holds the old session");
			expect(manager.getSessionId()).toBe(oldId);
			expect(window.wasInstalled()).toBe(false);
			const freshKey = holdMissingKey(modelRegistry);
			session.queueDeferredMessage(message);
			await reached(freshKey.reached, "the fresh hidden drain to take the same object");
			if (overlap) {
				await failKeyAndUnwind(oldKey.fail, "the old drain to fail while the fresh key lookup is still held");
			}
			freshKey.fail();
			await reached(session.waitForIdle(), "both drains to settle before the manager swaps IDs");
			expect(manager.getSessionId()).toBe(oldId);
			expect(window.isOpen()).toBe(true);
			expectNoRunInWindow(session, model);
			move.release();

			await reached(branched, "the first-entry branch to install");
			expect(await branched).toBeUndefined();
			expect(manager.getSessionId()).not.toBe(oldId);
			await reached(session.prompt(AFTER), "the next explicit prompt to carry the fresh occurrence");
			await reached(session.waitForIdle(), "the next turn to settle");
			expectNoClaimsInWindow(model);
			expect(model.requests).toHaveLength(1);
			const [request] = model.texts();
			expect(request?.[0]).toBe(AFTER);
			const occurrences = request?.filter(part => part === text).length ?? 0;
			expect(occurrences).toBeGreaterThan(0);
		},
		30_000,
	);

	it("branch to the first entry: a later use of a discarded object does not change the restore order", async () => {
		const { manager, retained } = await seededSessionFile();
		const window = holdDrainWindow();
		const move = holdBeforeFirstEntryMove(manager);
		const model = recordingModel(window);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			settings: { "retry.modelFallback": false },
			...model.options,
		});
		const oldId = manager.getSessionId();
		const reusedText = "One hidden message used on both transcripts";
		const inFlightText = "Hidden input taken before the manager swapped";
		const reused = {
			role: "custom" as const,
			customType: "deferred-probe",
			content: reusedText,
			display: false,
			timestamp: Date.now(),
		};
		const branched = rejection(session.branch(retained));
		await reached(window.reached, "the first-entry branch to stop before the move");
		const oldKey = holdMissingKey(modelRegistry);
		session.queueDeferredMessage(reused);
		await reached(oldKey.reached, "the old drain to take the reused object");
		oldKey.fail();
		await reached(session.waitForIdle(), "the old drain to fail before the move");
		expectNoRunInWindow(session, model);
		window.release();

		await reached(move.reached, "the generation to advance without the session ID changing");
		expect(manager.getSessionId()).toBe(oldId);
		const inFlightKey = holdMissingKey(modelRegistry);
		queueDeferredProbe(session, inFlightText);
		await reached(inFlightKey.reached, "the fresh drain to take its batch before the manager swaps");
		expectNoRunInWindow(session, model);
		move.release();
		await reached(branched, "the first-entry branch to install");
		expect(await branched).toBeUndefined();
		expect(window.wasInstalled()).toBe(true);
		expect(manager.getSessionId()).not.toBe(oldId);

		const reusedKey = holdMissingKey(modelRegistry);
		session.queueDeferredMessage(reused);
		await reached(reusedKey.reached, "the later drain to take a fresh occurrence of the same object");
		await failKeyAndUnwind(reusedKey.fail, "the later drain to fail and restore the fresh occurrence first");
		expect(session.isStreaming).toBe(true);
		inFlightKey.fail();
		await reached(session.waitForIdle(), "the earlier fresh drain to fail after the later one");

		await reached(session.prompt(AFTER), "the next explicit prompt to carry the fresh batches in order");
		await reached(session.waitForIdle(), "the turn to settle");
		expectNoClaimsInWindow(model);
		expect(model.requests).toHaveLength(1);
		const request = model.texts()[0] ?? [];
		expect(request[0]).toBe(AFTER);
		// The old occurrence went out with the transcript the branch replaced; the later one follows the earlier drain.
		expect(request).toEqual([AFTER, inFlightText, reusedText]);
	}, 30_000);

	it("branch to the first entry: a fresh hidden drain cannot carry a restored old batch", async () => {
		const { manager, retained } = await seededSessionFile();
		const window = holdDrainWindow();
		const move = holdFirstEntryMove(manager);
		const model = recordingModel(window);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			settings: { "retry.modelFallback": false },
			...model.options,
		});
		const oldId = manager.getSessionId();
		const missingKey = Promise.withResolvers<void>();
		vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
			missingKey.resolve();
			return undefined;
		});
		const branched = rejection(session.branch(retained));
		await reached(window.reached, "the first-entry branch to stop in its recorder drain");
		queueDeferredProbe(session);
		await reached(missingKey.promise, "the old hidden drain to take its batch and find no key");
		await reached(session.waitForIdle(), "the old hidden drain to finish before the manager moves");
		expect(manager.getSessionId()).toBe(oldId);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(move.reached, "the manager to switch identity without returning to the branch");
		expect(manager.getSessionId()).not.toBe(oldId);
		expect(window.wasInstalled()).toBe(false);
		const freshText = "Hidden input for the new transcript";
		const key = holdApiKey(modelRegistry);
		queueDeferredProbe(session, freshText);
		// If the fresh drain prepares in this gap, the key hold stops it after it takes its batch.
		await Promise.race([key.reached, watchWindow(model)]);
		expect(window.isOpen()).toBe(true);
		expectNoRunInWindow(session, model);
		move.release();

		await reached(branched, "the branch to install");
		await reached(key.reached, "the fresh hidden drain to reach its key lookup");
		key.release();
		await reached(session.waitForIdle(), "the fresh hidden turn to finish");
		expect(await branched).toBeUndefined();
		expect(window.wasInstalled()).toBe(true);
		expectNoClaimsInWindow(model);
		expect(model.texts()).toEqual([[expect.stringContaining(freshText)]]);
		await reached(manager.flush(), "the new session to flush");
		expect(await sessionFileText(session.sessionFile)).not.toContain(DEFERRED);
	}, 30_000);

	it("branch to the first entry: a failed fresh claim restores its own input but not a stale batch", async () => {
		const { manager, retained } = await seededSessionFile();
		const window = holdDrainWindow();
		const move = holdBeforeFirstEntryMove(manager);
		const model = recordingModel(window);
		const failure = new Error("Provider disconnected from the fresh hidden turn");
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			settings: { "retry.modelFallback": false },
			mock: {
				handler: context => {
					const answer = model.answer(context);
					return model.requests.length === 1 ? { stopReason: "error", errorMessage: failure.message } : answer;
				},
			},
		});
		const oldId = manager.getSessionId();
		const oldText = "Restored input belonging to the replaced transcript";
		const freshText = "Fresh hidden input to put back after the provider error";
		const branched = rejection(session.branch(retained));
		await reached(window.reached, "the first-entry branch to stop at its recorder drain");
		const oldKey = holdMissingKey(modelRegistry);
		queueDeferredProbe(session, oldText);
		await reached(oldKey.reached, "the old drain to take its input");
		oldKey.fail();
		await reached(session.waitForIdle(), "the old drain to put back its input before the move");
		expectNoRunInWindow(session, model);
		window.release();

		await reached(move.reached, "the generation to move before the manager swaps session IDs");
		expect(manager.getSessionId()).toBe(oldId);
		const freshKey = holdNextKeyLookup(modelRegistry);
		queueDeferredProbe(session, freshText);
		await reached(freshKey.reached, "the fresh drain to take the queue before the swap");
		expect(window.wasInstalled()).toBe(false);
		expectNoRunInWindow(session, model);
		move.release();
		await reached(branched, "the branch to install the new transcript");
		expect(await branched).toBeUndefined();
		expect(manager.getSessionId()).not.toBe(oldId);
		expect(window.wasInstalled()).toBe(true);

		const prepared = Promise.withResolvers<AgentMessage[]>();
		const failedRun = Promise.withResolvers<void>();
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementationOnce(async function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			prepared.resolve(args[0].slice());
			const claimed = await claim.apply(this, args);
			// The Agent reports the provider error as a terminal message. Surface it as a rejected run
			// here to exercise the drain's catch without bypassing the real claim or the provider call.
			if (claimed && session.agent.state.error === failure.message) {
				failedRun.resolve();
				throw failure;
			}
			return claimed;
		});
		freshKey.release();
		await reached(prepared.promise, "the fresh drain to prepare both messages before its claim filters them");
		expect((await prepared.promise).flatMap(message => (message.role === "custom" ? [message.content] : []))).toEqual(
			[oldText, freshText],
		);
		await reached(failedRun.promise, "the fresh claim to reach the provider and reject");
		await reached(session.waitForIdle(), "the failed fresh drain to put back its remaining input");
		expect(claims).toEqual(["prompt"]);
		expectNoClaimsInWindow(model);
		expect(model.texts()).toEqual([[freshText]]);

		await reached(session.prompt(AFTER), "the next explicit prompt to carry the restored fresh input");
		await reached(session.waitForIdle(), "the next explicit turn to settle");
		expect(model.requests).toHaveLength(2);
		const [, request] = model.texts();
		const nextPrompt = request.indexOf(AFTER);
		expect(nextPrompt).toBeGreaterThanOrEqual(0);
		expect(request.slice(nextPrompt + 1)).toContain(freshText);
		expect(request).not.toContain(oldText);
	}, 30_000);

	it("branch: a parked prompt that drops does not spend the approved plan reference", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const drain = holdDrainWindow();
		const install = holdAfterMove();
		const model = recordingModel(drain);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, ...model.options });
		const oldId = manager.getSessionId();
		const planUrl = "local://approved-plan.md";
		const planText = "Approved plan body for the first delivered turn";
		writeLocalUrl(manager, planUrl, `# Approved Plan\n\n${planText}\n`);
		session.setPlanReferencePath(planUrl);

		const plainPrepared = Promise.withResolvers<AgentMessage[]>();
		const hiddenPrepared = Promise.withResolvers<void>();
		observeClaimPreparation(messages => {
			if (messages.some(message => message.role === "user")) plainPrepared.resolve(messages);
			if (messages.some(message => message.role === "custom" && message.content === DEFERRED)) {
				hiddenPrepared.resolve();
			}
		});
		const branched = rejection(session.branch(abandoned));
		await reached(drain.reached, "the branch to stop before moving");
		const stale = rejection(session.prompt(LATE, { throwOnDrop: true }));
		await reached(plainPrepared.promise, "the old prompt to finish setup and park");
		expect((await plainPrepared.promise).filter(message => message.role === "custom")).toContainEqual(
			expect.objectContaining({ customType: "plan-mode-reference", content: expect.stringContaining(planText) }),
		);
		expectNoRunInWindow(session, model);
		drain.release();

		await reached(install.reached, "the branch to move and stop before installing");
		expect(manager.getSessionId()).not.toBe(oldId);
		expect(session.getPlanReferencePath()).toBe(planUrl);
		await reached(manager.flush(), "the new session's copy of the plan to settle before hidden setup");
		const copiedPlan = planHandoff.loadOverallPlanReference(planUrl, {
			getArtifactsDir: () => manager.getArtifactsDir(),
			getSessionId: () => manager.getSessionId(),
		});
		await reached(copiedPlan, "the approved plan to remain readable in the branch");
		expect((await copiedPlan)?.content).toContain(planText);
		queueDeferredProbe(session);
		await reached(hiddenPrepared.promise, "the fresh hidden turn to finish setup before install");
		expectNoRunInWindow(session, model);
		install.release();

		await reached(branched, "the branch to install");
		await reached(stale, "the parked old prompt to drop");
		await reached(session.waitForIdle(), "the fresh hidden turn to settle");
		expect(await branched).toBeUndefined();
		expect(await stale).toBeInstanceOf(PromptDroppedError);
		expectNoClaimsInWindow(model);
		expect(model.requests).toHaveLength(1);
		expect(model.texts()[0]?.at(-1)).toContain(DEFERRED);
		expect(model.texts()[0]).not.toContain(LATE);
		expect(model.texts()[0]).toEqual(expect.arrayContaining([expect.stringContaining(planText)]));
	}, 30_000);

	it.each([
		{ title: "branch: two surviving turns inject the approved plan reference just once", overlap: false },
		{
			title: "branch: two surviving turns inject one approved plan even when a read overlaps delivery",
			overlap: true,
		},
	])(
		"$title",
		async ({ overlap }) => {
			const { manager, abandoned } = await seededSessionFile();
			const failure = new Error("Recorder drain failed before the session switch");
			const window = holdDrainWindow({ stopAfterDrain: failure });
			const model = recordingModel(window);
			const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, ...model.options });
			const planUrl = "local://approved-plan.md";
			const planText = "Approved plan body shared by both surviving turns";
			writeLocalUrl(manager, planUrl, `# Approved Plan\n\n${planText}\n`);
			session.setPlanReferencePath(planUrl);
			const clientPrepared = Promise.withResolvers<AgentMessage[]>();
			const hiddenPrepared = Promise.withResolvers<void>();
			observeClaimPreparation(messages => {
				if (messages.some(message => message.role === "user")) clientPrepared.resolve(messages);
				if (messages.some(message => message.role === "custom" && message.content === DEFERRED)) {
					hiddenPrepared.resolve();
				}
			});
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to stop before moving");
			const client = rejection(session.prompt(LATE));
			await reached(clientPrepared.promise, "the client to finish preparing the plan");
			expect(await clientPrepared.promise).toContainEqual(
				expect.objectContaining({ customType: "plan-mode-reference", content: expect.stringContaining(planText) }),
			);
			expectNoRunInWindow(session, model);
			const readStarted = Promise.withResolvers<void>();
			const releaseRead = Promise.withResolvers<void>();
			const load = planHandoff.loadOverallPlanReference;
			if (overlap) {
				vi.spyOn(planHandoff, "loadOverallPlanReference").mockImplementationOnce(async (...args) => {
					const plan = load(...args);
					await reached(plan, "the hidden turn's plan file to be read");
					readStarted.resolve();
					await reached(releaseRead.promise, "the hidden turn's plan read to return");
					return plan;
				});
			}
			holds.push(releaseRead.resolve);
			queueDeferredProbe(session);
			if (overlap) {
				await reached(readStarted.promise, "the hidden turn to have a plan read in flight");
			} else {
				await reached(hiddenPrepared.promise, "the hidden turn to finish setup while the branch is held");
			}
			expect(window.isOpen()).toBe(true);
			expectNoRunInWindow(session, model);
			window.release();

			await reached(branched, "the branch to throw without moving");
			expect(await branched).toBe(failure);
			if (overlap) {
				await reached(model.first, "the client to send the plan before the hidden read returns");
				await reached(session.agent.waitForIdle(), "the client model run to finish with the hidden read held");
				expect(model.texts().map(texts => texts.at(-1))).toEqual([LATE]);
				expect(model.texts()[0]).toEqual(expect.arrayContaining([expect.stringContaining(planText)]));
				releaseRead.resolve();
				await reached(hiddenPrepared.promise, "the hidden turn to finish setup after the read returns");
			}
			await reached(client, "the client to finish");
			await reached(session.waitForIdle(), "both surviving turns to settle");
			expect(await client).toBeUndefined();
			expect(claims).toEqual(["prompt", "prompt"]);
			expect(model.texts().map(texts => texts.at(-1))).toEqual([LATE, DEFERRED]);
			// The second request retains the first reference in history, but does not inject a second copy.
			expect(model.texts().map(texts => texts.filter(text => text.includes(planText)).length)).toEqual([1, 1]);
		},
		30_000,
	);

	it("branch: a surviving claim without a plan does not suppress the first approved reference", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const { session, modelRegistry } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			...model.options,
		});
		const clientKey = holdNextKeyLookup(modelRegistry);
		const clientPrepared = Promise.withResolvers<AgentMessage[]>();
		const hiddenPrepared = Promise.withResolvers<AgentMessage[]>();
		observeClaimPreparation(messages => {
			if (messages.some(message => message.role === "user")) clientPrepared.resolve(messages.slice());
			if (messages.some(message => message.role === "custom" && message.content === DEFERRED)) {
				hiddenPrepared.resolve(messages.slice());
			}
		});
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to stop before moving");
		// Admit the client while idle, but hold it before it reads the plan so the hidden turn can park first.
		const client = rejection(session.prompt(LATE));
		await reached(clientKey.reached, "the client to wait for its key before building a reference");
		queueDeferredProbe(session);
		await reached(hiddenPrepared.promise, "the hidden turn to reach its claim with no approved plan");
		expect(await hiddenPrepared.promise).not.toContainEqual(
			expect.objectContaining({ customType: "plan-mode-reference" }),
		);
		expectNoRunInWindow(session, model);
		const planUrl = "local://approved-plan.md";
		const planText = "Approved plan after the hidden turn prepared";
		writeLocalUrl(manager, planUrl, `# Approved Plan\n\n${planText}\n`);
		session.setPlanReferencePath(planUrl);
		clientKey.release();
		await reached(clientPrepared.promise, "the client to reach its claim with the newly approved plan");
		expect(await clientPrepared.promise).toContainEqual(
			expect.objectContaining({ customType: "plan-mode-reference", content: expect.stringContaining(planText) }),
		);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(branched, "the branch to throw without moving");
		await reached(client, "the client to finish");
		await reached(session.waitForIdle(), "both surviving turns to settle");
		expect(await branched).toBe(failure);
		expect(await client).toBeUndefined();
		expect(model.texts().map(texts => texts.at(-1))).toEqual([DEFERRED, LATE]);
		expect(model.texts().map(texts => texts.filter(text => text.includes(planText)).length)).toEqual([0, 1]);
	}, 30_000);

	it("branch: delivering an older approved plan does not suppress a newer staged plan", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const hiddenAtHook = Promise.withResolvers<void>();
		const clientAtHook = Promise.withResolvers<void>();
		const releaseHidden = Promise.withResolvers<void>();
		const releaseClient = Promise.withResolvers<void>();
		holds.push(releaseHidden.resolve, releaseClient.resolve);
		const { session, modelRegistry } = await createExtensionSession(
			api => {
				api.on("before_agent_start", async event => {
					if (event.prompt === DEFERRED) {
						hiddenAtHook.resolve();
						await reached(releaseHidden.promise, "the hidden turn's hook to be released");
					} else if (event.prompt === LATE) {
						clientAtHook.resolve();
						await reached(releaseClient.promise, "the client's hook to be released");
					}
				});
			},
			{ sessionManager: manager, agent: { convertToLlm }, ...model.options },
		);
		const olderUrl = "local://approved-plan-first.md";
		const newerUrl = "local://approved-plan-second.md";
		const olderPlan = "Do the initial approved work";
		const newerPlan = "Do the replacement approved work";
		writeLocalUrl(manager, olderUrl, `# Approved Plan\n\n${olderPlan}\n`);
		writeLocalUrl(manager, newerUrl, `# Approved Plan\n\n${newerPlan}\n`);
		session.setPlanReferencePath(olderUrl);
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to stop at its recorder drain");
		const clientKey = holdNextKeyLookup(modelRegistry);
		const client = rejection(session.prompt(LATE));
		await reached(clientKey.reached, "the client to pause before staging a plan");
		queueDeferredProbe(session);
		await reached(hiddenAtHook.promise, "the hidden turn to stage the first plan and reach its hook");
		session.setPlanReferencePath(newerUrl);
		clientKey.release();
		await reached(clientAtHook.promise, "the client to stage the replacement plan and reach its hook");
		expectNoRunInWindow(session, model);
		window.release();
		await reached(branched, "the branch to throw instead of switching");
		expect(await branched).toBe(failure);

		releaseHidden.resolve();
		await reached(session.waitForIdle(), "the hidden turn to finish before the client is released");
		expect(model.requests).toHaveLength(1);
		expect(model.texts()[0]?.at(-1)).toBe(DEFERRED);
		expect(model.texts()[0]?.some(text => text.includes(olderPlan))).toBe(true);
		expect(model.texts()[0]?.some(text => text.includes(newerPlan))).toBe(false);
		releaseClient.resolve();
		await reached(client, "the client turn to finish");
		await reached(session.waitForIdle(), "the client turn to settle");
		expect(await client).toBeUndefined();
		expect(model.requests).toHaveLength(2);
		expect(model.texts()[1]?.at(-1)).toBe(LATE);
		expect(model.texts()[1]?.some(text => text.includes(newerPlan))).toBe(true);
	}, 30_000);

	it("branch: the first surviving request keeps the plan while an untouched client is parked", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const policy = ["Policy published before the branch starts"];
		const { session } = await createExtensionSession(
			api => {
				api.on("before_agent_start", event => {
					if (event.prompt === LATE) return { systemPrompt: policy };
				});
			},
			{ sessionManager: manager, agent: { convertToLlm }, ...model.options },
		);
		const planUrl = "local://approved-plan.md";
		const planText = "Approved plan ready for the first surviving request";
		writeLocalUrl(manager, planUrl, `# Approved Plan\n\n${planText}\n`);
		session.setPlanReferencePath(planUrl);
		session.setThinkingLevel(AUTO_THINKING);
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		const classifying = Promise.withResolvers<void>();
		const classified = Promise.withResolvers<void>();
		holds.push(classified.resolve);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockImplementationOnce(async () => {
			classifying.resolve();
			await classified.promise;
			return Effort.Low;
		});
		const clientPrepared = Promise.withResolvers<void>();
		const hiddenPrepared = Promise.withResolvers<AgentMessage[]>();
		observeClaimPreparation(messages => {
			if (messages.some(message => message.role === "user")) clientPrepared.resolve();
			if (messages.some(message => message.role === "custom" && message.content === DEFERRED)) {
				hiddenPrepared.resolve(messages);
			}
		});
		const client = rejection(session.prompt(LATE));
		await reached(classifying.promise, "the client to stop in auto-thinking after publishing its policy");
		expect(session.agent.state.systemPrompt).toEqual(policy);
		expect(claims).toEqual([]);
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to stop without moving");
		queueDeferredProbe(session);
		await reached(hiddenPrepared.promise, "the hidden turn to prepare the plan and reach its claim first");
		expect(await hiddenPrepared.promise).toContainEqual(
			expect.objectContaining({ customType: "plan-mode-reference", content: expect.stringContaining(planText) }),
		);
		expectNoRunInWindow(session, model);
		classified.resolve();
		await reached(clientPrepared.promise, "the older client to finish setup and reach its claim second");
		expectNoRunInWindow(session, model);
		window.release();

		await reached(branched, "the branch to throw without moving");
		await reached(client, "the client to finish");
		await reached(session.waitForIdle(), "both surviving turns to settle");
		expect(await branched).toBe(failure);
		expect(await client).toBeUndefined();
		expect(model.texts().map(texts => texts.at(-1))).toEqual([DEFERRED, LATE]);
		expect(model.texts()[0]).toEqual(expect.arrayContaining([expect.stringContaining(planText)]));
	}, 30_000);

	it("branch: a staged plan goes out again when pre-prompt compaction removes the delivered copy", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const failure = new Error("Recorder drain failed before the session switch");
		const window = holdDrainWindow({ stopAfterDrain: failure });
		const model = recordingModel(window);
		const clientText = `${LATE}\n${"More context to trigger compaction. ".repeat(2_000)}`;
		const clientHook = Promise.withResolvers<void>();
		const releaseClient = Promise.withResolvers<void>();
		holds.push(releaseClient.resolve);
		const { session } = await createExtensionSession(
			api => {
				api.on("before_agent_start", async event => {
					if (event.prompt === clientText) {
						clientHook.resolve();
						await releaseClient.promise;
					}
				});
			},
			{
				sessionManager: manager,
				agent: { convertToLlm },
				settings: {
					"compaction.enabled": false,
					"compaction.asyncEnabled": false,
					"compaction.autoContinue": false,
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
					"compaction.thresholdTokens": 8_000,
				},
				...model.options,
			},
		);
		const planUrl = "local://approved-plan.md";
		const planText = "Approved plan that survives the history rewrite";
		writeLocalUrl(manager, planUrl, `# Approved Plan\n\n${planText}\n`);
		session.setPlanReferencePath(planUrl);
		const hiddenPrepared = Promise.withResolvers<AgentMessage[]>();
		observeClaimPreparation(messages => {
			if (messages.some(message => message.role === "custom" && message.content === DEFERRED)) {
				hiddenPrepared.resolve(messages.slice());
			}
		});
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to stop before moving");
		const client = rejection(session.prompt(clientText));
		await reached(clientHook.promise, "the client to pause after building its own plan reference");
		expect(claims).toEqual([]);
		queueDeferredProbe(session);
		await reached(hiddenPrepared.promise, "the hidden turn to reach its claim with the plan reference");
		expect(await hiddenPrepared.promise).toContainEqual(
			expect.objectContaining({ customType: "plan-mode-reference", content: expect.stringContaining(planText) }),
		);
		window.release();
		await reached(branched, "the branch to throw without moving");
		expect(await branched).toBe(failure);
		await reached(session.waitForIdle(), "the hidden turn to finish before the client resumes");
		expect(model.requests).toHaveLength(1);
		expect(model.texts()[0]?.at(-1)).toBe(DEFERRED);
		expect(model.texts()[0]).toEqual(expect.arrayContaining([expect.stringContaining(planText)]));
		expect(JSON.stringify(session.messages)).toContain(planText);

		const summary = "Compacted history with no approved-plan reference";
		const compact = vi.spyOn(compactionModule, "compact").mockImplementationOnce(async preparation => ({
			summary,
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		const compacted = Promise.withResolvers<AgentMessage[]>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end" && !event.aborted && event.result) {
				compacted.resolve(session.messages.slice());
				// The large client message would otherwise trigger post-turn compaction too.
				session.setAutoCompactionEnabled(false);
			}
		});
		session.setAutoCompactionEnabled(true);
		releaseClient.resolve();
		await reached(client, "the client to compact and finish");
		await reached(compacted.promise, "pre-prompt compaction to replace the delivered plan in history");
		await reached(session.waitForIdle(), "the client turn to settle");
		expect(await client).toBeUndefined();
		expect(compact).toHaveBeenCalledTimes(1);
		expect(await compacted.promise).not.toContainEqual(
			expect.objectContaining({ role: "custom", customType: "plan-mode-reference" }),
		);
		expect(model.requests).toHaveLength(2);
		const [, request] = model.texts();
		expect(request?.at(-1)).toBe(clientText);
		expect(request?.some(text => text.includes(summary))).toBe(true);
		expect(request?.some(text => text.includes(planText))).toBe(true);
	}, 30_000);

	it.each(["plain", "skill"] as const)(
		"branch to the first entry: a %s image prompt can still route as an aside after normalization",
		async kind => {
			const { manager, retained } = await seededSessionFile();
			const window = holdDrainWindow();
			const move = holdFirstEntryMove(manager);
			const model = recordingModel(window);
			const activeTool = Promise.withResolvers<void>();
			const finishTool = Promise.withResolvers<void>();
			holds.push(finishTool.resolve);
			const tool = stubTool("aside_boundary", async () => {
				activeTool.resolve();
				await finishTool.promise;
				return { content: [{ type: "text", text: "The original tool finished" }] };
			});
			const sawImage: boolean[] = [];
			const { session } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				tools: [tool],
				mock: {
					handler: (context: Context): MockResponse => {
						sawImage.push(
							context.messages.some(
								message =>
									Array.isArray(message.content) && message.content.some(part => part.type === "image"),
							),
						);
						const answer = model.answer(context);
						return model.requests.length === 1
							? { content: [{ type: "toolCall", name: tool.name, arguments: {} }] }
							: answer;
					},
				},
			});
			const previousId = manager.getSessionId();
			const admission = holdOneDeferredAdmission(session);
			const onPromptDropped = vi.fn();
			const onPromptAdmitted = vi.fn();
			const image = { type: "image" as const, data: PIXEL_PNG, mimeType: "image/png" };
			const options = { streamingBehavior: "aside" as const, onPromptDropped, onPromptAdmitted };
			const aside =
				kind === "plain"
					? session.prompt(LATE, { ...options, images: [image], throwOnDrop: true })
					: session.promptCustomMessage(
							{
								customType: SKILL_PROMPT_MESSAGE_TYPE,
								content: [{ type: "text", text: LATE }, image],
								display: true,
								attribution: "user",
							},
							options,
						);
			const asideError = rejection(aside);
			await reached(admission.reached, "the image prompt to hold its admission");
			const branched = rejection(session.branch(retained));
			await reached(window.reached, "the branch to reach its recorder drain");
			window.release();
			await reached(move.reached, "the real manager to switch files without returning");
			expect(manager.getSessionId()).not.toBe(previousId);
			expect(window.wasInstalled()).toBe(false);
			expect(session.isStreaming).toBe(false);

			const preparing = Promise.withResolvers<void>();
			const prepared = Promise.withResolvers<void>();
			holds.push(prepared.resolve);
			const normalize = imageLoading.normalizeModelContextImages;
			vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (images, config) => {
				preparing.resolve();
				await prepared.promise;
				return normalize(images, config);
			});
			admission.release();
			await reached(preparing.promise, "the admitted prompt to reach image normalization while idle");
			expect(session.isStreaming).toBe(false);
			expect(onPromptAdmitted).not.toHaveBeenCalled();
			expectNoRunInWindow(session, model);
			move.release();
			await reached(branched, "the first-entry branch to install");
			expect(await branched).toBeUndefined();
			expect(window.wasInstalled()).toBe(true);

			const running = rejection(session.agent.prompt(userAgentMessage(AFTER)));
			await reached(activeTool.promise, "the new turn to run a tool before image normalization finishes");
			expect(session.agent.state.isStreaming).toBe(true);
			expect(model.texts()).toEqual([[AFTER]]);
			prepared.resolve();
			await reached(asideError, "the image prompt to finish routing while the tool is active");
			expect(onPromptDropped).not.toHaveBeenCalled();
			expect(await asideError).toBeUndefined();
			expect(await aside).toBe(true);
			expect(onPromptAdmitted).toHaveBeenCalledTimes(1);
			expect(session.agent.hasQueuedMessages()).toBe(false);

			finishTool.resolve();
			await reached(running, "the original run to consume the aside and finish");
			await reached(session.waitForIdle(), "the session to go idle");
			expect(await running).toBeUndefined();
			expectNoClaimsInWindow(model);
			expect(claims).toEqual(["prompt"]);
			expect(model.texts()[1]).toEqual(expect.arrayContaining([expect.stringContaining(LATE)]));
			expect(sawImage[1]).toBe(true);
		},
		30_000,
	);

	it.each(["before", "after"] as const)(
		"branch: a hidden drain whose setup fails %s the move does not restore its old input",
		async when => {
			const { manager, abandoned } = await seededSessionFile();
			const window = holdDrainWindow();
			const model = recordingModel(window);
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				settings: { "retry.modelFallback": false },
				...model.options,
			});
			const checkingKey = Promise.withResolvers<void>();
			const noKey = Promise.withResolvers<void>();
			holds.push(noKey.resolve);
			vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
				checkingKey.resolve();
				await noKey.promise;
				return undefined;
			});
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to stop at the recorder drain");
			queueDeferredProbe(session);
			await reached(checkingKey.promise, "the hidden drain to take its batch and look up the key");
			expectNoRunInWindow(session, model);
			if (when === "before") {
				noKey.resolve();
				await reached(session.waitForIdle(), "the failed hidden drain to finish while the branch is held");
				expect(window.isOpen()).toBe(true);
				expectNoRunInWindow(session, model);
			}
			window.release();

			await reached(branched, "the branch to install the new transcript");
			expect(await branched).toBeUndefined();
			if (when === "after") {
				noKey.resolve();
				await reached(session.waitForIdle(), "the failed hidden drain to finish after the branch");
			}
			expect(model.requests).toEqual([]);

			await reached(session.prompt(AFTER), "the next client prompt to run");
			await reached(session.waitForIdle(), "the session to go idle");
			expectNoClaimsInWindow(model);
			expect(model.texts()).toEqual([["Retained", AFTER]]);
			await reached(manager.flush(), "the session to flush");
			expect(await sessionFilesText()).not.toContain(DEFERRED);
		},
		30_000,
	);

	it.each(["plain prompt", "hidden drain"] as const)(
		"branch to the first entry: a stale %s cannot survive the awaited file switch",
		async kind => {
			const { manager, retained } = await seededSessionFile();
			const window = holdDrainWindow();
			const move = holdFirstEntryMove(manager);
			const model = recordingModel(window);
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				settings: { "retry.modelFallback": false },
				...model.options,
			});
			const previousId = manager.getSessionId();
			const previousFile = session.sessionFile;
			const checkingKey = Promise.withResolvers<void>();
			const key = Promise.withResolvers<void>();
			holds.push(key.resolve);
			const getKey = modelRegistry.getApiKey.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async (...args) => {
				checkingKey.resolve();
				await key.promise;
				return kind === "plain prompt" ? getKey(...args) : undefined;
			});
			const onPromptDropped = vi.fn();
			const plain =
				kind === "plain prompt"
					? rejection(session.prompt(LATE, { throwOnDrop: true, onPromptDropped }))
					: undefined;
			if (plain) await reached(checkingKey.promise, "the plain prompt to reach its key lookup before branching");
			const branched = rejection(session.branch(retained));
			await reached(window.reached, "the first-entry branch to reach its recorder drain");
			if (!plain) {
				queueDeferredProbe(session);
				await reached(checkingKey.promise, "the hidden drain to take its batch and hold its key lookup");
			}
			expectNoRunInWindow(session, model);
			window.release();
			await reached(move.reached, "the real manager to switch files without returning to the branch");
			expect(manager.getSessionId()).not.toBe(previousId);
			expect(window.wasInstalled()).toBe(false);
			expect(onPromptDropped).not.toHaveBeenCalled();

			key.resolve();
			if (plain) {
				await reached(plain, "the stale prompt to settle while the manager call is still held");
				expect(await plain).toBeInstanceOf(PromptDroppedError);
				expect(onPromptDropped).toHaveBeenCalledTimes(1);
			} else {
				await reached(session.waitForIdle(), "the failed hidden drain to settle while the manager call is held");
			}
			expect(window.isOpen()).toBe(true);
			expectNoRunInWindow(session, model);
			expect(model.requests).toEqual([]);
			move.release();

			await reached(branched, "the first-entry branch to install the new transcript");
			expect(await branched).toBeUndefined();
			expect(window.wasInstalled()).toBe(true);
			if (!plain) {
				await reached(session.prompt(AFTER), "the next client prompt to run on the empty branch");
				await reached(session.waitForIdle(), "the next client's turn to finish");
				expect(model.texts()).toEqual([[AFTER]]);
			}
			expectNoClaimsInWindow(model);
			await reached(manager.flush(), "both hosts' writes to settle");
			const stale = plain ? LATE : DEFERRED;
			expect(await sessionFileText(previousFile)).not.toContain(stale);
			expect(await sessionFileText(session.sessionFile)).not.toContain(stale);
		},
		30_000,
	);

	it("branch: non-triggering next-turn input sent in the recorder drain rides the next prompt", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window);
		const liveText = "An already streaming run";
		const nextTurn = "Non-triggering input for the next turn";
		const live = holdReply(model, liveText);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, mock: live.mock });
		const running = rejection(session.agent.prompt(userAgentMessage(liveText)));
		await reached(live.reached, "the earlier run to reach the provider before the branch");
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to stop in its recorder drain");
		expect(session.agent.state.isStreaming).toBe(true);

		const sent = session.sendCustomMessage(
			{ customType: "passive-next-turn", content: nextTurn, display: false, attribution: "agent" },
			{ deliverAs: "nextTurn", triggerTurn: false },
		);
		await reached(sent, "the custom input to enter the next-turn queue without starting a run");
		expect(await sent).toBe(false);
		expect(JSON.stringify(session.messages)).not.toContain(nextTurn);
		expect(claims).toEqual(["prompt"]);
		live.release();
		await reached(running, "the earlier run to finish while the drain is held");
		await reached(session.waitForIdle(), "the old run's writes to settle before the branch moves");
		window.release();

		await reached(branched, "the branch to install the new transcript");
		expect(await branched).toBeUndefined();
		expect(await running).toBeUndefined();
		expect(model.requests).toHaveLength(1);
		await reached(session.prompt(AFTER), "the next client prompt to take the passive input");
		await reached(session.waitForIdle(), "the next run to settle");
		expectNoClaimsInWindow(model);
		expect(claims).toEqual(["prompt", "prompt"]);
		expect(model.texts()[1]?.[0]).toBe("Retained");
		expect(model.texts()[1]).toEqual(expect.arrayContaining([AFTER, expect.stringContaining(nextTurn)]));
		await reached(manager.flush(), "the branched file to flush");
		expect(await sessionFileText(session.sessionFile)).toContain(nextTurn);
	}, 30_000);

	it("branch: a nested /btw leaf refusal does not open its parent's barrier", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const outer = holdAfterMove();
		const model = recordingModel(outer);
		const { session } = createTestSession({ sessionManager: manager, ...model.options });
		const nested = Promise.withResolvers<{ window: CommitWindow; outcome: Promise<unknown> }>();
		const unregister = session.registerSessionChangeCallback(() => {
			unregister();
			const window = holdDrainWindow();
			const outcome = rejection(startTransition("branchFromBtw", session, manager.getLeafId()!));
			nested.resolve({ window, outcome });
		});
		const branched = rejection(session.branch(abandoned));
		await reached(outer.reached, "the outer branch to move but not install");
		await reached(nested.promise, "the session change callback to request the nested branch");
		const { window: inner, outcome } = await nested.promise;
		await reached(inner.reached, "the nested branch to close its own barrier");
		manager.appendMessage({ role: "user", content: "Newer", timestamp: 4 });
		inner.release();
		await reached(outcome, "the nested branch to refuse the changed leaf");
		inner.close();
		expect(await outcome).toMatchObject({ message: expect.stringContaining("session changed since /btw started") });
		expect(outer.isOpen()).toBe(true);

		const late = rejection(session.prompt(LATE));
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		outer.release();

		await reached(branched, "the outer branch to install");
		await reached(late, "the prompt valid for the outer branch to finish");
		await reached(session.waitForIdle(), "the session to go idle");
		expectNoClaimsInWindow(model);
		expect(await branched).toBeUndefined();
		expect(await late).toBeUndefined();
		expect(model.texts()).toEqual([["Retained", "Newer", LATE]]);
	}, 30_000);

	it("branch: an ordinary follow-up sent to a parked prompt does not claim in the window", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window);
		// On a tree with no fence, keep the primary run live once it claims so the follow-up still sees busy.
		const live = holdReply(model, LATE);
		const { session, modelRegistry } = createTestSession({ sessionManager: manager, mock: live.mock });
		const apiKey = holdApiKey(modelRegistry);
		const late = rejection(session.prompt(LATE));
		await reached(apiKey.reached, "the primary prompt to hold its setup bracket");
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach the recorder drain");
		apiKey.release();
		await watchWindow(model);
		expect(session.isStreaming).toBe(true);
		await reached(session.followUp(QUEUED), "the later follow-up to enqueue while the primary holds the bracket");
		expect(session.agent.peekFollowUpQueue()).toEqual([expect.objectContaining({ role: "user" })]);
		await watchWindow(model);
		expect(claimsInWindow).not.toContain("continue");
		window.release();
		live.release();

		await reached(branched, "the branch to settle");
		await reached(late, "the primary prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");
		expect(await branched).toBeUndefined();
		expect(await late).toBeUndefined();
		expect(claimsInWindow).not.toContain("continue");
		expect(model.texts().flat()).toContain(QUEUED);
	}, 30_000);
});

describe("AgentSession: branch hooks, edges, and entry fork", () => {
	it("branch: a session_before_branch hook that cancels leaves a prompt and a deferred message to run", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const model = recordingModel(noWindow, ["Cancelled done"]);
		const hook = holdCancellingBranchHook();
		const { session } = await createExtensionSession(hook.extension, {
			sessionManager: manager,
			agent: { convertToLlm },
			...model.options,
		});
		const branched = session.branch(abandoned);
		await reached(hook.reached, "the branch to reach its session_before_branch hook");

		queueDeferredProbe(session);
		await reached(session.waitForIdle(), "the deferred message to finish its own turn before the hook cancels");
		expect(claims).toEqual(["prompt"]);
		const onHookPrompt = session.prompt(LATE);
		await reached(onHookPrompt, "the client prompt to finish while the cancelling hook is still held");
		expect(await onHookPrompt).toBe(true);
		hook.release();
		await reached(branched, "the branch to return cancelled");
		const result = await branched;
		await reached(session.waitForIdle(), "the session to go idle");

		expect(result.cancelled).toBe(true);
		expect(claims).toEqual(["prompt", "prompt"]);
		expect(model.texts().map(texts => texts.at(-1))).toEqual([expect.stringContaining(DEFERRED), LATE]);
		for (const texts of model.texts()) expect(texts.slice(0, 2)).toEqual(["Retained", "Abandoned"]);
	}, 30_000);

	it.each(["custom prompt", "queue-only steer"] as const)(
		"branch: a cancelling before hook lets a %s run before it returns",
		async kind => {
			const { manager, abandoned } = await seededSessionFile();
			const hook = holdCancellingBranchHook();
			const model = recordingModel(noWindow);
			const { session } = await createExtensionSession(hook.extension, {
				sessionManager: manager,
				agent: { convertToLlm },
				...model.options,
			});
			const branched = session.branch(abandoned);
			await reached(hook.reached, "the branch to reach its cancelling hook");
			const admitted = Promise.withResolvers<void>();
			const text = kind === "queue-only steer" ? QUEUED : CUSTOM;
			const sent = session.promptCustomMessage(
				{ customType: "collab-prompt", content: text, display: true, attribution: "user" },
				{
					...(kind === "queue-only steer" ? { queueOnly: true, streamingBehavior: "steer" as const } : {}),
					onPromptAdmitted: admitted.resolve,
				},
			);
			await reached(admitted.promise, `the ${kind} to be admitted with the hook held`);
			await reached(sent, `the ${kind} to settle with the hook held`);
			await reached(session.waitForIdle(), `the ${kind} to finish its turn before the hook returns`);
			expect(await sent).toBe(true);
			expectEdgeTurnOnOldTranscript(kind, model, text);
			hook.release();

			await reached(branched, "the branch to return cancelled");
			expect((await branched).cancelled).toBe(true);
			expectEdgeTurnOnOldTranscript(kind, model, text);
		},
		30_000,
	);

	it("branch: a cancelling before hook lets compaction auto-continue finish before it returns", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const hook = holdCancellingBranchHook();
		const { session, model, modelRegistry } = await autoCompactingSession(manager, noWindow, hook.extension);
		const branched = session.branch(abandoned);
		await reached(hook.reached, "the branch to reach its cancelling hook");
		const { finishSummary, compacted } = await holdAutoCompaction(session);
		const continuing = nextKeyLookup(modelRegistry);
		finishSummary();
		await reached(compacted, "the summary to finish with the hook held");
		expect(await compacted).toBe(false);
		await reached(continuing, "auto-continue to reach its prompt setup");
		await reached(session.waitForIdle(), "auto-continue to finish before the hook returns");
		expect(claims).toEqual(["prompt", "prompt"]);
		expect(model.requests).toHaveLength(2);
		expect(model.texts()[1]).toEqual(expect.arrayContaining([expect.stringContaining(SUMMARY)]));
		hook.release();

		await reached(branched, "the branch to return cancelled");
		expect((await branched).cancelled).toBe(true);
		expect(claims).toEqual(["prompt", "prompt"]);
	}, 30_000);

	it("branch: a prompt a session_before_branch hook sends runs on the old transcript and settles", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const model = recordingModel(noWindow, ["Hook done"]);
		const hooked = Promise.withResolvers<AgentSession>();
		const prompted = Promise.withResolvers<boolean>();
		const { session } = await createExtensionSession(
			api =>
				api.on("session_before_branch", async () => {
					const prompt = (await hooked.promise).prompt(HOOK_TEXT);
					prompted.resolve(prompt);
					await prompt;
				}),
			{ sessionManager: manager, agent: { convertToLlm }, ...model.options },
		);
		hooked.resolve(session);

		const result = await session.branch(abandoned);
		await reached(session.waitForIdle(), "the session to go idle");

		expect(await prompted.promise).toBe(true);
		expect(result.cancelled).toBe(false);
		expect(model.texts()[0]).toEqual(["Retained", "Abandoned", HOOK_TEXT]);
	}, 30_000);

	it("branch: a prompt a session_branch hook sends runs on the new transcript, and the agent and the file agree", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const model = recordingModel(noWindow, ["Hook done"]);
		const hooked = Promise.withResolvers<AgentSession>();
		const prompted = Promise.withResolvers<boolean>();
		const { session } = await createExtensionSession(
			api =>
				api.on("session_branch", async () => {
					const prompt = (await hooked.promise).prompt(HOOK_TEXT);
					prompted.resolve(prompt);
					await prompt;
				}),
			{ sessionManager: manager, agent: { convertToLlm }, ...model.options },
		);
		hooked.resolve(session);

		const result = await session.branch(abandoned);
		await reached(session.waitForIdle(), "the session to go idle");

		expect(await prompted.promise).toBe(true);
		expect(result.cancelled).toBe(false);
		expect(model.texts()[0]).toEqual(["Retained", HOOK_TEXT]);
		expect(JSON.stringify(session.messages)).toContain(HOOK_TEXT);
		expect(answerTexts(session)).toContain("Hook done");
		await manager.flush();
		const fileText = await sessionFileText(session.sessionFile);
		expect(fileText).toContain(HOOK_TEXT);
		expect(fileText).toContain("Hook done");
	}, 30_000);

	it("branch(): skipConversationRestore opens the window before handlers without installing and drops a waiter", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window, ["Hook done"]);
		const inHandler: string[] = [];
		const hooked = Promise.withResolvers<AgentSession>();
		const hookPrompted = Promise.withResolvers<boolean>();
		const staleSettled = Promise.withResolvers<unknown>();
		const { session } = await createExtensionSession(
			api => {
				api.on("session_before_branch", async () => ({ skipConversationRestore: true }));
				api.on("session_branch", async () => {
					// The commit window ended before handlers run, without calling `replaceMessagesFromSessionContext`.
					window.close();
					inHandler.push(JSON.stringify((await hooked.promise).messages));
					// Wait for the parked client's reservation to settle before sending the hook's own prompt.
					await reached(staleSettled.promise, "the stale prompt to drop before the hook sends its prompt");
					const prompt = (await hooked.promise).prompt(HOOK_TEXT);
					hookPrompted.resolve(prompt);
					await prompt;
				});
			},
			{ sessionManager: manager, agent: { convertToLlm }, ...model.options },
		);
		hooked.resolve(session);
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");

		const late = rejection(session.prompt(LATE, { throwOnDrop: true }));
		staleSettled.resolve(late);
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(transitioned, "the branch to settle");
		await reached(late, "the dropped prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(window.wasInstalled()).toBe(false);
		expect(await hookPrompted.promise).toBe(true);
		expect(inHandler.join("")).toContain("Abandoned");
		expect(model.texts()).toEqual([["Retained", "Abandoned", HOOK_TEXT]]);
		expect(dropped).toContain(LATE);
		expect(await late).toBeInstanceOf(PromptDroppedError);
		await manager.flush();
		expect(await sessionFilesText()).not.toContain(LATE);
	}, 30_000);

	it.each(EDGE_WAITERS)(
		"branch: a pre-switch throw lets a waiting %s run on the old transcript",
		async kind => {
			const { manager, abandoned } = await seededSessionFile();
			const failure = new Error("Recorder drain failed before the session switch");
			const window = holdDrainWindow({ stopAfterDrain: failure });
			const model = recordingModel(window);
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				...model.options,
			});
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to reach its recorder drain");
			const { outcome, text } = await parkEdgeWaiter(kind, session, model, modelRegistry);
			window.release();

			await reached(branched, "the failing branch to settle");
			await reached(outcome, "the waiting turn to settle after the throw");
			await reached(session.waitForIdle(), "the session to go idle");
			expectNoClaimsInWindow(model);
			expect(await branched).toBe(failure);
			expect(await outcome).toBe(kind === "hidden turn" ? undefined : true);
			expectEdgeTurnOnOldTranscript(kind, model, text);
		},
		30_000,
	);

	it.each(EDGE_WAITERS)(
		"branch: a post-switch throw drops a waiting %s from before the move",
		async kind => {
			const { manager, abandoned } = await seededSessionFile();
			const window = holdDrainWindow();
			const model = recordingModel(window);
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				...model.options,
			});
			const failure = new Error("Memory reset failed after the session switch");
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
				window.close();
				throw failure;
			});
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to reach its recorder drain");
			const { outcome, text, onPromptDropped } = await parkEdgeWaiter(kind, session, model, modelRegistry);
			window.release();

			await reached(branched, "the failing branch to settle");
			await reached(outcome, "the dropped waiter to settle");
			await reached(session.waitForIdle(), "the session to go idle");
			expectNoClaimsInWindow(model);
			expect(await branched).toBe(failure);
			if (kind === "plain prompt") expect(await outcome).toBeInstanceOf(PromptDroppedError);
			else expect(await outcome).toBe(kind === "hidden turn" ? undefined : false);
			expect(dropped).toEqual(kind === "plain prompt" ? [text] : []);
			if (kind !== "hidden turn") expect(onPromptDropped).toHaveBeenCalledTimes(1);
			expect(model.requests).toEqual([]);

			await reached(session.prompt(AFTER), "a prompt after the throw to run");
			await reached(session.waitForIdle(), "the session to go idle after the next prompt");
			expect(model.texts()[0]?.at(-1)).toBe(AFTER);
			expect(JSON.stringify(model.texts())).not.toContain(text);
			expect(claims).toEqual(["prompt"]);
			await reached(manager.flush(), "the session to flush");
			expect(await sessionFilesText()).not.toContain(text);
		},
		30_000,
	);

	it.each(["before", "after"] as const)(
		"branch: compaction auto-continue settles when the branch throws %s the session switch",
		async when => {
			const { manager, abandoned } = await seededSessionFile();
			const failure = new Error(`Branch failed ${when} the session switch`);
			const window = holdDrainWindow(when === "before" ? { stopAfterDrain: failure } : undefined);
			const { session, model, modelRegistry, finishSummary, compacted } = await summarizingSession(manager, window);
			if (when === "after") {
				vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
					window.close();
					throw failure;
				});
			}
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to reach its recorder drain");
			const continuing = nextKeyLookup(modelRegistry);
			finishSummary();
			await reached(compacted, "the compaction summary to finish inside the window");
			expect(await compacted).toBe(false);
			await reached(continuing, "compaction auto-continue to reach its prompt setup");
			await watchWindow(model);
			expectNoRunInWindow(session, model);
			expect(session.isStreaming).toBe(true);
			window.release();

			await reached(branched, "the branch to throw");
			await reached(session.waitForIdle(), "compaction auto-continue to settle after the throw");
			expect(await branched).toBe(failure);
			expectNoClaimsInWindow(model);
			if (when === "before") {
				expect(claims).toEqual(["prompt", "prompt"]);
				expect(model.requests).toHaveLength(2);
				expect(model.texts()[1]).toEqual(expect.arrayContaining([expect.stringContaining(SUMMARY)]));
			} else {
				expect(claims).toEqual(["prompt"]);
				expect(model.requests).toHaveLength(1);
			}
		},
		30_000,
	);

	it.each(EDGE_WAITERS)(
		"branchFromBtw: a leaf refusal lets a waiting %s run on the old transcript",
		async kind => {
			const { manager, abandoned } = await seededSessionFile();
			const gate = holdLeafRefusalWindow();
			const model = recordingModel(gate);
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				...model.options,
			});
			const branched = rejection(startTransition("branchFromBtw", session, abandoned));
			await reached(gate.reached, "/btw to reach its recorder drain");
			manager.appendMessage({ role: "user", content: "Newer", timestamp: 4 });
			const { outcome, text } = await parkEdgeWaiter(kind, session, model, modelRegistry);
			gate.release();

			await reached(branched, "/btw to reject at its leaf check");
			await reached(outcome, "the waiting turn to settle after the refusal");
			await reached(session.waitForIdle(), "the session to go idle");
			expectNoClaimsInWindow(model);
			expect(await branched).toMatchObject({
				message: expect.stringContaining("session changed since /btw started"),
			});
			expect(await outcome).toBe(kind === "hidden turn" ? undefined : true);
			expectEdgeTurnOnOldTranscript(kind, model, text);
		},
		30_000,
	);

	it("branchFromBtw: a leaf refusal lets waiting compaction auto-continue run", async () => {
		const { manager } = await seededSessionFile();
		const window = holdLeafRefusalWindow();
		const { session, model, modelRegistry } = await autoCompactingSession(manager, window);
		const leaf = manager.getLeafId()!;
		const branched = rejection(startTransition("branchFromBtw", session, leaf));
		await reached(window.reached, "/btw to pass its idle checks and reach the recorder drain");
		const { finishSummary, compacted } = await holdAutoCompaction(session);
		const continuing = nextKeyLookup(modelRegistry);
		finishSummary();
		await reached(compacted, "the held compaction to finish and rewrite the leaf");
		expect(await compacted).toBe(false);
		expect(manager.getLeafId()).not.toBe(leaf);
		await reached(continuing, "auto-continue to reach its prompt setup before the leaf check");
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		expect(session.isStreaming).toBe(true);
		window.release();

		await reached(branched, "/btw to reject at its leaf check");
		await reached(session.waitForIdle(), "auto-continue to finish after the refusal");
		expect(await branched).toMatchObject({
			message: expect.stringContaining("session changed since /btw started"),
		});
		expectNoClaimsInWindow(model);
		expect(claims).toEqual(["prompt", "prompt"]);
		expect(model.requests).toHaveLength(2);
		expect(model.texts()[1]).toEqual(expect.arrayContaining([expect.stringContaining(SUMMARY)]));
	}, 30_000);

	it("fork: a prompt sent while an entry fork drains its recorders is handed back and starts no turn", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window, ["Late done"]);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, ...model.options });
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const previousSessionFile = session.sessionFile;
		const forked = rejection(session.fork(abandoned));
		await reached(window.reached, "the entry fork to reach its recorder drain");

		const late = rejection(session.prompt(LATE, { throwOnDrop: true }));
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		window.release();

		await reached(forked, "the entry fork to settle");
		await reached(late, "the dropped prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await forked).toBeUndefined();
		expect(model.requests).toEqual([]);
		expect(answerTexts(session)).not.toContain("Late done");
		expect(dropped).toContain(LATE);
		expect(await late).toBeInstanceOf(PromptDroppedError);
		await manager.flush();
		expect(await sessionFileText(previousSessionFile)).not.toContain(LATE);
		expect(await sessionFileText(session.sessionFile)).not.toContain(LATE);
	}, 30_000);
});

describe("AgentSession: aborting and cancelling fenced waits at the closed window", () => {
	it.each(["newSession", "switchSession", "abortForRewind"] as const)(
		"branch: %s() drops prompts waiting at the closed window, and returns",
		async call => {
			const { manager, abandoned } = await seededSessionFile();
			const parent = call === "abortForRewind" ? undefined : holdDrainForNestedTransition();
			const window = parent?.window ?? holdDrainWindow();
			const model = recordingModel(window, ["Late done"]);
			const { session } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				...model.options,
			});
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			const target = call === "switchSession" ? await targetSessionFile() : undefined;
			const transitioned = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to reach its recorder drain");

			const firstAdmitted = Promise.withResolvers<void>();
			const first = rejection(session.prompt(LATE, { onPromptAdmitted: firstAdmitted.resolve }));
			await reached(firstAdmitted.promise, "the first prompt to enter setup");
			await watchWindow(model);
			expectNoRunInWindow(session, model);

			const onPromptQueued = vi.fn();
			const second = session.promptCustomMessage(
				{ customType: "collab-prompt", content: AFTER, display: true, attribution: "user" },
				{ queueOnly: true, streamingBehavior: "steer", onPromptQueued },
			);
			const secondError = rejection(second);
			await watchWindow(model);
			expectNoRunInWindow(session, model);
			expect(onPromptQueued).not.toHaveBeenCalled();

			expect(dropped).toEqual([]);
			const change = () =>
				call === "abortForRewind"
					? session.abortForRewind()
					: call === "newSession"
						? session.newSession()
						: session.switchSession(target!);
			const called = parent?.run(change) ?? rejection(change());
			await reached(called, `${call}() to return before the branch releases its barrier`);
			await reached(first, `the first parked prompt to settle on ${call}()`);
			await reached(secondError, `the parked queue-only prompt to settle on ${call}()`);
			expect(window.isOpen()).toBe(true);
			// A custom prompt with no held follow-ups does not report to the host on ordinary abort.
			expect(dropped).toEqual([LATE]);
			window.release();

			await reached(transitioned, "the branch to settle");
			await reached(session.waitForIdle(), "the session to go idle");

			expectNoClaimsInWindow(model);
			expect(await transitioned).toBe(parent?.stopped);
			expect(await called).toBe(parent ? true : undefined);
			expect(await first).toBeUndefined();
			expect(await secondError).toBeUndefined();
			expect(await second).toBe(false);
			expect(onPromptQueued).not.toHaveBeenCalled();
			expect(model.requests).toEqual([]);
		},
		30_000,
	);

	it.each(["image preparation", "deferred admission"] as const)(
		"branch: rewind drops a queue-only prompt whose %s ends after the abort wake",
		async phase => {
			const { manager, abandoned } = await seededSessionFile();
			const window = holdDrainWindow();
			const model = recordingModel(window);
			const { session } = createTestSession({ sessionManager: manager, ...model.options });
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to reach its recorder drain");

			const plain = rejection(session.prompt(LATE));
			await watchWindow(model);
			expectNoRunInWindow(session, model);
			expect(session.isStreaming).toBe(true);
			expect(dropped).toEqual([]);

			const preparing = Promise.withResolvers<void>();
			const prepared = Promise.withResolvers<void>();
			holds.push(prepared.resolve);
			if (phase === "image preparation") {
				const normalize = imageLoading.normalizeModelContextImages;
				vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (images, options) => {
					preparing.resolve();
					await prepared.promise;
					return normalize(images, options);
				});
			} else {
				session.setDeferredExtensionLoader(async () => {
					preparing.resolve();
					await prepared.promise;
				});
			}
			const onPromptQueued = vi.fn();
			const queued = session.promptCustomMessage(
				{
					customType: "collab-prompt",
					content: [
						{ type: "text", text: QUEUED },
						{ type: "image", data: PIXEL_PNG, mimeType: "image/png" },
					],
					display: true,
					attribution: "user",
				},
				{ queueOnly: true, streamingBehavior: "steer", onPromptQueued },
			);
			const queueError = rejection(queued);
			await reached(preparing.promise, `the queue-only prompt to enter ${phase}`);
			expect(session.hasAdmittedSubmission).toBe(true);
			expect(onPromptQueued).not.toHaveBeenCalled();

			const rewound = rejection(session.abortForRewind());
			await reached(plain, "abort to wake and drop the parked plain prompt");
			expect(await plain).toBeUndefined();
			expect(dropped).toEqual([LATE]);
			prepared.resolve();
			await reached(rewound, "rewind to return while the branch still holds its barrier");
			await reached(queueError, "the queue-only prompt to settle");
			expect(window.isOpen()).toBe(true);
			expect(await rewound).toBeUndefined();
			expect(await queueError).toBeUndefined();
			expect(await queued).toBe(false);
			expect(onPromptQueued).not.toHaveBeenCalled();
			expect(session.agent.peekSteeringQueue()).toEqual([]);
			window.release();

			await reached(branched, "the branch to settle");
			await reached(session.waitForIdle(), "the session to go idle");
			expect(await branched).toBeUndefined();
			expectNoClaimsInWindow(model);
			expect(model.requests).toEqual([]);
		},
		30_000,
	);

	it("branch: dispose() ends the wait of a prompt the window holds, and both settle", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window, ["Late done"]);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, ...model.options });
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");

		const late = rejection(session.prompt(LATE));
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		// Disposal ends the parked prompt's wait while the window is still held.
		const disposed = rejection(session.dispose());
		await reached(late, "the parked prompt to settle when the session is disposed");
		window.release();
		await reached(disposed, "dispose() to return");
		await reached(transitioned, "the branch to settle");

		expectNoClaimsInWindow(model);
		expect(model.requests).toEqual([]);
		expect(await disposed).toBeUndefined();
		expect(dropped).toContain(LATE);
	}, 30_000);

	it.each(["newSession", "switchSession"] as const)(
		"branch: %s() drops both of the session's own turns waiting at the closed window, and returns",
		async call => {
			const { manager, abandoned } = await seededSessionFile();
			const parent = holdDrainForNestedTransition();
			const { window } = parent;
			const { session, model, modelRegistry, finishSummary, compacted } = await summarizingSession(manager, window);
			const target = call === "switchSession" ? await targetSessionFile() : undefined;
			const transitioned = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to reach its recorder drain");

			const continuing = nextKeyLookup(modelRegistry);
			finishSummary();
			await reached(compacted, "the held compaction to finish inside the window");
			expect(await compacted).toBe(false);
			await reached(continuing, "the compaction auto-continue to reach its prompt setup");
			await watchWindow(model);
			expectNoRunInWindow(session, model);
			expect(session.isStreaming).toBe(true);
			await parkHiddenTurn(session, model, modelRegistry);
			const called = parent.run(() =>
				call === "newSession" ? session.newSession() : session.switchSession(target!),
			);
			await reached(called, `${call}() to drain the tasks and return while the branch is held`);
			expect(await called).toBe(true);
			await reached(session.waitForIdle(), "both parked tasks to finish while the branch is held");
			expect(window.isOpen()).toBe(true);
			expect(model.requests).toHaveLength(1);
			window.release();

			await reached(transitioned, "the branch to settle");
			await reached(session.waitForIdle(), "the session to go idle");

			expectNoClaimsInWindow(model);
			expect(await transitioned).toBe(parent.stopped);
			expect(model.requests).toHaveLength(1);
			expect(JSON.stringify(session.messages)).not.toContain(DEFERRED);
			await manager.flush();
			expect(await sessionFilesText()).not.toContain(DEFERRED);
		},
		30_000,
	);

	it("branchFromBtw: a turn of the session's own waiting at its window does not stall it", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window, ["Deferred done"]);
		const { session } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			...model.options,
		});
		const btw = rejection(startTransition("branchFromBtw", session, abandoned));
		await reached(window.reached, "/btw to reach its recorder drain");

		queueDeferredProbe(session);
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		const released = performance.now();
		window.release();

		await reached(btw, "/btw to return with no timeout");
		const elapsed = performance.now() - released;
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await btw).toBeUndefined();
		expect(elapsed).toBeLessThan(4_000);
		expect(model.requests).toEqual([]);
	}, 30_000);

	it("branchFromBtw: its post-prompt drain cancels a task already waiting at a branch barrier", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const parent = holdDrainForNestedTransition();
		const { window } = parent;
		const model = recordingModel(window);
		const inBtwHook = Promise.withResolvers<void>();
		const leaveBtwHook = Promise.withResolvers<void>();
		holds.push(leaveBtwHook.resolve);
		const { session, modelRegistry } = await createExtensionSession(
			api => {
				api.on("session_before_branch", async event => {
					if (event.reason !== "btw") return;
					inBtwHook.resolve();
					await leaveBtwHook.promise;
				});
			},
			{ sessionManager: manager, agent: { convertToLlm }, ...model.options },
		);
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the outer branch to reach its recorder drain");
		const btw = parent.run(() => startTransition("branchFromBtw", session, abandoned));
		await reached(inBtwHook.promise, "/btw to pass its initial idle check before a task starts");
		await parkHiddenTurn(session, model, modelRegistry);
		leaveBtwHook.resolve();

		await reached(btw, "/btw to drain the fenced task and return before the outer barrier opens");
		expect(await btw).toMatchObject({ cancelled: false });
		expect(window.isOpen()).toBe(true);
		await reached(session.waitForIdle(), "the cancelled task to finish while the branch is held");
		expectNoRunInWindow(session, model);
		window.release();

		await reached(branched, "the outer branch to settle");
		expect(await branched).toBe(parent.stopped);
		expectNoClaimsInWindow(model);
		expect(model.texts()).toEqual([]);
		await reached(manager.flush(), "the session to flush");
		expect(await sessionFilesText()).not.toContain(DEFERRED);
	}, 30_000);
});

describe("AgentSession: a run that is live at the commit", () => {
	// A live run is out of the fence's scope: its one request goes out on the transcript the branch replaces, nothing
	// starts inside the window, and its answer stays in the previous session file.
	it.each(["started before the branch", "started by a prompt in the hook period"] as const)(
		"branch: a run %s keeps its one request and its answer on the replaced transcript",
		async start => {
			const { manager, abandoned } = await seededSessionFile();
			const window = holdDrainWindow();
			const model = recordingModel(window, ["Live done"]);
			const streaming = Promise.withResolvers<void>();
			const answerNow = Promise.withResolvers<void>();
			let first = true;
			const options: TestSessionOptions = {
				sessionManager: manager,
				agent: { convertToLlm },
				mock: {
					handler: async (context: Context) => {
						const response = model.answer(context);
						if (first) {
							first = false;
							streaming.resolve();
							await answerNow.promise;
						}
						return response;
					},
				},
			};
			let live: Promise<unknown> | undefined;
			const hooked = Promise.withResolvers<AgentSession>();
			const { session } =
				start === "started before the branch"
					? createTestSession(options)
					: await createExtensionSession(
							api =>
								api.on("session_before_branch", async () => {
									// Not awaited: the run is still live when the branch commits.
									live = rejection((await hooked.promise).prompt(HOOK_TEXT));
									await reached(streaming.promise, "the hook prompt run to reach the model");
								}),
							options,
						);
			hooked.resolve(session);
			const previousSessionFile = session.sessionFile;
			const answerRecorded = Promise.withResolvers<void>();
			const appendMessage = manager.appendMessage.bind(manager);
			vi.spyOn(manager, "appendMessage").mockImplementation(message => {
				const id = appendMessage(message);
				if (message.role === "assistant" && messageTexts([message]).includes("Live done")) {
					answerRecorded.resolve();
				}
				return id;
			});
			if (start === "started before the branch") {
				live = rejection(session.prompt("Live run"));
				await reached(streaming.promise, "the live run to reach the model");
			}

			const transitioned = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to reach its recorder drain");
			answerNow.resolve();
			// The branch goes on only once the answer is recorded, while the manager still writes the previous file.
			await reached(answerRecorded.promise, "the live answer to be recorded before the branch moves");
			expect(manager.getSessionFile()).toBe(previousSessionFile);
			await watchWindow(model);
			window.release();

			await reached(transitioned, "the branch to settle");
			if (!live) throw new Error("Expected the live run to have started");
			await reached(live, "the live run to settle");
			await reached(session.waitForIdle(), "the session to go idle");
			expect(await transitioned).toBeUndefined();
			expect(await live).toBeUndefined();
			expect(model.requests).toHaveLength(1);
			expect(model.texts()[0]?.slice(0, 2)).toEqual(["Retained", "Abandoned"]);
			expect(model.texts()[0]?.at(-1)).toBe(start === "started before the branch" ? "Live run" : HOOK_TEXT);
			expectNoClaimsInWindow(model);
			await manager.flush();
			expect(await sessionFileText(previousSessionFile)).toContain("Live done");
			expect(await sessionFileText(session.sessionFile)).not.toContain("Live done");
		},
		30_000,
	);
});

describe("AgentSession: with throwOnDrop, a prompt a branch drops before it reaches the agent rejects", () => {
	const image = { type: "image" as const, data: PIXEL_PNG, mimeType: "image/png" };
	const collabPrompt = (content: string) => ({
		customType: "collab-prompt",
		content,
		display: true,
		attribution: "user" as const,
	});

	/** The options each row sends its prompt with. */
	interface DropOptions {
		throwOnDrop: true;
		onPromptDropped: () => void;
	}

	/** A prompt that stops before one of its branch-drop exits while a whole branch runs. */
	interface HeldDrop {
		title: string;
		/** The text of the prompt the branch drops. */
		text: string;
		/** Stops the prompt before the exit until `release()`. */
		hold: (session: AgentSession, modelRegistry: ModelRegistry) => { reached: Promise<void>; release: () => void };
		send: (session: AgentSession, options: DropOptions) => Promise<boolean>;
	}

	/** Holds the first image normalization until `release()`, then lets the real one run. */
	function holdFirstImageNormalization() {
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		holds.push(resume.resolve);
		const normalize = imageLoading.normalizeModelContextImages;
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (images, options) => {
			entered.resolve();
			await resume.promise;
			return normalize(images, options);
		});
		return { reached: entered.promise, release: resume.resolve };
	}

	it("a failed first-entry branch does not mark a later image-preparation abort as a branch drop", async () => {
		const { manager, retained } = await seededSessionFile();
		const model = recordingModel(noWindow);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, ...model.options });
		const oldId = manager.getSessionId();
		const admission = holdOneDeferredAdmission(session);
		const dropped = vi.fn((_prompt: DroppedPrompt) => {});
		const onPromptDropped = vi.fn();
		session.setPromptDropped(dropped);
		const sent = session.prompt(LATE, { images: [image], onPromptDropped });
		const sendError = rejection(sent);
		await reached(admission.reached, "the prompt to take its branch stamp and wait in admission");

		const failure = new Error("Cannot close the old session writer");
		const newSession = vi.spyOn(manager, "newSession").mockRejectedValueOnce(failure);
		const branched = rejection(session.branch(retained));
		await reached(branched, "the first-entry branch to fail");
		expect(await branched).toBe(failure);
		expect(newSession).toHaveBeenCalledTimes(1);
		expect(manager.getSessionId()).toBe(oldId);

		const preparing = holdFirstImageNormalization();
		admission.release();
		await reached(preparing.reached, "the prompt to prepare its image after the failed branch");
		await reached(session.abort(), "the abort to settle");
		preparing.release();

		await reached(sendError, "the aborted prompt to settle");
		expect(await sendError).toBeUndefined();
		expect(await sent).toBe(true);
		expect(model.requests).toEqual([]);
		expect({
			reports: dropped.mock.calls.map(([prompt]) => prompt.branchDropped),
			callbacks: onPromptDropped.mock.calls.length,
		}).toEqual({ reports: [undefined], callbacks: 0 });
		expect(dropped).toHaveBeenCalledWith(expect.objectContaining({ text: LATE }));
	}, 30_000);

	it("a first-entry branch marks a prompt its bump drops in setup before the switch", async () => {
		const { manager, retained } = await seededSessionFile();
		const model = recordingModel(noWindow);
		const { session, modelRegistry } = createTestSession({ sessionManager: manager, ...model.options });
		const oldId = manager.getSessionId();
		const key = holdNextKeyLookup(modelRegistry);
		const dropped = vi.fn();
		const onPromptDropped = vi.fn();
		session.setPromptDropped(dropped);
		const sent = rejection(session.prompt(LATE, { throwOnDrop: true, onPromptDropped }));
		await reached(key.reached, "the prompt to reach its key lookup in setup");

		const move = holdBeforeFirstEntryMove(manager);
		const branched = rejection(session.branch(retained));
		await reached(move.reached, "the branch to bump the generation before the manager switches");
		key.release();

		await reached(sent, "the prompt to drop while the manager is held");
		expect(await sent).toBeInstanceOf(PromptDroppedError);
		expect(manager.getSessionId()).toBe(oldId);
		expect(dropped).toHaveBeenCalledTimes(1);
		expect(dropped).toHaveBeenCalledWith(expect.objectContaining({ text: LATE, branchDropped: true }));
		expect(onPromptDropped).toHaveBeenCalledTimes(1);
		expect(model.requests).toEqual([]);
		move.release();
		await reached(branched, "the branch to finish");
		expect(await branched).toBeUndefined();
	}, 30_000);

	const heldDrops: HeldDrop[] = [
		{
			title: "a custom prompt held in admission rejects at its first branch check",
			text: CUSTOM,
			hold: session => holdOneDeferredAdmission(session),
			send: (session, options) => session.promptCustomMessage(collabPrompt(CUSTOM), options),
		},
		{
			title: "a queue-only steer rejects when the fence of its enqueue drops it after its image preparation",
			text: QUEUED,
			hold: () => holdFirstImageNormalization(),
			send: (session, options) =>
				session.promptCustomMessage(
					{ ...collabPrompt(QUEUED), content: [{ type: "text", text: QUEUED }, image] },
					{ ...options, queueOnly: true, streamingBehavior: "steer" },
				),
		},
		{
			title: "a skill prompt with an image rejects at the branch check after its image preparation",
			text: CUSTOM,
			hold: () => holdFirstImageNormalization(),
			send: (session, options) =>
				session.promptCustomMessage(
					{
						customType: SKILL_PROMPT_MESSAGE_TYPE,
						content: [{ type: "text", text: CUSTOM }, image],
						display: true,
						attribution: "user",
					},
					options,
				),
		},
		{
			title: "a custom prompt held in turn setup rejects when its setup resumes",
			text: CUSTOM,
			hold: (_session, modelRegistry) => holdNextKeyLookup(modelRegistry),
			send: (session, options) => session.promptCustomMessage(collabPrompt(CUSTOM), options),
		},
		{
			title: "a custom prompt rejects when the branch drops it while its follow-ups are prepared",
			text: CUSTOM,
			// A text follow-up's preparation normalizes no image, but it makes the first normalization call.
			hold: () => holdFirstImageNormalization(),
			send: (session, options) =>
				session.promptCustomMessage(collabPrompt(CUSTOM), { ...options, followUps: ["The unsent follow-up"] }),
		},
		{
			title: "a plain prompt with an image rejects at the branch check after its image preparation",
			text: LATE,
			hold: () => holdFirstImageNormalization(),
			send: (session, options) => session.prompt(LATE, { ...options, images: [image] }),
		},
	];

	it.each(heldDrops)(
		"branch: $title",
		async ({ text, hold, send }) => {
			const { manager, abandoned } = await seededSessionFile();
			const model = recordingModel(noWindow);
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				...model.options,
			});
			const held = hold(session, modelRegistry);
			const onPromptDropped = vi.fn();
			const sent = rejection(send(session, { throwOnDrop: true, onPromptDropped }));
			await reached(held.reached, "the prompt to stop before its exit");
			const branched = session.branch(abandoned);
			await reached(branched, "the branch to replace the transcript while the prompt is held");
			expect((await branched).cancelled).toBe(false);
			expect(onPromptDropped).not.toHaveBeenCalled();
			held.release();

			await reached(sent, "the dropped prompt to settle");
			await reached(session.waitForIdle(), "the session to go idle");
			expect(await sent).toBeInstanceOf(PromptDroppedError);
			expect(onPromptDropped).toHaveBeenCalledTimes(1);
			expect(claims).toEqual([]);
			expect(model.requests).toEqual([]);
			expect(JSON.stringify(session.getQueuedMessages())).not.toContain(text);
			expect(JSON.stringify(session.messages)).not.toContain(text);
		},
		30_000,
	);

	it("branch: a custom prompt waiting at the closed window rejects when its claim drops it", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, ...model.options });
		const atClaim = Promise.withResolvers<void>();
		observeClaimPreparation(() => atClaim.resolve());
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");

		const onPromptDropped = vi.fn();
		const sent = rejection(session.promptCustomMessage(collabPrompt(LATE), { throwOnDrop: true, onPromptDropped }));
		await reached(atClaim.promise, "the custom prompt to reach its claim while the window is open");
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		expect(onPromptDropped).not.toHaveBeenCalled();
		window.release();

		await reached(transitioned, "the branch to settle");
		await reached(sent, "the dropped custom prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");
		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(await sent).toBeInstanceOf(PromptDroppedError);
		expect(onPromptDropped).toHaveBeenCalledTimes(1);
		expect(model.requests).toEqual([]);
	}, 30_000);

	it("branch: a plain prompt rejects when the branch drops it while it authorizes a named secret", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const model = recordingModel(noWindow);
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const vaultDir = harnessDir().path();
		const { session } = createTestSession({
			sessionManager: manager,
			settings,
			agent: { convertToLlm },
			...model.options,
			config: { secrets: new SessionSecrets(settings, vaultDir, () => vaultDir, vaultDir) },
		});
		const secretId = "deploy-key";
		await reached(session.registerNamedSecret(secretId, "synthetic-deploy-value"), "the named secret to register");
		// The typed `@s:` reference makes input preparation await its authorization, before the prompt's later checks.
		const authorized = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		holds.push(resume.resolve);
		const activate = session.activateNamedSecret.bind(session);
		vi.spyOn(session, "activateNamedSecret").mockImplementationOnce(async id => {
			const atom = await activate(id);
			authorized.resolve();
			await resume.promise;
			return atom;
		});
		const onPromptDropped = vi.fn();
		const sent = rejection(session.prompt(`Deploy with @s:${secretId}`, { throwOnDrop: true, onPromptDropped }));
		await reached(authorized.promise, "the prompt to authorize its named secret");
		const branched = session.branch(abandoned);
		await reached(branched, "the branch to replace the transcript while the prompt is held");
		expect((await branched).cancelled).toBe(false);
		resume.resolve();

		await reached(sent, "the dropped prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");
		expect(await sent).toBeInstanceOf(PromptDroppedError);
		expect(onPromptDropped).toHaveBeenCalledTimes(1);
		expect(claims).toEqual([]);
		expect(model.requests).toEqual([]);
	}, 30_000);

	it("branch: a steer with an image rejects when the branch drops it while queued behind a live run", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const liveText = "A run that streams across the branch";
		const model = recordingModel(noWindow, ["Live done"]);
		const live = holdReply(model, liveText);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, mock: live.mock });
		const running = rejection(session.agent.prompt(userAgentMessage(liveText)));
		await reached(live.reached, "the live run to reach the model before the branch");
		// Behind a live run a steer prepares its image while it queues, after the prompt's own branch check.
		const preparing = holdFirstImageNormalization();
		const onPromptDropped = vi.fn();
		const steer = rejection(
			session.prompt(LATE, { images: [image], streamingBehavior: "steer", throwOnDrop: true, onPromptDropped }),
		);
		await reached(preparing.reached, "the steer to prepare its image behind the live run");
		const branched = session.branch(abandoned);
		await reached(branched, "the branch to replace the transcript while the run streams");
		expect((await branched).cancelled).toBe(false);
		expect(session.isStreaming).toBe(true);
		preparing.release();

		await reached(steer, "the dropped steer to settle");
		expect(await steer).toBeInstanceOf(PromptDroppedError);
		expect(onPromptDropped).toHaveBeenCalledTimes(1);
		expect(session.getQueuedMessages().steering).toEqual([]);
		live.release();
		await reached(running, "the live run to finish");
		await reached(session.waitForIdle(), "the session to go idle");
		expect(JSON.stringify(model.texts())).not.toContain(LATE);
	}, 30_000);

	it.each(["the cost cap refuses", "an abort drops"] as const)(
		"without a branch: a custom prompt %s in setup still resolves false and reports no branch drop",
		async cause => {
			const { manager } = await seededSessionFile();
			const model = recordingModel(noWindow);
			// Spend past the cap: the turn setup refuses the prompt before any model request.
			const costGate =
				cause === "the cost cap refuses"
					? new CostGate(Settings.isolated({ "session.maxCost": 1 }), 2, () => {})
					: undefined;
			const { session, modelRegistry } = createTestSession({
				sessionManager: manager,
				agent: { convertToLlm },
				...model.options,
				config: costGate ? { costGate } : undefined,
			});
			const key = cause === "an abort drops" ? holdNextKeyLookup(modelRegistry) : undefined;
			const onPromptDropped = vi.fn();
			const sent = session.promptCustomMessage(collabPrompt(CUSTOM), { throwOnDrop: true, onPromptDropped });
			const error = rejection(sent);
			if (key) {
				await reached(key.reached, "the custom prompt to reach its API key in setup");
				await reached(session.abort(), "the abort to settle");
				key.release();
			}

			await reached(error, "the dropped custom prompt to settle");
			expect(await error).toBeUndefined();
			expect(await sent).toBe(false);
			expect(onPromptDropped).not.toHaveBeenCalled();
			expect(model.requests).toEqual([]);
		},
		30_000,
	);

	/** A user-invoked skill prompt carrying an image, as a `/skill:` command sends it. */
	const skillWithImage = {
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content: [{ type: "text" as const, text: CUSTOM }, image],
		display: true,
		attribution: "user" as const,
	};

	/** Holds a branch in its window while a plain prompt waits at its claim; no agent run streams. */
	async function parkedPromptAtWindow() {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, ...model.options });
		const atClaim = Promise.withResolvers<void>();
		observeClaimPreparation(() => atClaim.resolve());
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");
		const parked = rejection(session.prompt(LATE));
		await reached(atClaim.promise, "the plain prompt to reach its claim while the window is open");
		// The session looks busy only because of the parked prompt.
		expect(session.isStreaming).toBe(true);
		expect(session.agent.state.isStreaming).toBe(false);
		return { session, model, window, transitioned, parked };
	}

	/** A steer or follow-up a client sends while the session is busy. */
	interface QueuedSend {
		title: string;
		send: (session: AgentSession, options: DropOptions) => Promise<boolean>;
	}

	const sendsBehindParkedPrompt: QueuedSend[] = [
		{
			title: "a steer",
			send: (session, options) => session.prompt(QUEUED, { ...options, streamingBehavior: "steer" }),
		},
		{
			title: "a follow-up",
			send: (session, options) => session.prompt(QUEUED, { ...options, streamingBehavior: "followUp" }),
		},
		{
			title: "a user custom steer",
			send: (session, options) =>
				session.promptCustomMessage(collabPrompt(QUEUED), { ...options, streamingBehavior: "steer" }),
		},
	];

	it.each(sendsBehindParkedPrompt)(
		"branch: $title sent while a plain prompt waits at the closed window rejects, and no run delivers it",
		async ({ send }) => {
			const { session, model, window, transitioned, parked } = await parkedPromptAtWindow();
			const onPromptDropped = vi.fn();
			const sent = rejection(send(session, { throwOnDrop: true, onPromptDropped }));
			await watchWindow(model);
			const inWindow = session.getQueuedMessages();
			window.release();

			await reached(transitioned, "the branch to settle");
			await reached(parked, "the parked prompt to settle");
			await reached(sent, "the steer or follow-up to settle");
			await reached(session.waitForIdle(), "the session to go idle");
			expect(await transitioned).toBeUndefined();
			// One record: where the message waited in the window, and every request that reached the model.
			expect({
				queuedInWindow: [...inWindow.steering, ...inWindow.followUp],
				requests: model.texts(),
				sent: await sent,
				onPromptDropped: onPromptDropped.mock.calls.length,
			}).toEqual({ queuedInWindow: [], requests: [], sent: expect.any(PromptDroppedError), onPromptDropped: 1 });
			expect(session.agent.peekSteeringQueue()).toEqual([]);
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
		},
		30_000,
	);

	it("branch: a skill steer whose image preparation spans the branch behind a live run rejects", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const liveText = "A run that streams across the branch";
		const model = recordingModel(noWindow, ["Live done"]);
		const live = holdReply(model, liveText);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, mock: live.mock });
		const running = rejection(session.agent.prompt(userAgentMessage(liveText)));
		await reached(live.reached, "the live run to reach the model before the branch");
		// Not queue-only: behind a live run the steer prepares its image in its queue helper, after its branch checks.
		const preparing = holdFirstImageNormalization();
		const onPromptDropped = vi.fn();
		const steer = rejection(
			session.promptCustomMessage(skillWithImage, {
				streamingBehavior: "steer",
				throwOnDrop: true,
				onPromptDropped,
			}),
		);
		await reached(preparing.reached, "the skill steer to prepare its image behind the live run");
		const branched = session.branch(abandoned);
		await reached(branched, "the branch to replace the transcript while the run streams");
		expect((await branched).cancelled).toBe(false);
		expect(session.agent.state.isStreaming).toBe(true);
		preparing.release();

		await reached(steer, "the skill steer to settle");
		expect({
			steering: session.getQueuedMessages().steering,
			sent: await steer,
			onPromptDropped: onPromptDropped.mock.calls.length,
		}).toEqual({ steering: [], sent: expect.any(PromptDroppedError), onPromptDropped: 1 });
		live.release();
		await reached(running, "the live run to finish");
		await reached(session.waitForIdle(), "the session to go idle");
		expect(JSON.stringify(model.texts())).not.toContain(CUSTOM);
	}, 30_000);

	it("branch: a steer sent behind a live run while the window is closed is queued into that run", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const liveText = "A run that streams across the branch";
		const model = recordingModel(window, ["Live done"]);
		const live = holdReply(model, liveText);
		const { session } = createTestSession({ sessionManager: manager, agent: { convertToLlm }, mock: live.mock });
		const running = rejection(session.agent.prompt(userAgentMessage(liveText)));
		await reached(live.reached, "the live run to reach the model before the branch");
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");

		// Sent before the branch moves the generation, so no branch has replaced the transcript it was sent to.
		const onPromptDropped = vi.fn();
		const sent = session.prompt(QUEUED, { streamingBehavior: "steer", throwOnDrop: true, onPromptDropped });
		await reached(sent, "the steer to queue while the window is closed");
		expect(await sent).toBe(true);
		expect(window.isOpen()).toBe(true);
		expect(session.agent.state.isStreaming).toBe(true);
		expect(session.getQueuedMessages().steering).toEqual([QUEUED]);
		window.release();

		await reached(transitioned, "the branch to settle");
		live.release();
		await reached(running, "the live run to finish");
		await reached(session.waitForIdle(), "the session to go idle");
		expect(await transitioned).toBeUndefined();
		expect(onPromptDropped).not.toHaveBeenCalled();
		expect(JSON.stringify(model.texts())).toContain(QUEUED);
	}, 30_000);

	it("without a branch: abort() during a skill steer's image preparation behind a live run keeps it", async () => {
		const { manager } = await seededSessionFile();
		const liveText = "A run the abort stops";
		const model = recordingModel(noWindow, ["Steer done"]);
		const streaming = Promise.withResolvers<void>();
		const { session } = createTestSession({
			sessionManager: manager,
			agent: { convertToLlm },
			mock: {
				handler: (context: Context): MockResponse => {
					const response = model.answer(context);
					if (messageTexts(context.messages).at(-1) !== liveText) return response;
					streaming.resolve();
					// Streams until the abort ends it.
					return { ...response, delayMs: 60_000 };
				},
			},
		});
		const running = rejection(session.agent.prompt(userAgentMessage(liveText)));
		await reached(streaming.promise, "the live run to reach the model");
		const preparing = holdFirstImageNormalization();
		const onPromptDropped = vi.fn();
		const outcome = session
			.promptCustomMessage(skillWithImage, { streamingBehavior: "steer", throwOnDrop: true, onPromptDropped })
			.then(
				value => ({ value }),
				(error: unknown) => ({ error }),
			);
		await reached(preparing.reached, "the skill steer to prepare its image behind the live run");
		await reached(session.abort(), "the abort to settle");
		preparing.release();

		await reached(outcome, "the skill steer to settle");
		await reached(running, "the aborted run to settle");
		await reached(session.waitForIdle(), "the session to go idle");
		expect({
			outcome: await outcome,
			onPromptDropped: onPromptDropped.mock.calls.length,
			delivered: JSON.stringify(model.texts()).includes(CUSTOM),
		}).toEqual({ outcome: { value: true }, onPromptDropped: 0, delivered: true });
	}, 30_000);

	it("branch: an aside sent while a plain prompt waits at the closed window is admitted at once", async () => {
		const { session, window, transitioned, parked } = await parkedPromptAtWindow();
		const asideText = "An aside sent while the branch replaces the transcript";
		const onPromptDropped = vi.fn();
		const onPromptAdmitted = vi.fn();
		const aside = session.prompt(asideText, {
			streamingBehavior: "aside",
			throwOnDrop: true,
			onPromptDropped,
			onPromptAdmitted,
		});
		await reached(aside, "the aside to be admitted while the window is closed");
		expect(await aside).toBe(true);
		expect(window.isOpen()).toBe(true);
		expect(onPromptAdmitted).toHaveBeenCalledTimes(1);
		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(session.agent.peekFollowUpQueue()).toEqual([]);
		window.release();

		await reached(transitioned, "the branch to settle");
		await reached(parked, "the parked prompt to settle");
		await reached(session.waitForIdle(), "the session to go idle");
		expect(onPromptDropped).not.toHaveBeenCalled();
	}, 30_000);
});

describe("AgentSession: a prompt sent from the system-prompt rebuild of a branch's memory reset", () => {
	it.each([
		{ transition: "branch", kind: "plain prompt" },
		{ transition: "branch", kind: "custom prompt" },
		{ transition: "branchFromBtw", kind: "plain prompt" },
		{ transition: "branchFromBtw", kind: "custom prompt" },
	] as const)(
		"$transition: a $kind sent from the memory reset's system-prompt rebuild is dropped, and the branch settles",
		async ({ transition, kind }) => {
			const { manager, abandoned } = await seededSessionFile();
			const model = recordingModel(noWindow);
			const fixture = sessionPromptingFromRebuild(manager, model, kind);
			const { session } = fixture;
			fixture.armAtMemoryReset();

			const transitioned = rejection(startTransition(transition, session, abandoned));
			await reached(transitioned, "the branch to settle while its rebuild sends a prompt");
			await reached(fixture.sent, "the prompt sent from the rebuild to settle");
			await reached(session.waitForIdle(), "the session to go idle");

			expect(await transitioned).toBeUndefined();
			expect(await fixture.sent).toBe(kind === "plain prompt");
			expect(fixture.onPromptDropped).toHaveBeenCalledTimes(1);
			expect(fixture.dropped).toEqual(kind === "plain prompt" ? [FROM_REBUILD] : []);
			expect(claims).toEqual([]);
			expect(model.requests).toEqual([]);
			await reached(manager.flush(), "the session to flush");
			expect(await sessionFilesText()).not.toContain(FROM_REBUILD);
		},
		30_000,
	);

	it("branch: a plain prompt from the reset's rebuild drops before waiting out a parked hidden turn", async () => {
		const { manager, abandoned } = await seededSessionFile();
		const window = holdDrainWindow();
		const model = recordingModel(window);
		const fixture = sessionPromptingFromRebuild(manager, model, "plain prompt", true);
		const { session, modelRegistry } = fixture;
		fixture.armAtMemoryReset();
		const transitioned = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to reach its recorder drain");
		// The hidden drain holds an in-flight bracket at the barrier: a plain prompt would wait for it to end first.
		await parkHiddenTurn(session, model, modelRegistry);
		window.release();

		await reached(transitioned, "the branch to settle while its rebuild sends a prompt");
		await reached(fixture.sent, "the prompt sent from the rebuild to settle");
		await reached(session.waitForIdle(), "the session to go idle");

		expectNoClaimsInWindow(model);
		expect(await transitioned).toBeUndefined();
		expect(await fixture.sent).toBeInstanceOf(PromptDroppedError);
		expect(fixture.onPromptDropped).toHaveBeenCalledTimes(1);
		expect(fixture.dropped).toEqual([FROM_REBUILD]);
		expect(model.requests).toEqual([]);
		await reached(manager.flush(), "the session to flush");
		expect(await sessionFilesText()).not.toContain(FROM_REBUILD);
	}, 30_000);

	it.each(["plain prompt", "custom prompt"] as const)(
		"without a branch: a %s sent from a system-prompt rebuild runs",
		async kind => {
			const { manager } = await seededSessionFile();
			const model = recordingModel(noWindow);
			const fixture = sessionPromptingFromRebuild(manager, model, kind);
			const { session } = fixture;
			fixture.arm();

			await reached(session.refreshBaseSystemPrompt(), "the rebuild and the prompt it sends to finish");
			await reached(fixture.sent, "the prompt sent from the rebuild to settle");
			await reached(session.waitForIdle(), "the session to go idle");

			expect(await fixture.sent).toBe(true);
			expect(fixture.onPromptDropped).not.toHaveBeenCalled();
			expect(fixture.dropped).toEqual([]);
			expect(claims).toEqual(["prompt"]);
			expect(model.texts()).toEqual([["Retained", "Abandoned", expect.stringContaining(FROM_REBUILD)]]);
		},
		30_000,
	);
});

const MEMORY_BLOCK = "<memories>Recalled for the transcript the branch replaces</memories>";

/**
 * A session whose first turn promoted a recalled memory block into the base prompt, and a hold of the next branch
 * after its move, before the branch's memory reset takes the block out again. Its `before_agent_start` handler
 * answers {@link LATE} with `onLate`, and any other prompt with the base plus "EXT".
 */
async function promotedMemorySession(
	onLate: (event: BeforeAgentStartEvent, host: AgentSession) => BeforeAgentStartEventResult,
	options: TestSessionOptions = {},
	prime: (session: AgentSession, text: string) => Promise<unknown> = (session, text) => session.prompt(text),
) {
	const { manager, abandoned } = await seededSessionFile();
	const firstText = "A first turn whose memory recall the base prompt keeps";
	// Only the first turn recalls: its commit promotes the block into the base prompt.
	vi.spyOn(memoryResolve, "resolveMemoryBackend").mockResolvedValue({
		id: "mnemopi",
		async start() {},
		async buildDeveloperInstructions() {
			return undefined;
		},
		async clear() {},
		async enqueue() {},
		async beforeAgentStartPrompt(_session, promptText) {
			return promptText === firstText ? { context: MEMORY_BLOCK, commit: () => true } : undefined;
		},
	});
	const window = holdAfterMove();
	const model = recordingModel(window, ["First done", "Late done", "Follow-up done"]);
	const { session } = await createExtensionSession(
		api => {
			api.on("before_agent_start", event =>
				event.prompt === LATE ? onLate(event, session) : { systemPrompt: [...event.systemPrompt, "EXT"] },
			);
		},
		{ ...options, sessionManager: manager, agent: { convertToLlm }, ...model.options },
	);
	await reached(prime(session, firstText), "the first turn to promote its memory recall");
	await reached(session.waitForIdle(), "the first turn to settle");
	const promotedBase = [...session.baseSystemPrompt];
	expect(promotedBase).toContain(MEMORY_BLOCK);
	expect(model.requests[0]?.systemPrompt).toEqual([...promotedBase, "EXT"]);
	return { abandoned, window, model, session, promotedBase };
}

describe("AgentSession: a policy staged before a branch's memory reset is prepared again at the claim", () => {
	it("branch: a waiting prompt whose override carries old memory prepares again on the installed base", async () => {
		const followUpText = "A follow-up the late prompt holds";
		// For each preparation of the late prompt: the system prompt it was given, and the follow-ups queued then.
		const preparedOn: string[][] = [];
		const queuedAtPreparation: number[] = [];
		const { abandoned, window, model, session, promotedBase } = await promotedMemorySession((event, host) => {
			preparedOn.push([...event.systemPrompt]);
			queuedAtPreparation.push(host.agent.peekFollowUpQueue().length);
			const base = event.systemPrompt.includes(MEMORY_BLOCK) ? "promoted" : "installed";
			return {
				message: { customType: "late-context", content: `Prepared on the ${base} base`, display: false },
				systemPrompt: [...event.systemPrompt, "EXT"],
			};
		});
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const onPromptDropped = vi.fn();
		const atClaim = Promise.withResolvers<void>();
		observeClaimPreparation(() => atClaim.resolve());
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to move and stop before its memory reset");
		const planUrl = "local://approved-plan.md";
		const planText = "Approved plan body for the prompt that prepares again";
		writeLocalUrl(session.sessionManager, planUrl, `# Approved Plan\n\n${planText}\n`);
		session.setPlanReferencePath(planUrl);
		const late = rejection(session.prompt(LATE, { followUps: [followUpText], onPromptDropped }));
		await reached(atClaim.promise, "the late prompt to stage its turn and reach the claim");
		await watchWindow(model);
		expectNoRunInWindow(session, model);
		expect(preparedOn).toEqual([promotedBase]);
		expect(session.agent.peekFollowUpQueue()).toEqual([]);
		window.release();

		await reached(branched, "the branch to settle");
		await reached(late, "the late prompt to settle");
		await reached(session.waitForIdle(), "the late prompt and its follow-up to settle");
		expect(await branched).toBeUndefined();
		expect(await late).toBeUndefined();
		expectNoClaimsInWindow(model);
		const installedBase = session.baseSystemPrompt;
		expect(installedBase).not.toContain(MEMORY_BLOCK);
		const lateRequest = model.requests[1];
		// The first request on the new transcript carries the override a second preparation built on the installed
		// base, not the one staged on the promoted base.
		expect(lateRequest?.systemPrompt).toEqual([...installedBase, "EXT"]);
		expect(preparedOn).toEqual([promotedBase, installedBase]);
		// The second preparation's messages take the place of the first's.
		expect(lateRequest?.texts.filter(text => text.includes("Prepared on the"))).toEqual([
			expect.stringContaining("Prepared on the installed base"),
		]);
		// Preparing again drops nothing, releases the follow-up only at the claim, and leaves the plan to the claim.
		expect(onPromptDropped).not.toHaveBeenCalled();
		expect(dropped).toEqual([]);
		expect(queuedAtPreparation).toEqual([0, 0]);
		expect(model.texts().map(texts => texts.filter(text => text.includes(followUpText)).length)).toEqual([0, 0, 1]);
		expect(lateRequest?.texts.filter(text => text.includes(planText))).toHaveLength(1);
	}, 30_000);

	const mountName = "branch_lookup";
	const directName = "branch_inspect";

	it.each([
		{
			title: "branch: a prompt whose second preparation drops the catalog announces the tools and runs",
			keepFirstCatalog: true,
		},
		{
			title: "branch: a tool notice carried by both preparations goes out once",
			keepFirstCatalog: false,
		},
	])(
		"$title",
		async ({ keepFirstCatalog }) => {
			const bash = stubTool("bash");
			const mount = { ...stubTool(mountName), loadMode: "discoverable" as const };
			const direct = stubTool(directName);
			const toolRegistry = new Map<string, AgentTool>([bash, mount, direct].map(tool => [tool.name, tool]));
			const preparations: Array<{ hasMemory: boolean; followUps: number; planDelivered: boolean }> = [];
			const { abandoned, window, model, session, promotedBase } = await promotedMemorySession(
				(event, host) => {
					const hasMemory = event.systemPrompt.includes(MEMORY_BLOCK);
					preparations.push({
						hasMemory,
						followUps: host.agent.peekFollowUpQueue().length,
						planDelivered: host.messages.some(
							message => message.role === "custom" && message.customType === "plan-mode-reference",
						),
					});
					if (!hasMemory) return { systemPrompt: ["Installed policy"] };
					return { systemPrompt: keepFirstCatalog ? [...event.systemPrompt, "Staged policy"] : ["Staged policy"] };
				},
				{
					model: createPrefixBindingModel(),
					tools: [bash],
					config: {
						builtInToolNames: [bash.name],
						toolRegistry,
						toolCommands: {
							tools: toolRegistry,
							mountedNames: new Set(),
							builtInNames: new Set([bash.name]),
							isActive: name => name !== mountName,
						},
						rebuildSystemPrompt: async (names, _tools, commands) => {
							const catalog = [...(commands?.mountedNames ?? [])];
							return {
								systemPrompt: [`Tools: ${names.join(", ")}. Tool commands: ${catalog.join(", ")}.`],
								toolCommandCatalogNames: catalog,
							};
						},
					},
				},
				async (host, text) => {
					await host.setActiveToolPresentation([bash.name, mountName], [mountName], true);
					// This turn promotes memory without taking the notices reserved for a user turn.
					await host.promptCustomMessage({ customType: "prime-memory", content: text, display: false });
				},
			);
			expect(promotedBase[0]).toContain(mountName);
			// The bound prompt freezes the old roster; the new direct tool needs a notice.
			await session.setActiveToolPresentation([bash.name, mountName, directName], [mountName]);
			expect(session.baseSystemPrompt).toEqual(promotedBase);
			expect(session.getActiveToolNames()).toContain(directName);
			const dropped: string[] = [];
			session.setPromptDropped(prompt => dropped.push(prompt.text));
			const onPromptDropped = vi.fn();
			const atClaim = Promise.withResolvers<void>();
			observeClaimPreparation(() => atClaim.resolve());
			const branched = rejection(session.branch(abandoned));
			await reached(window.reached, "the branch to move and stop before its memory reset");
			const planUrl = "local://approved-plan.md";
			const planText = "Approved plan for the tool policy retry";
			writeLocalUrl(session.sessionManager, planUrl, `# Approved Plan\n\n${planText}\n`);
			session.setPlanReferencePath(planUrl);
			const followUpText = "Follow up after the new tool policy claims";
			const late = rejection(session.prompt(LATE, { followUps: [followUpText], onPromptDropped }));
			await reached(atClaim.promise, "the late prompt to stage its turn and reach the claim");
			await watchWindow(model);
			expectNoRunInWindow(session, model);
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			expect(preparations).toEqual([{ hasMemory: true, followUps: 0, planDelivered: false }]);
			window.release();

			await reached(branched, "the branch to settle");
			await reached(late, "the late prompt to settle");
			await reached(session.waitForIdle(), "the late prompt and its follow-up to settle");
			expect(await branched).toBeUndefined();
			expect(await late).toBeUndefined();
			expectNoClaimsInWindow(model);
			expect(onPromptDropped).not.toHaveBeenCalled();
			expect(dropped).toEqual([]);
			expect(claims).toEqual(["prompt", "prompt"]);
			expect(preparations).toEqual([
				{ hasMemory: true, followUps: 0, planDelivered: false },
				{ hasMemory: false, followUps: 0, planDelivered: false },
			]);
			expect(model.requests).toHaveLength(3);
			const [, request, followUp] = model.requests;
			expect(request.systemPrompt).toEqual(["Installed policy"]);
			expect(request.texts[0]).toBe("Retained");
			expect(request.texts).not.toContain("Abandoned");
			expect(request.texts).not.toContain("First done");
			expect(request.texts.at(-1)).toBe(LATE);
			expect(request.texts).not.toContain(followUpText);
			expect(request.texts.filter(text => text.includes(planText))).toHaveLength(1);
			expect(followUp.texts.at(-1)).toBe(followUpText);
			for (const { texts } of [request, followUp]) {
				const context = texts.join("\n");
				expect(context.match(/Tool command inventory changed\./g)).toHaveLength(1);
				expect(context.split("\n").filter(line => line.startsWith(`- \`${mountName}\` — `))).toHaveLength(1);
				expect(context.match(/Tool availability changed\./g)).toHaveLength(1);
				expect(context).toContain(`Now available: ${directName}.`);
			}
		},
		30_000,
	);

	it("branch: a prompt stale at every attempt of its claim is handed back after the bounded retries", async () => {
		let revision = 0;
		const prepare = vi.fn((event: BeforeAgentStartEvent) => ({ systemPrompt: [...event.systemPrompt, "EXT"] }));
		const { abandoned, window, model, session } = await promotedMemorySession(prepare, {
			config: { rebuildSystemPrompt: async () => ({ systemPrompt: [`Policy ${revision}`] }) },
		});
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		const atClaim = Promise.withResolvers<void>();
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementationOnce(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			const gate = args[2];
			if (gate) {
				args[2] = {
					check: () => gate.check(),
					wait: async () => {
						atClaim.resolve();
						await gate.wait();
						// Move the base after each preparation has staged it, before the next check.
						revision++;
						await session.refreshBaseSystemPrompt();
					},
				};
			}
			return claim.apply(this, args);
		});
		const branched = rejection(session.branch(abandoned));
		await reached(window.reached, "the branch to move and stop before its memory reset");
		const late = rejection(session.prompt(LATE));
		await reached(atClaim.promise, "the late prompt to stage its turn and reach the claim");
		window.release();

		await reached(branched, "the branch to settle");
		await reached(late, "the late prompt to exhaust its policy retries");
		expect(await branched).toBeUndefined();
		expect(await late).toMatchObject({ name: "AgentStartPolicyChangedError" });
		expect(prepare).toHaveBeenCalledTimes(4);
		expect(dropped).toEqual([LATE]);
		expect(claims).toEqual(["prompt"]);
		expect(model.requests).toHaveLength(1);
		expectNoClaimsInWindow(model);
	}, 30_000);
});

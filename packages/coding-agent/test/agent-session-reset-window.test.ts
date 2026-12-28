/**
 * `/clear` and `/new` reset the agent while they await. A run that starts in that window would be answered from the
 * old conversation and land in the new one, so no prompt, IRC wake, agent-initiated message or scheduled continue
 * may start there: each is refused, and a run started after the transition's own reset proceeds.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context, completeSimple, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { MockHandler, MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { logger } from "@oh-my-pi/pi-utils";
import * as asyncUtils from "@oh-my-pi/pi-utils";
import * as classifier from "../src/auto-prewalk/classifier";
import { Settings } from "../src/config/settings";
import * as pythonExecutor from "../src/eval/py/executor";
import * as bashExecutor from "../src/exec/bash-executor";
import type { CustomTool } from "../src/extensibility/custom-tools/types";
import { RpcInputDispatcher, type RpcInputFrameDeps } from "../src/modes/rpc/rpc-mode";
import type { RpcResponse } from "../src/modes/rpc/rpc-types";
import type { ExtensionAPI } from "../src/extensibility/extensions/types";
import { resolveLocalRoot } from "../src/internal-urls/local-protocol";
import { AgentRegistry } from "../src/registry/agent-registry";
import { SessionSecrets } from "../src/secrets/session-secrets";
import type { AgentSession } from "../src/session/agent-session";
import type { AgentSessionConfig } from "../src/session/agent-session-types";
import { EvalRunner } from "../src/session/eval-runner";
import { IrcBridge } from "../src/session/irc-bridge";
import {
	type CustomMessage,
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "../src/session/messages";
import { PrewalkCoordinator } from "../src/session/prewalk";
import { SessionAdvisors } from "../src/session/session-advisors";
import { SessionManager } from "../src/session/session-manager";
import { SessionMemory } from "../src/session/session-memory";
import { TtsrCoordinator } from "../src/session/ttsr-coordinator";
import { TurnRecovery } from "../src/session/turn-recovery";
import type { ToolCommandState } from "../src/tools/tool-commands";
import { SessionMaintenance } from "../src/session/session-maintenance";
import { cfgToolsCommandDocs, cfgToolsCommandInline } from "../src/tools/settings";
import { type ImageDescriptionDeps, ImageDescriptions } from "../src/utils/image-vision-fallback";
import {
	assistantMessage,
	inlineExtensionRunner,
	messageTexts,
	sonnet,
	stubTool,
	toolCallResponse,
	useSessionHarness,
	userMessage,
	writeLocalUrl,
} from "./helpers/agent-session-8";
import { liveAfterGc } from "./helpers/gc";

const PLAN_URL = "local://approved-plan.md";
const PLAN_MARKER = "PLAN-MARKER";
const BACKGROUND_TYPE = "reset-window-background";
/** Prompt-cache usage that warms the cache, so a later tool change is held and told by a notice. */
const CACHE_WRITE = { input: 10, cacheWrite: 100 };
const ROSTER_NOTICE_TYPE = "tool-roster-notice";
const MOUNT_NOTICE_TYPE = "tool-command-mount-notice";
const LATE_DESCRIPTION = "LATE_IMAGE_DESCRIPTION";
const RED_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=";
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

/** `base` with `index` appended after its image data: a distinct image to the description cache. */
function imageVariant(base: string, index: number): string {
	const suffix = Buffer.alloc(4);
	suffix.writeUInt32BE(index);
	return Buffer.concat([Buffer.from(base, "base64"), suffix]).toString("base64");
}

/** A point the code under test parks at until the test opens it. */
interface Hold {
	reached: Promise<void>;
	pass(): Promise<void>;
	open(): void;
}

function hold(): Hold {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		reached: reached.promise,
		pass: async () => {
			reached.resolve();
			await release.promise;
		},
		open: () => release.resolve(),
	};
}

/** A model call that parks until its request is aborted; `started` resolves once the call is made. */
function callUntilAborted(started: PromiseWithResolvers<void>): MockHandler {
	return async (_context: Context, options?: SimpleStreamOptions) => {
		started.resolve();
		const aborted = Promise.withResolvers<void>();
		const signal = options?.signal;
		if (!signal || signal.aborted) aborted.resolve();
		else signal.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
		return { content: ["continue answer"] };
	};
}

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return message.content.flatMap(part => (part.type === "text" ? [part.text] : []));
	});
}

function planReferences(messages: readonly Message[]): number {
	return messageTexts(messages).filter(text => text.includes(PLAN_MARKER) && text.includes(PLAN_URL)).length;
}

/**
 * Plan references the first request after this call carries beyond those the transcript held at it: 1 when that
 * request injected the approved plan, 0 when the session still counted the plan as sent. A hidden drain a reset window
 * put back makes that request in its own turn; otherwise the next prompt does.
 */
async function planInjectedByNextPrompt(session: AgentSession, mock: MockModel): Promise<number> {
	const inTranscript = planReferences(convertToLlm([...session.agent.state.messages]));
	const before = mock.calls.length;
	await session.waitForIdle();
	await session.prompt("next task");
	const request = mock.calls[before];
	if (!request) throw new Error("No request came after the transition");
	return planReferences(request.context.messages) - inTranscript;
}

/**
 * The messages of the first request after this call, serialized: a put-back hidden drain's own turn when the
 * transition scheduled one, else the next prompt's.
 */
async function nextPromptRequest(session: AgentSession, mock: MockModel): Promise<string> {
	const before = mock.calls.length;
	await session.waitForIdle();
	await session.prompt("next task");
	const request = mock.calls[before];
	if (!request) throw new Error("No request came after the transition");
	return JSON.stringify(request.context.messages);
}

/** Every request made after `from`, serialized and joined. */
function requestsSince(mock: MockModel, from: number): string {
	return mock.calls
		.slice(from)
		.map(call => JSON.stringify(call.context.messages))
		.join("\n");
}

function occurrences(text: string, marker: string): number {
	return text.split(marker).length - 1;
}

/** Messages of any role whose serialized form carries `marker`: one IRC record repeats its body in its details. */
function messagesWith(messages: readonly AgentMessage[], marker: string): number {
	return messages.filter(message => JSON.stringify(message).includes(marker)).length;
}

function noticesOf(messages: readonly AgentMessage[], customType: string): CustomMessage[] {
	return messages.filter(
		(message): message is CustomMessage => message.role === "custom" && message.customType === customType,
	);
}

function serializedContent(notice: CustomMessage): string {
	return JSON.stringify(notice.content).slice(1, -1);
}

function noticeCopies(session: AgentSession, request: string, customType: string): number {
	let copies = 0;
	for (const content of new Set(noticesOf(session.agent.state.messages, customType).map(serializedContent))) {
		copies += occurrences(request, content);
	}
	return copies;
}

/** The conversation a resume of the session file at `file` rebuilds. */
async function rebuiltFromFile(file: string | undefined): Promise<AgentMessage[]> {
	if (!file) throw new Error("Expected a persisted session file");
	return (await SessionManager.open(file)).buildSessionContext().messages;
}

/** Queued for the next turn: a run or a prompt in setup holds the session, so the message waits in the queue. */
function queueNextTurn(session: AgentSession, content: string): Promise<boolean> {
	return session.sendCustomMessage(
		{ customType: "reset-window-next-turn", content, display: false, attribution: "agent" },
		{ deliverAs: "nextTurn" },
	);
}

/** Four targets allow one conservative-stack survivor without hiding a retained batch. */
function queueDeferredNotes(session: AgentSession, marker: string): WeakRef<object>[] {
	const notes: WeakRef<object>[] = [];
	for (let index = 0; index < 4; index++) {
		const note: CustomMessage = {
			role: "custom",
			customType: "reset-window-deferred",
			content: `${marker}_${index}\n${"payload ".repeat(16_384)}`,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		session.queueDeferredMessage(note);
		notes.push(new WeakRef(note));
	}
	return notes;
}

function bashResult(output: string): bashExecutor.BashResult {
	return {
		output,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: 1,
		totalBytes: output.length,
		outputLines: 1,
		outputBytes: output.length,
	};
}

function pythonResult(output: string): pythonExecutor.PythonResult {
	return { ...bashResult(output), displayOutputs: [], stdinRequested: false };
}

describe("AgentSession run starts inside a session reset", () => {
	const harness = useSessionHarness();

	interface Setup {
		model?: Model;
		messages?: AgentMessage[];
		settings?: Record<string, unknown>;
		/** Model calls follow `responses`, then answer "answer". */
		responses?: MockHandler[];
		on?: (pi: ExtensionAPI) => void;
		tools?: AgentTool[];
		config?: Partial<AgentSessionConfig>;
		/** Back the session with a file, for transitions that load or branch session files. */
		persisted?: boolean;
	}

	async function createSession(setup: Setup = {}) {
		const sessionManager = setup.persisted
			? SessionManager.create(harness.cwd, `${harness.cwd}/sessions`)
			: SessionManager.inMemory(harness.cwd);
		const on = setup.on;
		const extensionRunner = on ? await inlineExtensionRunner(harness, sessionManager, pi => on(pi)) : undefined;
		const answered = Promise.withResolvers<void>();
		const created = harness.create({
			sessionManager,
			model: setup.model,
			messages: setup.messages,
			settings: setup.settings,
			tools: setup.tools,
			agent: { convertToLlm },
			mock: {
				id: setup.model?.id,
				provider: setup.model?.provider,
				responses: setup.responses,
				handler: () => {
					answered.resolve();
					return { content: ["answer"] };
				},
			},
			config: { ...setup.config, ...(extensionRunner ? { extensionRunner } : {}) },
		});
		const dropped: string[] = [];
		created.session.setPromptDropped(prompt => dropped.push(prompt.text));
		return { ...created, dropped, answered: answered.promise };
	}

	/** `/clear` parked in its wait for post-prompt tasks, before its reset. */
	async function clearHeldBeforeReset(session: AgentSession) {
		const drain = Promise.withResolvers<void>();
		session.trackPostPromptTaskForTests(drain.promise);
		const waiting = Promise.withResolvers<void>();
		const resolveResume = TtsrCoordinator.prototype.resolveResume;
		vi.spyOn(TtsrCoordinator.prototype, "resolveResume").mockImplementationOnce(function (this: TtsrCoordinator) {
			waiting.resolve();
			resolveResume.call(this);
		});
		const clearing = session.resetSessionContext();
		// The post-prompt cancel resumes TTSR in the step that reaches its wait on the held task.
		await waiting.promise;
		return { clearing, open: () => drain.resolve() };
	}

	/** `/clear` parked in its memory reset, after its agent reset and before its boundary. */
	function clearHeldAfterReset(session: AgentSession) {
		const memory = hold();
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(memory.pass);
		return { clearing: session.resetSessionContext(), held: memory };
	}

	/** `/new` parked in its advisor recorder drain, after its abort and before its reset; `fail` throws once opened. */
	function newSessionHeldBeforeReset(session: AgentSession, fail = false) {
		const drain = hold();
		vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async () => {
			await drain.pass();
			if (fail) throw new Error("recorder drain failed");
		});
		return { starting: session.newSession(), held: drain };
	}

	/** Counts `before_agent_start` runs; `park` parks run number `parkRun` until it is opened. */
	function setupHooks(park?: Hold, parkRun = 1) {
		const counter = { runs: 0 };
		const on = (pi: ExtensionAPI): void => {
			pi.on("before_agent_start", async () => {
				counter.runs++;
				if (counter.runs === parkRun) await park?.pass();
			});
		};
		return { counter, on };
	}

	/** `parked(n)` resolves once `n` prompts wait in the busy-retry loop behind a streaming run. */
	function watchBusyRetry(agent: Agent): (count: number) => Promise<void> {
		const parks = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const waitForIdle = agent.waitForIdle.bind(agent);
		let seen = 0;
		vi.spyOn(agent, "waitForIdle").mockImplementation(() => {
			if (agent.state.isStreaming) parks[seen++]?.resolve();
			return waitForIdle();
		});
		return count => parks[count - 1].promise;
	}

	/**
	 * `refused` resolves once a delivery window's close drains the idle wake holding `marker`: the wake is refused, or,
	 * where nothing refuses it, has started, in that same step. `waitOutPinWake` then waits for such a started wake's
	 * in-flight bracket to end, so its whole run comes before the test goes on.
	 */
	function ircEntryRefusal(session: AgentSession, marker: string) {
		const refused = Promise.withResolvers<void>();
		const bracketEnded = Promise.withResolvers<void>();
		const drainIdleWakes = IrcBridge.prototype.drainIdleWakes;
		let armed = false;
		vi.spyOn(IrcBridge.prototype, "drainIdleWakes").mockImplementation(function (this: IrcBridge) {
			const records = drainIdleWakes.call(this);
			if (armed || !JSON.stringify(records).includes(marker)) return records;
			armed = true;
			const requestIdleFlush = session.yieldQueue.requestIdleFlush.bind(session.yieldQueue);
			vi.spyOn(session.yieldQueue, "requestIdleFlush").mockImplementationOnce(() => {
				bracketEnded.resolve();
				requestIdleFlush();
			});
			refused.resolve();
			return records;
		});
		return {
			refused: refused.promise,
			waitOutPinWake: async (): Promise<void> => {
				if (session.isStreaming) await bracketEnded.promise;
			},
		};
	}

	/** `/new` parked in its memory reset, after its agent reset and its commit. */
	function newSessionHeldInMemoryReset(session: AgentSession) {
		const memory = hold();
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(memory.pass);
		return { starting: session.newSession(), held: memory };
	}

	/** `/new`'s session manager switch rejects: the throw comes after the agent reset and before the switch. */
	function failNewSessionAfterReset(): void {
		vi.spyOn(SessionManager.prototype, "newSession").mockRejectedValueOnce(new Error("session file write failed"));
	}

	/**
	 * Parks `/new` in the session manager's switch, after its reset point and before the new session's file exists;
	 * `fail` throws once opened, instead of switching.
	 */
	function sessionManagerSwitchHeld(fail = false): Hold {
		const switching = hold();
		const newSession = SessionManager.prototype.newSession;
		vi.spyOn(SessionManager.prototype, "newSession").mockImplementationOnce(async function (
			this: SessionManager,
			...args: Parameters<SessionManager["newSession"]>
		) {
			await switching.pass();
			if (fail) throw new Error("session file write failed");
			return newSession.apply(this, args);
		});
		return switching;
	}

	async function deliverPeerMessage(session: AgentSession, body: string, from = "Peer"): Promise<void> {
		await session.deliverIrcMessage({ id: `irc-${body}`, from, to: "Main", body, ts: Date.now() });
	}

	/** A follow-up a user interrupt holds: a wake parks it instead of letting its turn consume it. */
	async function queueBlockedFollowUp(session: AgentSession): Promise<void> {
		session.agent.followUp(userMessage("held follow-up"));
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		expect(userTexts(session.agent.peekFollowUpQueue())).toEqual(["held follow-up"]);
	}

	/** Resolves once the agent's follow-up queue is written back holding `text`. */
	function followUpQueueHolds(session: AgentSession, text: string): Promise<void> {
		const written = Promise.withResolvers<void>();
		const replaceQueues = session.agent.replaceQueues.bind(session.agent);
		vi.spyOn(session.agent, "replaceQueues").mockImplementation((steering, followUp) => {
			replaceQueues(steering, followUp);
			if (userTexts(followUp).includes(text)) written.resolve();
		});
		return written.promise;
	}

	function approvePlan(session: AgentSession, sessionManager: SessionManager): void {
		writeLocalUrl(sessionManager, PLAN_URL, `# Approved Plan\n\n${PLAN_MARKER}\n`);
		session.setPlanReferencePath(PLAN_URL);
	}

	/** Auto-prewalk arms every judged task; with `skipFirst` the first judged task stays unarmed. */
	function armAutoPrewalk(session: AgentSession, skipFirst = false): void {
		session.settings.setModelRole("smol", "anthropic/claude-sonnet-4-6:low");
		const classify = vi.spyOn(classifier, "classifyAutoPrewalk").mockResolvedValue({
			route: "prewalk",
			probabilities: { prewalk: 0.9, primary: 0.07, direct: 0.03 },
			confidence: 0.9,
			arm: true,
		});
		if (skipFirst) classify.mockResolvedValueOnce(undefined);
	}

	/**
	 * A client prompt with the approved plan, parked in the busy-retry loop behind a scheduled continue. `/new`'s
	 * abort drains that continue, so the prompt's next pass comes before `/new` waits for idle.
	 */
	async function promptParkedBehindContinue(
		setup: Setup & { autoPrewalk?: boolean; approveAfterContinue?: boolean } = {},
	) {
		const setupHold = hold();
		const hooks = setupHooks(setupHold);
		const continueStreaming = Promise.withResolvers<void>();
		const created = await createSession({
			...setup,
			messages: [userMessage("pending question")],
			settings: setup.autoPrewalk ? { "prewalk.auto": "on" } : undefined,
			responses: [callUntilAborted(continueStreaming)],
			on: hooks.on,
		});
		const { session, sessionManager, agent } = created;
		if (!setup.approveAfterContinue) approvePlan(session, sessionManager);
		if (setup.autoPrewalk) armAutoPrewalk(session);
		const client = session.prompt("client task");
		await setupHold.reached;
		// The continue claims while the client prompt is still in setup.
		session.resumeAfterAskReanswer();
		await continueStreaming.promise;
		// The competing request must not consume the plan whose delivery this held setup owns.
		if (setup.approveAfterContinue) approvePlan(session, sessionManager);
		const parked = watchBusyRetry(agent);
		setupHold.open();
		await parked(1);
		return { ...created, client, hooks, parked };
	}

	/** Parks the next prompt's setup in its auto-prewalk judge, before it takes the next-turn messages. */
	function holdSetupBeforeNextTurnTake(): Hold {
		const setupHold = hold();
		vi.spyOn(PrewalkCoordinator.prototype, "classifyAuto").mockImplementationOnce(async () => {
			await setupHold.pass();
			return undefined;
		});
		return setupHold;
	}

	/**
	 * Parks the next prompt setup at its first await until `gate` opens, then calls through: in these tests, the hidden
	 * drain a transition's end gives its turn, so a read before the opening sees what the settle left.
	 */
	function parkNextPromptSetup(gate: Hold): void {
		const restore = TurnRecovery.prototype.maybeRestoreRetryFallbackPrimary;
		vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementationOnce(async function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["maybeRestoreRetryFallbackPrimary"]>
		) {
			await gate.pass();
			return restore.apply(this, args);
		});
	}

	/**
	 * Next-turn `contents` are queued while the client prompt is in setup, before it takes them; the prompt then parks
	 * in the busy-retry loop behind a scheduled continue, as {@link promptParkedBehindContinue} does without a plan.
	 */
	async function promptParkedWithNextTurnMessages(contents: readonly string[]) {
		const continueStreaming = Promise.withResolvers<void>();
		const created = await createSession({
			messages: [userMessage("pending question")],
			responses: [callUntilAborted(continueStreaming)],
		});
		const { session, agent } = created;
		const setupHold = holdSetupBeforeNextTurnTake();
		const client = session.prompt("client task");
		await setupHold.reached;
		for (const content of contents) await queueNextTurn(session, content);
		session.resumeAfterAskReanswer();
		await continueStreaming.promise;
		const parked = watchBusyRetry(agent);
		setupHold.open();
		await parked(1);
		return { ...created, client, parked };
	}

	/**
	 * The client prompt parks in its setup behind a scheduled continue, `pend` then queues a notice that setup takes
	 * once it resumes, and a `/new` that throws refuses the prompt in the busy-retry loop: before its reset by default,
	 * after it with `throwAfterReset`. `afterParked` runs once the prompt has parked. With `beforeDrain`, a user skill
	 * prompt queued for the next turn then starts a hidden drain whose setup runs after `beforeDrain` and parks too, so
	 * `/new` refuses both, the client prompt first; `afterDrainParked` runs once that drain has parked.
	 */
	async function noticeTakenByRefusedPrompt(
		created: { session: AgentSession; agent: Agent },
		setupHold: Hold,
		continueStreaming: PromiseWithResolvers<void>,
		pend: () => Promise<void>,
		options: {
			beforeDrain?: () => Promise<void>;
			afterDrainParked?: () => void | Promise<void>;
			afterParked?: () => Promise<void>;
			throwAfterReset?: boolean;
		} = {},
	): Promise<void> {
		const { session, agent } = created;
		// An unanswered prompt for the continue to answer while the client prompt waits behind it.
		session.agent.appendMessage(userMessage("pending question"));
		const client = session.prompt("client task");
		await setupHold.reached;
		session.resumeAfterAskReanswer();
		// Pended once the continue's model call is out, so that run's step boundary cannot take the notice first.
		await continueStreaming.promise;
		await pend();
		const parked = watchBusyRetry(agent);
		setupHold.open();
		await parked(1);
		await options.afterParked?.();
		if (options.beforeDrain) {
			await options.beforeDrain();
			await session.sendCustomMessage(
				{ customType: SKILL_PROMPT_MESSAGE_TYPE, content: "run the skill", display: true, attribution: "user" },
				{ deliverAs: "nextTurn", triggerTurn: true },
			);
			await parked(2);
			await options.afterDrainParked?.();
		}
		if (options.throwAfterReset) {
			failNewSessionAfterReset();
			await expect(session.newSession()).rejects.toThrow("session file write failed");
		} else {
			const { starting, held } = newSessionHeldBeforeReset(session, true);
			await held.reached;
			held.open();
			await expect(starting).rejects.toThrow("recorder drain failed");
		}
		await client;
	}

	function mcpTool(tool: string): CustomTool {
		const name = `mcp__nucleus_${tool}`;
		return {
			name,
			label: `nucleus/${tool}`,
			description: `${tool} nucleus`,
			parameters: type({ q: "string" }),
			mcpServerName: "nucleus",
			mcpToolName: tool,
			async execute() {
				return { content: [{ type: "text", text: `${name} executed` }] };
			},
		} as CustomTool;
	}

	/**
	 * A session whose first answered prompt warmed the prompt cache, so a later roster change is held and told by a
	 * notice. Its second prompt parks in `setupHold`; the continue's model call resolves `continueStreaming`.
	 */
	async function rosterNoticeSession(setupHold: Hold, continueStreaming: PromiseWithResolvers<void>) {
		const hooks = setupHooks(setupHold, 2);
		const created = await createSession({
			tools: [stubTool("read"), stubTool("bash")],
			responses: [{ content: ["first answer"], usage: CACHE_WRITE }, callUntilAborted(continueStreaming)],
			on: hooks.on,
		});
		await created.session.setActiveToolPresentation(["read"], []);
		await created.session.prompt("first task");
		return created;
	}

	/** As {@link rosterNoticeSession}, with two MCP tools mounted as tool commands before the first prompt. */
	async function mountNoticeSession(setupHold: Hold, continueStreaming: PromiseWithResolvers<void>) {
		const hooks = setupHooks(setupHold, 2);
		const builtIns = [stubTool("read"), stubTool("bash")];
		const toolCommands: ToolCommandState = {
			tools: new Map(builtIns.map(tool => [tool.name, tool])),
			mountedNames: new Set(),
			builtInNames: new Set(["read", "bash"]),
			isActive: () => true,
		};
		const created = await createSession({
			tools: builtIns,
			responses: [{ content: ["first answer"], usage: CACHE_WRITE }, callUntilAborted(continueStreaming)],
			on: hooks.on,
			config: {
				toolCommands,
				toolRegistry: toolCommands.tools,
				builtInToolNames: ["read", "bash"],
				rebuildSystemPrompt: async toolNames => ({ systemPrompt: [`tools:${toolNames.join(",")}`] }),
			},
		});
		await created.session.refreshMCPTools([mcpTool("search"), mcpTool("fetch")]);
		await created.session.prompt("first task");
		return created;
	}

	async function partialCatalogSession(
		setupHold?: Hold,
		continueStreaming?: PromiseWithResolvers<void>,
		step?: { release: PromiseWithResolvers<void>; taken: PromiseWithResolvers<void> },
		parkRun = 2,
	) {
		const hooks = setupHooks(setupHold, parkRun);
		const builtIns = [stubTool("read"), stubTool("bash")];
		const toolCommands: ToolCommandState = {
			tools: new Map(builtIns.map(tool => [tool.name, tool])),
			mountedNames: new Set(),
			builtInNames: new Set(["read", "bash"]),
			isActive: () => true,
		};
		let hidden = false;
		const created = await createSession({
			model: sonnet(),
			persisted: true,
			tools: builtIns,
			responses: [
				{ content: ["warm"], usage: CACHE_WRITE },
				...(parkRun === 3 ? [{ content: ["learned"], usage: CACHE_WRITE }] : []),
				...(continueStreaming
					? step
						? [
								async () => {
									continueStreaming.resolve();
									await step.release.promise;
									return { ...toolCallResponse("read"), usage: CACHE_WRITE };
								},
								callUntilAborted(step.taken),
							]
						: [callUntilAborted(continueStreaming)]
					: []),
			],
			on: pi => {
				hooks.on(pi);
				pi.on("before_agent_start", () => (hidden ? { systemPrompt: ["extension replacement"] } : undefined));
			},
			config: {
				toolCommands,
				toolRegistry: toolCommands.tools,
				builtInToolNames: ["read", "bash"],
				rebuildSystemPrompt: async toolNames => {
					const catalog = [...toolCommands.mountedNames].filter(name => name === "mcp__nucleus_search");
					return {
						systemPrompt: [`tools:${toolNames.join(",")}\ncommands:${catalog.join(",")}`],
						toolCommandCatalogNames: catalog,
					};
				},
			},
		});
		cfgToolsCommandDocs.set(created.session.settings, "builtins");
		cfgToolsCommandInline.set(created.session.settings, ["mcp__nucleus_*"]);
		await created.session.prompt("warm without mounted commands");
		return {
			...created,
			hideCatalog: () => {
				hidden = true;
			},
		};
	}

	function foldCatalogDuringMaintenance(session: AgentSession): void {
		const maintenance = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async function (
			this: SessionMaintenance,
			...args: Parameters<SessionMaintenance["runPrePromptCompactionIfNeeded"]>
		) {
			await session.forceHeadFold();
			return maintenance.apply(this, args);
		});
	}

	it.each([false, true])(
		"returns only the catalog-consumed addition after its pending remainder unmounts (surviving remainder: %p)",
		async surviving => {
			const setupHold = hold();
			const streaming = Promise.withResolvers<void>();
			const created = await partialCatalogSession(setupHold, streaming);
			const { session, mock } = created;
			const mounted = [mcpTool("search"), mcpTool("fetch"), ...(surviving ? [mcpTool("extra")] : [])];
			await noticeTakenByRefusedPrompt(
				created,
				setupHold,
				streaming,
				async () => {
					await session.refreshMCPTools(mounted);
					foldCatalogDuringMaintenance(session);
				},
				{
					afterParked: () => session.refreshMCPTools(mounted.filter(tool => tool.name !== "mcp__nucleus_fetch")),
				},
			);
			created.hideCatalog();
			const sent = await nextPromptRequest(session, mock);
			const expected = ["mcp__nucleus_search", ...(surviving ? ["mcp__nucleus_extra"] : [])];
			const notice = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).at(-1);
			expect(notice?.details).toEqual({ added: expected, removed: [] });
			if (!notice) throw new Error("Expected the catalog addition to be returned");
			expect(occurrences(sent, serializedContent(notice))).toBe(1);
			expect(sent).not.toContain("mcp__nucleus_fetch");
			expect(session.getMountedToolCommandNames().sort()).toEqual([...expected].sort());
			await session.waitForIdle();
			await session.sessionManager.flush();
			const saved = noticesOf(await rebuiltFromFile(session.sessionManager.getSessionFile()), MOUNT_NOTICE_TYPE);
			expect(saved.at(-1)?.details).toEqual(notice?.details);
		},
	);

	it("preserves a newer delivered removal of a partial catalog take while its untouched remainder unmounts", async () => {
		const setupHold = hold();
		const streaming = Promise.withResolvers<void>();
		const step = { release: Promise.withResolvers<void>(), taken: Promise.withResolvers<void>() };
		const created = await partialCatalogSession(setupHold, streaming, step);
		const { session, mock } = created;
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			streaming,
			async () => {
				await session.refreshMCPTools([mcpTool("search"), mcpTool("fetch")]);
				foldCatalogDuringMaintenance(session);
			},
			{
				afterParked: async () => {
					await session.refreshMCPTools([mcpTool("search")]);
					await session.refreshMCPTools([]);
					const recorded = Promise.withResolvers<void>();
					const unsubscribe = session.agent.subscribe(event => {
						if (
							event.type === "message_end" &&
							event.message.role === "custom" &&
							event.message.customType === MOUNT_NOTICE_TYPE
						)
							recorded.resolve();
					});
					try {
						step.release.resolve();
						await step.taken.promise;
						await recorded.promise;
					} finally {
						unsubscribe();
					}
					const notice = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).at(-1);
					expect(notice?.details).toEqual({ added: [], removed: ["mcp__nucleus_search"] });
					if (!notice) throw new Error("Expected the running request's removal notice");
					expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain(serializedContent(notice));
				},
			},
		);
		const before = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).length;
		created.hideCatalog();
		const sent = await nextPromptRequest(session, mock);
		expect(noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE)).toHaveLength(before);
		expect(sent).not.toContain("mcp__nucleus_fetch");
		expect(session.getMountedToolCommandNames()).toEqual([]);
	});

	it("leaves an unconsumed catalog remainder for the next hidden-catalog request", async () => {
		const { session, mock, hideCatalog } = await partialCatalogSession();
		await session.refreshMCPTools([mcpTool("search"), mcpTool("fetch")]);
		foldCatalogDuringMaintenance(session);
		const first = mock.calls.length;
		await session.prompt("consume only the rendered catalog");
		const request = mock.calls[first];
		expect(request.context.systemPrompt?.join("\n")).toContain("mcp__nucleus_search");
		expect(request.context.systemPrompt?.join("\n")).not.toContain("mcp__nucleus_fetch");
		expect(noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE)).toHaveLength(0);
		expect(JSON.stringify(request.context.messages)).not.toContain("mcp__nucleus_fetch");
		hideCatalog();
		const sent = await nextPromptRequest(session, mock);
		const notice = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).at(-1);
		expect(notice?.details).toEqual({ added: ["mcp__nucleus_fetch"], removed: [] });
		if (!notice) throw new Error("Expected the pending remainder on the next request");
		expect(occurrences(sent, serializedContent(notice))).toBe(1);
		expect(mock.calls.at(-1)?.context.systemPrompt).toEqual(["extension replacement"]);
	});

	it("leaves a pending removal after accepting a partial catalog addition", async () => {
		const { session, mock, hideCatalog } = await partialCatalogSession();
		await session.refreshMCPTools([mcpTool("fetch")]);
		await session.prompt("learn fetch");
		const learned = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).at(-1);
		expect(learned?.details).toEqual({ added: ["mcp__nucleus_fetch"], removed: [] });
		await session.refreshMCPTools([mcpTool("search")]);
		foldCatalogDuringMaintenance(session);
		const before = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).length;
		await session.prompt("consume only the new catalog addition");
		expect(noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE)).toHaveLength(before);
		expect(mock.calls.at(-1)?.context.systemPrompt?.join("\n")).toContain("mcp__nucleus_search");
		expect(mock.calls.at(-1)?.context.systemPrompt?.join("\n")).not.toContain("mcp__nucleus_fetch");
		hideCatalog();
		await nextPromptRequest(session, mock);
		expect(noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).at(-1)?.details).toEqual({
			added: [],
			removed: ["mcp__nucleus_fetch"],
		});
	});

	it("returns a partial catalog addition without fabricating its remounted removal remainder", async () => {
		const setupHold = hold();
		const streaming = Promise.withResolvers<void>();
		const created = await partialCatalogSession(setupHold, streaming, undefined, 3);
		const { session, mock } = created;
		await session.refreshMCPTools([mcpTool("fetch")]);
		await session.prompt("learn fetch");
		const learned = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).at(-1);
		expect(learned?.details).toEqual({ added: ["mcp__nucleus_fetch"], removed: [] });
		if (!learned) throw new Error("Expected fetch's delivered addition");
		expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain(serializedContent(learned));
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			streaming,
			async () => {
				await session.refreshMCPTools([mcpTool("search")]);
				foldCatalogDuringMaintenance(session);
			},
			{ afterParked: () => session.refreshMCPTools([mcpTool("search"), mcpTool("fetch")]) },
		);
		created.hideCatalog();
		const sent = await nextPromptRequest(session, mock);
		const notice = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).at(-1);
		expect(notice?.details).toEqual({ added: ["mcp__nucleus_search"], removed: [] });
		if (!notice) throw new Error("Expected the refused catalog addition");
		expect(occurrences(sent, serializedContent(notice))).toBe(1);
		expect(session.getMountedToolCommandNames().sort()).toEqual(["mcp__nucleus_fetch", "mcp__nucleus_search"]);
		await session.waitForIdle();
		await session.sessionManager.flush();
		const saved = noticesOf(await rebuiltFromFile(session.sessionManager.getSessionFile()), MOUNT_NOTICE_TYPE);
		expect(saved.at(-1)?.details).toEqual(notice.details);
	});

	it("restores both refused roster tokens before announcing the final live roster", async () => {
		const setupHold = hold();
		const hooks = setupHooks(setupHold, 2);
		const streaming = Promise.withResolvers<void>();
		const created = await createSession({
			tools: [stubTool("read"), stubTool("bash"), stubTool("grep")],
			responses: [{ content: ["warm"], usage: CACHE_WRITE }, callUntilAborted(streaming)],
			on: hooks.on,
			config: { rebuildSystemPrompt: async names => ({ systemPrompt: [`tools:${names.join(",")}`] }) },
		});
		const { session, mock } = created;
		await session.setActiveToolPresentation(["read"], []);
		await session.prompt("warm the declared read roster");
		const drainSetup = hold();
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			streaming,
			() => session.setActiveToolPresentation(["read", "bash"], []),
			{
				beforeDrain: () => session.setActiveToolPresentation(["read", "bash", "grep"], []),
				afterDrainParked: async () => {
					await session.setActiveToolPresentation(["read", "bash"], []);
					parkNextPromptSetup(drainSetup);
				},
			},
		);
		drainSetup.open();
		const sent = await nextPromptRequest(session, mock);
		const notice = noticesOf(session.agent.state.messages, ROSTER_NOTICE_TYPE).at(-1);
		expect(notice?.details).toMatchObject({ added: ["bash"], removed: [], changed: [] });
		if (!notice) throw new Error("Expected the final live bash roster notice");
		expect(occurrences(sent, serializedContent(notice))).toBe(1);
	});

	/** Image descriptions that send each image as a failure note and describe it on a retry a minute later. */
	function lateImageDescriptions() {
		// Descriptions persist under the artifacts dir, so a shared dir would hand one fixture another's description.
		const artifactsDir = `${harness.cwd}/late-images-${Bun.randomUUIDv7()}`;
		const localProtocolOptions = { getArtifactsDir: () => artifactsDir, getSessionId: () => "reset-window" };
		let reply: string | undefined;
		const vision = sonnet();
		const descriptions = new ImageDescriptions(() => ({
			modelRegistry: {
				getAvailable: () => [vision],
				getAvailableForProviders: () => [vision],
				getApiKey: async () => "test-key",
				resolver: () => async () => "test-key",
			} as unknown as ImageDescriptionDeps["modelRegistry"],
			settings: Settings.isolated(),
			localProtocolOptions,
			// No test here is about `prepare`'s deadline. Set beyond any test's run, it cannot cut a many-image describe
			// short and leave an image with its old description.
			timeoutMs: 3_600_000,
			completeImpl: (async () =>
				reply === undefined
					? assistantMessage("", { stopReason: "error" })
					: assistantMessage(reply)) as typeof completeSimple,
		}));
		/** Leaves `model`'s description of the image in `data` late: the model has the failure note, not `text`. */
		const settle = async (model: Model, data: string, text: string): Promise<void> => {
			const textOnly: Model = { ...model, input: ["text"] };
			const context: Context = {
				systemPrompt: [],
				messages: [
					userMessage([
						{ type: "text", text: "what is this?" },
						{ type: "image", data, mimeType: "image/png" },
					]),
				],
			};
			reply = undefined;
			await descriptions.transform(context, textOnly);
			reply = text;
			const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
			try {
				await descriptions.transform(context, textOnly);
			} finally {
				clock.mockRestore();
			}
		};
		/** Describes the images in `data` as `text` for a text-only `model`, without sending them. */
		const describeImages = async (model: Model, data: readonly string[], text: string): Promise<void> => {
			const textOnly: Model = { ...model, input: ["text"] };
			reply = text;
			await descriptions.prepare(
				data.map(image => userMessage([{ type: "image", data: image, mimeType: "image/png" }])),
				textOnly,
			);
		};
		/** Deletes the descriptions saved beside the images, so describing an image again asks the vision model. */
		const forgetSavedDescriptions = async (): Promise<number> => {
			const localRoot = resolveLocalRoot(localProtocolOptions);
			let forgotten = 0;
			for await (const name of new Bun.Glob("*.description.md").scan({ cwd: localRoot })) {
				await fs.rm(path.join(localRoot, name));
				forgotten++;
			}
			return forgotten;
		};
		/** The image in `data` with its current description in its place, serialized. */
		const describedAs = (data: string): string =>
			JSON.stringify(descriptions.withDescriptions(userMessage([{ type: "image", data, mimeType: "image/png" }])));
		return { descriptions, settle, describeImages, forgetSavedDescriptions, describedAs };
	}

	it("refuses a prompt that enters while /clear waits before its reset", async () => {
		const hooks = setupHooks();
		const { session, mock, dropped, answered } = await createSession({ on: hooks.on });
		const clear = await clearHeldBeforeReset(session);
		try {
			const prompting = session.prompt("question during clear");
			// A run that starts would wait for the held drain, so the test races the prompt with the model call.
			await Promise.race([prompting, answered]);
			expect(mock.calls).toHaveLength(0);
			expect(hooks.counter.runs).toBe(0);
			expect(dropped).toEqual(["question during clear"]);
			expect(session.agent.state.isStreaming).toBe(false);
		} finally {
			clear.open();
		}
		expect(await clear.clearing).toEqual({ droppedCount: 0 });
	});

	it("refuses a prompt that enters while /new waits before its reset", async () => {
		const hooks = setupHooks();
		const { session, mock, dropped } = await createSession({ on: hooks.on });
		const { starting, held } = newSessionHeldBeforeReset(session);
		await held.reached;
		try {
			await session.prompt("question during new");
			expect(hooks.counter.runs).toBe(0);
			expect(dropped).toEqual(["question during new"]);
			expect(mock.calls).toHaveLength(0);
		} finally {
			held.open();
		}
		expect(await starting).toBe(true);
	});

	it("hands back a prompt waiting behind a run that /new aborts instead of running it in the old session", async () => {
		const { session, mock, dropped, client } = await promptParkedBehindContinue();
		const { starting, held } = newSessionHeldBeforeReset(session);
		await held.reached;
		try {
			await client;
			expect(dropped).toEqual(["client task"]);
			expect(mock.calls).toHaveLength(1);
		} finally {
			held.open();
		}
		expect(await starting).toBe(true);
	});

	it("gives back the plan reference and auto arm of a prompt /new refused after its setup, when /new then fails", async () => {
		const { session, mock, client } = await promptParkedBehindContinue({
			autoPrewalk: true,
			approveAfterContinue: true,
		});
		expect(session.getPrewalkState()).toBeDefined();
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		held.open();
		await expect(starting).rejects.toThrow("recorder drain failed");
		await client;
		expect(session.getPrewalkState()).toBeUndefined();
		expect(planReferences(convertToLlm([...session.agent.state.messages]))).toBe(0);
		expect(await planInjectedByNextPrompt(session, mock)).toBe(1);
	});

	it("keeps the plan marked sent when a newer send marked it while the refused prompt waited", async () => {
		const { session, mock, client } = await promptParkedBehindContinue({ autoPrewalk: true });
		session.markPlanReferenceSent();
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		held.open();
		await expect(starting).rejects.toThrow("recorder drain failed");
		await client;
		expect(await planInjectedByNextPrompt(session, mock)).toBe(0);
	});

	it("gives back the plan reference when a newer refused setup only armed auto-prewalk", async () => {
		const { session, mock, client, parked } = await promptParkedBehindContinue({
			autoPrewalk: true,
			approveAfterContinue: true,
		});
		const firstArm = session.getPrewalkState();
		expect(firstArm).toBeDefined();
		// A user-invoked skill prompt queued for the next turn starts its own hidden drain, which arms and parks too.
		await session.sendCustomMessage(
			{ customType: SKILL_PROMPT_MESSAGE_TYPE, content: "run the skill", display: true, attribution: "user" },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		await parked(2);
		// The second setup dropped the first prompt's unused arm and armed its own.
		expect(session.getPrewalkState()).toBeDefined();
		expect(session.getPrewalkState()).not.toBe(firstArm);
		const drainSetup = hold();
		parkNextPromptSetup(drainSetup);
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		held.open();
		await expect(starting).rejects.toThrow("recorder drain failed");
		await client;
		try {
			expect(session.getPrewalkState()).toBeUndefined();
		} finally {
			drainSetup.open();
		}
		expect(planReferences(convertToLlm([...session.agent.state.messages]))).toBe(0);
		expect(await planInjectedByNextPrompt(session, mock)).toBe(1);
	});

	it("refuses a prompt that enters while /clear waits after its reset, before its boundary", async () => {
		const { session, mock, dropped } = await createSession();
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			await session.prompt("question before boundary");
			expect(dropped).toEqual(["question before boundary"]);
			expect(mock.calls).toHaveLength(0);
		} finally {
			held.open();
		}
		expect(await clearing).toEqual({ droppedCount: 0 });
	});

	it("refuses prompts in a second /clear after a first one ended", async () => {
		const { session, mock, dropped, answered } = await createSession();
		expect(await session.resetSessionContext()).toEqual({ droppedCount: 0 });
		const clear = await clearHeldBeforeReset(session);
		try {
			await Promise.race([session.prompt("question during second clear"), answered]);
			expect(mock.calls).toHaveLength(0);
			expect(dropped).toEqual(["question during second clear"]);
		} finally {
			clear.open();
		}
		await clear.clearing;
	});

	it("runs a prompt sent after /new failed before its reset", async () => {
		const { session, mock, dropped } = await createSession();
		vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockRejectedValueOnce(
			new Error("recorder drain failed"),
		);
		await expect(session.newSession()).rejects.toThrow("recorder drain failed");
		await session.prompt("question after failed new");
		expect(dropped).toEqual([]);
		expect(mock.calls).toHaveLength(1);
	});

	it("persists the next accepted request after /new fails before its reset", async () => {
		const { session, mock, sessionManager } = await createSession({ persisted: true });
		const file = sessionManager.getSessionFile();
		vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockRejectedValueOnce(
			new Error("recorder drain failed"),
		);
		await expect(session.newSession()).rejects.toThrow("recorder drain failed");
		await session.prompt("PERSIST_AFTER_FAILED_NEW");
		await session.waitForIdle();
		await sessionManager.flush();
		expect(mock.calls).toHaveLength(1);
		expect(sessionManager.getSessionFile()).toBe(file);
		expect(userTexts(session.agent.state.messages)).toEqual(["PERSIST_AFTER_FAILED_NEW"]);
		expect(session.agent.state.messages.filter(message => message.role === "assistant")).toHaveLength(1);
		const saved = await rebuiltFromFile(file);
		expect(userTexts(saved)).toEqual(["PERSIST_AFTER_FAILED_NEW"]);
		expect(saved.filter(message => message.role === "assistant")).toHaveLength(1);
	});

	it("runs a prompt a session_clear handler sends after the boundary", async () => {
		const failures: unknown[] = [];
		const handler: { session?: AgentSession } = {};
		const { session, sessionManager, mock } = await createSession({
			on: pi => {
				pi.on("session_clear", async () => {
					await handler.session
						?.sendUserMessage("question from clear handler")
						.catch(error => failures.push(error));
				});
			},
		});
		handler.session = session;
		expect(await session.resetSessionContext()).toEqual({ droppedCount: 0 });
		expect(failures).toEqual([]);
		expect(mock.calls).toHaveLength(1);
		expect(userTexts(sessionManager.buildSessionContext().messages)).toEqual(["question from clear handler"]);
	});

	it("drops a user-authored extension message that would start a turn while /clear waits before its reset", async () => {
		const hooks = setupHooks();
		const { session, mock, answered } = await createSession({ on: hooks.on });
		const warn = vi.spyOn(logger, "warn");
		const clear = await clearHeldBeforeReset(session);
		try {
			const sending = session.sendCustomMessage(
				{ customType: "reset-window-note", content: "note during clear", display: true, attribution: "user" },
				{ triggerTurn: true },
			);
			await Promise.race([sending, answered]);
			expect(mock.calls).toHaveLength(0);
			expect(await sending).toBe(false);
			expect(hooks.counter.runs).toBe(0);
			expect(warn.mock.calls.filter(call => JSON.stringify(call).includes("reset-window-note"))).toHaveLength(1);
			expect(JSON.stringify(session.agent.state.messages)).not.toContain("note during clear");
		} finally {
			clear.open();
		}
		await clear.clearing;
	});

	it("drops an agent message whose usage preflight returns into /new's window", async () => {
		const { session, mock } = await createSession();
		const warn = vi.spyOn(logger, "warn");
		const preflight = hold();
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async () => {
			await preflight.pass();
			// A committed fallback: the only return of an aborted preflight that reaches the claim.
			return true;
		});
		const sending = session.sendCustomMessage(
			{ customType: "reset-window-agent-note", content: "agent note", display: false, attribution: "agent" },
			{ triggerTurn: true },
		);
		await preflight.reached;
		const { starting, held } = newSessionHeldBeforeReset(session);
		await held.reached;
		try {
			preflight.open();
			expect(await sending).toBe(false);
			expect(mock.calls).toHaveLength(0);
			expect(warn.mock.calls.filter(call => JSON.stringify(call).includes("reset-window-agent-note"))).toHaveLength(
				1,
			);
			expect(JSON.stringify(session.agent.state.messages)).not.toContain("agent note");
		} finally {
			preflight.open();
			held.open();
		}
		expect(await starting).toBe(true);
	});

	const failedTurn = (): AgentMessage[] => [
		userMessage("question"),
		assistantMessage("partial", { stopReason: "error", errorMessage: "overloaded" }),
	];

	it("skips a retry whose continue comes due while /clear waits before its reset", async () => {
		const { session, mock, answered } = await createSession({ messages: failedTurn() });
		// `retry()` gives its continue no skip callback, and /clear's held drain keeps the post-prompt tasks busy, so
		// the skip's debug line is the only sign that the continue came due without running.
		const skipped = Promise.withResolvers<void>();
		const debug = logger.debug;
		vi.spyOn(logger, "debug").mockImplementation((message, context) => {
			if (message === "agent.continue skipped after scheduling" && context?.source === "manual-retry") {
				skipped.resolve();
			}
			debug(message, context);
		});
		const clear = await clearHeldBeforeReset(session);
		try {
			expect(await session.retry()).toBe(true);
			await Promise.race([skipped.promise, answered]);
			expect(mock.calls).toHaveLength(0);
			expect(session.agent.state.isStreaming).toBe(false);
		} finally {
			clear.open();
		}
		await clear.clearing;
	});

	it("skips a retry whose continue comes due while /new waits before its reset", async () => {
		const { session, mock } = await createSession({ messages: failedTurn() });
		const { starting, held } = newSessionHeldBeforeReset(session);
		await held.reached;
		try {
			expect(await session.retry()).toBe(true);
			// The continue is the only post-prompt task left after /new's abort, so idle means it settled.
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(0);
			expect(session.agent.state.isStreaming).toBe(false);
		} finally {
			held.open();
		}
		expect(await starting).toBe(true);
	});

	it("leaves an IRC wake's records and held follow-up for /clear's reset when its window closes before the reset", async () => {
		const { session, mock } = await createSession();
		await queueBlockedFollowUp(session);
		const clear = await clearHeldBeforeReset(session);
		try {
			const wake = ircEntryRefusal(session, "PING");
			await deliverPeerMessage(session, "PING");
			await wake.refused;
			// Refused in the step that drained the record, before a wake parks the follow-up for its turn.
			expect(userTexts(session.agent.peekFollowUpQueue())).toEqual(["held follow-up"]);
		} finally {
			clear.open();
		}
		await clear.clearing;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
		expect(session.isStreaming).toBe(false);
		expect(session.ircWakesPending).toBe(false);
	});

	it("refuses an IRC wake whose work-pool wait ends inside /new's window, taking nothing from the queues", async () => {
		AgentRegistry.global().register({
			id: "Sub",
			displayName: "Sub",
			kind: "sub",
			parentId: "Main",
			session: null,
		});
		try {
			const { session, mock } = await createSession();
			session.yieldQueue.register<string>(BACKGROUND_TYPE, {
				build: entries => ({
					role: "custom",
					customType: BACKGROUND_TYPE,
					content: entries.join("\n"),
					display: true,
					attribution: "agent",
					timestamp: Date.now(),
				}),
			});
			await queueBlockedFollowUp(session);
			const releaseWakeHold = session.holdIrcWakes();
			const workPoolYield = hold();
			vi.spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(workPoolYield.pass);
			await session.deliverIrcMessage({ id: "irc-p", from: "Main", to: "Sub", body: "FROM_PARENT", ts: Date.now() });
			await session.deliverIrcMessage({ id: "irc-q", from: "Peer", to: "Sub", body: "FROM_PEER", ts: Date.now() });
			// The wait follows the window's close in the step that started the wake.
			await workPoolYield.reached;
			session.yieldQueue.enqueue(BACKGROUND_TYPE, "BACKGROUND_RESULT");
			const { starting, held } = newSessionHeldBeforeReset(session);
			await held.reached;
			try {
				const followUpBack = followUpQueueHolds(session, "held follow-up");
				workPoolYield.open();
				// The wake's `.finally` puts the parked follow-up back once its claim is refused.
				await followUpBack;
				expect(mock.calls).toHaveLength(0);
				expect(session.yieldQueue.has(BACKGROUND_TYPE)).toBe(true);
			} finally {
				workPoolYield.open();
				held.open();
			}
			expect(await starting).toBe(true);
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			releaseWakeHold();
			expect(session.ircWakesPending).toBe(false);
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	it("delivers an IRC message refused before /clear's boundary in a wake turn after it", async () => {
		const { session, sessionManager, mock } = await createSession();
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		// A wake calls this only once it has passed its entry check, in the step that opens its in-flight bracket.
		const yieldJoins = vi.spyOn(session, "whenWorkPoolYieldSettled");
		const wake = ircEntryRefusal(session, "PING_AFTER_RESET");
		try {
			await deliverPeerMessage(session, "PING_AFTER_RESET");
			await wake.refused;
			expect(yieldJoins).not.toHaveBeenCalled();
			expect(mock.calls).toHaveLength(0);
		} finally {
			// Read while /clear is still held: the wake that delivers the handed-back record after the close calls it too.
			const wakeStarted = yieldJoins.mock.calls.length > 0;
			// A wake that started in the hold runs its `.then` on this settled promise before this continuation does:
			// it has claimed, or its claim check has refused it, so the abort below never races its claim.
			if (wakeStarted) await session.whenWorkPoolYieldSettled();
			// Opened before the abort, so none of the abort's awaits can wait on the held transition.
			held.open();
			if (wakeStarted) await session.abort();
			await clearing;
			await session.waitForIdle();
		}
		expect(JSON.stringify(sessionManager.buildSessionContext().messages)).toContain("PING_AFTER_RESET");
	});

	it("runs a prompt sent after /clear failed in its memory reset", async () => {
		const { session, mock, dropped } = await createSession();
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(
			new Error("memory reset failed"),
		);
		await expect(session.resetSessionContext()).rejects.toThrow("memory reset failed");
		await session.prompt("question after failed clear");
		expect(dropped).toEqual([]);
		expect(mock.calls).toHaveLength(1);
	});

	it("does not send the plan again when /new fails after refusing a prompt that only armed auto-prewalk", async () => {
		const setupHold = hold();
		const hooks = setupHooks(setupHold, 2);
		const continueStreaming = Promise.withResolvers<void>();
		const { session, sessionManager, agent, mock } = await createSession({
			settings: { "prewalk.auto": "on" },
			responses: [{ content: ["first answer"] }, callUntilAborted(continueStreaming)],
			on: hooks.on,
		});
		approvePlan(session, sessionManager);
		armAutoPrewalk(session, true);
		await session.prompt("first task");
		expect(planReferences(mock.calls[0]?.context.messages ?? [])).toBe(1);
		// An unanswered prompt for the continue to answer while the second prompt waits behind it.
		session.agent.appendMessage(userMessage("pending question"));
		const client = session.prompt("second task");
		await setupHold.reached;
		session.resumeAfterAskReanswer();
		await continueStreaming.promise;
		const parked = watchBusyRetry(agent);
		setupHold.open();
		await parked(1);
		// The second prompt armed auto-prewalk and skipped the plan, which the first prompt had sent.
		expect(session.getPrewalkState()).toBeDefined();
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		held.open();
		await expect(starting).rejects.toThrow("recorder drain failed");
		await client;
		expect(await planInjectedByNextPrompt(session, mock)).toBe(0);
	});

	it("hands the next-turn messages a refused prompt took to the next prompt, in their order and ahead of any queued since", async () => {
		const { session, mock, client } = await promptParkedWithNextTurnMessages(["NEXT_TURN_A", "NEXT_TURN_B"]);
		// Queued after the parked prompt took A and B and before its refusal: a give-back that appends puts it first.
		await queueNextTurn(session, "NEXT_TURN_C");
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		held.open();
		await expect(starting).rejects.toThrow("recorder drain failed");
		await client;
		const markers = ["NEXT_TURN_A", "NEXT_TURN_B", "NEXT_TURN_C"];
		const sent = await nextPromptRequest(session, mock);
		expect(markers.map(marker => occurrences(sent, marker))).toEqual([1, 1, 1]);
		const positions = markers.map(marker => sent.indexOf(marker));
		expect(positions).toEqual(positions.toSorted((a, b) => a - b));
		const transcript = JSON.stringify(session.agent.state.messages);
		expect(markers.map(marker => occurrences(transcript, marker))).toEqual([1, 1, 1]);
	});

	it("clears the next-turn messages a refused prompt gave back when /new fails after its reset", async () => {
		const { session, mock, client } = await promptParkedWithNextTurnMessages(["NEXT_TURN_A", "NEXT_TURN_B"]);
		vi.spyOn(SessionManager.prototype, "newSession").mockRejectedValueOnce(new Error("session file write failed"));
		await expect(session.newSession()).rejects.toThrow("session file write failed");
		await client;
		const sent = await nextPromptRequest(session, mock);
		expect([occurrences(sent, "NEXT_TURN_A"), occurrences(sent, "NEXT_TURN_B")]).toEqual([0, 0]);
	});

	it("hands the batch of a hidden next-turn drain /new refused to the next prompt when /new fails before its reset", async () => {
		const { session, mock, client, parked } = await promptParkedBehindContinue();
		// A user-invoked skill prompt queued for the next turn starts its own hidden drain, which takes it and parks too.
		await session.sendCustomMessage(
			{ customType: SKILL_PROMPT_MESSAGE_TYPE, content: "run the skill", display: true, attribution: "user" },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		await parked(2);
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		held.open();
		await expect(starting).rejects.toThrow("recorder drain failed");
		await client;
		const sent = await nextPromptRequest(session, mock);
		expect(occurrences(sent, "run the skill")).toBe(1);
		expect(occurrences(JSON.stringify(session.agent.state.messages), "run the skill")).toBe(1);
	});

	it("hands back the next-turn messages a setup took when /new's window refuses it while abort() waits for a project move", async () => {
		const setupHold = hold();
		const hooks = setupHooks(setupHold);
		const switchHold = hold();
		const disconnected = Promise.withResolvers<void>();
		const subscribe = Agent.prototype.subscribe;
		vi.spyOn(Agent.prototype, "subscribe").mockImplementation(function (this: Agent, listener) {
			const unsubscribe = subscribe.call(this, listener);
			return () => {
				unsubscribe();
				disconnected.resolve();
			};
		});
		const { session, mock, answered } = await createSession({
			on: pi => {
				hooks.on(pi);
				pi.on("session_before_switch", switchHold.pass);
			},
		});
		const takeHold = holdSetupBeforeNextTurnTake();
		const client = session.prompt("client task");
		await takeHold.reached;
		for (const content of ["NEXT_TURN_A", "NEXT_TURN_B"]) await queueNextTurn(session, content);
		takeHold.open();
		// Parked in its `before_agent_start` hook, after it took the next-turn messages.
		await setupHold.reached;
		vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockRejectedValueOnce(
			new Error("recorder drain failed"),
		);
		const starting = session.newSession();
		await switchHold.reached;
		// A move that starts once /new is past its entry holds /new's abort before that abort moves the generation.
		session.holdProjectMoveInput();
		switchHold.open();
		await disconnected.promise;
		setupHold.open();
		// A prompt that dispatches answers before the move ends, so the test races the prompt with the model call.
		await Promise.race([client, answered]);
		session.releaseProjectMoveInput();
		await expect(starting).rejects.toThrow("recorder drain failed");
		await client;
		const sent = await nextPromptRequest(session, mock);
		expect([occurrences(sent, "NEXT_TURN_A"), occurrences(sent, "NEXT_TURN_B")]).toEqual([1, 1]);
		expect(sent.indexOf("NEXT_TURN_A")).toBeLessThan(sent.indexOf("NEXT_TURN_B"));
	});

	it("hands a hidden next-turn drain refused at its entry during /clear's memory reset to the next prompt", async () => {
		const { session, mock } = await createSession();
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			// Queued after /clear cleared the next-turn queue, so it belongs to the conversation after the reset.
			session.queueDeferredMessage({
				role: "custom",
				customType: "reset-window-deferred",
				content: "DEFERRED_NOTE",
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			});
		} finally {
			held.open();
		}
		await clearing;
		// A drain that ran is still a post-prompt task until its run settles.
		await session.waitForIdle();
		const sent = await nextPromptRequest(session, mock);
		expect(occurrences(sent, "DEFERRED_NOTE")).toBe(1);
	});

	it("keeps an IRC message /new's window refused out of the reset session when /new fails after its reset", async () => {
		const { session, mock } = await createSession();
		failNewSessionAfterReset();
		const { starting, held } = newSessionHeldBeforeReset(session);
		await held.reached;
		try {
			const wake = ircEntryRefusal(session, "PING_BEFORE_RESET");
			await deliverPeerMessage(session, "PING_BEFORE_RESET");
			await wake.refused;
			await wake.waitOutPinWake();
		} finally {
			held.open();
		}
		await expect(starting).rejects.toThrow("session file write failed");
		const sent = await nextPromptRequest(session, mock);
		expect(occurrences(sent, "PING_BEFORE_RESET")).toBe(0);
	});

	it("gives back the roster notice a refused prompt took, when /new then fails before its reset", async () => {
		const setupHold = hold();
		const continueStreaming = Promise.withResolvers<void>();
		const created = await rosterNoticeSession(setupHold, continueStreaming);
		const { session, mock } = created;
		await noticeTakenByRefusedPrompt(created, setupHold, continueStreaming, () =>
			session.setActiveToolPresentation(["read", "bash"], []),
		);
		const sent = await nextPromptRequest(session, mock);
		expect(noticeCopies(session, sent, ROSTER_NOTICE_TYPE)).toBe(1);
	});

	it("gives back the tool-command mount notice a refused prompt took, when /new then fails before its reset", async () => {
		const setupHold = hold();
		const continueStreaming = Promise.withResolvers<void>();
		const created = await mountNoticeSession(setupHold, continueStreaming);
		const { session, mock } = created;
		await noticeTakenByRefusedPrompt(created, setupHold, continueStreaming, () =>
			session.refreshMCPTools([mcpTool("search")]),
		);
		const sent = await nextPromptRequest(session, mock);
		expect(noticeCopies(session, sent, MOUNT_NOTICE_TYPE)).toBe(1);
	});

	it("gives back the late image description notice a refused prompt took, when /new then fails before its reset", async () => {
		const setupHold = hold();
		const hooks = setupHooks(setupHold);
		const continueStreaming = Promise.withResolvers<void>();
		const late = lateImageDescriptions();
		const created = await createSession({
			responses: [callUntilAborted(continueStreaming)],
			on: hooks.on,
			config: { imageDescriptions: late.descriptions },
		});
		const { session, mock } = created;
		await noticeTakenByRefusedPrompt(created, setupHold, continueStreaming, () =>
			late.settle(sonnet(), TINY_PNG_BASE64, LATE_DESCRIPTION),
		);
		const sent = await nextPromptRequest(session, mock);
		expect(occurrences(sent, LATE_DESCRIPTION)).toBe(1);
	});

	it("gives back the next-turn messages of two refused prompts in the order they were queued", async () => {
		const { session, mock, client, parked } = await promptParkedWithNextTurnMessages(["NEXT_TURN_A"]);
		// Queued after the client prompt took A; a skill prompt's hidden drain takes B with it and parks too.
		await queueNextTurn(session, "NEXT_TURN_B");
		await session.sendCustomMessage(
			{ customType: SKILL_PROMPT_MESSAGE_TYPE, content: "run the skill", display: true, attribution: "user" },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		await parked(2);
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		held.open();
		await expect(starting).rejects.toThrow("recorder drain failed");
		await client;
		const markers = ["NEXT_TURN_A", "NEXT_TURN_B", "run the skill"];
		const sent = await nextPromptRequest(session, mock);
		expect(markers.map(marker => occurrences(sent, marker))).toEqual([1, 1, 1]);
		const positions = markers.map(marker => sent.indexOf(marker));
		expect(positions).toEqual(positions.toSorted((a, b) => a - b));
	});

	it("keeps a refused prompt's roster notice given back when a later refused setup took none", async () => {
		const setupHold = hold();
		const continueStreaming = Promise.withResolvers<void>();
		const created = await rosterNoticeSession(setupHold, continueStreaming);
		const { session, mock } = created;
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			continueStreaming,
			() => session.setActiveToolPresentation(["read", "bash"], []),
			{ beforeDrain: async () => {} },
		);
		const sent = await nextPromptRequest(session, mock);
		expect(noticeCopies(session, sent, ROSTER_NOTICE_TYPE)).toBe(1);
	});

	it("keeps a refused prompt's mount notice given back when a later refused setup took none", async () => {
		const setupHold = hold();
		const continueStreaming = Promise.withResolvers<void>();
		const created = await mountNoticeSession(setupHold, continueStreaming);
		const { session, mock } = created;
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			continueStreaming,
			() => session.refreshMCPTools([mcpTool("search")]),
			{ beforeDrain: async () => {} },
		);
		const sent = await nextPromptRequest(session, mock);
		expect(noticeCopies(session, sent, MOUNT_NOTICE_TYPE)).toBe(1);
	});

	it("gives back the mount changes of two refused prompts when the later one took a change made after the first", async () => {
		const setupHold = hold();
		const continueStreaming = Promise.withResolvers<void>();
		const created = await mountNoticeSession(setupHold, continueStreaming);
		const { session, mock } = created;
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			continueStreaming,
			() => session.refreshMCPTools([mcpTool("search")]),
			{ beforeDrain: () => session.refreshMCPTools([]) },
		);
		const sent = await nextPromptRequest(session, mock);
		expect([occurrences(sent, "mcp__nucleus_fetch"), occurrences(sent, "mcp__nucleus_search")]).toEqual([1, 1]);
	});

	it("gives back only the late image description a refused prompt took, not one an earlier prompt sent", async () => {
		const setupHold = hold();
		const hooks = setupHooks(setupHold, 2);
		const continueStreaming = Promise.withResolvers<void>();
		const late = lateImageDescriptions();
		const created = await createSession({
			responses: [{ content: ["first answer"] }, callUntilAborted(continueStreaming)],
			on: hooks.on,
			config: { imageDescriptions: late.descriptions },
		});
		const { session, mock } = created;
		await late.settle(sonnet(), RED_PNG_BASE64, "SENT_IMAGE_DESCRIPTION");
		// The first prompt runs and sends that late description.
		await session.prompt("first task");
		await noticeTakenByRefusedPrompt(created, setupHold, continueStreaming, () =>
			late.settle(sonnet(), TINY_PNG_BASE64, LATE_DESCRIPTION),
		);
		const sent = await nextPromptRequest(session, mock);
		expect([occurrences(sent, "SENT_IMAGE_DESCRIPTION"), occurrences(sent, LATE_DESCRIPTION)]).toEqual([1, 1]);
	});

	it("lets a late image description a refused prompt took stand when /new fails after its reset", async () => {
		const setupHold = hold();
		const hooks = setupHooks(setupHold);
		const continueStreaming = Promise.withResolvers<void>();
		const late = lateImageDescriptions();
		const created = await createSession({
			responses: [callUntilAborted(continueStreaming)],
			on: hooks.on,
			config: { imageDescriptions: late.descriptions },
		});
		const { session, mock } = created;
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			continueStreaming,
			() => late.settle(sonnet(), TINY_PNG_BASE64, LATE_DESCRIPTION),
			{ throwAfterReset: true },
		);
		const sent = await nextPromptRequest(session, mock);
		expect(occurrences(sent, LATE_DESCRIPTION)).toBe(0);
	});

	it("records no plan reference for refused setup and injects exactly one on the next accepted request", async () => {
		const { session, sessionManager, mock, client } = await promptParkedBehindContinue();
		failNewSessionAfterReset();
		const entriesBeforeRefusal = sessionManager.getEntries().length;
		await expect(session.newSession()).rejects.toThrow("session file write failed");
		await client;
		await session.waitForIdle();
		expect(planReferences(convertToLlm([...session.agent.state.messages]))).toBe(0);
		expect(
			sessionManager
				.getEntries()
				.slice(entriesBeforeRefusal)
				.filter(entry => JSON.stringify(entry).includes("plan-mode-reference")),
		).toHaveLength(0);
		const from = mock.calls.length;
		await session.prompt("next task");
		expect(mock.calls.slice(from)).toHaveLength(1);
		expect(planReferences(mock.calls[from].context.messages)).toBe(1);
	});

	it("does not approve a plan the new session drafts when /new fails after the session manager's switch", async () => {
		const failures = [
			{
				fail: () => {
					vi.spyOn(SessionManager.prototype, "ensureOnDisk").mockRejectedValueOnce(
						new Error("session file create failed"),
					);
				},
				message: "session file create failed",
			},
			{
				fail: () => {
					vi.spyOn(SessionSecrets.prototype, "load").mockRejectedValueOnce(new Error("secrets load failed"));
				},
				message: "secrets load failed",
			},
		];
		for (const { fail, message } of failures) {
			const { session, sessionManager, mock } = await createSession();
			approvePlan(session, sessionManager);
			fail();
			await expect(session.newSession()).rejects.toThrow(message);
			// A draft at the old approved path, in the new session's own `local://` root: the approval was the old one's.
			writeLocalUrl(sessionManager, PLAN_URL, `# Draft\n\n${PLAN_MARKER}\n`);
			expect(await planInjectedByNextPrompt(session, mock)).toBe(0);
		}
	});

	it("drops an IRC message whose wake /new's window refused at its claim during a project move, when /new fails after its reset", async () => {
		const switchHold = hold();
		const disconnected = Promise.withResolvers<void>();
		const subscribe = Agent.prototype.subscribe;
		vi.spyOn(Agent.prototype, "subscribe").mockImplementation(function (this: Agent, listener) {
			const unsubscribe = subscribe.call(this, listener);
			return () => {
				unsubscribe();
				disconnected.resolve();
			};
		});
		const { session, mock } = await createSession({ on: pi => pi.on("session_before_switch", switchHold.pass) });
		const workPoolYield = hold();
		vi.spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(workPoolYield.pass);
		await deliverPeerMessage(session, "PING_DURING_MOVE");
		// The wait follows the window's close in the step that started the wake.
		await workPoolYield.reached;
		failNewSessionAfterReset();
		const starting = session.newSession();
		await switchHold.reached;
		// A move that starts once /new is past its entry holds /new's abort before that abort moves the generation.
		session.holdProjectMoveInput();
		switchHold.open();
		await disconnected.promise;
		workPoolYield.open();
		session.releaseProjectMoveInput();
		await expect(starting).rejects.toThrow("session file write failed");
		const sent = await nextPromptRequest(session, mock);
		expect(occurrences(sent, "PING_DURING_MOVE")).toBe(0);
	});

	it("keeps a session-stop continuation a refused hidden drain took when /new fails before its reset", async () => {
		const drainHold = hold();
		const continueStreaming = Promise.withResolvers<void>();
		let stops = 0;
		let starts = 0;
		const { session, agent } = await createSession({
			responses: [{ content: ["first answer"] }, callUntilAborted(continueStreaming)],
			on: pi => {
				pi.on("session_stop", () =>
					stops++ === 0 ? { continue: true, additionalContext: "STOP_CONTINUATION" } : undefined,
				);
				pi.on("before_agent_start", async () => {
					// The continuation's hidden drain is the second start.
					if (++starts === 2) await drainHold.pass();
				});
			},
		});
		// The drain is a post-prompt task of this prompt, which waits for it: the prompt settles once /new refuses it.
		const first = session.prompt("first task");
		await drainHold.reached;
		// An unanswered prompt for the continue to answer while the drain waits behind it.
		session.agent.appendMessage(userMessage("pending question"));
		session.resumeAfterAskReanswer();
		await continueStreaming.promise;
		const parked = watchBusyRetry(agent);
		drainHold.open();
		await parked(1);
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		held.open();
		await expect(starting).rejects.toThrow("recorder drain failed");
		await first;
		await session.waitForIdle();
		await session.prompt("next task");
		expect(occurrences(JSON.stringify(session.agent.state.messages), "STOP_CONTINUATION")).toBe(1);
	});

	it("gives back a refused prompt's mount notice under a later unmount nothing took before /new failed", async () => {
		const setupHold = hold();
		const continueStreaming = Promise.withResolvers<void>();
		const created = await mountNoticeSession(setupHold, continueStreaming);
		const { session, mock } = created;
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			continueStreaming,
			() => session.refreshMCPTools([mcpTool("search")]),
			{ afterParked: () => session.refreshMCPTools([]) },
		);
		const sent = await nextPromptRequest(session, mock);
		expect([occurrences(sent, "mcp__nucleus_fetch"), occurrences(sent, "mcp__nucleus_search")]).toEqual([1, 1]);
	});

	it("keeps a pooled worker's peer wake delivered before /clear's reset for exactly one later turn", async () => {
		AgentRegistry.global().register({ id: "Sub", displayName: "Sub", kind: "sub", parentId: "Main", session: null });
		try {
			const { session, sessionManager, mock } = await createSession();
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			const clear = await clearHeldBeforeReset(session);
			try {
				const wake = ircEntryRefusal(session, "FROM_PEER_POOLED");
				await session.deliverIrcMessage({
					id: "irc-pooled",
					from: "Peer",
					to: "Sub",
					body: "FROM_PEER_POOLED",
					ts: Date.now(),
				});
				await wake.refused;
			} finally {
				clear.open();
			}
			await clear.clearing;
			expect(mock.calls).toHaveLength(0);
			await session.setWorkPoolYieldItems([]);
			await session.waitForIdle();
			expect(
				mock.calls.filter(call => JSON.stringify(call.context.messages).includes("FROM_PEER_POOLED")),
			).toHaveLength(1);
			expect(messagesWith(session.agent.state.messages, "FROM_PEER_POOLED")).toBe(1);
			expect(messagesWith(sessionManager.buildSessionContext().messages, "FROM_PEER_POOLED")).toBe(1);
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	it.each([false, true])(
		"keeps a peer wake deferred across /clear until the last nested hold is released (plan mode: %p)",
		async planMode => {
			AgentRegistry.global().register({
				id: "Sub",
				displayName: "Sub",
				kind: "sub",
				parentId: "Main",
				session: null,
			});
			const marker = "PEER_AFTER_NESTED_CLEAR";
			const oldContext = "BEFORE_NESTED_CLEAR";
			const originalWait = scheduler.wait.bind(scheduler);
			const pendingWindows = new Set<() => void>();
			let parkWindows = false;
			const clock = vi.spyOn(scheduler, "wait").mockImplementation((delay, options) => {
				if (delay !== 1_000) return originalWait(delay, options);
				if (!parkWindows) return originalWait(0, options);
				const pending = Promise.withResolvers<void>();
				const signal = options?.signal;
				const abort = (): void => pending.reject(signal?.reason);
				const release = (): void => {
					signal?.removeEventListener("abort", abort);
					pending.resolve();
				};
				pendingWindows.add(release);
				if (signal?.aborted) abort();
				else signal?.addEventListener("abort", abort, { once: true });
				return pending.promise.finally(() => pendingWindows.delete(release));
			});
			let releaseOuter: (() => void) | undefined;
			let releaseInner: (() => void) | undefined;
			try {
				const { session, sessionManager, mock } = await createSession({ persisted: true });
				await session.prompt(oldContext);
				await session.waitForIdle();
				await sessionManager.flush();
				const callsBefore = mock.calls.length;
				const file = sessionManager.getSessionFile();
				releaseOuter = session.holdIrcWakes();
				releaseInner = session.holdIrcWakes();
				const deferred = Promise.withResolvers<void>();
				const queueDeferredWake = IrcBridge.prototype.queueDeferredWake;
				vi.spyOn(IrcBridge.prototype, "queueDeferredWake").mockImplementation(function (
					this: IrcBridge,
					records: AgentMessage[],
				) {
					queueDeferredWake.call(this, records);
					if (messagesWith(records, marker) > 0) deferred.resolve();
				});
				await session.deliverIrcMessage({
					id: "irc-nested",
					from: "Peer",
					to: "Sub",
					body: marker,
					ts: Date.now(),
				});
				await deferred.promise;
				await session.waitForIdle();
				parkWindows = true;
				if (planMode) session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
				releaseInner();
				expect(mock.calls).toHaveLength(callsBefore);
				await session.settleInFlightMessagePersistence();
				await sessionManager.flush();
				const prematureLive = messagesWith(session.agent.state.messages, marker);
				const prematureSaved = messagesWith(await rebuiltFromFile(file), marker);
				await session.resetSessionContext();
				expect(mock.calls).toHaveLength(callsBefore);
				await session.settleInFlightMessagePersistence();
				await sessionManager.flush();
				const heldLive = messagesWith(session.agent.state.messages, marker);
				const heldSaved = messagesWith(await rebuiltFromFile(file), marker);
				releaseOuter();
				if (!planMode) {
					const entered = Promise.withResolvers<void>();
					const unsubscribe = session.subscribe(event => {
						if (event.type === "message_start" && event.message.role === "user") entered.resolve();
					});
					const prompting = session.prompt("question after nested holds");
					await entered.promise;
					unsubscribe();
					for (const release of pendingWindows) release();
					await prompting;
				} else {
					for (const release of pendingWindows) release();
				}
				await session.waitForIdle();
				await session.settleInFlightMessagePersistence();
				await sessionManager.flush();
				const reopened = await SessionManager.open(file!);
				const saved = reopened.buildSessionContext().messages;
				const incoming = (messages: readonly AgentMessage[]): CustomMessage[] =>
					noticesOf(messages, "irc:incoming").filter(message => JSON.stringify(message).includes(marker));
				expect(incoming(saved)).toHaveLength(1);
				expect(incoming(session.agent.state.messages)).toHaveLength(1);
				expect(incoming(saved)[0].details).toMatchObject({ id: "irc-nested", from: "Peer", message: marker });
				expect(sessionManager.getSessionFile()).toBe(file);
				expect(JSON.stringify(saved)).not.toContain(oldContext);
				expect([prematureLive, prematureSaved, heldLive, heldSaved]).toEqual([0, 0, 0, 0]);
				const entries = reopened.getEntries();
				const boundary = entries.findLastIndex(entry => entry.type === "reset_boundary");
				const received = entries.findIndex(entry => JSON.stringify(entry).includes(marker));
				expect(boundary).toBeGreaterThanOrEqual(0);
				expect(received).toBeGreaterThan(boundary);
				expect(mock.calls).toHaveLength(callsBefore + (planMode ? 0 : 1));
				if (!planMode) {
					expect(JSON.stringify(mock.calls.at(-1)!.context.messages)).toContain(marker);
					expect(JSON.stringify(mock.calls.at(-1)!.context.messages)).not.toContain(oldContext);
				}
			} finally {
				releaseInner?.();
				releaseOuter?.();
				for (const release of pendingWindows) release();
				clock.mockRestore();
				AgentRegistry.resetGlobalForTests();
			}
		},
	);

	it("rebuilds exactly one roster and mount notice after reset removes their prior context", async () => {
		{
			const setupHold = hold();
			const continueStreaming = Promise.withResolvers<void>();
			const created = await rosterNoticeSession(setupHold, continueStreaming);
			const { session, mock } = created;
			await noticeTakenByRefusedPrompt(
				created,
				setupHold,
				continueStreaming,
				() => session.setActiveToolPresentation(["read", "bash"], []),
				{ throwAfterReset: true },
			);
			expect(noticesOf(session.agent.state.messages, ROSTER_NOTICE_TYPE)).toHaveLength(0);
			const sent = await nextPromptRequest(session, mock);
			expect(noticeCopies(session, sent, ROSTER_NOTICE_TYPE)).toBe(1);
		}
		{
			const setupHold = hold();
			const continueStreaming = Promise.withResolvers<void>();
			const created = await mountNoticeSession(setupHold, continueStreaming);
			const { session, mock } = created;
			await noticeTakenByRefusedPrompt(
				created,
				setupHold,
				continueStreaming,
				() => session.refreshMCPTools([mcpTool("search")]),
				{ throwAfterReset: true },
			);
			expect(noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE)).toHaveLength(0);
			const sent = await nextPromptRequest(session, mock);
			expect(noticeCopies(session, sent, MOUNT_NOTICE_TYPE)).toBe(1);
		}
		{
			const builtIns = [stubTool("read"), stubTool("bash")];
			const toolCommands: ToolCommandState = {
				tools: new Map(builtIns.map(tool => [tool.name, tool])),
				mountedNames: new Set(),
				builtInNames: new Set(["read", "bash"]),
				isActive: () => true,
			};
			const { session, mock } = await createSession({
				tools: builtIns,
				responses: [{ content: ["first answer"], usage: CACHE_WRITE }],
				config: {
					toolCommands,
					toolRegistry: toolCommands.tools,
					builtInToolNames: ["read", "bash"],
					rebuildSystemPrompt: async toolNames => ({ systemPrompt: [`tools:${toolNames.join(",")}`] }),
				},
			});
			cfgToolsCommandDocs.set(session.settings, "builtins");
			cfgToolsCommandInline.set(session.settings, ["mcp__nucleus_*"]);
			await session.refreshMCPTools([mcpTool("search")]);
			await session.prompt("first task");
			expect(noticeCopies(session, requestsSince(mock, 0), MOUNT_NOTICE_TYPE)).toBe(1);
			const maintenance = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
			const maintenanceObserver = vi
				.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded")
				.mockImplementationOnce(async function (
					this: SessionMaintenance,
					...args: Parameters<SessionMaintenance["runPrePromptCompactionIfNeeded"]>
				) {
					await session.refreshMCPTools([mcpTool("search"), mcpTool("fetch")]);
					return maintenance.apply(this, args);
				});
			const from = mock.calls.length;
			try {
				await session.prompt("task whose new mount was not budgeted");
			} finally {
				maintenanceObserver.mockRestore();
			}
			expect(noticeCopies(session, requestsSince(mock, from), MOUNT_NOTICE_TYPE)).toBe(1);
			expect(requestsSince(mock, from)).not.toContain("mcp__nucleus_fetch");
			failNewSessionAfterReset();
			await expect(session.newSession()).rejects.toThrow("session file write failed");
			expect(noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE)).toHaveLength(0);
			const sent = await nextPromptRequest(session, mock);
			expect(noticeCopies(session, sent, MOUNT_NOTICE_TYPE)).toBe(1);
			expect(sent).toContain("mcp__nucleus_fetch");
		}
	});

	it("undoes two refused prompts' opposite mount takes newest first, so a later unmount is still told", async () => {
		const setupHold = hold();
		const continueStreaming = Promise.withResolvers<void>();
		const created = await mountNoticeSession(setupHold, continueStreaming);
		const { session, mock } = created;
		const drainSetup = hold();
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			continueStreaming,
			() => session.refreshMCPTools([mcpTool("search")]),
			{
				beforeDrain: () => session.refreshMCPTools([mcpTool("search"), mcpTool("fetch")]),
				afterDrainParked: () => parkNextPromptSetup(drainSetup),
			},
		);
		await session.refreshMCPTools([mcpTool("search")]);
		drainSetup.open();
		const sent = await nextPromptRequest(session, mock);
		const told = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).filter(notice =>
			sent.includes(serializedContent(notice)),
		);
		const last = told.at(-1) as CustomMessage<{ added: string[]; removed: string[] }> | undefined;
		expect(last?.details?.removed).toContain("mcp__nucleus_fetch");
	});

	it("keeps a refused hidden drain's batch ahead of the message its setup took when /new fails before its reset", async () => {
		const continueStreaming = Promise.withResolvers<void>();
		const { session, mock, agent } = await createSession({
			messages: [userMessage("pending question")],
			responses: [callUntilAborted(continueStreaming)],
		});
		session.resumeAfterAskReanswer();
		await continueStreaming.promise;
		const takeHold = holdSetupBeforeNextTurnTake();
		await session.sendCustomMessage(
			{ customType: SKILL_PROMPT_MESSAGE_TYPE, content: "run the skill", display: true, attribution: "user" },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		// The drain took the skill prompt and parked in its setup, before its own take of the next-turn queue.
		await takeHold.reached;
		await queueNextTurn(session, "NEXT_TURN_Y");
		const parked = watchBusyRetry(agent);
		takeHold.open();
		await parked(1);
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		held.open();
		await expect(starting).rejects.toThrow("recorder drain failed");
		const sent = await nextPromptRequest(session, mock);
		expect([occurrences(sent, "run the skill"), occurrences(sent, "NEXT_TURN_Y")]).toEqual([1, 1]);
		expect(sent.indexOf("run the skill")).toBeLessThan(sent.indexOf("NEXT_TURN_Y"));
	});

	it("clears a next-turn message no prompt took when /new fails after its reset", async () => {
		const continueStreaming = Promise.withResolvers<void>();
		const { session, mock } = await createSession({
			messages: [userMessage("pending question")],
			responses: [callUntilAborted(continueStreaming)],
		});
		session.resumeAfterAskReanswer();
		await continueStreaming.promise;
		await queueNextTurn(session, "UNTAKEN_NEXT_TURN");
		failNewSessionAfterReset();
		await expect(session.newSession()).rejects.toThrow("session file write failed");
		const sent = await nextPromptRequest(session, mock);
		expect(occurrences(sent, "UNTAKEN_NEXT_TURN")).toBe(0);
	});

	it("clears an idle IRC wake and a queued aside no turn took when /new fails after its reset", async () => {
		{
			const { session, mock } = await createSession();
			await deliverPeerMessage(session, "IDLE_WAKE_RECORD");
			failNewSessionAfterReset();
			// Called in the next statement: /new's abort cancels the open delivery window before it can close.
			await expect(session.newSession()).rejects.toThrow("session file write failed");
			const sent = await nextPromptRequest(session, mock);
			expect(occurrences(sent, "IDLE_WAKE_RECORD")).toBe(0);
		}
		{
			const continueStreaming = Promise.withResolvers<void>();
			const { session, mock } = await createSession({
				messages: [userMessage("pending question")],
				responses: [callUntilAborted(continueStreaming)],
			});
			const queueAside = vi.spyOn(IrcBridge.prototype, "queueAside");
			session.resumeAfterAskReanswer();
			await continueStreaming.promise;
			await session.sendCustomMessage(
				{ customType: "reset-window-aside", content: "QUEUED_ASIDE", display: false, attribution: "agent" },
				{ deliverAs: "aside" },
			);
			expect(JSON.stringify(queueAside.mock.calls)).toContain("QUEUED_ASIDE");
			failNewSessionAfterReset();
			await expect(session.newSession()).rejects.toThrow("session file write failed");
			const sent = await nextPromptRequest(session, mock);
			expect(occurrences(sent, "QUEUED_ASIDE")).toBe(0);
		}
	});

	it("hands a hidden drain refused after /new's reset point to the new session", async () => {
		const { session, mock } = await createSession();
		const { starting, held } = newSessionHeldInMemoryReset(session);
		await held.reached;
		try {
			// Where the drain's setup starts inside /new, the gate holds it until /new clears the pending IRC, so it
			// runs in the new session.
			const setupGate = hold();
			parkNextPromptSetup(setupGate);
			const clearPending = IrcBridge.prototype.clearPending;
			vi.spyOn(IrcBridge.prototype, "clearPending").mockImplementationOnce(function (this: IrcBridge) {
				setupGate.open();
				return clearPending.call(this);
			});
			session.queueDeferredMessage({
				role: "custom",
				customType: "reset-window-deferred",
				content: "DEFERRED_AFTER_RESET",
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			});
		} finally {
			held.open();
		}
		expect(await starting).toBe(true);
		const sent = await nextPromptRequest(session, mock);
		expect(occurrences(sent, "DEFERRED_AFTER_RESET")).toBe(1);
	});

	it("delivers an IRC message /new's window refused before its reset once, when /new fails before its reset", async () => {
		const { session, mock } = await createSession();
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		try {
			const wake = ircEntryRefusal(session, "PING_KEPT");
			await deliverPeerMessage(session, "PING_KEPT");
			await wake.refused;
			await wake.waitOutPinWake();
		} finally {
			held.open();
		}
		await expect(starting).rejects.toThrow("recorder drain failed");
		await session.waitForIdle();
		expect(mock.calls.filter(call => JSON.stringify(call.context.messages).includes("PING_KEPT"))).toHaveLength(1);
		expect(messagesWith(session.agent.state.messages, "PING_KEPT")).toBe(1);
	});

	it("finishes /new and delivers the IRC message it refused when a wake-state listener throws at the settle", async () => {
		const switched = { ran: false };
		const { session, mock } = await createSession({
			on: pi =>
				pi.on("session_switch", () => {
					switched.ran = true;
				}),
		});
		const { starting, held } = newSessionHeldInMemoryReset(session);
		await held.reached;
		let unsubscribe = (): void => {};
		try {
			const wake = ircEntryRefusal(session, "PING_AFTER_COMMIT");
			await deliverPeerMessage(session, "PING_AFTER_COMMIT");
			await wake.refused;
			await wake.waitOutPinWake();
			let thrown = false;
			unsubscribe = session.subscribeWakeState(() => {
				if (thrown) return;
				thrown = true;
				throw new Error("wake-state listener failed");
			});
		} finally {
			held.open();
		}
		expect(await starting).toBe(true);
		unsubscribe();
		expect(switched.ran).toBe(true);
		await session.waitForIdle();
		expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes("PING_AFTER_COMMIT"))).toBe(true);
	});

	it("delivers two IRC messages in arrival order when /new refused the first and fails before its reset", async () => {
		const { session } = await createSession();
		const { starting, held } = newSessionHeldBeforeReset(session, true);
		await held.reached;
		try {
			const wake = ircEntryRefusal(session, "PING_A");
			await deliverPeerMessage(session, "PING_A");
			await wake.refused;
			await wake.waitOutPinWake();
			await deliverPeerMessage(session, "PING_B");
			expect(session.ircWakesPending).toBe(true);
		} finally {
			// No await between the check and the opening: B's window cannot close before the settle.
			held.open();
		}
		await expect(starting).rejects.toThrow("recorder drain failed");
		await session.waitForIdle();
		const messages = session.agent.state.messages;
		const transcript = JSON.stringify(messages);
		expect([messagesWith(messages, "PING_A"), messagesWith(messages, "PING_B")]).toEqual([1, 1]);
		expect(transcript.indexOf("PING_A")).toBeLessThan(transcript.indexOf("PING_B"));
	});

	it("gives a refused hidden drain its own turn once the transition and its hooks are done", async () => {
		{
			const { session, mock, client, parked } = await promptParkedBehindContinue();
			await session.sendCustomMessage(
				{ customType: SKILL_PROMPT_MESSAGE_TYPE, content: "run the skill", display: true, attribution: "user" },
				{ deliverAs: "nextTurn", triggerTurn: true },
			);
			await parked(2);
			// Counted from before /new: the drain the transition's end gives its turn can ask before newSession() rejects.
			const from = mock.calls.length;
			const { starting, held } = newSessionHeldBeforeReset(session, true);
			await held.reached;
			held.open();
			await expect(starting).rejects.toThrow("recorder drain failed");
			await client;
			// No prompt follows: only the drain's own turn can carry the skill prompt.
			await session.waitForIdle();
			expect(occurrences(requestsSince(mock, from), "run the skill")).toBe(1);
			expect(occurrences(JSON.stringify(session.agent.state.messages), "run the skill")).toBe(1);
		}
		{
			const events: string[] = [];
			const { session, mock } = await createSession({
				on: pi =>
					pi.on("session_switch", () => {
						events.push("session_switch");
					}),
			});
			const { starting, held } = newSessionHeldInMemoryReset(session);
			await held.reached;
			try {
				const restore = TurnRecovery.prototype.maybeRestoreRetryFallbackPrimary;
				vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementation(function (
					this: TurnRecovery,
					...args: Parameters<TurnRecovery["maybeRestoreRetryFallbackPrimary"]>
				) {
					if (!events.includes("drain setup")) events.push("drain setup");
					return restore.apply(this, args);
				});
				session.queueDeferredMessage({
					role: "custom",
					customType: "reset-window-deferred",
					content: "DEFERRED_OWN_TURN",
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				});
			} finally {
				held.open();
			}
			expect(await starting).toBe(true);
			await session.waitForIdle();
			expect(events).toEqual(["session_switch", "drain setup"]);
			expect(occurrences(requestsSince(mock, 0), "DEFERRED_OWN_TURN")).toBe(1);
		}
	});

	it("leaves the roster mark a run's step boundary moved after a refused prompt's take", async () => {
		const setupHold = hold();
		const hooks = setupHooks(setupHold, 2);
		const continueStreaming = Promise.withResolvers<void>();
		const releaseToolCall = Promise.withResolvers<void>();
		const stepTaken = Promise.withResolvers<void>();
		const created = await createSession({
			model: sonnet(),
			tools: [stubTool("read"), stubTool("bash"), stubTool("grep")],
			responses: [
				{ content: ["first answer"], usage: CACHE_WRITE },
				async () => {
					continueStreaming.resolve();
					await releaseToolCall.promise;
					return toolCallResponse("read");
				},
				callUntilAborted(stepTaken),
			],
			on: hooks.on,
			config: {
				rebuildSystemPrompt: async toolNames => ({ systemPrompt: [`tools:${toolNames.join(",")}`] }),
			},
		});
		const { session, mock } = created;
		await session.setActiveToolPresentation(["read"], []);
		await session.prompt("first task");
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			continueStreaming,
			() => session.setActiveToolPresentation(["read", "bash"], []),
			{
				afterParked: async () => {
					await session.setActiveToolPresentation(["read", "bash", "grep"], []);
					// The provider receives the notice before message_end records it in the transcript.
					const rosterRecorded = Promise.withResolvers<void>();
					const unsubscribe = session.agent.subscribe(event => {
						if (
							event.type === "message_end" &&
							event.message.role === "custom" &&
							event.message.customType === ROSTER_NOTICE_TYPE
						) {
							rosterRecorded.resolve();
						}
					});
					try {
						releaseToolCall.resolve();
						await stepTaken.promise;
						await rosterRecorded.promise;
					} finally {
						unsubscribe();
					}
					const request = JSON.stringify(mock.calls.at(-1)?.context.messages);
					expect(noticeCopies(session, request, ROSTER_NOTICE_TYPE)).toBe(1);
					expect(noticesOf(session.agent.state.messages, ROSTER_NOTICE_TYPE)).toHaveLength(1);
				},
			},
		);
		const inTranscript = noticesOf(session.agent.state.messages, ROSTER_NOTICE_TYPE).length;
		const sent = await nextPromptRequest(session, mock);
		expect(noticeCopies(session, sent, ROSTER_NOTICE_TYPE) - inTranscript).toBe(0);
	});

	it("keeps a delivered remount while returning an unrelated removal from a refused prompt", async () => {
		const setupHold = hold();
		const hooks = setupHooks(setupHold, 3);
		const continueStreaming = Promise.withResolvers<void>();
		const releaseToolCall = Promise.withResolvers<void>();
		const stepTaken = Promise.withResolvers<void>();
		const builtIns = [stubTool("read"), stubTool("bash")];
		const toolCommands: ToolCommandState = {
			tools: new Map(builtIns.map(tool => [tool.name, tool])),
			mountedNames: new Set(),
			builtInNames: new Set(["read", "bash"]),
			isActive: () => true,
		};
		const created = await createSession({
			model: sonnet(),
			tools: builtIns,
			responses: [
				{ content: ["first answer"], usage: CACHE_WRITE },
				{ content: ["commands learned"], usage: CACHE_WRITE },
				async () => {
					continueStreaming.resolve();
					await releaseToolCall.promise;
					return { ...toolCallResponse("read"), usage: CACHE_WRITE };
				},
				callUntilAborted(stepTaken),
			],
			on: hooks.on,
			config: {
				toolCommands,
				toolRegistry: toolCommands.tools,
				builtInToolNames: ["read", "bash"],
				rebuildSystemPrompt: async toolNames => ({ systemPrompt: [`tools:${toolNames.join(",")}`] }),
			},
		});
		const { session, mock } = created;
		const fetchName = "mcp__nucleus_fetch";
		const searchName = "mcp__nucleus_search";
		cfgToolsCommandDocs.set(session.settings, "builtins");
		cfgToolsCommandInline.set(session.settings, ["mcp__nucleus_*"]);
		await session.prompt("warm the head without commands");
		await session.refreshMCPTools([mcpTool("search"), mcpTool("fetch")]);
		await session.prompt("learn the mounted commands");
		const initial = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).at(-1);
		expect(initial?.details).toMatchObject({ added: expect.arrayContaining([searchName, fetchName]), removed: [] });
		await noticeTakenByRefusedPrompt(created, setupHold, continueStreaming, () => session.refreshMCPTools([]), {
			afterParked: async () => {
				const recorded = Promise.withResolvers<void>();
				const unsubscribe = session.agent.subscribe(event => {
					if (
						event.type === "message_end" &&
						event.message.role === "custom" &&
						event.message.customType === MOUNT_NOTICE_TYPE
					) {
						recorded.resolve();
					}
				});
				try {
					await session.refreshMCPTools([mcpTool("fetch")]);
					releaseToolCall.resolve();
					await stepTaken.promise;
					await recorded.promise;
				} finally {
					unsubscribe();
				}
				const remount = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).at(-1);
				expect(remount?.details).toEqual({ added: [fetchName], removed: [] });
				if (!remount) throw new Error("Expected the running request's remount notice");
				expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).toContain(serializedContent(remount));
			},
		});
		const before = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).length;
		const sent = await nextPromptRequest(session, mock);
		const appended = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).slice(before);
		expect(appended).toHaveLength(1);
		expect(appended[0].details).toEqual({ added: [], removed: [searchName] });
		expect(sent).toContain(serializedContent(appended[0]));
		for (const notice of noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE)) {
			expect(notice.details).toMatchObject({ removed: expect.not.arrayContaining([fetchName]) });
		}
		expect(session.getMountedToolCommandNames()).toEqual([fetchName]);
	});

	it("returns a refused last catalog-fold addition when the next prompt hides the catalog", async () => {
		const setupHold = hold();
		const hooks = setupHooks(setupHold, 2);
		const continueStreaming = Promise.withResolvers<void>();
		const builtIns = [stubTool("read"), stubTool("bash")];
		const toolCommands: ToolCommandState = {
			tools: new Map(builtIns.map(tool => [tool.name, tool])),
			mountedNames: new Set(),
			builtInNames: new Set(["read", "bash"]),
			isActive: () => true,
		};
		let hideCatalog = false;
		const created = await createSession({
			model: sonnet(),
			tools: builtIns,
			responses: [{ content: ["first answer"], usage: CACHE_WRITE }, callUntilAborted(continueStreaming)],
			on: pi => {
				hooks.on(pi);
				pi.on("before_agent_start", () => (hideCatalog ? { systemPrompt: ["extension replacement"] } : undefined));
			},
			config: {
				toolCommands,
				toolRegistry: toolCommands.tools,
				builtInToolNames: ["read", "bash"],
				rebuildSystemPrompt: async toolNames => {
					const catalog = [...toolCommands.mountedNames];
					return {
						systemPrompt: [`tools:${toolNames.join(",")}\ncommands:${catalog.join(",")}`],
						toolCommandCatalogNames: catalog,
					};
				},
			},
		});
		const { session, mock } = created;
		const searchName = "mcp__nucleus_search";
		await session.prompt("warm the head without commands");
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			continueStreaming,
			async () => {
				await session.refreshMCPTools([mcpTool("search")]);
				const maintenance = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
				vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
					async function (
						this: SessionMaintenance,
						...args: Parameters<SessionMaintenance["runPrePromptCompactionIfNeeded"]>
					) {
						await session.forceHeadFold();
						return maintenance.apply(this, args);
					},
				);
			},
			{},
		);
		hideCatalog = true;
		const sent = await nextPromptRequest(session, mock);
		expect(mock.calls.at(-1)?.context.systemPrompt).toEqual(["extension replacement"]);
		const notice = noticesOf(session.agent.state.messages, MOUNT_NOTICE_TYPE).at(-1);
		expect(notice?.details).toEqual({ added: [searchName], removed: [] });
		if (!notice) throw new Error("Expected the undelivered catalog addition in the next request");
		expect(sent).toContain(serializedContent(notice));
		expect(session.getMountedToolCommandNames()).toEqual([searchName]);
	});

	it("leaves an image description mark a run's step boundary moved after a refused prompt's take", async () => {
		const setupHold = hold();
		const hooks = setupHooks(setupHold);
		const continueStreaming = Promise.withResolvers<void>();
		const releaseToolCall = Promise.withResolvers<void>();
		const stepTaken = Promise.withResolvers<void>();
		const late = lateImageDescriptions();
		const created = await createSession({
			tools: [stubTool("read")],
			responses: [
				async () => {
					continueStreaming.resolve();
					await releaseToolCall.promise;
					return toolCallResponse("read");
				},
				callUntilAborted(stepTaken),
			],
			on: hooks.on,
			config: { imageDescriptions: late.descriptions },
		});
		const { session, mock } = created;
		await noticeTakenByRefusedPrompt(
			created,
			setupHold,
			continueStreaming,
			() => late.settle(sonnet(), TINY_PNG_BASE64, LATE_DESCRIPTION),
			{
				afterParked: async () => {
					// Saved beside X, its first description would be read back when X is described again.
					expect(await late.forgetSavedDescriptions()).toBe(1);
					// Enough other images to evict X's description, which is then made again with another text.
					const others = Array.from({ length: 512 }, (_, index) => imageVariant(TINY_PNG_BASE64, index + 1));
					await late.describeImages(sonnet(), others, "OTHER_IMAGE_DESCRIPTION");
					await late.describeImages(sonnet(), [TINY_PNG_BASE64], "LATER_IMAGE_DESCRIPTION");
					// The step boundary must find X's new text, or the test checks nothing.
					expect(late.describedAs(TINY_PNG_BASE64)).toContain("LATER_IMAGE_DESCRIPTION");
					releaseToolCall.resolve();
					await stepTaken.promise;
				},
			},
		);
		const transcript = JSON.stringify(session.agent.state.messages);
		const sent = await nextPromptRequest(session, mock);
		expect(occurrences(sent, "LATER_IMAGE_DESCRIPTION") - occurrences(transcript, "LATER_IMAGE_DESCRIPTION")).toBe(0);
		expect(occurrences(sent, LATE_DESCRIPTION) - occurrences(transcript, LATE_DESCRIPTION)).toBe(0);
	});

	/**
	 * An IRC message arrives while `/new` is held before its reset; its wake is refused at the entry check. `/new`'s
	 * held step then runs `nested`, a transition that replaces the conversation, and throws.
	 */
	async function ircRefusedBeforeNestedTransition(
		session: AgentSession,
		marker: string,
		nested: () => Promise<unknown>,
	) {
		const drain = hold();
		vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async () => {
			await drain.pass();
			await nested();
			throw new Error("recorder drain failed");
		});
		const starting = session.newSession();
		await drain.reached;
		try {
			const wake = ircEntryRefusal(session, marker);
			await deliverPeerMessage(session, marker);
			await wake.refused;
			await wake.waitOutPinWake();
		} finally {
			drain.open();
		}
		await expect(starting).rejects.toThrow("recorder drain failed");
	}

	/** A session that has answered one prompt, so branches and tree moves have an earlier user entry to go to. */
	async function answeredSession(setup: Setup = {}) {
		const created = await createSession(setup);
		await created.session.prompt("earlier task");
		const entry = created.sessionManager
			.getBranch()
			.find(candidate => candidate.type === "message" && candidate.message.role === "user");
		if (!entry) throw new Error("The answered prompt left no user entry");
		return { ...created, entryId: entry.id };
	}

	/** No request made since `from` carries `marker`, the next prompt's included, and the transcript does not hold it. */
	async function expectDroppedAfterNestedTransition(
		session: AgentSession,
		mock: MockModel,
		from: number,
		marker: string,
	) {
		await session.waitForIdle();
		await session.prompt("next task");
		expect(occurrences(requestsSince(mock, from), marker)).toBe(0);
		expect(occurrences(JSON.stringify(session.agent.state.messages), marker)).toBe(0);
	}

	it("drops an IRC message refused before a session switch inside /new's window", async () => {
		const { session, mock } = await createSession({ persisted: true });
		const target = SessionManager.createEmptySessionFile(harness.cwd);
		await ircRefusedBeforeNestedTransition(session, "PING_BEFORE_SWITCH", () => session.switchSession(target));
		await expectDroppedAfterNestedTransition(session, mock, mock.calls.length, "PING_BEFORE_SWITCH");
	});

	it("drops an IRC message refused before a branch inside /new's window", async () => {
		const { session, mock, entryId } = await answeredSession();
		await ircRefusedBeforeNestedTransition(session, "PING_BEFORE_BRANCH", () => session.branch(entryId));
		await expectDroppedAfterNestedTransition(session, mock, mock.calls.length, "PING_BEFORE_BRANCH");
	});

	it("drops an IRC message refused before a /btw branch inside /new's window", async () => {
		const { session, mock } = await createSession({ persisted: true });
		const { sessionManager } = session;
		sessionManager.appendMessage(userMessage("seed"));
		sessionManager.appendMessage(assistantMessage("seed response"));
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
		await sessionManager.flush();
		await ircRefusedBeforeNestedTransition(session, "PING_BEFORE_BTW", () =>
			session.branchFromBtw(
				"side question",
				assistantMessage("side answer"),
				sessionManager.getLeafId() ?? "",
				sessionManager.getSessionId(),
			),
		);
		await expectDroppedAfterNestedTransition(session, mock, mock.calls.length, "PING_BEFORE_BTW");
	});

	it("drops an IRC message refused before a tree move inside /new's window", async () => {
		const { session, mock, entryId } = await answeredSession();
		await ircRefusedBeforeNestedTransition(session, "PING_BEFORE_TREE", () => session.navigateTree(entryId, {}));
		await expectDroppedAfterNestedTransition(session, mock, mock.calls.length, "PING_BEFORE_TREE");
	});

	it("delivers an IRC message refused before a session switch that rolled back inside /new's window", async () => {
		const { session, mock } = await createSession({ persisted: true });
		const target = SessionManager.createEmptySessionFile(harness.cwd);
		await ircRefusedBeforeNestedTransition(session, "PING_BEFORE_ROLLBACK", async () => {
			// Rejects after the switch's reset point, so the switch rolls back.
			vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(
				new Error("switch memory reset failed"),
			);
			await session.switchSession(target).catch(() => undefined);
		});
		await session.waitForIdle();
		expect(
			mock.calls.filter(call => JSON.stringify(call.context.messages).includes("PING_BEFORE_ROLLBACK")),
		).toHaveLength(1);
		expect(messagesWith(session.agent.state.messages, "PING_BEFORE_ROLLBACK")).toBe(1);
	});

	it("parks a peer's IRC message under a wake hold as a deferred wake that /clear keeps", async () => {
		AgentRegistry.global().register({ id: "Sub", displayName: "Sub", kind: "sub", parentId: "Main", session: null });
		try {
			const { session, sessionManager, mock } = await createSession();
			const deferred = vi.spyOn(IrcBridge.prototype, "queueDeferredWake");
			const releaseWakeHold = session.holdIrcWakes();
			const clear = await clearHeldBeforeReset(session);
			try {
				const wake = ircEntryRefusal(session, "FROM_PEER_HELD");
				await session.deliverIrcMessage({
					id: "irc-held",
					from: "Peer",
					to: "Sub",
					body: "FROM_PEER_HELD",
					ts: Date.now(),
				});
				await wake.refused;
			} finally {
				clear.open();
			}
			await clear.clearing;
			expect(mock.calls).toHaveLength(0);
			expect(JSON.stringify(deferred.mock.calls)).toContain("FROM_PEER_HELD");
			releaseWakeHold();
			await session.waitForIdle();
			expect(JSON.stringify(sessionManager.buildSessionContext().messages)).toContain("FROM_PEER_HELD");
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	it("hands the IRC assignment wait back when /new refuses the assignment prompt and fails before its reset", async () => {
		AgentRegistry.global().register({ id: "Sub", displayName: "Sub", kind: "sub", parentId: "Main", session: null });
		try {
			{
				const { session, mock, client } = await promptParkedBehindContinue({
					config: { awaitingAssignment: true },
				});
				const { starting, held } = newSessionHeldBeforeReset(session, true);
				await held.reached;
				held.open();
				await expect(starting).rejects.toThrow("recorder drain failed");
				await client;
				const from = mock.calls.length;
				await session.deliverIrcMessage({
					id: "irc-a",
					from: "Main",
					to: "Sub",
					body: "FROM_PARENT_A",
					ts: Date.now(),
				});
				await session.waitForIdle();
				await session.prompt("client task");
				const requests = mock.calls.slice(from).map(call => JSON.stringify(call.context.messages));
				const assignment = requests.findIndex(request => request.includes("client task"));
				expect(assignment).toBeGreaterThanOrEqual(0);
				expect(requests.slice(0, assignment).some(request => request.includes("FROM_PARENT_A"))).toBe(false);
				expect(occurrences(requests[assignment], "FROM_PARENT_A")).toBe(1);
				expect(requests[assignment].indexOf("FROM_PARENT_A")).toBeLessThan(
					requests[assignment].lastIndexOf("client task"),
				);
			}
			{
				const started = Promise.withResolvers<void>();
				const hiddenStreaming = Promise.withResolvers<void>();
				const { session, agent, mock } = await createSession({
					settings: { "prewalk.auto": "on" },
					responses: [callUntilAborted(hiddenStreaming)],
					on: pi =>
						pi.on("before_agent_start", () => {
							started.resolve();
						}),
					config: { awaitingAssignment: true },
				});
				session.settings.setModelRole("smol", "anthropic/claude-sonnet-4-6:low");
				const judge = Promise.withResolvers<classifier.AutoPrewalkDecision | undefined>();
				vi.spyOn(classifier, "classifyAutoPrewalk").mockReturnValue(judge.promise);
				// The assignment clears the wait, then waits for its auto-prewalk decision.
				const client = session.prompt("assignment task");
				await started.promise;
				// A hidden drain that is no user task meets no judge: it claims while the assignment waits.
				await session.sendCustomMessage(
					{ customType: "reset-window-hidden", content: "HIDDEN_B", display: false, attribution: "agent" },
					{ deliverAs: "nextTurn", triggerTurn: true },
				);
				await hiddenStreaming.promise;
				const parked = watchBusyRetry(agent);
				judge.resolve(undefined);
				await parked(1);
				const { starting, held } = newSessionHeldBeforeReset(session, true);
				await held.reached;
				held.open();
				await expect(starting).rejects.toThrow("recorder drain failed");
				await client;
				const queueIdleWake = vi.spyOn(IrcBridge.prototype, "queueIdleWake");
				const from = mock.calls.length;
				await session.deliverIrcMessage({
					id: "irc-b",
					from: "Main",
					to: "Sub",
					body: "FROM_PARENT_B",
					ts: Date.now(),
				});
				await session.waitForIdle();
				expect(JSON.stringify(queueIdleWake.mock.calls)).toContain("FROM_PARENT_B");
				expect(occurrences(requestsSince(mock, from), "FROM_PARENT_B")).toBeGreaterThan(0);
			}
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	it("keeps an idle message sent after /clear's reset point in the live context and the session file alike", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			await session.sendCustomMessage(
				{
					customType: "reset-window-note",
					content: "NOTE_AFTER_CLEAR_RESET",
					display: false,
					attribution: "agent",
				},
				{ deliverAs: "nextTurn" },
			);
		} finally {
			held.open();
		}
		await clearing;
		// A held record's save is queued behind the session's message saves, which waitForIdle waits out.
		await session.waitForIdle();
		await sessionManager.flush();
		expect(messagesWith(session.agent.state.messages, "NOTE_AFTER_CLEAR_RESET")).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), "NOTE_AFTER_CLEAR_RESET")).toBe(1);
	});

	it("keeps an idle message sent after /new's reset point in the new session's context and file, and one sent before it in the old session's file", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const oldFile = sessionManager.getSessionFile();
		const switching = sessionManagerSwitchHeld();
		const { starting, held } = newSessionHeldBeforeReset(session);
		await held.reached;
		try {
			await session.sendCustomMessage({
				customType: "reset-window-note",
				content: "NOTE_BEFORE_NEW_RESET",
				display: false,
				attribution: "agent",
			});
		} finally {
			held.open();
		}
		await switching.reached;
		try {
			await session.sendCustomMessage({
				customType: "reset-window-note",
				content: "NOTE_AFTER_NEW_RESET",
				display: false,
				attribution: "agent",
			});
		} finally {
			switching.open();
		}
		expect(await starting).toBe(true);
		await session.waitForIdle();
		await sessionManager.flush();
		const live = session.agent.state.messages;
		const rebuilt = await rebuiltFromFile(sessionManager.getSessionFile());
		expect(messagesWith(live, "NOTE_AFTER_NEW_RESET")).toBe(1);
		expect(messagesWith(rebuilt, "NOTE_AFTER_NEW_RESET")).toBe(1);
		expect(messagesWith([...live, ...rebuilt], "NOTE_BEFORE_NEW_RESET")).toBe(0);
		expect(messagesWith(await rebuiltFromFile(oldFile), "NOTE_BEFORE_NEW_RESET")).toBe(1);
	});

	it("keeps a plan-mode aside sent after /clear's reset point in the live context and the session file alike", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			await session.sendCustomMessage(
				{
					customType: "reset-window-note",
					content: "ASIDE_AFTER_CLEAR_RESET",
					display: false,
					attribution: "agent",
				},
				{ deliverAs: "aside" },
			);
		} finally {
			held.open();
		}
		await clearing;
		// A held record's save is queued behind the session's message saves, which waitForIdle waits out.
		await session.waitForIdle();
		await sessionManager.flush();
		expect(messagesWith(session.agent.state.messages, "ASIDE_AFTER_CLEAR_RESET")).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), "ASIDE_AFTER_CLEAR_RESET")).toBe(1);
	});

	it("keeps a plan-mode IRC message delivered after /clear's reset point in the live context and the session file alike", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			await deliverPeerMessage(session, "PING_PLAN_AFTER_CLEAR_RESET");
		} finally {
			held.open();
		}
		await clearing;
		await session.waitForIdle();
		await sessionManager.flush();
		expect(messagesWith(session.agent.state.messages, "PING_PLAN_AFTER_CLEAR_RESET")).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), "PING_PLAN_AFTER_CLEAR_RESET")).toBe(
			1,
		);
	});

	it("keeps IRC records a prompt setup folds inside /new's window in the new session's context and file", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		// The client prompt passes the entry check before /new's window opens, and its setup resumes after the reset point.
		const setupGate = hold();
		parkNextPromptSetup(setupGate);
		const client = session.prompt("client task");
		await setupGate.reached;
		const switching = sessionManagerSwitchHeld();
		const starting = session.newSession();
		await switching.reached;
		try {
			// With queue drains paused the IRC record waits in the pending queue, which the setup folds into its turn.
			await session.withQueueDrainPaused(async () => {
				await deliverPeerMessage(session, "PING_FOLDED_IN_WINDOW");
				setupGate.open();
				await client;
			});
		} finally {
			setupGate.open();
			switching.open();
		}
		expect(await starting).toBe(true);
		await session.waitForIdle();
		await sessionManager.flush();
		expect(messagesWith(session.agent.state.messages, "PING_FOLDED_IN_WINDOW")).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), "PING_FOLDED_IN_WINDOW")).toBe(1);
	});

	it("persists and paints two display messages held by /clear's window in the order they were sent", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const markers = ["PAINT_FIRST", "PAINT_SECOND"];
		const painted: string[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type !== "message_start" && event.type !== "message_end") return;
			const marker = markers.find(text => JSON.stringify(event.message).includes(text));
			if (marker) painted.push(`${event.type} ${marker}`);
		});
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			for (const content of markers) {
				await session.sendCustomMessage({
					customType: "reset-window-note",
					content,
					display: true,
					attribution: "agent",
				});
			}
		} finally {
			held.open();
		}
		await clearing;
		await session.waitForIdle();
		unsubscribe();
		await sessionManager.flush();
		const rebuilt = await rebuiltFromFile(sessionManager.getSessionFile());
		const at = (marker: string): number => rebuilt.findIndex(message => JSON.stringify(message).includes(marker));
		expect(markers.map(marker => messagesWith(rebuilt, marker))).toEqual([1, 1]);
		expect(at("PAINT_FIRST")).toBeLessThan(at("PAINT_SECOND"));
		expect(painted).toEqual([
			"message_start PAINT_FIRST",
			"message_end PAINT_FIRST",
			"message_start PAINT_SECOND",
			"message_end PAINT_SECOND",
		]);
	});

	it("keeps a bash command's result from inside /clear's window in the live context and the session file alike", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const output = "BASH_AFTER_CLEAR_RESET";
		const executor = vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashResult(output));
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		const command = session.executeBash("echo after the reset");
		const startedWhileHeld = executor.mock.calls.length;
		held.open();
		await clearing;
		await command;
		await session.waitForIdle();
		await sessionManager.flush();
		expect(startedWhileHeld).toBe(0);
		expect(messagesWith(session.agent.state.messages, output)).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), output)).toBe(1);
	});

	it("keeps a python cell's result from inside /clear's window in the live context and the session file alike", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const output = "PYTHON_AFTER_CLEAR_RESET";
		const executor = vi.spyOn(pythonExecutor, "executePython").mockResolvedValue(pythonResult(output));
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		const cell = session.executePython("print('after the reset')");
		const startedWhileHeld = executor.mock.calls.length;
		held.open();
		await clearing;
		await cell;
		await session.waitForIdle();
		await sessionManager.flush();
		expect(startedWhileHeld).toBe(0);
		expect(messagesWith(session.agent.state.messages, output)).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), output)).toBe(1);
	});

	it("saves records of two kinds held by /clear's window in the order they were sent", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const markers = ["ASIDE_HELD_FIRST", "NOTE_HELD_SECOND"];
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			// The plan-mode aside is made and saved through the agent's events; the note's sender appends and saves it.
			await session.sendCustomMessage(
				{ customType: "reset-window-note", content: markers[0], display: false, attribution: "agent" },
				{ deliverAs: "aside" },
			);
			await session.sendCustomMessage(
				{ customType: "reset-window-note", content: markers[1], display: false, attribution: "agent" },
				{ deliverAs: "nextTurn" },
			);
		} finally {
			held.open();
		}
		await clearing;
		await session.waitForIdle();
		await sessionManager.flush();
		const live = session.agent.state.messages;
		const rebuilt = await rebuiltFromFile(sessionManager.getSessionFile());
		const at = (messages: readonly AgentMessage[], marker: string): number =>
			messages.findIndex(message => JSON.stringify(message).includes(marker));
		expect(markers.map(marker => messagesWith(rebuilt, marker))).toEqual([1, 1]);
		expect(at(live, markers[0])).toBeLessThan(at(live, markers[1]));
		expect(at(rebuilt, markers[0])).toBeLessThan(at(rebuilt, markers[1]));
	});

	it("records a python cell /new's abort cancelled in the session /new leaves", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const oldFile = sessionManager.getSessionFile();
		const output = "PYTHON_CANCELLED_BY_NEW";
		// The kernel stops only when the test says so, as a slow interrupt would.
		const kernelStops = hold();
		vi.spyOn(pythonExecutor, "executePython").mockImplementationOnce(async (_code, options) => {
			const aborted = Promise.withResolvers<void>();
			options?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			await kernelStops.pass();
			return {
				output,
				exitCode: undefined,
				cancelled: true,
				truncated: false,
				totalLines: 1,
				totalBytes: output.length,
				outputLines: 1,
				outputBytes: output.length,
				displayOutputs: [],
				stdinRequested: false,
			};
		});
		const cell = session.executePython("print('long cell')");
		const waitsForCell = Promise.withResolvers<void>();
		const waitForIdle = EvalRunner.prototype.waitForIdleUnlessDisposing;
		vi.spyOn(EvalRunner.prototype, "waitForIdleUnlessDisposing").mockImplementationOnce(function (this: EvalRunner) {
			waitsForCell.resolve();
			return waitForIdle.call(this);
		});
		const switching = sessionManagerSwitchHeld();
		const starting = session.newSession();
		try {
			// The cell's result arrives either while /new waits for it or once /new has passed its reset point.
			await Promise.race([waitsForCell.promise, switching.reached]);
			kernelStops.open();
			await cell;
		} finally {
			kernelStops.open();
			switching.open();
		}
		expect(await starting).toBe(true);
		await session.waitForIdle();
		await sessionManager.flush();
		expect(messagesWith(session.agent.state.messages, output)).toBe(0);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), output)).toBe(0);
		expect(messagesWith(await rebuiltFromFile(oldFile), output)).toBe(1);
	});

	it("starts a bash command sent while /clear waits before its reset point once /clear is done, in the cleared conversation", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const output = "BASH_SENT_IN_CLEAR_GAP";
		const executor = vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashResult(output));
		const { clearing, open } = await clearHeldBeforeReset(session);
		const command = session.executeBash("echo in the gap");
		const startedInWindow = executor.mock.calls.length;
		open();
		expect(await clearing).toBeDefined();
		await command;
		expect(startedInWindow).toBe(0);
		await session.waitForIdle();
		await sessionManager.flush();
		expect(messagesWith(session.agent.state.messages, output)).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), output)).toBe(1);
	});

	it("paints records of two kinds held by /clear's window in the order they were sent", async () => {
		const { session } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const markers = ["NOTE_PAINTED_FIRST", "ASIDE_PAINTED_SECOND"];
		const painted: string[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type !== "message_start" && event.type !== "message_end") return;
			const marker = markers.find(text => JSON.stringify(event.message).includes(text));
			if (marker) painted.push(`${event.type} ${marker}`);
		});
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			// The note's sender appends and paints it; the plan-mode aside is made and painted through the agent's events.
			await session.sendCustomMessage({
				customType: "reset-window-note",
				content: markers[0],
				display: true,
				attribution: "agent",
			});
			await session.sendCustomMessage(
				{ customType: "reset-window-note", content: markers[1], display: true, attribution: "agent" },
				{ deliverAs: "aside" },
			);
		} finally {
			held.open();
		}
		await clearing;
		await session.waitForIdle();
		unsubscribe();
		expect(painted).toEqual([
			"message_start NOTE_PAINTED_FIRST",
			"message_end NOTE_PAINTED_FIRST",
			"message_start ASIDE_PAINTED_SECOND",
			"message_end ASIDE_PAINTED_SECOND",
		]);
	});

	it("records a bash result queued during a run in the conversation /clear clears", async () => {
		const modelCall = hold();
		const { session, sessionManager, mock } = await createSession({
			persisted: true,
			responses: [
				async () => {
					await modelCall.pass();
					return { content: ["earlier answer"] };
				},
			],
		});
		const output = "BASH_QUEUED_BEFORE_CLEAR";
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashResult(output));
		const running = session.prompt("earlier task");
		try {
			await modelCall.reached;
			await session.executeBash("echo during the run");
		} finally {
			modelCall.open();
		}
		await running;
		await session.waitForIdle();
		expect(await session.resetSessionContext()).toBeDefined();
		const from = mock.calls.length;
		await session.prompt("after the clear");
		await session.waitForIdle();
		await sessionManager.flush();
		expect(requestsSince(mock, from)).not.toContain(output);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), output)).toBe(0);
	});

	it("starts a python cell sent while /clear waits before its reset point once /clear is done, in the cleared conversation", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const output = "PYTHON_SENT_IN_CLEAR_GAP";
		const executor = vi.spyOn(pythonExecutor, "executePython").mockResolvedValue(pythonResult(output));
		const { clearing, open } = await clearHeldBeforeReset(session);
		const cell = session.executePython("print('in the gap')");
		const startedInWindow = executor.mock.calls.length;
		open();
		expect(await clearing).toBeDefined();
		await cell;
		expect(startedInWindow).toBe(0);
		await session.waitForIdle();
		await sessionManager.flush();
		expect(messagesWith(session.agent.state.messages, output)).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), output)).toBe(1);
	});

	it("starts a bash command sent while /new waits before its reset point once /new is done, in the new session", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const oldFile = sessionManager.getSessionFile();
		const output = "BASH_SENT_BEFORE_NEW_RESET";
		const executor = vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashResult(output));
		const { starting, held } = newSessionHeldBeforeReset(session);
		await held.reached;
		const command = session.executeBash("echo while /new waits");
		const startedInWindow = executor.mock.calls.length;
		held.open();
		expect(await starting).toBe(true);
		await command;
		expect(startedInWindow).toBe(0);
		await session.waitForIdle();
		await sessionManager.flush();
		expect(messagesWith(session.agent.state.messages, output)).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), output)).toBe(1);
		expect(messagesWith(await rebuiltFromFile(oldFile), output)).toBe(0);
	});

	it("starts a bash command sent after /new's reset point once /new is done, in the new session, while one it found running stays with the old", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const oldFile = sessionManager.getSessionFile();
		const found = "BASH_FOUND_RUNNING_BY_NEW";
		const output = "BASH_SENT_AFTER_NEW_RESET";
		const running = hold();
		const executor = vi
			.spyOn(bashExecutor, "executeBash")
			.mockImplementationOnce(async () => {
				await running.pass();
				return bashResult(found);
			})
			.mockResolvedValueOnce(bashResult(output));
		const first = session.executeBash("echo running");
		await running.reached;
		const switching = sessionManagerSwitchHeld();
		const starting = session.newSession();
		await switching.reached;
		const second = session.executeBash("echo after the reset");
		const startedBeforeClose = executor.mock.calls.length;
		switching.open();
		running.open();
		expect(await starting).toBe(true);
		await Promise.all([first, second]);
		expect(startedBeforeClose).toBe(1);
		await session.waitForIdle();
		await sessionManager.flush();
		const rebuilt = await rebuiltFromFile(sessionManager.getSessionFile());
		expect(messagesWith(session.agent.state.messages, output)).toBe(1);
		expect([messagesWith(rebuilt, output), messagesWith(rebuilt, found)]).toEqual([1, 0]);
		const old = await rebuiltFromFile(oldFile);
		expect([messagesWith(old, found), messagesWith(old, output)]).toEqual([1, 0]);
	});

	it("starts a python cell sent while /new waits before its reset point once /new is done, in the new session", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const oldFile = sessionManager.getSessionFile();
		const output = "PYTHON_SENT_BEFORE_NEW_RESET";
		const executor = vi.spyOn(pythonExecutor, "executePython").mockResolvedValue(pythonResult(output));
		const { starting, held } = newSessionHeldBeforeReset(session);
		await held.reached;
		const cell = session.executePython("print('while /new waits')");
		const startedInWindow = executor.mock.calls.length;
		held.open();
		expect(await starting).toBe(true);
		await cell;
		expect(startedInWindow).toBe(0);
		await session.waitForIdle();
		await sessionManager.flush();
		expect(messagesWith(session.agent.state.messages, output)).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), output)).toBe(1);
		expect(messagesWith(await rebuiltFromFile(oldFile), output)).toBe(0);
	});

	it("saves every record held by /clear's window before it paints any of them", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const markers = ["NOTE_SAVED_BEFORE_PAINT", "ASIDE_SAVED_BEFORE_PAINT"];
		const savedAtPaint: boolean[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type !== "message_start" && event.type !== "message_end") return;
			if (!markers.some(marker => JSON.stringify(event.message).includes(marker))) return;
			const entries = sessionManager.getEntries().map(entry => JSON.stringify(entry));
			savedAtPaint.push(markers.every(marker => entries.some(entry => entry.includes(marker))));
		});
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			// The note's sender saves and paints it; the plan-mode aside is saved and painted through the agent's events.
			await session.sendCustomMessage({
				customType: "reset-window-note",
				content: markers[0],
				display: true,
				attribution: "agent",
			});
			await session.sendCustomMessage(
				{ customType: "reset-window-note", content: markers[1], display: true, attribution: "agent" },
				{ deliverAs: "aside" },
			);
		} finally {
			held.open();
		}
		await clearing;
		await session.waitForIdle();
		unsubscribe();
		expect(savedAtPaint).toEqual([true, true, true, true]);
	});

	it("saves a plan-mode aside held by /new's window when /new fails before its switch", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const marker = "ASIDE_HELD_BY_FAILED_NEW";
		const switching = sessionManagerSwitchHeld(true);
		const starting = session.newSession();
		await switching.reached;
		try {
			// Made and saved through the agent's events, which only an attached session saves.
			await session.sendCustomMessage(
				{ customType: "reset-window-note", content: marker, display: true, attribution: "agent" },
				{ deliverAs: "aside" },
			);
		} finally {
			switching.open();
		}
		await expect(starting).rejects.toThrow("session file write failed");
		await session.waitForIdle();
		await sessionManager.flush();
		expect(messagesWith(session.agent.state.messages, marker)).toBe(1);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), marker)).toBe(1);
	});

	it("cancels waiting bash and Python requests before admission without starting hooks, executors, or recording", async () => {
		const hooks: string[] = [];
		const { session, sessionManager } = await createSession({
			persisted: true,
			on: pi => {
				pi.on("user_bash", () => {
					hooks.push("user_bash");
					return undefined;
				});
				pi.on("user_python", () => {
					hooks.push("user_python");
					return undefined;
				});
			},
		});
		const bash = vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashResult("unexpected"));
		const python = vi.spyOn(pythonExecutor, "executePython").mockResolvedValue(pythonResult("unexpected"));
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		const command = session.executeBash("echo cancelled");
		const cell = session.executePython("print('cancelled')");
		const lifecycle = [session.isBashRunning, session.isBashWaiting, session.isEvalRunning, session.isEvalWaiting];
		session.abortBash();
		session.abortEval();
		const cancelCheckpoint = Promise.withResolvers<void>();
		setImmediate(cancelCheckpoint.resolve);
		await cancelCheckpoint.promise;
		const settledWhileHeld = [Bun.peek.status(command), Bun.peek.status(cell)];
		held.open();
		const outcomes = await Promise.all([command, cell]);
		await clearing;
		await sessionManager.flush();
		expect(lifecycle).toEqual([false, true, false, true]);
		expect(settledWhileHeld).toEqual(["fulfilled", "fulfilled"]);
		expect(outcomes[0]).toMatchObject({
			exitCode: undefined,
			cancelled: true,
			output: "[cancelled]\n",
			truncated: false,
			totalLines: 0,
			totalBytes: 0,
			outputLines: 0,
			outputBytes: 0,
		});
		expect(outcomes[1]).toMatchObject({
			exitCode: undefined,
			cancelled: true,
			output: "",
			truncated: false,
			totalLines: 0,
			totalBytes: 0,
			outputLines: 0,
			outputBytes: 0,
			displayOutputs: [],
			stdinRequested: false,
		});
		expect(hooks).toEqual([]);
		expect(bash).not.toHaveBeenCalled();
		expect(python).not.toHaveBeenCalled();
		expect(session.agent.state.messages).toEqual([]);
		expect(await rebuiltFromFile(sessionManager.getSessionFile())).toEqual([]);
	});

	it("cancels waiting commands at disposal instead of starting them after the reset closes", async () => {
		const { session } = await createSession();
		const bash = vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashResult("unexpected"));
		const python = vi.spyOn(pythonExecutor, "executePython").mockResolvedValue(pythonResult("unexpected"));
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		const command = session.executeBash("echo disposed");
		const cell = session.executePython("print('disposed')");
		session.beginDispose();
		const cancelCheckpoint = Promise.withResolvers<void>();
		setImmediate(cancelCheckpoint.resolve);
		await cancelCheckpoint.promise;
		const settledWhileHeld = [Bun.peek.status(command), Bun.peek.status(cell)];
		held.open();
		const outcomes = await Promise.all([command, cell]);
		await clearing;
		expect(outcomes.map(outcome => outcome.cancelled)).toEqual([true, true]);
		expect(settledWhileHeld).toEqual(["fulfilled", "fulfilled"]);
		expect((await session.executeBash("echo after dispose")).cancelled).toBe(true);
		expect(bash).not.toHaveBeenCalled();
		expect(python).not.toHaveBeenCalled();
	});

	it("persists an idle message held by /clear before full disposal and never replays it afterward", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		const file = sessionManager.getSessionFile();
		const marker = "NOTE_HELD_AT_DISPOSAL";
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			await session.sendCustomMessage({
				customType: "reset-window-note",
				content: marker,
				display: false,
				attribution: "agent",
			});
			await session.dispose();
			expect(session.agent.state.messages).toEqual([]);
		} finally {
			held.open();
			await clearing;
		}
		expect(messagesWith(await rebuiltFromFile(file), marker)).toBe(1);
		expect(session.agent.state.messages).toEqual([]);
	});

	it("persists a plan-mode aside held by /clear when disposal finishes before the reset resumes", async () => {
		const { session, sessionManager } = await createSession({ persisted: true });
		await session.prompt("earlier task");
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const file = sessionManager.getSessionFile();
		const marker = "ASIDE_HELD_AT_DISPOSAL";
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		try {
			await session.sendCustomMessage(
				{ customType: "reset-window-note", content: marker, display: false, attribution: "agent" },
				{ deliverAs: "aside" },
			);
			await session.dispose();
		} finally {
			held.open();
			await clearing;
		}
		expect(messagesWith(await rebuiltFromFile(file), marker)).toBe(1);
		expect(session.agent.state.messages).toEqual([]);
	});

	it("keeps an idle record held by /clear visible to replay when the reset resumes during disposal", async () => {
		const shutdown = hold();
		const { session, sessionManager } = await createSession({
			persisted: true,
			on: pi => {
				pi.on("session_shutdown", shutdown.pass);
			},
		});
		await session.prompt("earlier task");
		const file = sessionManager.getSessionFile();
		const marker = "NOTE_SAVED_DURING_DISPOSAL";
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		await session.sendCustomMessage({
			customType: "reset-window-note",
			content: marker,
			display: false,
			attribution: "agent",
		});
		const disposing = session.dispose();
		await shutdown.reached;
		try {
			held.open();
			await clearing;
		} finally {
			shutdown.open();
			await disposing;
		}
		expect(messagesWith(await rebuiltFromFile(file), marker)).toBe(1);
		expect(session.agent.state.messages).toEqual([]);
	});

	it("releases the hidden drains /clear held once disposal finishes before the reset resumes", async () => {
		const { session, mock } = await createSession();
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		let notes: WeakRef<object>[] = [];
		try {
			notes = queueDeferredNotes(session, "NOTE_HELD_BEFORE_DISPOSAL");
			// The next event-loop turn lets the refused drains finish before disposal.
			const drained = Promise.withResolvers<void>();
			setImmediate(drained.resolve);
			await drained.promise;
			await session.dispose();
			expect(await liveAfterGc(notes)).toBeLessThanOrEqual(1);
		} finally {
			held.open();
			await clearing;
		}
		expect(await liveAfterGc(notes)).toBeLessThanOrEqual(1);
		expect(mock.calls).toHaveLength(0);
		expect(session.isDisposed).toBe(true);
	});

	it("releases a hidden drain that ends after disposal while /clear still holds its reset", async () => {
		const { session, mock } = await createSession();
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		let notes: WeakRef<object>[] = [];
		try {
			await session.dispose();
			notes = queueDeferredNotes(session, "NOTE_QUEUED_AFTER_DISPOSAL");
			expect(await liveAfterGc(notes)).toBeLessThanOrEqual(1);
		} finally {
			held.open();
			await clearing;
		}
		expect(await liveAfterGc(notes)).toBeLessThanOrEqual(1);
		expect(mock.calls).toHaveLength(0);
		expect(session.isDisposed).toBe(true);
	});

	it("admits commands without a cycle when session_switch and session_clear hooks await them", async () => {
		const switchCell = Promise.withResolvers<pythonExecutor.PythonResult>();
		const clearBash = Promise.withResolvers<bashExecutor.BashResult>();
		const { session, sessionManager } = await createSession({
			persisted: true,
			on: pi => {
				pi.on("session_switch", async () => {
					await switchCell.promise;
				});
				pi.on("session_clear", async () => {
					clearBash.resolve(session.executeBash("echo from clear hook"));
					await clearBash.promise;
				});
			},
		});
		const executor = vi.spyOn(pythonExecutor, "executePython").mockResolvedValue(pythonResult("SUCCESSOR_CELL"));
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashResult("CLEAR_HOOK_BASH"));
		const switching = sessionManagerSwitchHeld();
		const starting = session.newSession();
		await switching.reached;
		const cell = session.executePython("print('successor')");
		switchCell.resolve(cell);
		const startsAtReset = executor.mock.calls.length;
		switching.open();
		expect(await starting).toBe(true);
		await cell;
		expect(startsAtReset).toBe(0);
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), "SUCCESSOR_CELL")).toBe(1);
		expect(await session.resetSessionContext()).toBeDefined();
		await clearBash.promise;
		await sessionManager.flush();
		expect(messagesWith(await rebuiltFromFile(sessionManager.getSessionFile()), "CLEAR_HOOK_BASH")).toBe(1);
	});

	it("preserves requests accepted for /new before its internal abort begins", async () => {
		const { session } = await createSession();
		const bash = vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashResult("SUCCESSOR_BASH"));
		const python = vi.spyOn(pythonExecutor, "executePython").mockResolvedValue(pythonResult("SUCCESSOR_PYTHON"));
		const waiting = Promise.withResolvers<[bashExecutor.BashResult, pythonExecutor.PythonResult]>();
		let startsBeforeAbort: number[] = [];
		// The title signal fires after the reset window opens but before outgoing runner cancellation.
		session.titleGenerationSignal.addEventListener(
			"abort",
			() => {
				const command = session.executeBash("echo successor");
				const cell = session.executePython("print('successor')");
				startsBeforeAbort = [bash.mock.calls.length, python.mock.calls.length];
				waiting.resolve(Promise.all([command, cell]));
			},
			{ once: true },
		);
		expect(await session.newSession()).toBe(true);
		const outcomes = await waiting.promise;
		expect(startsBeforeAbort).toEqual([0, 0]);
		expect(outcomes.map(outcome => outcome.cancelled)).toEqual([false, false]);
		expect(messagesWith(session.agent.state.messages, "SUCCESSOR_BASH")).toBe(1);
		expect(messagesWith(session.agent.state.messages, "SUCCESSOR_PYTHON")).toBe(1);
	});

	it("RPC abort_bash overtakes a held clear_context and cancels its waiting bash request", async () => {
		const { session } = await createSession();
		const executor = vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashResult("UNEXPECTED_RPC_START"));
		const reset = hold();
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(reset.pass);
		const responses: RpcResponse[] = [];
		const tasks: Promise<void>[] = [];
		const deps: RpcInputFrameDeps = {
			handleCommand: async command => {
				let data: unknown;
				if (command.type === "clear_context") data = await session.resetSessionContext();
				else if (command.type === "bash") data = await session.executeBash(command.command);
				else if (command.type === "abort_bash") session.abortBash();
				else throw new Error(`Unexpected RPC command ${command.type}`);
				return { type: "response", id: command.id, command: command.type, success: true, data } as RpcResponse;
			},
			output: frame => {
				responses.push(frame as RpcResponse);
			},
			errorResponse: (id, command, error) =>
				({ type: "response", id, command, success: false, error }) as RpcResponse,
			pendingExtensionRequests: new Map(),
			onHostToolResult: () => {},
			onHostToolUpdate: () => {},
			onHostUriResult: () => {},
			trackBackgroundTask: task => {
				tasks.push(task);
			},
		};
		const dispatcher = new RpcInputDispatcher({ deps });
		dispatcher.dispatch({ type: "clear_context", id: "clear" });
		await reset.reached;
		dispatcher.dispatch({ type: "bash", id: "bash", command: "echo cancelled" });
		const abort = vi.spyOn(session, "abortBash");
		dispatcher.dispatch({ type: "abort_bash", id: "cancel" });
		const cancellationsBeforeClose = abort.mock.calls.length;
		reset.open();
		await dispatcher.drain();
		await Promise.all(tasks);
		expect(cancellationsBeforeClose).toBe(1);
		expect(responses.find(response => response.id === "bash")).toMatchObject({
			success: true,
			data: { cancelled: true, output: "[cancelled]\n" },
		});
		expect(executor).not.toHaveBeenCalled();
	});

	it("tracks held extension delivery through the idle and normal disposal drains", async () => {
		const delivery = hold();
		const { session } = await createSession({
			on: pi => {
				pi.on("message_start", async event => {
					if (JSON.stringify(event.message).includes("HELD_EXTENSION_DELIVERY")) await delivery.pass();
				});
			},
		});
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const { clearing, held } = clearHeldAfterReset(session);
		await held.reached;
		await session.sendCustomMessage(
			{ customType: "reset-note", content: "HELD_EXTENSION_DELIVERY", display: true },
			{ deliverAs: "aside" },
		);
		held.open();
		await clearing;
		await delivery.reached;
		let idleFinished = false;
		const idle = session.waitForIdle().then(() => {
			idleFinished = true;
		});
		const reachedDrain = Promise.withResolvers<void>();
		const withTimeout = asyncUtils.withTimeout;
		let drain: Promise<unknown> | undefined;
		vi.spyOn(asyncUtils, "withTimeout").mockImplementation((promise, ms, timeout, signal) => {
			if (timeout === "Timed out waiting for the active agent run to settle during dispose") {
				drain = promise;
				reachedDrain.resolve();
			}
			return withTimeout(promise, ms, timeout, signal);
		});
		const seal = vi.spyOn(session.sessionManager, "seal");
		const disposing = session.dispose();
		await reachedDrain.promise;
		const nextTurn = Promise.withResolvers<void>();
		setImmediate(nextTurn.resolve);
		await nextTurn.promise;
		const drainBeforeRelease = drain && Bun.peek.status(drain);
		const sealedBeforeRelease = seal.mock.calls.length;
		const idleBeforeRelease = idleFinished;
		delivery.open();
		await Promise.all([idle, disposing]);
		expect(drainBeforeRelease).toBe("pending");
		expect(sealedBeforeRelease).toBe(0);
		expect(seal.mock.calls.length).toBeGreaterThan(0);
		expect(idleBeforeRelease).toBe(false);
	});

	it("excludes PING_DURING_MOVE after a real reset when its reached work-pool wake wait resumes", async () => {
		const { session, mock } = await createSession();
		const workPoolYield = hold();
		const yieldWait = vi.spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(workPoolYield.pass);
		await deliverPeerMessage(session, "PING_DURING_MOVE");
		await workPoolYield.reached;
		expect(yieldWait).toHaveBeenCalledTimes(1);
		const switching = sessionManagerSwitchHeld(true);
		const starting = session.newSession();
		await switching.reached;
		workPoolYield.open();
		switching.open();
		await expect(starting).rejects.toThrow("session file write failed");
		const sent = await nextPromptRequest(session, mock);
		expect(occurrences(sent, "PING_DURING_MOVE")).toBe(0);
	});
});

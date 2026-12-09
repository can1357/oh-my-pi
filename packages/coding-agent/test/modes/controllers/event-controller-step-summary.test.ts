/**
 * Step captions (`display.stepSummaries`) are written against the request the
 * current run serves: the operator's own prompt, never an agent-attributed
 * redirect, and never an earlier run's prompt carried into a run that has none.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgDisplayShowTokenUsage, cfgDisplayStepSummaries } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import { StepSummarizer } from "@oh-my-pi/pi-coding-agent/step-summary/step-summarizer";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { initTheme } from "../../../src/ui/theme/service";
import {
	type ContextOverrides,
	createInteractiveModeContext,
	createSessionStub,
} from "../../helpers/interactive-mode-context";
import { blockText } from "../../helpers/transcript-text";

beforeAll(() => initTheme());

let requests: (string | undefined)[] = [];
/** The session's messages, as the agent keeps them: the event helpers below append to it. */
let transcript: AgentMessage[] = [];

/** A context whose session holds {@link transcript}, which a caption's request is read from. */
function createContext(overrides: ContextOverrides = {}) {
	return createInteractiveModeContext({
		...overrides,
		session: { requests: new RequestMonitor(), ...overrides.session, messages: transcript },
	});
}

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	cfgDisplayShowTokenUsage.set(settings, true);
	cfgDisplayStepSummaries.set(settings, true);
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
	vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
	requests = [];
	transcript = [];
	// Record the request each step is captioned against instead of calling a model.
	vi.spyOn(StepSummarizer.prototype, "summarize").mockImplementation(async input => {
		requests.push(input.request);
		return undefined;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

/** Let the event-loop turn pass: everything that settles without a timer has run, as in a session. */
async function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

/**
 * Rejections nothing handled while `run` and the event-loop turn after it ran; fatal in a real session.
 * The runtime reports them once microtasks drain, so the turn boundary is what is awaited, not a duration.
 */
async function unhandledRejectionsDuring(run: () => Promise<void>): Promise<unknown[]> {
	const seen: unknown[] = [];
	const onRejection = (reason: unknown) => seen.push(reason);
	process.on("unhandledRejection", onRejection);
	try {
		await run();
		await nextTurn();
	} finally {
		process.off("unhandledRejection", onRejection);
	}
	return seen;
}

const AGENT_START = { type: "agent_start" } as AgentSessionEvent;
const AGENT_END = { type: "agent_end", messages: [] } as unknown as AgentSessionEvent;

let clock = Date.UTC(2026, 0, 1);

function userMessage(text: string, attribution?: "agent"): AgentSessionEvent {
	const message = { role: "user", content: text, timestamp: ++clock, ...(attribution ? { attribution } : {}) };
	transcript.push(message as AgentMessage);
	return { type: "message_end", message } as unknown as AgentSessionEvent;
}

function syntheticPrompt(text: string): AgentSessionEvent {
	const message = { role: "developer", content: text, synthetic: true, timestamp: ++clock };
	transcript.push(message as AgentMessage);
	return { type: "message_start", message } as unknown as AgentSessionEvent;
}

/** One billed tool-calling step (a `bash` call unless given): its usage row, then `turn_end`, which requests the caption. */
async function runStep(
	controller: EventController,
	id: string,
	call: { name: string; arguments: Record<string, unknown> } = { name: "bash", arguments: { command: "bun test" } },
): Promise<void> {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "toolCall", id, name: call.name, arguments: call.arguments }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "toolUse",
		usage: {
			input: 4242,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 4252,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: ++clock,
	};
	const toolResults: ToolResultMessage[] = [
		{
			role: "toolResult",
			toolCallId: id,
			toolName: call.name,
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: ++clock,
		},
	];
	await controller.handleEvent({ type: "message_start", message } as AgentSessionEvent);
	await controller.handleEvent({ type: "message_update", message } as AgentSessionEvent);
	transcript.push(message);
	await controller.handleEvent({ type: "message_end", message } as AgentSessionEvent);
	transcript.push(...toolResults);
	await controller.handleEvent({ type: "turn_end", message, toolResults } as unknown as AgentSessionEvent);
	// A caption is requested once the step's messages are persisted, a turn after `turn_end`.
	await nextTurn();
}

/** Blocks drawing a step's usage (4242 in → `4.2K`): a read group that took it in, or a standalone row. */
const usageBlocks = (ctx: InteractiveModeContext) =>
	ctx.shell.transcript.blocks().filter(block => blockText(block).includes("4.2K"));

const readGroupBlocks = (ctx: InteractiveModeContext) =>
	ctx.shell.transcript.blocks().filter(block => {
		const entry = ctx.transcriptEntry(block);
		return entry?.kind === "tool" && entry.tool.group !== undefined;
	});

describe("EventController step caption request", () => {
	it("captions against the current run's operator request only", async () => {
		const controller = new EventController(createContext());

		// An agent-attributed redirect does not replace the operator's request.
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(userMessage("Fix the flaky parser test"));
		await controller.handleEvent(userMessage("Advisor: look at the lexer instead", "agent"));
		await runStep(controller, "a");
		await controller.handleEvent(AGENT_END);

		// A synthetic-only run (`/goal`, approved plan) has no request of its own.
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(syntheticPrompt("Continue toward the goal"));
		await runStep(controller, "b");
		await controller.handleEvent(AGENT_END);

		// A later operator prompt is captioned against; a synthetic prompt drained inside its run drops it.
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(userMessage("Rename the config flag"));
		await runStep(controller, "c");
		await controller.handleEvent(syntheticPrompt("Execute the approved plan"));
		await runStep(controller, "d");

		expect(requests).toEqual(["Fix the flaky parser test", undefined, "Rename the config flag", undefined]);
	});

	it("keeps captioning a run's later steps against its request after a focus move", async () => {
		const ctx = createContext();
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(userMessage("Fix the flaky parser test"));
		await runStep(controller, "a");

		// Focus a subagent and return: the transcript is rebuilt and its anchors are dropped.
		const main = ctx.viewSession;
		const subagent = createSessionStub(ctx.sessionManager, settings);
		Object.defineProperty(ctx, "viewSession", { get: () => subagent, configurable: true });
		controller.resetTranscriptAnchors();
		Object.defineProperty(ctx, "viewSession", { get: () => main, configurable: true });
		controller.resetTranscriptAnchors();
		await runStep(controller, "b");

		expect(requests).toEqual(["Fix the flaky parser test", "Fix the flaky parser test"]);
	});

	it("requests no caption for a step whose usage folded into a compact read group", async () => {
		const ctx = createContext();
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(userMessage("Read the parser"));

		await runStep(controller, "r", { name: "read", arguments: { path: "src/parser.ts" } });
		const groups = readGroupBlocks(ctx);
		expect(groups).toHaveLength(1);
		expect(usageBlocks(ctx)).toEqual(groups);
		expect(requests).toEqual([]);

		// A step with a standalone usage row is still captioned.
		await runStep(controller, "b");
		expect(usageBlocks(ctx)).toHaveLength(2);
		expect(requests).toEqual(["Read the parser"]);
	});

	it("requests no caption for a host's step mirrored onto a collab guest", async () => {
		const ctx = Object.assign(createContext(), { collabGuest: {} });
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(userMessage("Fix the flaky parser test"));

		await runStep(controller, "a");

		expect(usageBlocks(ctx)).toHaveLength(1);
		expect(requests).toEqual([]);
	});

	it("requests no caption while display.stepSummaries is off", async () => {
		cfgDisplayStepSummaries.set(settings, false);
		const ctx = createContext();
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(userMessage("Fix the flaky parser test"));

		await runStep(controller, "a");

		expect(usageBlocks(ctx)).toHaveLength(1);
		expect(requests).toEqual([]);
	});

	it("requests no caption for a step the user interrupted mid tool batch", async () => {
		// Esc ends the step with `toolUse` and abort-error results while the run is still aborting.
		const ctx = createContext({ session: { isAborting: true } });
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(userMessage("Fix the flaky parser test"));

		await runStep(controller, "a");

		expect(usageBlocks(ctx)).toHaveLength(1);
		expect(requests).toEqual([]);
	});

	it("does not let a failure while landing a caption escape as an unhandled rejection", async () => {
		const ctx = createContext();
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);
		const unhandled = await unhandledRejectionsDuring(async () => {
			vi.spyOn(StepSummarizer.prototype, "summarize").mockRejectedValue(new Error("digest could not be built"));
			await runStep(controller, "a");
		});

		expect(unhandled).toEqual([]);
	});

	describe("its caption service", () => {
		/** Every `summarize` call, with the service it ran on. */
		function recordServices() {
			const services: StepSummarizer[] = [];
			vi.spyOn(StepSummarizer.prototype, "summarize").mockImplementation(async function (this: StepSummarizer) {
				services.push(this);
				return undefined;
			});
			return services;
		}

		it("is kept across a focus move, so a caption in flight is not aborted", async () => {
			const services = recordServices();
			const dispose = vi.spyOn(StepSummarizer.prototype, "dispose");
			const controller = new EventController(createContext());
			await controller.handleEvent(AGENT_START);
			await runStep(controller, "a");

			controller.resetTranscriptAnchors();
			await runStep(controller, "b");

			expect(dispose).not.toHaveBeenCalled();
			expect(services).toHaveLength(2);
			expect(services[1]).toBe(services[0]);
		});

		it("is replaced when its session is, and dropped when the main run is reset", async () => {
			const services = recordServices();
			const dispose = vi.spyOn(StepSummarizer.prototype, "dispose");
			const ctx = createContext({ session: { sessionId: "first" } });
			const controller = new EventController(ctx);
			await controller.handleEvent(AGENT_START);
			await runStep(controller, "a");

			// `/new` or a resume keeps the session object and gives it another id.
			Object.assign(ctx.session, { sessionId: "second" });
			await runStep(controller, "b");
			expect(dispose).toHaveBeenCalledTimes(1);
			expect(dispose.mock.contexts[0]).toBe(services[0]);
			expect(services[1]).not.toBe(services[0]);

			controller.resetMainRun();
			expect(dispose).toHaveBeenCalledTimes(2);
			expect(dispose.mock.contexts[1]).toBe(services[1]);
		});

		it("is stopped and dropped when its session is disposed, not kept for the main run", async () => {
			const services = recordServices();
			const dispose = vi.spyOn(StepSummarizer.prototype, "dispose");
			const addDisposer = vi.fn<(teardown: () => void) => void>();
			const ctx = createContext({ session: { addDisposer } });
			const controller = new EventController(ctx);
			await controller.handleEvent(AGENT_START);
			await runStep(controller, "a");
			await runStep(controller, "b");
			expect(addDisposer).toHaveBeenCalledTimes(1);

			// The session runs its registered teardowns when it is disposed.
			for (const [teardown] of addDisposer.mock.calls) teardown();

			expect(dispose).toHaveBeenCalledTimes(1);
			expect(dispose.mock.contexts[0]).toBe(services[0]);
			controller.resetMainRun();
			expect(dispose).toHaveBeenCalledTimes(1);
		});

		it("is stopped when display.stepSummaries is turned off, ending its requests in flight", async () => {
			const services = recordServices();
			const dispose = vi.spyOn(StepSummarizer.prototype, "dispose");
			const controller = new EventController(createContext());
			await controller.handleEvent(AGENT_START);
			await runStep(controller, "a");

			cfgDisplayStepSummaries.set(settings, false);
			await nextTurn();

			expect(dispose).toHaveBeenCalledTimes(1);
			expect(dispose.mock.contexts[0]).toBe(services[0]);
		});
	});

	describe("a caption that lands after the step ended", () => {
		const userEntry = (text: string) => ({ role: "user" as const, content: text, timestamp: ++clock });

		/** A step on a persisted branch whose caption request is still open; `land` delivers the caption. */
		async function openStep() {
			const ctx = createContext();
			const sessionManager = ctx.sessionManager;
			const promptId = sessionManager.appendMessage(userEntry("Fix the flaky parser test"));
			const stepId = sessionManager.appendMessage(userEntry("stands in for the step's last entry"));
			const { promise, resolve } = Promise.withResolvers<string | undefined>();
			let reportUsage: ((reply: AssistantMessage) => void) | undefined;
			vi.spyOn(StepSummarizer.prototype, "summarize").mockImplementation((_input, onUsage) => {
				reportUsage = onUsage;
				return promise;
			});
			const controller = new EventController(ctx);
			await controller.handleEvent(AGENT_START);
			await runStep(controller, "a");
			const [row] = usageBlocks(ctx);
			const captions = () =>
				sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "step-summary");
			const land = async () => {
				resolve("Ran the parser tests");
				await promise;
				await Promise.resolve();
			};
			return {
				ctx,
				controller,
				sessionManager,
				promptId,
				stepId,
				row: row!,
				captions,
				land,
				reportUsage: () => reportUsage,
			};
		}

		it("lands on the row and in the session while the step is still on the selected branch", async () => {
			const { sessionManager, row, captions, land } = await openStep();
			expect(blockText(row)).not.toContain("Ran the parser tests");
			// The next prompt arrived first: the leaf advanced, but the step is still an ancestor.
			sessionManager.appendMessage(userEntry("Now rename the config flag"));

			await land();

			expect(blockText(row)).toContain("Ran the parser tests");
			expect(captions()).toHaveLength(1);
		});

		it("is dropped once a rewind left the step off the selected branch", async () => {
			const { sessionManager, promptId, row, captions, land } = await openStep();
			sessionManager.branch(promptId);

			await land();

			expect(blockText(row)).not.toContain("Ran the parser tests");
			expect(captions()).toHaveLength(0);
			// The rewound leaf is untouched, so the re-submitted prompt parents on it.
			expect(sessionManager.getLeafId()).toBe(promptId);
		});

		it("is persisted without a display replay once its row has gone to scrollback", async () => {
			const { ctx, captions, land } = await openStep();
			vi.spyOn(ctx.shell.transcript, "retired").mockReturnValue(true);
			const redraw = vi.spyOn(ctx.shell.transcript, "redraw");

			await land();

			expect(redraw).not.toHaveBeenCalled();
			expect(captions()).toHaveLength(1);
		});

		it("journals the request's usage under the step without moving a rewound leaf", async () => {
			const { sessionManager, promptId, stepId, reportUsage } = await openStep();
			sessionManager.branch(promptId);

			reportUsage()?.({
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-haiku-4-5",
				stopReason: "stop",
				usage: { input: 300, output: 12 },
			} as AssistantMessage);

			const usage = sessionManager.getEntries().filter(entry => entry.type === "model_usage");
			expect(usage.map(entry => entry.parentId)).toEqual([stepId]);
			expect(sessionManager.getLeafId()).toBe(promptId);
		});

		it("is persisted but not drawn while a focused subagent is showing, and the focus move leaves it running", async () => {
			const { ctx, controller, sessionManager, row, captions, land } = await openStep();
			const dispose = vi.spyOn(StepSummarizer.prototype, "dispose");
			const redraw = vi.spyOn(ctx.shell.transcript, "redraw");
			const subagent = createSessionStub(sessionManager, settings);
			Object.defineProperty(ctx, "viewSession", { get: () => subagent, configurable: true });
			controller.resetTranscriptAnchors();

			await land();

			expect(captions()).toHaveLength(1);
			expect(redraw).not.toHaveBeenCalled();
			expect(blockText(row)).not.toContain("Ran the parser tests");
			expect(dispose).not.toHaveBeenCalled();
		});

		it("does not let a failure while persisting it escape as an unhandled rejection", async () => {
			const { sessionManager, land } = await openStep();
			vi.spyOn(sessionManager, "appendCustomEntry").mockImplementation(() => {
				throw new Error("disk full");
			});

			const unhandled = await unhandledRejectionsDuring(land);

			expect(unhandled).toEqual([]);
		});
	});

	describe("a step whose messages are still being persisted", () => {
		it("lands its caption behind the step's tool results, once they are persisted", async () => {
			const persisted = Promise.withResolvers<void>();
			const ctx = createContext({
				session: { settleInFlightMessagePersistence: () => persisted.promise },
			});
			const sessionManager = ctx.sessionManager;
			sessionManager.appendMessage({ role: "user", content: "Fix the flaky parser test", timestamp: ++clock });
			// A local caption resolves at once; a model's reply also reports its usage for the journal.
			vi.spyOn(StepSummarizer.prototype, "summarize").mockImplementation(async (_input, onUsage) => {
				onUsage?.({
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-haiku-4-5",
					stopReason: "stop",
					usage: { input: 300, output: 12 },
				} as AssistantMessage);
				return "Ran the parser tests";
			});
			const controller = new EventController(ctx);
			await controller.handleEvent(AGENT_START);
			await runStep(controller, "a");
			const [row] = usageBlocks(ctx);
			const captions = () =>
				sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "step-summary");

			// The tool result is still being written: the caption does not get ahead of it.
			expect(captions()).toHaveLength(0);
			expect(blockText(row!)).not.toContain("Ran the parser tests");

			const resultId = sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "a",
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: ++clock,
			});
			persisted.resolve();
			await nextTurn();

			const order = sessionManager.getEntries().map(entry => entry.id);
			expect(captions()).toHaveLength(1);
			expect(order.indexOf(captions()[0]!.id)).toBeGreaterThan(order.indexOf(resultId));
			// The usage record hangs off the step's last persisted entry, not the entry before its results.
			const usage = sessionManager.getEntries().filter(entry => entry.type === "model_usage");
			expect(usage.map(entry => entry.parentId)).toEqual([resultId]);
			expect(blockText(row!)).toContain("Ran the parser tests");
		});
	});
});

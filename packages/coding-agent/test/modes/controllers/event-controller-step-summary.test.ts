/**
 * Step captions (`display.stepSummaries`): a tool-calling step that got its own usage row is captioned
 * when it ends, and the reply is saved on the session as a usage entry attached to the step.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgDisplayStepSummaries, cfgDisplayUsageItems } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import { STEP_SUMMARY_MARKER } from "@oh-my-pi/pi-coding-agent/utils/caption";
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

const model = { provider: "deepseek", id: "deepseek-flash", api: "openai-completions" };
const registry = {
	getAvailable: () => [model],
	getAvailableForProviders: (providers: ReadonlySet<string>) => [model].filter(m => providers.has(m.provider)),
	getApiKey: async () => "key",
	resolver: () => "key",
} as unknown as ModelRegistry;

const USAGE = {
	input: 4242,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 4252,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The `tiny` model's reply, and how its attempt ended. */
function modelReply(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): never {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-completions",
		provider: "deepseek",
		model: "deepseek-flash",
		stopReason,
		...(stopReason === "error" ? { errorMessage: "402 Insufficient Balance" } : {}),
		usage: { ...USAGE, input: 300 },
		timestamp: 1,
	} as never;
}

/** A registered session secret: distinctive text, no real credential shape. */
const SECRET = "stepdigestfixture".repeat(2);

/** Whether `text` holds any 8-character stretch of `secret`. */
function leaksSecret(text: string, secret: string): boolean {
	for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) return true;
	return false;
}

let complete: Mock<typeof ai.completeSimple>;

/** A context whose session can send a caption request, answered by the stubbed model. */
function createContext(overrides: ContextOverrides = {}) {
	return createInteractiveModeContext({
		...overrides,
		session: {
			requests: new RequestMonitor(),
			settings: Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" } }),
			modelRegistry: registry,
			sessionId: "s",
			prepareSimpleStreamOptions: options => options,
			...overrides.session,
		},
	});
}

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	cfgDisplayUsageItems.set(settings, [...USAGE_ITEMS]);
	cfgDisplayStepSummaries.set(settings, true);
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
	vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
	complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(modelReply("Ran the parser tests"));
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

let clock = Date.UTC(2026, 0, 1);

interface StepOptions {
	/** The step's tool call: a `bash` one unless given. */
	call?: { name: string; arguments: Record<string, unknown> };
	/** A step that calls no tool, as a run's final answer does. */
	noTools?: boolean;
	text?: string;
	output?: string;
	stopReason?: AssistantMessage["stopReason"];
	/** Leave the tool results out of the session, as while their persistence is still in flight. */
	persistResults?: boolean;
}

/**
 * One billed step: its usage row, then `turn_end`, which requests the caption. The step's messages are
 * saved on the session as they are in a run, so a caption's usage entry has an entry to attach to.
 */
async function runStep(
	ctx: InteractiveModeContext,
	controller: EventController,
	id: string,
	options: StepOptions = {},
) {
	const call = options.call ?? { name: "bash", arguments: { command: "bun test" } };
	const content: AssistantMessage["content"] = [];
	if (options.text) content.push({ type: "text", text: options.text });
	if (!options.noTools) content.push({ type: "toolCall", id, name: call.name, arguments: call.arguments });
	const message: AssistantMessage = {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: options.stopReason ?? (options.noTools ? "stop" : "toolUse"),
		usage: USAGE,
		timestamp: ++clock,
	};
	const toolResults: ToolResultMessage[] = options.noTools
		? []
		: [
				{
					role: "toolResult",
					toolCallId: id,
					toolName: call.name,
					content: [{ type: "text", text: options.output ?? "ok" }],
					isError: false,
					timestamp: ++clock,
				},
			];
	await controller.handleEvent({ type: "message_start", message } as AgentSessionEvent);
	await controller.handleEvent({ type: "message_update", message } as AgentSessionEvent);
	ctx.sessionManager.appendMessage(message);
	await controller.handleEvent({ type: "message_end", message } as AgentSessionEvent);
	if (options.persistResults !== false) {
		for (const toolResult of toolResults) ctx.sessionManager.appendMessage(toolResult);
	}
	const lastEntryId = ctx.sessionManager.getLeafId();
	await controller.handleEvent({ type: "turn_end", message, toolResults } as unknown as AgentSessionEvent);
	// A caption is requested once the step's messages are persisted, a turn after `turn_end`.
	await nextTurn();
	return { message, toolResults, lastEntryId };
}

/** Blocks drawing a step's usage (4242 in → `4.2K`): a read group that took it in, or a standalone row. */
const usageBlocks = (ctx: InteractiveModeContext) =>
	ctx.shell.transcript.blocks().filter(block => blockText(block).includes("4.2K"));

const readGroupBlocks = (ctx: InteractiveModeContext) =>
	ctx.shell.transcript.blocks().filter(block => {
		const entry = ctx.transcriptEntry(block);
		return entry?.kind === "tool" && entry.tool.group !== undefined;
	});

/** The usage entries the session journaled, with the text each saved of its request's reply. */
function usageEntries(ctx: InteractiveModeContext) {
	return ctx.sessionManager.getEntries().filter(entry => entry.type === "model_usage");
}

describe("EventController step captions", () => {
	it("captions a tool-calling step on its usage row and saves the reply under the step", async () => {
		const ctx = createContext();
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);

		const { lastEntryId } = await runStep(ctx, controller, "a");

		const [row] = usageBlocks(ctx);
		expect(blockText(row!)).toContain(`${STEP_SUMMARY_MARKER} Ran the parser tests`);
		expect(complete).toHaveBeenCalledTimes(1);
		const [saved, ...others] = usageEntries(ctx);
		expect(others).toEqual([]);
		expect(saved).toMatchObject({ purpose: "step-summary", role: "tiny", parentId: lastEntryId });
		expect(saved?.completion).toEqual({ reply: "Ran the parser tests" });
	});

	describe("requests nothing", () => {
		/** Runs one step on `ctx` and expects its usage row to stay bare, with no request and nothing saved. */
		async function expectUncaptioned(ctx: InteractiveModeContext, options?: StepOptions) {
			const controller = new EventController(ctx);
			await controller.handleEvent(AGENT_START);

			await runStep(ctx, controller, "a", options);

			expect(usageBlocks(ctx)).toHaveLength(1);
			expect(blockText(usageBlocks(ctx)[0]!)).not.toContain(STEP_SUMMARY_MARKER);
			expect(complete).not.toHaveBeenCalled();
			expect(usageEntries(ctx)).toEqual([]);
		}

		it("while display.stepSummaries is off", async () => {
			cfgDisplayStepSummaries.set(settings, false);
			await expectUncaptioned(createContext());
		});

		it("for a step that ended aborted", async () => {
			await expectUncaptioned(createContext(), { stopReason: "aborted" });
		});

		it("for a step that ended in error", async () => {
			await expectUncaptioned(createContext(), { stopReason: "error" });
		});

		it("for a step the user interrupted mid tool batch", async () => {
			// Esc ends the step with `toolUse` and abort-error results while the run is still aborting.
			await expectUncaptioned(createContext({ session: { isAborting: true } }));
		});

		it("for a host's step mirrored onto a collab guest", async () => {
			await expectUncaptioned(Object.assign(createContext(), { collabGuest: {} }));
		});

		it("while the view is not a local session", async () => {
			await expectUncaptioned(createContext({ viewSession: { instanceKey: "remote:1" } as never }));
		});

		it("for a step that called no tool", async () => {
			await expectUncaptioned(createContext(), { noTools: true, text: "All done." });
		});

		it("for a step whose usage folded into a compact read group", async () => {
			const ctx = createContext();
			const controller = new EventController(ctx);
			await controller.handleEvent(AGENT_START);

			await runStep(ctx, controller, "r", { call: { name: "read", arguments: { path: "src/parser.ts" } } });

			const groups = readGroupBlocks(ctx);
			expect(groups).toHaveLength(1);
			expect(usageBlocks(ctx)).toEqual(groups);
			expect(complete).not.toHaveBeenCalled();

			// A step with a standalone usage row is still captioned.
			await runStep(ctx, controller, "b");
			expect(usageBlocks(ctx)).toHaveLength(2);
			expect(complete).toHaveBeenCalledTimes(1);
		});
	});

	describe("secrets", () => {
		const masking = new SecretObfuscator([{ type: "plain", content: SECRET }]);

		it("never reach the request from the step's text, call, or result", async () => {
			const ctx = createContext({ session: { obfuscator: masking } });
			const controller = new EventController(ctx);
			await controller.handleEvent(AGENT_START);

			await runStep(ctx, controller, "a", {
				text: `Checking the token ${SECRET}`,
				call: { name: "bash", arguments: { command: `curl -H "X-Key: ${SECRET}" example.test` } },
				output: `token=${SECRET}`,
			});

			expect(complete).toHaveBeenCalledTimes(1);
			const [, context] = complete.mock.calls[0]!;
			expect(JSON.stringify(context)).toContain("curl");
			expect(leaksSecret(JSON.stringify(context), SECRET)).toBe(false);
		});

		it("come back in a caption's placeholder for display, while the session saves the placeholder", async () => {
			const placeholder = masking.obfuscate(SECRET);
			complete.mockResolvedValue(modelReply(`Rotated ${placeholder}`));
			const ctx = createContext({ session: { obfuscator: masking } });
			const controller = new EventController(ctx);
			await controller.handleEvent(AGENT_START);

			await runStep(ctx, controller, "a");

			const [row] = usageBlocks(ctx);
			expect(blockText(row!)).toContain(`Rotated ${SECRET}`);
			const [saved] = usageEntries(ctx);
			expect(saved?.completion?.reply).toBe(`Rotated ${placeholder}`);
			expect(JSON.stringify(usageEntries(ctx))).not.toContain(SECRET);
		});
	});

	it("saves the reply and never the digest that was sent", async () => {
		const ctx = createContext();
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);

		await runStep(ctx, controller, "a", {
			call: { name: "bash", arguments: { command: "echo unmistakable-digest-marker" } },
		});

		expect(JSON.stringify(complete.mock.calls[0]![1])).toContain("unmistakable-digest-marker");
		expect(JSON.stringify(usageEntries(ctx))).not.toContain("unmistakable-digest-marker");
	});

	it("saves a caption behind the step's tool results, once they are persisted", async () => {
		const persisted = Promise.withResolvers<void>();
		const ctx = createContext({ session: { settleInFlightMessagePersistence: () => persisted.promise } });
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);

		const { toolResults } = await runStep(ctx, controller, "a", { persistResults: false });

		// The tool result is still being written: the caption does not get ahead of it.
		expect(complete).not.toHaveBeenCalled();
		expect(usageEntries(ctx)).toEqual([]);
		const resultId = ctx.sessionManager.appendMessage(toolResults[0]!);
		persisted.resolve();
		await nextTurn();

		expect(usageEntries(ctx).map(entry => entry.parentId)).toEqual([resultId]);
		expect(blockText(usageBlocks(ctx)[0]!)).toContain("Ran the parser tests");
	});

	it("lands each reply on its own step after the session moved on, whatever order the replies arrive in", async () => {
		const first = Promise.withResolvers<never>();
		const second = Promise.withResolvers<never>();
		complete.mockReturnValueOnce(first.promise as never).mockReturnValueOnce(second.promise as never);
		const ctx = createContext();
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);
		const a = await runStep(ctx, controller, "a");
		// The next prompt and its step arrive while the first caption request is still out.
		ctx.sessionManager.appendMessage({ role: "user", content: "now lint", timestamp: ++clock });
		const b = await runStep(ctx, controller, "b");

		second.resolve(modelReply("Ran the linter"));
		first.resolve(modelReply("Ran the parser tests"));
		await nextTurn();

		const [rowA, rowB] = usageBlocks(ctx);
		expect(blockText(rowA!)).toContain("Ran the parser tests");
		expect(blockText(rowA!)).not.toContain("Ran the linter");
		expect(blockText(rowB!)).toContain("Ran the linter");
		expect(blockText(rowB!)).not.toContain("Ran the parser tests");
		expect(Object.fromEntries(usageEntries(ctx).map(entry => [entry.parentId, entry.completion?.reply]))).toEqual({
			[a.lastEntryId!]: "Ran the parser tests",
			[b.lastEntryId!]: "Ran the linter",
		});
	});

	it.each(["error", "aborted"] as const)("leaves the row bare when the request %s", async stopReason => {
		complete.mockResolvedValue(modelReply("", stopReason));
		const ctx = createContext();
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);

		const unhandled = await unhandledRejectionsDuring(async () => {
			await runStep(ctx, controller, "a");
		});

		expect(unhandled).toEqual([]);
		expect(complete).toHaveBeenCalledTimes(1);
		expect(blockText(usageBlocks(ctx)[0]!)).not.toContain(STEP_SUMMARY_MARKER);
	});

	it("keeps captioning after a focus move rebuilt the transcript", async () => {
		const ctx = createContext();
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);
		await runStep(ctx, controller, "a");

		// Focus a subagent and return: the transcript is rebuilt and its anchors are dropped.
		const main = ctx.viewSession;
		const subagent = createSessionStub(ctx.sessionManager, settings);
		Object.defineProperty(ctx, "viewSession", { get: () => subagent, configurable: true });
		controller.resetTranscriptAnchors();
		Object.defineProperty(ctx, "viewSession", { get: () => main, configurable: true });
		controller.resetTranscriptAnchors();
		await runStep(ctx, controller, "b");

		expect(complete).toHaveBeenCalledTimes(2);
		expect(usageEntries(ctx)).toHaveLength(2);
	});
});

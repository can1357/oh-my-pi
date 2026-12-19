/**
 * Contract: after an accepted refusal (the run's last assistant message carries `errorDispatchRefused`, a usage
 * preflight denial included) a model call starts only on explicit authority. Whatever an extension or the session's own
 * code asks for on its own starts no request and what it queued rides the person's next prompt exactly once; every
 * person entry, explicit host request, outside caller, running user command, host turn, peer IRC message and job result
 * still starts a fresh request. Requests are counted where they reach the provider: the agent's stream function and the
 * session's side stream function are the same scripted provider.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, SimpleStreamOptions, ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { OmfgController } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-controller";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries, removeWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, ndJsonStream } from "@oh-my-pi/pi-utils/acp";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const REFUSAL = new RangeError("memory withdrawn before the request");
const DENIAL = new Error("usage limit reached for every candidate model");
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const EARLIER = "Earlier request";
const REFUSED = "Request the refusal ends";
const PERSON = "Next request the person typed";
const AUTOMATIC = "Automatic input after the refusal";
const HELD_TEXT = "User text an extension sent after the refusal";
const HELD_TURN = "Turn an extension asked for after the refusal";
const ENTRY = "Input of the entry under test";
const SIDE_REPLY = "## Goal\nok";
/** Compaction summarizes through the side stream function, keeps only the newest turn, and continues no run. */
const SESSION_SETTINGS = {
	"compaction.methodOrder": ["soft"],
	"compaction.idleMethodOrder": ["soft"],
	"compaction.keepRecentTokens": 1,
	"compaction.autoContinue": false,
};

// Scheduled continuations wait out 50-100ms settle delays through `scheduler.wait`; one macrotask hop keeps their order.
const originalSchedulerWait = scheduler.wait.bind(scheduler);

let sharedDir: string;
let sharedAuthStorage: AuthStorage;
let sharedModelRegistry: ModelRegistry;
let session: AgentSession | undefined;
let tempDir: string;

beforeAll(async () => {
	sharedDir = path.join(os.tmpdir(), `pi-refusal-authority-shared-${Snowflake.next()}`);
	fs.mkdirSync(sharedDir, { recursive: true });
	sharedAuthStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
	sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
	sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir, "models.yml"));
});

afterAll(() => {
	sharedAuthStorage.close();
	removeSyncWithRetries(sharedDir);
});

beforeEach(() => {
	vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => originalSchedulerWait(0, options));
	tempDir = path.join(os.tmpdir(), `pi-refusal-authority-${Snowflake.next()}`);
	fs.mkdirSync(tempDir, { recursive: true });
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	removeSyncWithRetries(tempDir);
	vi.restoreAllMocks();
	AsyncJobManager.resetForTests();
});

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason,
		timestamp: Date.now(),
	};
}

/** One model request as the provider received it: which stream function, and its messages serialized. */
interface ProviderRequest {
	kind: "primary" | "side";
	messages: string;
}

/**
 * The only provider of the session: the agent's stream function (`primary`) and the session's side stream function
 * (`side`, used by compaction, branch summaries and ephemeral turns). Every request it receives is recorded. A primary
 * request answers "ok"; a side request answers with a document every side caller accepts (a handoff needs its `## Goal`
 * heading). `refuseNext` makes the next primary request's admission refuse it; `probeNext` makes it call `probe`.
 */
class Provider {
	readonly requests: ProviderRequest[] = [];
	refuseNext = false;
	probeNext = false;
	readonly primary = (_model: unknown, context: Context, options?: SimpleStreamOptions) =>
		this.#serve("primary", context, options);
	readonly side = (_model: unknown, context: Context, options?: SimpleStreamOptions) =>
		this.#serve("side", context, options);

	sent(kind: ProviderRequest["kind"] = "primary"): string[] {
		return this.requests.filter(request => request.kind === kind).map(request => request.messages);
	}

	#serve(kind: ProviderRequest["kind"], context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
		this.requests.push({ kind, messages: JSON.stringify(context.messages) });
		const stream = new AssistantMessageEventStream();
		const refuse = kind === "primary" && this.refuseNext;
		const probe = kind === "primary" && !refuse && this.probeNext;
		if (refuse) this.refuseNext = false;
		if (probe) this.probeNext = false;
		queueMicrotask(() => {
			if (refuse) {
				options?.onDispatchRefusal?.(REFUSAL);
				stream.fail(REFUSAL);
				return;
			}
			if (probe) {
				const toolCall: ToolCall = {
					type: "toolCall",
					id: `probe-${this.requests.length}`,
					name: "probe",
					arguments: {},
				};
				const partial = assistant([toolCall], "toolUse");
				stream.push({ type: "start", partial });
				stream.push({ type: "toolcall_start", contentIndex: 0, partial });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
				stream.push({ type: "done", reason: "toolUse", message: partial });
				return;
			}
			const message = assistant([{ type: "text", text: kind === "side" ? SIDE_REPLY : "ok" }], "stop");
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	}
}

/** How the run ends refused: its request's admission refuses it, or the usage preflight before its next request denies it. */
type Refusal = "admission" | "usage preflight";

interface Harness {
	s: AgentSession;
	provider: Provider;
	/** Every send an extension made has settled and the session is idle. */
	settle(): Promise<void>;
	/** Runs started so far (`agent_start`). */
	runs(): number;
}

async function realRunner(sessionManager: SessionManager, factory: ExtensionFactory): Promise<ExtensionRunner> {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, tempDir, new EventBus(), runtime, "test-extension");
	return new ExtensionRunner([extension], runtime, tempDir, sessionManager, sharedModelRegistry);
}

async function startSession(
	options: { refusal?: Refusal; extension?: ExtensionFactory; config?: Partial<AgentSessionConfig> } = {},
): Promise<Harness> {
	const refusal = options.refusal ?? "admission";
	const provider = new Provider();
	let deny = false;
	const tools: AgentTool[] = [];
	if (refusal === "usage preflight") {
		tools.push({
			name: "probe",
			label: "probe",
			description: "probe",
			parameters: type({}),
			execute: async () => {
				deny = true;
				return { content: [{ type: "text", text: "probed" }] };
			},
		});
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
			async (_signal, _confirmer, onDenial) => {
				if (!deny) return false;
				deny = false;
				onDenial?.(DENIAL);
				throw DENIAL;
			},
		);
	}
	const sessionManager = SessionManager.inMemory(tempDir);
	const extensionRunner = options.extension ? await realRunner(sessionManager, options.extension) : undefined;
	const s = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: MODEL, systemPrompt: ["Test"], tools },
			streamFn: provider.primary,
			convertToLlm,
		}),
		sessionManager,
		settings: Settings.isolated({
			...SESSION_SETTINGS,
			"retry.usageAwareFallback": refusal === "usage preflight",
		}),
		modelRegistry: sharedModelRegistry,
		sideStreamFn: provider.side,
		extensionRunner,
		...options.config,
	});
	session = s;
	const sends: Promise<unknown>[] = [];
	if (extensionRunner) {
		await initializeExtensions(s, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			trackExtensionSend: task => sends.push(task),
		});
	}
	let runs = 0;
	s.subscribe(event => {
		if (event.type === "agent_start") runs++;
	});
	return {
		s,
		provider,
		settle: async () => {
			await Promise.allSettled(sends);
			await s.waitForIdle();
		},
		runs: () => runs,
	};
}

/** The prompt a person submits: the SDK's explicit entry. */
async function personPrompt(h: Harness, text = PERSON): Promise<void> {
	await h.s.prompt(text, { origin: "outside" });
	await h.settle();
}

/**
 * An answered request, then one the refusal ends. Returns how many requests the provider has received once that run
 * ended: whatever starts a request after it shows above this count.
 */
async function refuseRun(h: Harness, refusal: Refusal = "admission", beforeRefusal?: () => void): Promise<number> {
	await personPrompt(h, EARLIER);
	beforeRefusal?.();
	const before = h.provider.requests.length;
	if (refusal === "admission") h.provider.refuseNext = true;
	else h.provider.probeNext = true;
	await h.s.prompt(REFUSED, { origin: "outside" });
	await h.settle();
	return before + 1;
}

function expectRefused(h: Harness): void {
	expect(
		h.s.agent.state.messages.some(message => message.role === "assistant" && message.errorDispatchRefused === true),
	).toBe(true);
}

/** How often each text occurs in the last of `sent`. */
function lastRequestCounts(sent: readonly string[], texts: string[]): number[] {
	const last = sent.at(-1) ?? "";
	return texts.map(text => last.split(text).length - 1);
}

const mentions = (sent: readonly string[], text: string): boolean => sent.some(messages => messages.includes(text));

/** The first user message the branch holds: a branch-summary target behind the refused run. */
function earlierEntryId(s: AgentSession): string {
	const entry = s.sessionManager
		.getBranch()
		.find(candidate => candidate.type === "message" && candidate.message.role === "user");
	if (!entry) throw new Error("Expected a user entry on the branch");
	return entry.id;
}

/** What a row of the automatic-source table can reach when it fires. */
interface Reach {
	pi: ExtensionAPI;
	/** The `agent_end` listener's context. */
	ctx: ExtensionContext;
	/** A command context the extension kept from a command the person ran before the refusal. */
	command: ExtensionCommandContext;
	s: AgentSession;
}

interface AutomaticRow {
	name: string;
	call: (reach: Reach) => unknown;
	/** The input it queued or appended, which the person's next prompt carries once. */
	carries?: string;
	/** What its call settles with once held. */
	settles?: (outcome: PromiseSettledResult<unknown>) => void;
}

const custom = { customType: "automatic-input", content: AUTOMATIC, display: false };
const visibleUserCustom = {
	customType: "automatic-input",
	content: AUTOMATIC,
	display: true,
	attribution: "user" as const,
};

const cancelsCompaction = (outcome: PromiseSettledResult<unknown>) => {
	expect(outcome.status).toBe("rejected");
	if (outcome.status === "rejected") expect(outcome.reason).toBeInstanceOf(CompactionCancelledError);
};
const rejects = (outcome: PromiseSettledResult<unknown>) => expect(outcome.status).toBe("rejected");
const cancelsNavigation = (outcome: PromiseSettledResult<unknown>) =>
	expect(outcome).toMatchObject({ status: "fulfilled", value: { cancelled: true } });
const keepsPrompt = (outcome: PromiseSettledResult<unknown>) =>
	expect(outcome).toEqual({ status: "fulfilled", value: false });

const SEND_MESSAGE_DELIVERIES = [undefined, "steer", "followUp", "nextTurn"] as const;

/** Every extension and session API that can start a model call, called when nothing gave it authority. */
const AUTOMATIC_ROWS: AutomaticRow[] = [
	{ name: "pi.sendUserMessage", call: ({ pi }) => pi.sendUserMessage(AUTOMATIC), carries: AUTOMATIC },
	...(["followUp", "steer", "aside"] as const).map((deliverAs): AutomaticRow => ({
		name: `pi.sendUserMessage deliverAs ${deliverAs}`,
		call: ({ pi }) => pi.sendUserMessage(AUTOMATIC, { deliverAs }),
		carries: AUTOMATIC,
	})),
	...SEND_MESSAGE_DELIVERIES.flatMap(deliverAs =>
		[false, true].map((triggerTurn): AutomaticRow => ({
			name: `pi.sendMessage deliverAs ${deliverAs ?? "default"}${triggerTurn ? " with triggerTurn" : ""}`,
			call: ({ pi }) => pi.sendMessage(custom, { deliverAs, triggerTurn }),
			carries: AUTOMATIC,
		})),
	),
	{
		name: "pi.sendMessage deliverAs aside",
		call: ({ pi }) => pi.sendMessage(custom, { deliverAs: "aside" }),
		carries: AUTOMATIC,
	},
	...(
		[
			{ deliverAs: undefined, triggerTurn: true },
			{ deliverAs: "steer", triggerTurn: false },
			{ deliverAs: "followUp", triggerTurn: false },
			{ deliverAs: "nextTurn", triggerTurn: true },
			{ deliverAs: "aside", triggerTurn: false },
		] as const
	).map(({ deliverAs, triggerTurn }): AutomaticRow => ({
		name: `pi.sendMessage visible and user-attributed, deliverAs ${deliverAs ?? "default"}${triggerTurn ? " with triggerTurn" : ""}`,
		call: ({ pi }) => pi.sendMessage(visibleUserCustom, { deliverAs, triggerTurn }),
		carries: AUTOMATIC,
	})),
	{
		name: "pi.sendMessage with origin inside and triggerTurn",
		call: ({ pi }) => pi.sendMessage(custom, { triggerTurn: true, origin: "inside" }),
		carries: AUTOMATIC,
	},
	{ name: "ctx.compact", call: ({ ctx }) => ctx.compact(), settles: cancelsCompaction },
	{
		name: "ctx.runEphemeralTurn",
		call: ({ ctx }) => ctx.runEphemeralTurn?.({ promptText: AUTOMATIC }),
		settles: rejects,
	},
	{
		name: "a kept command context's compact",
		call: ({ command }) => command.compact(),
		settles: cancelsCompaction,
	},
	{
		name: "a kept command context's navigateTree with summarize",
		call: ({ command, s }) => command.navigateTree(earlierEntryId(s), { summarize: true }),
		settles: cancelsNavigation,
	},
	{
		name: "session.prompt with origin inside",
		call: ({ s }) => s.prompt(AUTOMATIC, { origin: "inside" }),
		carries: AUTOMATIC,
		settles: keepsPrompt,
	},
	{
		name: "session.prompt with no marking",
		call: ({ s }) => s.prompt(AUTOMATIC),
		carries: AUTOMATIC,
		settles: keepsPrompt,
	},
	{
		name: "session.prompt synthetic",
		call: ({ s }) => s.prompt(AUTOMATIC, { synthetic: true }),
		carries: AUTOMATIC,
		settles: keepsPrompt,
	},
	{ name: "session.steer with no marking", call: ({ s }) => s.steer(AUTOMATIC), carries: AUTOMATIC },
	{
		name: "session.steer with origin inside",
		call: ({ s }) => s.steer(AUTOMATIC, undefined, { origin: "inside" }),
		carries: AUTOMATIC,
	},
	{ name: "session.followUp with no marking", call: ({ s }) => s.followUp(AUTOMATIC), carries: AUTOMATIC },
	{
		name: "session.followUp synthetic",
		call: ({ s }) => s.followUp(AUTOMATIC, undefined, { synthetic: true }),
		carries: AUTOMATIC,
	},
	{
		name: "session.promptCustomMessage with no marking",
		call: ({ s }) => s.promptCustomMessage(custom),
		carries: AUTOMATIC,
		settles: keepsPrompt,
	},
	{
		name: "session.queueDeferredMessage",
		call: ({ s }) =>
			s.queueDeferredMessage({ role: "custom", ...custom, attribution: "agent", timestamp: Date.now() }),
		carries: AUTOMATIC,
	},
	{ name: "session.compact with no marking", call: ({ s }) => s.compact(), settles: cancelsCompaction },
	{
		name: "session.navigateTree with summarize and no marking",
		call: ({ s }) => s.navigateTree(earlierEntryId(s), { summarize: true }),
		settles: cancelsNavigation,
	},
	{
		name: "session.runEphemeralTurn with no marking",
		call: ({ s }) => s.runEphemeralTurn({ promptText: AUTOMATIC }),
		settles: rejects,
	},
];

/**
 * A session whose extension keeps the context of `/keep-context` and, on the `agent_end` of the run `arm()` marks next,
 * calls `fire` from the listener or from a timer it sets there. `fired` settles with what that call returned.
 */
async function startWithListener(
	via: "listener" | "timer",
	fire: (reach: Reach) => unknown,
	refusal: Refusal = "admission",
) {
	const fired = Promise.withResolvers<{ result: unknown }>();
	const live: { session?: AgentSession; command?: ExtensionCommandContext; armed: boolean } = { armed: false };
	const h = await startSession({
		refusal,
		extension: pi => {
			pi.registerCommand("keep-context", {
				handler: async (_args, ctx) => {
					live.command = ctx;
				},
			});
			pi.on("agent_end", (_event, ctx) => {
				if (!live.armed) return;
				live.armed = false;
				const call = () => {
					try {
						fired.resolve({ result: fire({ pi, ctx, command: live.command!, s: live.session! }) });
					} catch (error) {
						fired.resolve({ result: Promise.reject(error) });
					}
				};
				// A real timer: what differs is the async context and the idle state it fires in, not the delay.
				if (via === "timer") setTimeout(call, 0);
				else call();
			});
		},
	});
	live.session = h.s;
	await h.s.prompt("/keep-context", { origin: "outside" });
	return { h, fired: fired.promise, arm: () => (live.armed = true) };
}

describe("automatic sources after an accepted refusal", () => {
	describe.each(["listener", "timer"] as const)("called from an agent_end %s", via => {
		// Failure mode: an extension or the session's own code starts a model call after the refusal, or the input it
		// queued is lost or delivered twice instead of riding the person's next prompt once.
		it.each(AUTOMATIC_ROWS)("$name starts no model call", async row => {
			const { h, fired, arm } = await startWithListener(via, row.call);
			const afterRefusal = await refuseRun(h, "admission", arm);
			const [outcome] = await Promise.allSettled([(await fired).result]);
			await h.settle();

			expect(h.provider.requests.length).toBe(afterRefusal);
			expectRefused(h);
			row.settles?.(outcome!);
			if (!row.carries) return;

			const runs = h.runs();
			await personPrompt(h);
			expect(h.runs() - runs).toBe(1);
			expect(lastRequestCounts(h.provider.sent(), [row.carries])).toEqual([1]);
		});
	});

	// Failure mode: a usage preflight denial ends the run with the same refusal, but the hold reads only admission
	// refusals, so automatic input after it still starts a model call.
	it.each(
		AUTOMATIC_ROWS.filter(row =>
			[
				"pi.sendUserMessage",
				"pi.sendMessage deliverAs default with triggerTurn",
				"ctx.compact",
				"ctx.runEphemeralTurn",
				"session.prompt with origin inside",
			].includes(row.name),
		),
	)("$name starts no model call after a usage preflight denial", async row => {
		const { h, fired, arm } = await startWithListener("listener", row.call, "usage preflight");
		const afterRefusal = await refuseRun(h, "usage preflight", arm);
		const [outcome] = await Promise.allSettled([(await fired).result]);
		await h.settle();

		expect(h.provider.requests.length).toBe(afterRefusal);
		expectRefused(h);
		row.settles?.(outcome!);
		if (!row.carries) return;

		await personPrompt(h);
		expect(lastRequestCounts(h.provider.sent(), [row.carries])).toEqual([1]);
	});
});

/** Held input of both carriers: user text kept as a withheld follow-up, and a turn kept as a pending next-turn message. */
async function seedHeld(h: Harness): Promise<number> {
	await h.s.sendUserMessage(HELD_TEXT);
	await h.s.sendCustomMessage({ customType: "held-turn", content: HELD_TURN, display: false }, { triggerTurn: true });
	await h.settle();
	return h.provider.requests.length;
}

/**
 * How an entry's run treats the held input: `explicit` starts a run that carries it once, `own` starts a run with its
 * own input only, `side` starts a side request (compaction, branch summary, ephemeral turn) and no run.
 */
type EntryClass = "explicit" | "own" | "side";

interface EntryRow {
	name: string;
	kind: EntryClass;
	/** Runs the entry once the refusal is accepted and the held input waits. */
	enter: (h: Harness) => Promise<unknown>;
	/** Whether the entry's own input text is {@link ENTRY}. */
	sendsEntry?: boolean;
	extension?: ExtensionFactory;
	config?: () => Partial<AgentSessionConfig>;
}

/** What the requests an entry started (`fresh`) must show for its class. */
function expectFreshRequests(kind: EntryClass, fresh: readonly ProviderRequest[], sendsEntry: boolean): void {
	const primary = fresh.filter(request => request.kind === "primary").map(request => request.messages);
	if (kind === "side") {
		expect(fresh.filter(request => request.kind === "side").length).toBeGreaterThan(0);
		expect(primary).toHaveLength(0);
		return;
	}
	expect(primary.length).toBeGreaterThan(0);
	if (sendsEntry) expect(mentions(primary, ENTRY)).toBe(true);
	if (kind === "own") expect([mentions(primary, HELD_TEXT), mentions(primary, HELD_TURN)]).toEqual([false, false]);
}

async function expectEntryAuthority(h: Harness, row: EntryRow, afterSeed: number): Promise<void> {
	const runs = h.runs();
	await row.enter(h);
	await h.settle();
	expectFreshRequests(row.kind, h.provider.requests.slice(afterSeed), row.sendsEntry ?? false);
	if (row.kind !== "side") expect(h.runs() - runs).toBe(1);
	if (row.kind !== "explicit") await personPrompt(h);
	expect(lastRequestCounts(h.provider.sent(), [HELD_TEXT, HELD_TURN])).toEqual([1, 1]);
}

/** A typed-input InputController over the real session, as the interactive mode builds it. */
function typedInput(s: AgentSession, inputLoop: boolean) {
	const dispatches: Promise<void>[] = [];
	const mode = {
		markPendingSubmissionStarted: (input: SubmittedUserInput) => {
			input.started = true;
			return true;
		},
		finishPendingSubmission: () => {},
		showError: () => {},
		checkShutdownRequested: async () => {},
		skillCommands: new Map(),
		optimisticSkillMessagePending: false,
		renderOptimisticSkillMessage: () => {},
		clearOptimisticSkillMessage: () => {},
		restoreDroppedPrompt: () => {},
	};
	const ctx = createInteractiveModeContext({
		session: s,
		sessionManager: s.sessionManager,
		withLocalSubmission: async (_text, submit) => submit(),
		hasActiveBtw: () => false,
		hasActiveOmfg: () => false,
		isGuidedGoalInterviewActive: () => false,
		skillCommands: mode.skillCommands,
		fileSlashCommands: new Set<string>(),
		startPendingSubmission: input => ({ ...input, cancelled: false, started: false }),
		onInputCallback: inputLoop
			? (input: SubmittedUserInput) => void dispatches.push(submitInteractiveInput(mode, s, input))
			: undefined,
	});
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
	return {
		enter: async (text: string) => {
			await ctx.composer.onSubmit?.(text, [text]);
			await Promise.all(dispatches);
		},
		followUp: async (text: string) => {
			ctx.composer.setText(text);
			await controller.handleFollowUp();
		},
	};
}

/** A client of the session over an in-process ACP connection, as the ACP mode serves it. */
async function acpPrompt(s: AgentSession, text: string): Promise<void> {
	const clientToAgent = new TransformStream<Uint8Array>();
	const agentToClient = new TransformStream<Uint8Array>();
	const client = new ClientSideConnection(
		() => ({
			requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
			sessionUpdate: async () => {},
		}),
		ndJsonStream(clientToAgent.writable, agentToClient.readable),
	);
	const server = createAcpConnection(ndJsonStream(agentToClient.writable, clientToAgent.readable), async () => s);
	try {
		await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await client.newSession({ cwd: s.sessionManager.getCwd(), mcpServers: [] });
		await client.prompt({ sessionId, prompt: [{ type: "text", text }] });
		await s.waitForIdle();
	} finally {
		await clientToAgent.writable.close();
		await server.closed;
		await agentToClient.writable.close();
		await client.closed;
	}
}

/** The runtime the ACP and print modes hand a builtin slash command. */
function slashRuntime(s: AgentSession) {
	return {
		session: s,
		sessionManager: s.sessionManager,
		settings: s.settings,
		cwd: s.sessionManager.getCwd(),
		output: () => {},
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	};
}

const entryTurn = { customType: "entry-turn", content: ENTRY, display: false };

/** A user command whose handler runs `act` with the extension API and its own context. */
const commandExtension =
	(act: (pi: ExtensionAPI, ctx: ExtensionCommandContext, s: () => AgentSession) => unknown): ExtensionFactory =>
	pi => {
		pi.registerCommand("act", {
			handler: async (_args, ctx) => {
				await act(pi, ctx, () => session!);
			},
		});
	};

const ENTRY_ROWS: EntryRow[] = [
	{
		name: "an SDK prompt",
		kind: "explicit",
		sendsEntry: true,
		enter: h => h.s.prompt(ENTRY, { origin: "outside" }),
	},
	{
		name: "an SDK steer",
		kind: "explicit",
		sendsEntry: true,
		enter: h => h.s.steer(ENTRY, undefined, { origin: "outside" }),
	},
	{
		name: "an SDK follow-up",
		kind: "explicit",
		sendsEntry: true,
		enter: h => h.s.followUp(ENTRY, undefined, { origin: "outside" }),
	},
	{
		name: "an SDK custom prompt (skills, collab prompts)",
		kind: "explicit",
		sendsEntry: true,
		enter: h =>
			h.s.promptCustomMessage(
				{ customType: "entry-prompt", content: ENTRY, display: true, attribution: "user" },
				{ origin: "outside" },
			),
	},
	{
		name: "a prompt typed in the TUI and dispatched by the input loop",
		kind: "explicit",
		sendsEntry: true,
		enter: h => typedInput(h.s, true).enter(ENTRY),
	},
	{
		name: "a prompt typed in the TUI with no input waiter",
		kind: "explicit",
		sendsEntry: true,
		enter: h => typedInput(h.s, false).enter(ENTRY),
	},
	{
		name: "a TUI follow-up (the follow-up key)",
		kind: "explicit",
		sendsEntry: true,
		enter: h => typedInput(h.s, true).followUp(ENTRY),
	},
	{
		name: "a print-mode prompt",
		kind: "explicit",
		sendsEntry: true,
		enter: h => runPrintMode(h.s, { mode: "text", initialMessage: ENTRY }),
	},
	{
		name: "an ACP prompt",
		kind: "explicit",
		sendsEntry: true,
		enter: h => acpPrompt(h.s, ENTRY),
	},
	{ name: "the operator's continue", kind: "explicit", enter: h => h.s.resume() },
	{ name: "a retry", kind: "explicit", enter: h => h.s.retry() },
	{
		name: "an outside custom message with triggerTurn",
		kind: "own",
		sendsEntry: true,
		enter: h => h.s.sendCustomMessage(entryTurn, { triggerTurn: true, origin: "outside" }),
	},
	{
		name: "an outside next-turn message with triggerTurn",
		kind: "own",
		sendsEntry: true,
		enter: h => h.s.sendCustomMessage(entryTurn, { deliverAs: "nextTurn", triggerTurn: true, origin: "outside" }),
	},
	{
		name: "outside user text",
		kind: "own",
		sendsEntry: true,
		enter: h => h.s.sendUserMessage(ENTRY, { origin: "outside" }),
	},
	{
		name: "a turn a typed slash command asks for while it runs",
		kind: "own",
		sendsEntry: true,
		extension: commandExtension(pi => pi.sendMessage(entryTurn, { triggerTurn: true })),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "a turn a slash command typed in the TUI asks for while it runs",
		kind: "own",
		sendsEntry: true,
		extension: commandExtension(pi => pi.sendMessage(entryTurn, { triggerTurn: true })),
		enter: h => typedInput(h.s, true).enter("/act"),
	},
	{
		name: "user text a typed slash command sends while it runs",
		kind: "own",
		sendsEntry: true,
		extension: commandExtension(pi => pi.sendUserMessage(ENTRY)),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "a host turn (subagent assignment, /compress round)",
		kind: "own",
		sendsEntry: true,
		enter: h =>
			h.s.prompt(ENTRY, {
				attribution: "agent",
				origin: "inside",
				hostTurn: true,
				runCommands: false,
				throwOnDrop: true,
			}),
	},
	{
		// Written by the person before the refusal; its timer firing is not their answer to it.
		name: "a /schedule prompt its timer fires",
		kind: "own",
		sendsEntry: true,
		enter: async h => {
			// The scheduler hands the prompt over once it is admitted; its run starts after setup, so wait for it.
			const delivered = Promise.withResolvers<void>();
			const unsubscribe = h.s.subscribe(event => {
				const message = event.type === "message_end" ? event.message : undefined;
				if (message?.role === "user" && JSON.stringify(message.content).includes(ENTRY)) {
					delivered.resolve();
				}
			});
			h.s.scheduledPrompts.add(ENTRY, Date.now() - 1);
			h.s.scheduledPrompts.start();
			await delivered.promise;
			unsubscribe();
		},
	},
	{
		name: "a peer IRC message",
		kind: "own",
		sendsEntry: true,
		enter: h => h.s.deliverIrcMessage({ id: "peer-entry", from: "peer", to: "main", body: ENTRY, ts: Date.now() }),
	},
	{
		name: "a job result",
		kind: "own",
		sendsEntry: true,
		config: () => {
			const manager = new AsyncJobManager({});
			AsyncJobManager.setInstance(manager);
			return { agentId: MAIN_AGENT_ID, asyncJobManager: manager };
		},
		enter: async h => {
			const manager = AsyncJobManager.instance();
			if (!manager) throw new Error("Expected a job manager");
			manager.register("bash", "entry job", async () => ENTRY, { id: "entry-job", ownerId: MAIN_AGENT_ID });
			await manager.waitForOwnerJobs(MAIN_AGENT_ID);
			await manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID } });
			await h.s.waitForRunEnd();
		},
	},
	{
		name: "/compact",
		kind: "side",
		enter: h => executeAcpBuiltinSlashCommand("/compact", slashRuntime(h.s)),
	},
	{
		name: "/handoff",
		kind: "side",
		enter: h => executeAcpBuiltinSlashCommand("/handoff", slashRuntime(h.s)),
	},
	{
		name: "an SDK compaction with origin outside",
		kind: "side",
		enter: h => h.s.compact(undefined, { origin: "outside" }),
	},
	{
		name: "an SDK handoff with origin outside",
		kind: "side",
		enter: h => h.s.compact(undefined, { mode: "handoff", origin: "outside" }),
	},
	{
		name: "an SDK branch summary with origin outside",
		kind: "side",
		enter: h => h.s.navigateTree(earlierEntryId(h.s), { summarize: true, origin: "outside" }),
	},
	{
		name: "/btw",
		kind: "side",
		enter: h =>
			runBtwTurn(h.s, {
				question: ENTRY,
				conversationKey: "btw:entry",
				onTextDelta: () => {},
				signal: new AbortController().signal,
			}),
	},
	{
		name: "/omfg",
		kind: "side",
		enter: async h => {
			const turn = vi.spyOn(h.s, "runEphemeralTurn");
			const controller = new OmfgController(
				createInteractiveModeContext({ session: h.s, sessionManager: h.s.sessionManager }),
			);
			await controller.start(ENTRY);
			await Promise.allSettled(turn.mock.results.map(result => result.value));
			controller.dispose();
		},
	},
	{
		name: "a compaction a typed slash command asks for while it runs",
		kind: "side",
		extension: commandExtension((_pi, ctx) => ctx.compact()),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "a branch summary a typed slash command asks for while it runs",
		kind: "side",
		extension: commandExtension((_pi, ctx, s) => ctx.navigateTree(earlierEntryId(s()), { summarize: true })),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
	{
		name: "an ephemeral turn a typed slash command runs while it runs",
		kind: "side",
		extension: commandExtension((_pi, ctx) => ctx.runEphemeralTurn?.({ promptText: ENTRY })),
		enter: h => h.s.prompt("/act", { origin: "outside" }),
	},
];

describe("person and host entries after an accepted refusal", () => {
	// Failure mode: the hold also stops an entry that carries authority (a person, an explicit host request, outside
	// input, a running user command, a host turn, a peer IRC message, a job result), or that entry's run takes along
	// held input it has no authority over, or a side call carries it, or the held input is lost or delivered twice.
	it.each(ENTRY_ROWS)("$name starts a fresh model request ($kind)", async row => {
		const h = await startSession({ extension: row.extension, config: row.config?.() });
		const afterRefusal = await refuseRun(h);
		expectRefused(h);
		const afterSeed = await seedHeld(h);
		expect(afterSeed).toBe(afterRefusal);

		await expectEntryAuthority(h, row, afterSeed);
	});
});

/**
 * The RPC agent `runRpcMode` serves over stdio, with the provider of {@link Provider} logging each request to
 * `requests.jsonl` under `REFUSAL_RPC_DIR`: its second primary request is refused. Once that refused run ends it holds
 * input of both carriers, as {@link seedHeld} does: the turn first, then the user text, whose `queue_update` tells the
 * client both are in place. `runRpcMode` owns stdout and exits the process, so it runs as a child, evaluated from the
 * package directory so its imports resolve.
 */
const RPC_AGENT = `
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const dir = process.env.REFUSAL_RPC_DIR;
const record = request => fs.appendFileSync(path.join(dir, "requests.jsonl"), JSON.stringify(request) + "\\n");
const refusal = new RangeError("memory withdrawn before the request");
const authStorage = await AuthStorage.create(":memory:");
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
let primaryRequests = 0;
const serve = kind => (_model, context, options) => {
	const refuse = kind === "primary" && primaryRequests++ === 1;
	record({ kind, messages: JSON.stringify(context.messages) });
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		if (refuse) {
			options?.onDispatchRefusal?.(refusal);
			stream.fail(refusal);
			return;
		}
		const message = {
			role: "assistant",
			content: [{ type: "text", text: kind === "side" ? ${JSON.stringify(SIDE_REPLY)} : "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "mock",
			usage: ${JSON.stringify(ZERO_USAGE)},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
};
const session = new AgentSession({
	agent: new Agent({
		getApiKey: () => "test-key",
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [] },
		streamFn: serve("primary"),
		convertToLlm,
	}),
	sessionManager: SessionManager.inMemory(dir),
	settings: Settings.isolated(${JSON.stringify(SESSION_SETTINGS)}),
	modelRegistry,
	sideStreamFn: serve("side"),
});
let seeded = false;
session.subscribe(event => {
	if (seeded || event.type !== "agent_end") return;
	if (!session.agent.state.messages.some(message => message.role === "assistant" && message.errorDispatchRefused)) return;
	seeded = true;
	void (async () => {
		await session.waitForIdle();
		await session.sendCustomMessage(
			{ customType: "held-turn", content: ${JSON.stringify(HELD_TURN)}, display: false },
			{ triggerTurn: true },
		);
		await session.sendUserMessage(${JSON.stringify(HELD_TEXT)});
	})();
});
await runRpcMode(session);
`;

interface RpcRow {
	name: string;
	kind: EntryClass;
	sendsEntry?: boolean;
	enter: (rpc: RpcClient) => Promise<unknown>;
}

/** Sends a command that starts a run without a `prompt_result` of its own, and waits for that run to end. */
async function rpcRun(rpc: RpcClient, send: () => Promise<unknown>): Promise<void> {
	const ended = rpc.waitForIdle();
	await send();
	await ended;
}

const RPC_ROWS: RpcRow[] = [
	{ name: "prompt", kind: "explicit", sendsEntry: true, enter: rpc => rpc.promptAndWait(ENTRY) },
	{ name: "steer", kind: "explicit", sendsEntry: true, enter: rpc => rpcRun(rpc, () => rpc.steer(ENTRY)) },
	{ name: "follow_up", kind: "explicit", sendsEntry: true, enter: rpc => rpcRun(rpc, () => rpc.followUp(ENTRY)) },
	{ name: "resume", kind: "explicit", enter: rpc => rpcRun(rpc, () => rpc.resume()) },
	{ name: "compact", kind: "side", enter: rpc => rpc.compact() },
	{ name: "handoff", kind: "side", enter: rpc => rpc.handoff() },
	{
		name: "navigate_tree with summarize",
		kind: "side",
		enter: async rpc => {
			const { entries } = await rpc.getEntries();
			const earlier = entries.find(entry => entry.type === "message" && entry.message.role === "user");
			if (!earlier) throw new Error("Expected a user entry");
			return rpc.navigateTree(earlier.id, { summarize: true });
		},
	},
	{
		name: "btw",
		kind: "side",
		enter: async rpc => {
			const answered = Promise.withResolvers<void>();
			const unsubscribe = rpc.onBtwRecord(record => {
				if (record.status !== "running") answered.resolve();
			});
			try {
				await rpc.btw(ENTRY);
				await answered.promise;
			} finally {
				unsubscribe();
			}
		},
	},
];

describe("RPC entries after an accepted refusal", () => {
	let client: RpcClient | undefined;
	let rpcDir: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (rpcDir) await removeWithRetries(rpcDir);
		rpcDir = undefined;
	});

	// Failure mode: the RPC handler of a person's prompt, steer, follow-up or continue, or of an explicit compaction,
	// handoff, branch summary or /btw, passes no authority, so the hold stops it, or its run leaves the held input behind.
	it.each(RPC_ROWS)(
		"RPC $name starts a fresh model request ($kind)",
		async row => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-refusal-rpc-"));
			rpcDir = dir;
			const log = path.join(dir, "requests.jsonl");
			fs.writeFileSync(log, "");
			const rpc = new RpcClient({
				command: () => [process.execPath, "-e", RPC_AGENT],
				cwd: path.join(import.meta.dir, ".."),
				env: { REFUSAL_RPC_DIR: dir, PI_CODING_AGENT_DIR: dir, PI_NO_TITLE: "1" },
			});
			client = rpc;
			const requests = () =>
				fs
					.readFileSync(log, "utf8")
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line) as ProviderRequest);
			const held = Promise.withResolvers<void>();
			rpc.onSessionEvent(event => {
				if (event.type === "queue_update" && event.followUp.includes(HELD_TEXT)) held.resolve();
			});
			await rpc.start();
			await rpc.promptAndWait(EARLIER);
			await expect(rpc.promptAndWait(REFUSED)).rejects.toThrow(REFUSAL.message);
			await held.promise;
			const afterSeed = requests().length;
			expect(afterSeed).toBe(2);

			await row.enter(rpc);
			expectFreshRequests(row.kind, requests().slice(afterSeed), row.sendsEntry ?? false);
			if (row.kind !== "explicit") await rpc.promptAndWait(PERSON);
			const primary = requests()
				.filter(request => request.kind === "primary")
				.map(request => request.messages);
			expect(lastRequestCounts(primary, [HELD_TEXT, HELD_TURN])).toEqual([1, 1]);
		},
		60_000,
	);
});

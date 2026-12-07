import { afterAll, afterEach, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { AgentEndEvent } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	AgentSession,
	type AgentSessionEvent,
	type StopContinuation,
	type StopRoute,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { type CompactionCheckResult, SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTracker } from "@oh-my-pi/pi-coding-agent/session/todo-tracker";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { flush } from "@oh-my-pi/pi-utils/logger";
import { activateTodoTool, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

type Answer = "observe" | "continue" | "block";
type Family = "openai-responses" | "anthropic-messages";
type Settle = { kind: "end"; text: string; willContinue: boolean | undefined; awaitingAsyncWork: boolean };
type Observation = Settle | { kind: "stop" | "second handler"; text: string };
interface Fixture {
	session: AgentSession;
	mock: MockModel;
	events: Observation[];
	sessionEvents: AgentSessionEvent[];
	cwd: string;
	arm(text: string): void;
}
interface Options {
	family?: Family;
	settings?: Readonly<Record<string, unknown>>;
	tools?: AgentTool[];
	kind?: "main" | "sub";
	jobs?: AsyncJobManager;
	registry?: AgentRegistry;
	skipStopHandler?: boolean;
	onStop?: (messages: AgentMessage[], turnId: number) => void;
	onTurnEnd?: (turnIndex: number) => void;
}
interface Case {
	name: string;
	continuation: StopContinuation;
	answers?: Answer[];
	drive(answer: Answer): Promise<void>;
}

const SEED = "Earlier answer.";
const TARGET = "Answer to the first request.";
const NEXT = "Answer to the next user request.";
const FOLLOW_UP = "Answer to the hidden continuation.";
const HIDDEN = "Context requested only by the stop handler.";
const SUMMARY = "## Goal\nContinue from the earlier answer.";
const WINDOW = 128_000;
const BAND = 96_000;
const GRACE_BAND = 112_000;
const FAMILY_MODELS = {
	"openai-responses": { provider: "gateway-openai", id: "gpt-5" },
	"anthropic-messages": { provider: "anthropic", id: "claude-sonnet-4-5" },
} satisfies Record<Family, { provider: string; id: string }>;
const auth = createInMemoryAuthStorage();
for (const provider of ["mock", ...Object.values(FAMILY_MODELS).map(model => model.provider)]) {
	auth.keys.setRuntime(provider, "test-key");
}
const modelRegistry = new ModelRegistry(auth);
let fixture: Fixture | undefined;
let tempDir: TempDir | undefined;
const cleanups: Array<() => void | Promise<void>> = [];

function assistantText(message: AgentMessage | undefined): string {
	if (message?.role !== "assistant") return "";
	return message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

function end(text: string, willContinue = false, awaitingAsyncWork = false): Settle {
	return { kind: "end", text, willContinue: willContinue || undefined, awaitingAsyncWork };
}

function stop(text: string): Observation {
	return { kind: "stop", text };
}

async function setup(responses: MockHandler[], answer: Answer, options: Options = {}): Promise<Fixture> {
	tempDir = TempDir.createSync("@pi-stop-every-end-");
	const cwd = tempDir.path();
	const family = options.family;
	const { provider, id } = family ? FAMILY_MODELS[family] : { provider: "mock", id: "mock-model" };
	const mock = createMockModel({ id, provider, contextWindow: WINDOW, responses });
	const model: Model = family
		? {
				id,
				name: id,
				api: family,
				provider,
				input: ["text"],
				contextWindow: WINDOW,
				maxTokens: 16_384,
				baseUrl: "https://example.invalid",
				reasoning: false,
				cost: mock.cost,
				identity: mock.identity,
				compat:
					family === "anthropic-messages"
						? getBundledModel<"anthropic-messages">("anthropic", id).compat
						: undefined,
			}
		: mock;
	const settings = Settings.isolated({
		"compaction.enabled": !!family,
		"compaction.asyncEnabled": !!family,
		"compaction.keepRecentTokens": 1,
		"compaction.autoContinue": false,
		"contextPromotion.enabled": false,
		"compaction.handoffSaveToDisk": false,
		"retry.enabled": false,
		"retry.modelFallback": false,
		"todo.enabled": false,
		"todo.reminders": false,
		...(family === "anthropic-messages" ? { "compaction.methodOrder": ["handoff"] } : {}),
		...options.settings,
	});
	settings.setModelRole("default", `${model.provider}/${model.id}`);
	const tools = options.tools ?? [];
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools },
		getApiKey: () => "test-key",
		convertToLlm,
		streamFn: mock.stream,
	});
	const sessionManager = SessionManager.inMemory(cwd);
	const events: Observation[] = [];
	const sessionEvents: AgentSessionEvent[] = [];
	let target: string | undefined = TARGET;
	const runtime = new ExtensionRuntime();
	const eventBus = new EventBus();
	const first = await loadExtensionFromFactory(
		pi => {
			if (!options.skipStopHandler) {
				pi.on("session_stop", async event => {
					// Record completion so the order assertion checks that the host awaits the handler.
					await scheduler.yield();
					const text = assistantText(event.last_assistant_message);
					events.push(stop(text));
					if (target === undefined || text !== target) return;
					target = undefined;
					options.onStop?.(event.messages, event.turn_id);
					if (answer === "continue") return { continue: true, additionalContext: HIDDEN };
					if (answer === "block") return { decision: "block", reason: HIDDEN };
				});
			}
			if (options.onTurnEnd) {
				pi.on("turn_end", event => options.onTurnEnd?.(event.turnIndex));
			}
			pi.on("agent_end", (event: AgentEndEvent) => {
				const message = event.messages.findLast(message => message.role === "assistant");
				events.push({
					kind: "end",
					text: assistantText(message),
					willContinue: event.willContinue,
					awaitingAsyncWork: event.awaitingAsyncWork === true,
				});
			});
		},
		cwd,
		eventBus,
		runtime,
		"stop-observer",
	);
	const extensions = [first];
	if (answer === "block" && !options.skipStopHandler) {
		extensions.push(
			await loadExtensionFromFactory(
				pi => {
					pi.on("session_stop", event => {
						events.push({ kind: "second handler", text: assistantText(event.last_assistant_message) });
					});
				},
				cwd,
				eventBus,
				runtime,
				"second-stop-observer",
			),
		);
	}
	const session = new AgentSession({
		agent,
		settings,
		modelRegistry,
		sessionManager,
		extensionRunner: new ExtensionRunner(extensions, runtime, cwd, sessionManager, modelRegistry),
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		agentKind: options.kind,
		agentId: options.jobs || options.registry ? "Main" : undefined,
		agentRegistry: options.registry,
		asyncJobManager: options.jobs,
	});
	session.subscribe(event => {
		sessionEvents.push(event);
	});
	fixture = {
		session,
		mock,
		events,
		sessionEvents,
		cwd,
		arm: text => {
			target = text;
		},
	};
	return fixture;
}

afterEach(async () => {
	try {
		for (const cleanup of cleanups.reverse()) await cleanup();
		await fixture?.session.dispose();
	} finally {
		cleanups.length = 0;
		fixture = undefined;
		vi.restoreAllMocks();
		await tempDir?.remove();
		tempDir = undefined;
	}
});
afterAll(() => {
	flush();
	auth.close();
});

function reply(text: string, tokens = 40): MockResponse {
	return { content: [text], stopReason: "stop", usage: { input: tokens - 10, output: 10, totalTokens: tokens } };
}

function gate<T>(cleanupValue: T): PromiseWithResolvers<T> {
	const deferred = Promise.withResolvers<T>();
	cleanups.push(() => deferred.resolve(cleanupValue));
	return deferred;
}

function reached<T>(promise: Promise<T>, label: string): Promise<T> {
	return withTimeout(promise, 2_000, new Error(`Did not reach ${label}`));
}

async function idle(f: Fixture): Promise<void> {
	await f.session.waitForIdle();
	// The run check sends extension notifications without awaiting them.
	await scheduler.yield();
}

async function prompt(f: Fixture, text = "Answer this request."): Promise<void> {
	await f.session.prompt(text);
	await idle(f);
}

function passCount(f: Fixture): number {
	return f.events.filter(event => event.kind === "stop").length;
}

function requestContains(f: Fixture, index: number, text: string): boolean {
	const call = f.mock.calls[index];
	if (!call) throw new Error(`Missing model request ${index + 1}`);
	return JSON.stringify(call.context.messages).includes(text);
}

function expectedPass(text: string, answer: Answer): Observation[] {
	return answer === "block" ? [stop(text), { kind: "second handler", text }] : [stop(text)];
}

function verifyAllowed(f: Fixture, answer: Answer, calls: number): void {
	const continued = answer === "continue";
	expect(passCount(f)).toBe(continued ? 2 : 1);
	expect(f.events).toEqual([
		stop(TARGET),
		end(TARGET, continued),
		...(continued ? [stop(FOLLOW_UP), end(FOLLOW_UP)] : []),
	]);
	expect(f.mock.calls).toHaveLength(calls + Number(continued));
	if (continued) expect(requestContains(f, calls, HIDDEN)).toBe(true);
}

async function verifyRefused(
	f: Fixture,
	answer: Answer,
	calls: number,
	text = TARGET,
	prior: Observation[] = [],
): Promise<void> {
	const ended = [...f.events];
	const callsAtEnd = f.mock.calls.length;
	// A refused continuation must not leave hidden context for the next request.
	if (answer !== "observe") {
		await f.session.prompt("Answer a new user request.", { skipCompactionCheck: true });
		await idle(f);
		expect(requestContains(f, callsAtEnd, "Answer a new user request.")).toBe(true);
		expect(requestContains(f, callsAtEnd, HIDDEN)).toBe(false);
	}
	expect(ended.filter(event => event.kind === "stop")).toHaveLength(1);
	expect(ended).toEqual([...prior, ...expectedPass(text, answer), end(text)]);
	expect(callsAtEnd).toBe(calls);
}

function holdHandoff() {
	const started = Promise.withResolvers<AbortSignal>();
	const finish = gate(SUMMARY);
	const spy = vi
		.spyOn(compaction, "generateHandoffFromContext")
		.mockImplementationOnce((_context, _model, options) => {
			started.resolve(options.streamOptions.signal!);
			return finish.promise;
		})
		.mockResolvedValue(SUMMARY);
	const start = SessionMaintenance.prototype.maybeStartSpeculativeCompaction;
	let maintenance: SessionMaintenance | undefined;
	vi.spyOn(SessionMaintenance.prototype, "maybeStartSpeculativeCompaction").mockImplementation(function (
		this: SessionMaintenance,
		...args
	) {
		maintenance = this;
		return start.apply(this, args);
	});
	return { started, finish, spy, completion: (method?: "handoff") => maintenance?.speculationCompletion(method) };
}

async function startSpeculation(
	f: Fixture,
	held: HeldSpeculation,
	seedPrompt = "Establish earlier context.",
): Promise<void> {
	await prompt(f, seedPrompt);
	const signal = await reached(held.started.promise, "the speculative handoff");
	expect(signal.aborted).toBe(false);
	expect(held.completion("handoff")).toBeDefined();
	expect(f.session.isCompacting).toBe(false);
	expect(f.events.filter(event => event.kind !== "second handler")).toEqual([stop(SEED), end(SEED)]);
	f.events.length = 0;
}

interface HeldSpeculation {
	started: PromiseWithResolvers<AbortSignal>;
	completion(method?: "handoff"): Promise<void> | undefined;
}

async function runningSpeculation(family: Family, answer: Answer, tokens = BAND): Promise<void> {
	const f = await setup([reply(SEED, BAND), reply(TARGET, tokens), reply(FOLLOW_UP)], answer, { family });
	const held = holdHandoff();
	await startSpeculation(f, held);
	await prompt(f);
	expect(held.spy).toHaveBeenCalledTimes(1);
	expect(held.completion("handoff")).toBeDefined();
	expect((await held.started.promise).aborted).toBe(false);
	verifyAllowed(f, answer, 2);
}

async function withLengthStop(answer: Answer, supersede: boolean): Promise<void> {
	const f = await setup([reply(SEED, BAND), { ...reply(TARGET, BAND), stopReason: "length" }, reply(NEXT)], answer, {
		family: "openai-responses",
	});
	const held = holdHandoff();
	await startSpeculation(f, held);
	const coreEnd = Promise.withResolvers<void>();
	const unsubscribe = f.session.agent.subscribe(event => {
		if (event.type === "agent_end") coreEnd.resolve();
	});
	// A core-driven length turn leaves session prompt admission free for the next request.
	const turn = supersede ? f.session.agent.prompt("Answer this request.") : f.session.prompt("Answer this request.");
	let next: Promise<boolean> | undefined;
	try {
		await reached(coreEnd.promise, "the core length stop");
		await scheduler.yield();
		expect(f.events).toEqual([]);
		if (supersede) {
			const admitted = Promise.withResolvers<void>();
			next = f.session.prompt("Supersede the waiting turn.", {
				onPromptAdmitted: admitted.resolve,
				skipCompactionCheck: true,
			});
			await reached(
				Promise.race([
					admitted.promise,
					next.then(() => {
						throw new Error("The new prompt did not supersede the waiting turn");
					}),
				]),
				"the superseding prompt",
			);
		}
	} finally {
		unsubscribe();
		held.finish.resolve(SUMMARY);
		await Promise.all([turn, next]);
	}
	await idle(f);
	if (!supersede) {
		verifyAllowed(f, answer, 2);
		return;
	}
	expect(f.mock.calls).toHaveLength(3);
	expect(requestContains(f, 2, "Supersede the waiting turn.")).toBe(true);
	expect(requestContains(f, 2, HIDDEN)).toBe(false);
	expect(f.events.filter(event => event.kind === "stop" && event.text === TARGET)).toHaveLength(1);
	const pass = expectedPass(TARGET, answer);
	const targetEnd = f.events.findIndex(event => event.kind === "end" && event.text === TARGET);
	expect(f.events.slice(targetEnd - pass.length, targetEnd + 1)).toEqual([...pass, end(TARGET)]);
}

it("emits a waiting length stop and its end before a newer reply's stop", async () => {
	const f = await setup(
		[reply(SEED, BAND), { ...reply(TARGET, BAND), stopReason: "length" }, reply(NEXT)],
		"observe",
		{
			family: "openai-responses",
		},
	);
	const held = holdHandoff();
	await startSpeculation(f, held);
	const olderEnd = Promise.withResolvers<void>();
	const newerEnd = Promise.withResolvers<void>();
	cleanups.push(
		f.session.agent.subscribe(event => {
			if (event.type !== "agent_end") return;
			const text = assistantText(event.messages.findLast(message => message.role === "assistant"));
			if (text === TARGET) olderEnd.resolve();
			if (text === NEXT) newerEnd.resolve();
		}),
	);
	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<boolean> | undefined;
	try {
		await reached(olderEnd.promise, "the older core length stop");
		next = f.session.prompt("Answer a new user request.", { skipCompactionCheck: true });
		await reached(newerEnd.promise, "the newer core reply's end");
		// Let the newer reply route its end while the handoff is still held.
		await scheduler.yield();
		await scheduler.yield();
	} finally {
		held.finish.resolve(SUMMARY);
		await Promise.all([turn, next]);
	}
	await idle(f);

	expect(f.events).toEqual([stop(TARGET), end(TARGET), stop(NEXT), end(NEXT)]);
});

it("reports the waiting length stop's turn id after a newer loop starts", async () => {
	const nextEntered = Promise.withResolvers<void>();
	const nextRelease = gate<void>(undefined);
	const stopped = Promise.withResolvers<number>();
	const turnEnds: number[] = [];
	const echo: AgentTool = {
		name: "echo",
		label: "Echo",
		description: "Return an acknowledgement.",
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: "Acknowledged." }], details: {} };
		},
	};
	const f = await setup(
		[
			reply(SEED, BAND),
			{ content: [{ type: "toolCall", id: "echo-call", name: echo.name, arguments: {} }], stopReason: "toolUse" },
			{ ...reply(TARGET, BAND), stopReason: "length" },
			async () => {
				nextEntered.resolve();
				await nextRelease.promise;
				return reply(NEXT);
			},
		],
		"observe",
		{
			family: "openai-responses",
			tools: [echo],
			onStop: (_messages, turnId) => stopped.resolve(turnId),
			onTurnEnd: turnIndex => turnEnds.push(turnIndex),
		},
	);
	const held = holdHandoff();
	await startSpeculation(f, held);
	turnEnds.length = 0;
	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<boolean> | undefined;
	try {
		await turn;
		expect(turnEnds).toEqual([0, 1]);
		next = f.session.prompt("Answer a new user request.", { skipCompactionCheck: true });
		await reached(nextEntered.promise, "the newer model request");
		held.finish.resolve(SUMMARY);
		expect(await reached(stopped.promise, "the older stop pass")).toBe(1);
	} finally {
		held.finish.resolve(SUMMARY);
		nextRelease.resolve();
		await Promise.all([turn, next]);
	}
	await idle(f);
});

const yieldTool: AgentTool = {
	name: "yield",
	label: "Submit Result",
	description: "Finish this run.",
	parameters: type({}),
	async execute() {
		return { content: [{ type: "text", text: "Result submitted." }], details: {} };
	},
};
const toolCall = { type: "toolCall", id: "pending-call", name: "yield", arguments: {} } as const;

function setActiveGoal(f: Fixture): void {
	const now = Date.now();
	f.session.setGoalModeState({
		enabled: true,
		mode: "active",
		goal: {
			id: "active-goal",
			objective: "Finish the work.",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: now,
			updatedAt: now,
		},
	});
}

async function withCompactionResult(answer: Answer, mode: "active goal" | "bottom" | "failure"): Promise<void> {
	const f = await setup([reply(TARGET), reply(NEXT)], answer);
	if (mode === "active goal") setActiveGoal(f);
	const check = vi.spyOn(SessionMaintenance.prototype, "checkCompaction");
	if (mode === "failure") check.mockRejectedValueOnce(new Error("Compaction check failed"));
	else check.mockResolvedValueOnce({ continuationScheduled: false, automaticContinuationBlocked: true });
	await prompt(f);
	expect(check).toHaveBeenCalledTimes(1);
	await verifyRefused(f, answer, 1);
}

async function withProviderAbort(answer: Answer, withToolCall: boolean): Promise<void> {
	const f = await setup(
		[
			{
				...reply(TARGET),
				stopReason: "aborted",
				errorMessage: "Provider cancelled the request.",
				content: withToolCall ? [TARGET, toolCall] : [TARGET],
			},
			reply(NEXT),
		],
		answer,
	);
	await prompt(f);
	expect(f.session.getLastAssistantMessage()).toMatchObject({ stopReason: "aborted" });
	const last = f.session.getLastAssistantMessage();
	expect(last?.role === "assistant" && last.content.some(part => part.type === "toolCall")).toBe(withToolCall);
	await verifyRefused(f, answer, 1);
}

const routes: Record<StopRoute, Case> = {
	normal: {
		name: "normal stop notifies once before agent_end",
		continuation: "allowed",
		answers: ["observe"],
		async drive(answer) {
			const f = await setup([reply(TARGET)], answer);
			await prompt(f);
			verifyAllowed(f, answer, 1);
		},
	},
	"no-assistant-message": {
		name: "interrupt during a pre-stream stop runs no stop handler",
		continuation: "refused",
		answers: ["observe"],
		async drive(answer) {
			const f = await setup([reply(TARGET)], answer);
			const { agent } = f.session;
			let endedMessages: AgentMessage[] | undefined;
			let aborted: Promise<void> | undefined;
			// Stop at the first-call gate to avoid a synthetic assistant reply, then interrupt
			// before the empty end finishes routing.
			cleanups.push(
				agent.addBeforeModelCall(() => ({ stop: true, reason: "Stop before the first request" })),
				agent.subscribe(event => {
					if (event.type !== "agent_end") return;
					endedMessages = event.messages;
					aborted = f.session.abort({ reason: USER_INTERRUPT_LABEL });
				}),
			);
			agent.appendMessage({ role: "user", content: "Continue from this request.", timestamp: Date.now() });
			await agent.continue();
			expect(aborted).toBeDefined();
			await aborted;
			await idle(f);
			expect(f.mock.calls).toHaveLength(0);
			expect(endedMessages).toEqual([]);
			expect(f.events).toEqual([end("")]);
			expect(passCount(f)).toBe(0);
		},
	},
	"skip-post-turn-maintenance": {
		name: "openai-responses notifies while speculative handoff is pending",
		continuation: "allowed",
		drive: answer => runningSpeculation("openai-responses", answer),
	},
	"skip-superseded-speculative-maintenance": {
		name: "superseded length stop refuses continuation but notifies",
		continuation: "refused",
		drive: answer => withLengthStop(answer, true),
	},
	"successful-yield": {
		name: "main-session yield refuses continuation but notifies",
		continuation: "refused",
		async drive(answer) {
			const f = await setup([{ content: [TARGET, toolCall], stopReason: "toolUse" }, reply(NEXT)], answer, {
				tools: [yieldTool],
			});
			await prompt(f);
			expect(f.session.agent.state.messages).toContainEqual(
				expect.objectContaining({ role: "toolResult", toolName: "yield", isError: false }),
			);
			await verifyRefused(f, answer, 1);
		},
	},
	"active-goal-compaction-blocked": {
		name: "active goal blocked by compaction refuses continuation but notifies",
		continuation: "refused",
		drive: answer => withCompactionResult(answer, "active goal"),
	},
	aborted: {
		name: "provider abort without tool call refuses continuation but notifies",
		continuation: "refused",
		drive: answer => withProviderAbort(answer, false),
	},
	"trailing-tool-call": {
		name: "trailing tool call on error refuses continuation but notifies",
		continuation: "refused",
		async drive(answer) {
			const f = await setup(
				[
					{ ...reply(TARGET), stopReason: "error", errorMessage: "Request rejected", content: [TARGET, toolCall] },
					reply(NEXT),
				],
				answer,
			);
			await prompt(f);
			// No asymmetric matcher in toMatchObject here: Bun writes it into the received object, the session's own message.
			const last = f.session.getLastAssistantMessage();
			expect(last?.stopReason).toBe("error");
			expect(last?.content.some(block => block.type === "toolCall")).toBe(true);
			await verifyRefused(f, answer, 1);
		},
	},
	"compaction-blocked": {
		name: "bottom compaction block refuses continuation but notifies",
		continuation: "refused",
		drive: answer => withCompactionResult(answer, "bottom"),
	},
	"maintenance-failed": {
		name: "maintenance failure refuses continuation and notifies once",
		continuation: "refused",
		drive: answer => withCompactionResult(answer, "failure"),
	},
};

// The interrupt above never reaches the no-assistant-message pass; this stop does.
const preStreamStop: Case = {
	name: "pre-stream stop refuses continuation but notifies",
	continuation: "refused",
	async drive(answer) {
		const f = await setup([reply(NEXT)], answer);
		const { agent } = f.session;
		let gated = false;
		// Stop the first request at the gate, so the loop ends without an assistant reply.
		cleanups.push(
			agent.addBeforeModelCall(() => {
				if (gated) return;
				gated = true;
				return { stop: true, reason: "Stop before the first request" };
			}),
		);
		f.arm("");
		agent.appendMessage({ role: "user", content: "Continue from this request.", timestamp: Date.now() });
		await agent.continue();
		await idle(f);
		await verifyRefused(f, answer, 0, "");
	},
};

function ownedJobs(): AsyncJobManager {
	const jobs = new AsyncJobManager({});
	cleanups.push(() => jobs.dispose().then(() => undefined));
	return jobs;
}

function holdOwnedJob(jobs: AsyncJobManager, suppressDelivery: boolean) {
	const result = gate("Background result");
	const id = jobs.register(
		"bash",
		"Held background job",
		async () => {
			const value = await result.promise;
			if (suppressDelivery) jobs.acknowledgeDeliveries([id]);
			return value;
		},
		{ ownerId: "Main" },
	);
	const job = jobs.getJob(id);
	if (!job) throw new Error("Expected the background job to be registered");
	return { job, result };
}

function holdCompactionCheck(result: CompactionCheckResult | Error) {
	const entered = Promise.withResolvers<void>();
	const release = gate<void>(undefined);
	vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementationOnce(async () => {
		entered.resolve();
		await release.promise;
		if (result instanceof Error) throw result;
		return result;
	});
	return { entered, release };
}

function replies(messages: AgentMessage[]): string[] {
	return messages.filter(message => message.role === "assistant").map(assistantText);
}

const asyncWait: Case = {
	name: "suppressed job delivery notifies only after the wait ends",
	continuation: "allowed",
	async drive(answer) {
		const jobs = ownedJobs();
		const f = await setup([reply(TARGET), reply(FOLLOW_UP)], answer, { jobs });
		const { job, result } = holdOwnedJob(jobs, true);
		await prompt(f);
		const waiting = end(TARGET, true, true);
		expect(f.events).toEqual([waiting]);
		expect(f.session.isRunActive).toBe(true);
		result.resolve("Background result");
		await job.promise;
		await idle(f);
		expect(jobs.isDeliverySuppressed(job.id)).toBe(true);
		expect(f.session.isRunActive).toBe(false);
		const continued = answer === "continue";
		expect(passCount(f)).toBe(continued ? 2 : 1);
		expect(f.events).toEqual([
			waiting,
			stop(TARGET),
			...(continued ? [stop(FOLLOW_UP), end(FOLLOW_UP)] : [end(TARGET)]),
		]);
		expect(f.mock.calls).toHaveLength(continued ? 2 : 1);
		if (continued) expect(requestContains(f, 1, HIDDEN)).toBe(true);
	},
};

it("drops deferred stop feedback when a new prompt is admitted during the hook", async () => {
	const jobs = ownedJobs();
	const f = await setup([reply(TARGET), reply(NEXT), reply(FOLLOW_UP)], "continue", { jobs });
	const { job, result } = holdOwnedJob(jobs, true);
	await prompt(f);
	expect(f.events).toEqual([end(TARGET, true, true)]);

	const hookEntered = Promise.withResolvers<void>();
	const hookRelease = gate<void>(undefined);
	const emit = ExtensionRunner.prototype.emitSessionStop;
	vi.spyOn(ExtensionRunner.prototype, "emitSessionStop").mockImplementationOnce(async function (
		this: ExtensionRunner,
		event,
		options,
	) {
		hookEntered.resolve();
		await hookRelease.promise;
		return emit.call(this, event, options);
	});
	const preflightEntered = Promise.withResolvers<void>();
	const preflightRelease = gate<void>(undefined);
	const restore = TurnRecovery.prototype.maybeRestoreRetryFallbackPrimary;
	vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementationOnce(async function (
		this: TurnRecovery,
	) {
		preflightEntered.resolve();
		await preflightRelease.promise;
		return restore.call(this);
	});

	result.resolve("Background result");
	await job.promise;
	await reached(hookEntered.promise, "the deferred stop hook");
	const newPrompt = "Answer a new user request.";
	const next = f.session.prompt(newPrompt);
	try {
		await reached(preflightEntered.promise, "the new prompt's preflight");
		hookRelease.resolve();
		await reached(f.session.waitForIdle(), "the deferred stop feedback to settle");
		expect(f.mock.calls.some((_, index) => requestContains(f, index, HIDDEN))).toBe(false);
	} finally {
		hookRelease.resolve();
		preflightRelease.resolve();
		await next;
	}
	await idle(f);
	expect(f.mock.calls).toHaveLength(2);
	expect(requestContains(f, 1, newPrompt)).toBe(true);
});

it("runs a late stop pass without waiting for the newer loop's job", async () => {
	const jobs = ownedJobs();
	const newerRequest = Promise.withResolvers<void>();
	const f = await setup(
		[
			reply(TARGET),
			() => {
				newerRequest.resolve();
				return reply(NEXT);
			},
		],
		"continue",
		{ jobs },
	);
	const { entered: checkEntered, release: checkRelease } = holdCompactionCheck({ continuationScheduled: false });

	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<boolean> | undefined;
	await reached(checkEntered.promise, "the older loop's compaction check");
	const { job, result } = holdOwnedJob(jobs, true);
	try {
		next = f.session.prompt("Answer a new user request.");
		await reached(newerRequest.promise, "the newer loop's model request");
		checkRelease.resolve();
		await Promise.all([turn, next]);
		await idle(f);
		expect(f.events.filter(event => event.kind === "stop")).toEqual([stop(TARGET)]);
	} finally {
		checkRelease.resolve();
		result.resolve("Background result");
		await Promise.all([turn, next, job.promise]);
	}
	await idle(f);
	expect(f.events.filter(event => event.kind === "stop")).toEqual([stop(TARGET), stop(NEXT)]);
	expect(f.mock.calls).toHaveLength(2);
});

it("keeps a late stop pass and end on the older loop's history", async () => {
	const messagesAtStop: string[][] = [];
	const f = await setup([reply(TARGET), reply(NEXT)], "observe", {
		onStop: messages => messagesAtStop.push(replies(messages)),
	});
	const { entered: checkEntered, release: checkRelease } = holdCompactionCheck({
		continuationScheduled: false,
		automaticContinuationBlocked: true,
	});
	const newerEnd = Promise.withResolvers<void>();
	cleanups.push(
		f.session.agent.subscribe(event => {
			if (event.type === "agent_end" && event.messages.some(message => assistantText(message) === NEXT)) {
				newerEnd.resolve();
			}
		}),
	);

	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<boolean> | undefined;
	try {
		await reached(checkEntered.promise, "the older loop's compaction check");
		next = f.session.prompt("Answer a new user request.");
		await reached(newerEnd.promise, "the newer core reply's end");
	} finally {
		checkRelease.resolve();
		await Promise.all([turn, next]);
	}
	await idle(f);

	expect(messagesAtStop).toEqual([[TARGET]]);
	expect(f.events.filter(event => event.kind === "end")).toContainEqual(end(TARGET, true));
});

it("keeps a late stop pass on the older loop's history when the newer loop starts without a prompt", async () => {
	const messagesAtStop: string[][] = [];
	const f = await setup([reply(TARGET), reply(NEXT)], "observe", {
		onStop: messages => messagesAtStop.push(replies(messages)),
	});
	const { entered: checkEntered, release: checkRelease } = holdCompactionCheck({
		continuationScheduled: false,
		automaticContinuationBlocked: true,
	});
	const newerEnd = Promise.withResolvers<void>();
	cleanups.push(
		f.session.agent.subscribe(event => {
			if (event.type === "agent_end" && event.messages.some(message => assistantText(message) === NEXT)) {
				newerEnd.resolve();
			}
		}),
	);

	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<void> | undefined;
	try {
		await reached(checkEntered.promise, "the older loop's compaction check");
		await reached(turn, "the older core loop");
		// A loop started at the core admits no prompt, so only the run epoch tells this pass it was overtaken.
		next = f.session.agent.prompt("Answer a new user request.");
		await reached(newerEnd.promise, "the newer core reply's end");
	} finally {
		checkRelease.resolve();
		await Promise.all([turn, next]);
	}
	await idle(f);

	expect(messagesAtStop).toEqual([[TARGET]]);
});

it("keeps a failed maintenance stop pass and end on the older loop's history after a newer prompt runs", async () => {
	const messagesAtStop: string[][] = [];
	const f = await setup([reply(TARGET), reply(NEXT)], "observe", {
		onStop: messages => messagesAtStop.push(replies(messages)),
	});
	const { entered: checkEntered, release: checkRelease } = holdCompactionCheck(new Error("Compaction check failed"));
	const newerEnd = Promise.withResolvers<void>();
	cleanups.push(
		f.session.agent.subscribe(event => {
			if (event.type === "agent_end" && event.messages.some(message => assistantText(message) === NEXT)) {
				newerEnd.resolve();
			}
		}),
	);

	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<boolean> | undefined;
	try {
		await reached(checkEntered.promise, "the older loop's compaction check");
		next = f.session.prompt("Answer a new user request.");
		await reached(newerEnd.promise, "the newer core reply's end");
	} finally {
		checkRelease.resolve();
		await Promise.all([turn, next]);
	}
	await idle(f);

	expect(messagesAtStop).toEqual([[TARGET]]);
	expect(f.events.filter(event => event.kind === "end")).toContainEqual(end(TARGET, true));
	expect(runEndEvents(f)).toEqual([["agent_end", NEXT]]);
});

it("keeps a failed maintenance stop pass and end on the older loop's history when the newer loop starts without a prompt", async () => {
	const messagesAtStop: string[][] = [];
	const f = await setup([reply(TARGET), reply(NEXT)], "observe", {
		onStop: messages => messagesAtStop.push(replies(messages)),
	});
	const { entered: checkEntered, release: checkRelease } = holdCompactionCheck(new Error("Compaction check failed"));
	const newerEnd = Promise.withResolvers<void>();
	cleanups.push(
		f.session.agent.subscribe(event => {
			if (event.type === "agent_end" && event.messages.some(message => assistantText(message) === NEXT)) {
				newerEnd.resolve();
			}
		}),
	);

	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<void> | undefined;
	try {
		await reached(checkEntered.promise, "the older loop's compaction check");
		await reached(turn, "the older core loop");
		// Starting directly at the core changes the run epoch without admitting another session prompt.
		next = f.session.agent.prompt("Answer a new user request.");
		await reached(newerEnd.promise, "the newer core reply's end");
	} finally {
		checkRelease.resolve();
		await Promise.all([turn, next]);
	}
	await idle(f);

	expect(messagesAtStop).toEqual([[TARGET]]);
	expect(f.events.filter(event => event.kind === "end")).toContainEqual(end(TARGET, true));
	expect(runEndEvents(f)).toEqual([["agent_end", NEXT]]);
});

const bashNote = {
	output: "note",
	exitCode: 0,
	cancelled: false,
	truncated: false,
	totalLines: 1,
	totalBytes: 4,
	outputLines: 1,
	outputBytes: 4,
};

/** Run the first request's stop pass while a newer prompt waits in its setup, after it took the pending context. */
async function runPassBehindNewerPrompt(f: Fixture, passed: Promise<void>, checkError?: Error): Promise<void> {
	const { entered: checkEntered, release: checkRelease } = holdCompactionCheck(
		checkError ?? { continuationScheduled: false },
	);
	// Hold the newer prompt after its setup flushed recorded results, before its loop starts.
	const setupEntered = Promise.withResolvers<void>();
	const setupRelease = gate<void>(undefined);
	const prePrompt = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
	vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async function (
		this: SessionMaintenance,
		...args
	) {
		setupEntered.resolve();
		await setupRelease.promise;
		return prePrompt.apply(this, args);
	});

	const turn = f.session.agent.prompt("Answer this request.");
	let next: Promise<boolean> | undefined;
	try {
		await reached(checkEntered.promise, "the older loop's compaction check");
		next = f.session.prompt("Answer a new user request.");
		await reached(setupEntered.promise, "the newer prompt's setup");
		checkRelease.resolve();
		await reached(passed, "the older loop's stop pass");
		// Let the pass act on the handler's answer before the newer prompt goes on.
		await scheduler.yield();
	} finally {
		checkRelease.resolve();
		setupRelease.resolve();
		await Promise.all([turn, next]);
	}
	await idle(f);
}

it("keeps a stop pass off the history a newer prompt's setup writes", async () => {
	const seen: Array<{ roles: string[]; liveRoles: string[]; replies: string[] }> = [];
	const stopped = Promise.withResolvers<void>();
	const f = await setup(
		[
			() => {
				// A user's bash result recorded while the loop streams waits for the next prompt's setup.
				f.session.recordBashResult("echo note", bashNote);
				return reply(TARGET);
			},
			reply(NEXT),
		],
		"observe",
		{
			onStop: messages => {
				seen.push({
					roles: messages.map(message => message.role),
					liveRoles: f.session.agent.state.messages.map(message => message.role),
					replies: replies(messages),
				});
				stopped.resolve();
			},
		},
	);
	await runPassBehindNewerPrompt(f, stopped.promise);

	expect(seen).toHaveLength(1);
	// The newer prompt's setup had already written the bash result when the older pass ran.
	expect(seen[0]?.liveRoles).toContain("bashExecution");
	expect(seen[0]?.roles).not.toContain("bashExecution");
	expect(seen[0]?.replies).toEqual([TARGET]);
});

it("keeps a failed maintenance stop pass and end off the history a newer prompt's setup writes", async () => {
	const seen: Array<{ roles: string[]; liveRoles: string[]; replies: string[] }> = [];
	const stopped = Promise.withResolvers<void>();
	const f = await setup(
		[
			() => {
				f.session.recordBashResult("echo note", bashNote);
				return reply(TARGET);
			},
			reply(NEXT),
		],
		"observe",
		{
			onStop: messages => {
				seen.push({
					roles: messages.map(message => message.role),
					liveRoles: f.session.agent.state.messages.map(message => message.role),
					replies: replies(messages),
				});
				stopped.resolve();
			},
		},
	);
	await runPassBehindNewerPrompt(f, stopped.promise, new Error("Compaction check failed"));

	expect(seen).toHaveLength(1);
	expect(seen[0]?.liveRoles).toContain("bashExecution");
	expect(seen[0]?.roles).not.toContain("bashExecution");
	expect(seen[0]?.replies).toEqual([TARGET]);
	expect(f.events.filter(event => event.kind === "end")).toContainEqual(end(TARGET, true));
	expect(runEndEvents(f)).toEqual([
		["agent_pause", TARGET],
		["agent_end", NEXT],
	]);
});

it("drops a stop hook's continuation when a newer prompt was admitted before the pass", async () => {
	const f = await setup([reply(TARGET), reply(NEXT), reply(FOLLOW_UP)], "continue");
	const passed = Promise.withResolvers<void>();
	const emit = ExtensionRunner.prototype.emitSessionStop;
	vi.spyOn(ExtensionRunner.prototype, "emitSessionStop").mockImplementationOnce(async function (
		this: ExtensionRunner,
		event,
		options,
	) {
		try {
			return await emit.call(this, event, options);
		} finally {
			passed.resolve();
		}
	});
	await runPassBehindNewerPrompt(f, passed.promise);

	// The handler's context belongs to the older loop: it must ride neither the newer prompt nor a run of its own.
	expect(f.mock.calls.some((_, index) => requestContains(f, index, HIDDEN))).toBe(false);
	expect(f.mock.calls).toHaveLength(2);
	expect(requestContains(f, 1, "Answer a new user request.")).toBe(true);
	expect(
		f.session.messages.some(
			message => message.role === "custom" && message.customType === "session-stop-continuation",
		),
	).toBe(false);
	// Nor does it stay queued for a later request.
	await prompt(f, "Answer a later request.");
	expect(requestContains(f, 2, HIDDEN)).toBe(false);
});

function holdSoftCompaction() {
	const started = Promise.withResolvers<void>();
	const finish = gate<void>(undefined);
	vi.spyOn(compaction, "compact").mockImplementationOnce(async preparation => {
		started.resolve();
		await finish.promise;
		return {
			summary: SUMMARY,
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		};
	});
	return { started, finish };
}

function expectCompactedStopHistory(f: Fixture, messagesAtStop: AgentMessage[][], removed: string): void {
	const summary = expect.objectContaining({ role: "compactionSummary", summary: SUMMARY });
	expect(f.session.messages).toContainEqual(summary);
	expect(messagesAtStop).toHaveLength(1);
	expect(messagesAtStop[0]).toContainEqual(summary);
	expect(JSON.stringify(messagesAtStop[0])).not.toContain(removed);
}

const dropped: Case = {
	name: "todo continuation dropped during compaction notifies",
	continuation: "refused",
	async drive(answer) {
		const target = "The review is finished.";
		const f = await setup([reply(SEED), reply(target), reply(NEXT)], answer, {
			family: "anthropic-messages",
			settings: {
				"todo.enabled": true,
				"todo.reminders": true,
				"todo.remindersMax": 1,
				"compaction.methodOrder": ["soft"],
			},
		});
		await prompt(f, "Earlier context to summarize. ".repeat(100));
		f.events.length = 0;
		activateTodoTool(f.session, f.cwd);
		f.session.setTodoPhases([{ name: "Review", tasks: [{ content: "Finish the review", status: "pending" }] }]);
		const compact = holdSoftCompaction();
		const check = SessionMaintenance.prototype.checkCompaction;
		let maintenance: SessionMaintenance | undefined;
		vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementationOnce(function (
			this: SessionMaintenance,
			...args
		) {
			maintenance = this;
			return check.apply(this, args);
		});
		let work: Promise<unknown> | undefined;
		const checkTodo = TodoTracker.prototype.checkCompletion;
		vi.spyOn(TodoTracker.prototype, "checkCompletion").mockImplementationOnce(async function (
			this: TodoTracker,
			message,
		) {
			if (!maintenance) throw new Error("Expected the settle's compaction check first");
			work = maintenance.runAutoCompaction("threshold", false, { autoContinue: false });
			await reached(compact.started.promise, "compaction during the todo check");
			return checkTodo.call(this, message);
		});
		f.arm(target);
		try {
			await prompt(f);
			expect(f.sessionEvents.filter(event => event.type === "todo_reminder")).toHaveLength(1);
			expect(f.sessionEvents.filter(event => event.type === "agent_pause")).toHaveLength(1);
			expect(f.session.isCompacting).toBe(true);
			expect(f.mock.calls).toHaveLength(2);
		} finally {
			compact.finish.resolve();
			await work;
		}
		// The third scripted reply belongs to the new user request, not the dropped reminder.
		await idle(f);
		await verifyRefused(f, answer, 2, target, [end(target, true)]);
	},
};

function register(row: Case): void {
	const answers: Answer[] =
		row.answers ?? (row.continuation === "allowed" ? ["observe", "continue"] : ["observe", "continue", "block"]);
	for (const answer of answers) it(`${row.name} (${answer})`, () => row.drive(answer));
}

for (const row of Object.values(routes)) register(row);
register(preStreamStop);
register({
	name: "anthropic-messages notifies while speculative handoff is pending",
	continuation: "allowed",
	drive: answer => runningSpeculation("anthropic-messages", answer),
});
it("trailing tool call with a scheduled compaction continuation settles as continuing", async () => {
	const f = await setup(
		[
			reply(SEED),
			{
				...reply(TARGET),
				stopReason: "error",
				errorMessage: "context_length_exceeded: Your input exceeds the context window of this model.",
				content: [TARGET, toolCall],
			},
			reply(FOLLOW_UP),
		],
		"observe",
		{
			family: "anthropic-messages",
			settings: { "compaction.methodOrder": ["soft"], "compaction.asyncEnabled": false },
		},
	);
	await prompt(f, "Earlier context to summarize. ".repeat(400));
	f.events.length = 0;
	f.sessionEvents.length = 0;
	const compact = holdSoftCompaction();
	const turn = prompt(f);
	try {
		await reached(compact.started.promise, "the overflow compaction request");
	} finally {
		compact.finish.resolve();
		await turn;
	}

	expect(f.sessionEvents.find(event => event.type === "auto_compaction_start")).toMatchObject({ reason: "overflow" });
	const failedReply = f.sessionEvents.find(
		event =>
			event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error",
	);
	if (failedReply?.type !== "message_end" || failedReply.message.role !== "assistant") {
		throw new Error("Expected the failed reply's message_end");
	}
	expect(failedReply.message.content).toContainEqual(toolCall);
	expect(f.events).toEqual([
		expect.objectContaining({ kind: "end", willContinue: true, awaitingAsyncWork: false }),
		stop(FOLLOW_UP),
		end(FOLLOW_UP),
	]);
	expect(f.mock.calls).toHaveLength(3);
});

it("passes the compacted history to stop handlers when compaction blocks continuation", async () => {
	const messagesAtStop: AgentMessage[][] = [];
	const f = await setup([reply(SEED), reply(TARGET, GRACE_BAND)], "continue", {
		family: "anthropic-messages",
		settings: { "compaction.methodOrder": ["soft"], "compaction.asyncEnabled": false },
		onStop: messages => messagesAtStop.push(messages),
	});
	const removed = "Earlier context to summarize.";
	await prompt(f, `${removed} `.repeat(400));
	f.events.length = 0;

	const compact = holdSoftCompaction();
	const turn = prompt(f);
	try {
		await reached(compact.started.promise, "the threshold compaction request");
		vi.spyOn(f.session, "getContextUsage").mockReturnValue({ tokens: 120_000, contextWindow: WINDOW, percent: 94 });
	} finally {
		compact.finish.resolve();
		await turn;
	}

	expectCompactedStopHistory(f, messagesAtStop, removed);
	expect(f.events).toEqual([stop(TARGET), end(TARGET)]);
	expect(f.mock.calls).toHaveLength(2);
});

for (const route of ["successful yield", "background wait", "normal stop"] as const) {
	it(`passes the compacted history to stop handlers after a ${route}`, async () => {
		const messagesAtStop: AgentMessage[][] = [];
		const jobs = route === "background wait" ? ownedJobs() : undefined;
		const target = reply(TARGET, GRACE_BAND);
		const f = await setup(
			[
				reply(SEED),
				route === "successful yield" ? { ...target, content: [TARGET, toolCall], stopReason: "toolUse" } : target,
			],
			"observe",
			{
				family: "anthropic-messages",
				settings: { "compaction.methodOrder": ["soft"], "compaction.asyncEnabled": false },
				jobs,
				tools: route === "successful yield" ? [yieldTool] : undefined,
				onStop: messages => messagesAtStop.push(messages),
			},
		);
		const removed = "Earlier context to summarize.";
		await prompt(f, `${removed} `.repeat(400));
		f.events.length = 0;
		if (route === "successful yield") setActiveGoal(f);
		const held = jobs ? holdOwnedJob(jobs, true) : undefined;
		const compact = holdSoftCompaction();
		const turn = prompt(f);
		try {
			await reached(compact.started.promise, "the threshold compaction request");
		} finally {
			compact.finish.resolve();
			await turn;
		}
		if (held) {
			expect(f.events).toEqual([end(TARGET, true, true)]);
			held.result.resolve("Background result");
			await held.job.promise;
			await idle(f);
		} else if (route === "normal stop") {
			// Nothing holds this stop, so its pass ran at the settle that compacted.
			expect(f.events).toEqual([stop(TARGET), end(TARGET)]);
		}

		expectCompactedStopHistory(f, messagesAtStop, removed);
	});
}

it("passes the compacted history to stop handlers when the compaction's continuation prompt is dropped", async () => {
	const messagesAtStop: AgentMessage[][] = [];
	const f = await setup([reply(SEED), reply(TARGET, GRACE_BAND), reply(FOLLOW_UP)], "observe", {
		family: "anthropic-messages",
		settings: {
			"compaction.methodOrder": ["soft"],
			"compaction.asyncEnabled": false,
			"compaction.autoContinue": true,
			"session.maxCost": 1,
		},
		onStop: messages => messagesAtStop.push(messages),
	});
	const removed = "Earlier context to summarize.";
	await prompt(f, `${removed} `.repeat(400));
	f.events.length = 0;
	// An active goal lets the compaction schedule its continuation after a text answer.
	setActiveGoal(f);
	const compact = holdSoftCompaction();
	const turn = prompt(f);
	try {
		await reached(compact.started.promise, "the threshold compaction request");
		// The continuation prompt is admitted, then the cost cap drops it before its loop starts.
		f.session.costGate.record(1);
	} finally {
		compact.finish.resolve();
		await turn;
	}

	expectCompactedStopHistory(f, messagesAtStop, removed);
	expect(f.mock.calls).toHaveLength(2);
	expect(f.events).toEqual([end(TARGET, true), stop(TARGET), end(TARGET)]);
});

register({
	name: "provider abort with tool call refuses continuation but notifies",
	continuation: "refused",
	drive: answer => withProviderAbort(answer, true),
});
register(asyncWait);
register(dropped);

function runEndEvents(f: Fixture) {
	return f.sessionEvents
		.filter(event => event.type === "agent_pause" || event.type === "agent_end")
		.map(event => [event.type, assistantText(event.messages.findLast(message => message.role === "assistant"))]);
}

function expectRefusedStopContinuation(f: Fixture): void {
	expect(f.mock.calls).toHaveLength(1);
	expect(passCount(f)).toBe(1);
	expect(f.events).toEqual([stop(TARGET), end(TARGET, true), end(TARGET)]);
	expect(runEndEvents(f)).toEqual([
		["agent_pause", TARGET],
		["agent_end", TARGET],
	]);
}

function setupWithUsageRefusal(responses: MockHandler[], beforeRefusal?: () => Promise<void>): Promise<Fixture> {
	const usageHealth = vi.spyOn(auth.health, "model").mockResolvedValue({ state: "healthy", accounts: [] });
	return setup(responses, "continue", {
		settings: { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" },
		onStop: () => {
			usageHealth.mockImplementationOnce(async () => {
				await beforeRefusal?.();
				return { state: "depleted", accounts: [] };
			});
		},
	});
}

it("publishes one terminal end when usage preflight throws for the stop-hook continuation", async () => {
	const preflight = vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback");
	const f = await setupWithUsageRefusal([reply(TARGET), reply(FOLLOW_UP)]);
	await prompt(f);

	await expect(preflight.mock.results.at(-1)?.value).rejects.toThrow("reserve policy is fail-closed");
	expectRefusedStopContinuation(f);
});

for (const [description, queueOtherMessage] of [
	["drops only the refused stop-hook continuation before the next prompt", false],
	["preserves other hidden context after a refused stop-hook continuation", true],
] as const) {
	it(description, async () => {
		const otherContext = "Context queued by an extension for the next turn.";
		const f: Fixture = await setupWithUsageRefusal([
			async () => {
				if (queueOtherMessage) {
					await f.session.sendCustomMessage(
						{ customType: "extension-context", content: otherContext, display: false },
						{ deliverAs: "nextTurn" },
					);
				}
				return reply(TARGET);
			},
			reply(NEXT),
		]);
		await prompt(f);
		expectRefusedStopContinuation(f);

		const newPrompt = "Answer a new user request.";
		await prompt(f, newPrompt);

		expect(f.mock.calls).toHaveLength(2);
		expect(requestContains(f, 1, newPrompt)).toBe(true);
		if (queueOtherMessage) expect(requestContains(f, 1, otherContext)).toBe(true);
		expect(requestContains(f, 1, HIDDEN)).toBe(false);
		expect(f.session.messages).not.toContainEqual(
			expect.objectContaining({ role: "custom", customType: "session-stop-continuation" }),
		);
	});
}

it("publishes one terminal end when the cost cap refuses the stop-hook continuation", async () => {
	const f = await setup([reply(TARGET), reply(FOLLOW_UP)], "continue", {
		settings: { "session.maxCost": 1 },
		onStop: () => f.session.costGate.record(1),
	});
	await prompt(f);

	expect(f.session.costCapRefusal).toMatchObject({ spent: 1, cap: 1 });
	expectRefusedStopContinuation(f);
});

it("publishes only the new prompt's terminal end when it overtakes a refused stop-hook continuation", async () => {
	const entered = Promise.withResolvers<void>();
	const release = gate(undefined);
	const f = await setupWithUsageRefusal([reply(TARGET), reply(NEXT)], () => {
		entered.resolve();
		return release.promise;
	});
	const newPrompt = "Answer a new user request.";
	const first = f.session.prompt("Answer the first request.");
	try {
		await reached(entered.promise, "the stop-hook continuation's usage preflight");
		await f.session.prompt(newPrompt, { streamingBehavior: "followUp", throwOnDrop: true });
		expect(f.mock.calls).toHaveLength(1);
		expect(runEndEvents(f)).toEqual([["agent_pause", TARGET]]);
	} finally {
		release.resolve(undefined);
		await first;
	}
	await idle(f);

	expect(f.mock.calls).toHaveLength(2);
	expect(requestContains(f, 1, newPrompt)).toBe(true);
	expect(passCount(f)).toBe(2);
	expect(f.events).toEqual([stop(TARGET), end(TARGET, true), stop(NEXT), end(NEXT)]);
	expect(runEndEvents(f)).toEqual([
		["agent_pause", TARGET],
		["agent_end", NEXT],
	]);
});

it("refuses a stop-hook continuation after yield while a speculative handoff runs", async () => {
	const jobs = ownedJobs();
	const f = await setup(
		[
			reply(SEED, BAND),
			{ content: ["Yield complete.", toolCall], stopReason: "toolUse" },
			reply(TARGET, BAND),
			reply(FOLLOW_UP),
		],
		"continue",
		{ family: "anthropic-messages", jobs, tools: [yieldTool] },
	);
	const held = holdHandoff();
	await startSpeculation(f, held);
	await prompt(f, "Submit the result.");
	expect(f.mock.calls).toHaveLength(2);
	expect(f.session.agent.state.messages).toContainEqual(
		expect.objectContaining({ role: "toolResult", toolName: "yield", isError: false }),
	);
	f.events.length = 0;

	// An idle job delivery starts an agent turn without clearing the preceding yield.
	const { job, result } = holdOwnedJob(jobs, false);
	result.resolve("Background result");
	await job.promise;
	expect(await jobs.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
	await idle(f);

	expect(held.completion("handoff")).toBeDefined();
	expect((await held.started.promise).aborted).toBe(false);
	expect(requestContains(f, 2, "Background result")).toBe(true);
	expect({
		modelCalls: f.mock.calls.length,
		hiddenContinuation: f.mock.calls.some((_, index) => requestContains(f, index, HIDDEN)),
	}).toEqual({ modelCalls: 3, hiddenContinuation: false });
	expect(f.events).toEqual([stop(TARGET), end(TARGET)]);
});

for (const suppressDelivery of [false, true]) {
	it(`provider-aborted stop with a pending job defers the pass until ${suppressDelivery ? "the wait ends" : "the resumed loop ends"}`, async () => {
		const jobs = ownedJobs();
		const f = await setup(
			[
				{ ...reply(TARGET), stopReason: "aborted", errorMessage: "Provider cancelled the request." },
				reply(FOLLOW_UP),
			],
			"continue",
			{ jobs },
		);
		const { job, result } = holdOwnedJob(jobs, suppressDelivery);
		await prompt(f);
		const waiting = end(TARGET, true, true);
		expect(f.session.getLastAssistantMessage()).toMatchObject({ stopReason: "aborted" });
		expect(passCount(f)).toBe(0);
		expect(f.events).toEqual([waiting]);
		expect(f.session.isRunActive).toBe(true);

		result.resolve("Background result");
		await job.promise;
		expect(await jobs.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
		await idle(f);
		expect(f.session.isRunActive).toBe(false);
		expect(passCount(f)).toBe(1);
		if (suppressDelivery) {
			expect(f.events).toEqual([waiting, stop(TARGET), end(TARGET)]);
			expect(f.mock.calls).toHaveLength(1);
		} else {
			expect(f.events).toEqual([waiting, stop(FOLLOW_UP), end(FOLLOW_UP)]);
			expect(f.mock.calls).toHaveLength(2);
			expect(requestContains(f, 1, "Background result")).toBe(true);
			expect(requestContains(f, 1, HIDDEN)).toBe(false);
		}
	});
}

function setupStallRegistry(): AgentRegistry {
	const registry = new AgentRegistry();
	vi.spyOn(IrcBus, "global").mockReturnValue(new IrcBus(registry));
	return registry;
}

function registerWaitingChild(registry: AgentRegistry): void {
	const childSession = { runStartedAt: Date.now() } as unknown as AgentSessionHandle;
	registry.register({
		id: "Child",
		displayName: "Child",
		kind: "sub",
		parentId: "Main",
		session: childSession,
	});
	cleanups.push(registry.awaits.hold("Child", ["Main"], { interruptible: true, message: true }));
}

for (const route of ["normal", "compaction-blocked"] as const) {
	it(`a waiter arriving during the ${route} stop pass does not restart the run`, async () => {
		const registry = setupStallRegistry();
		const jobs = route === "compaction-blocked" ? ownedJobs() : undefined;
		const f = await setup([reply(TARGET), reply(FOLLOW_UP)], "observe", {
			registry,
			jobs,
			onStop() {
				registerWaitingChild(registry);
			},
		});
		const waiting = jobs ? [end(TARGET, true, true)] : [];
		const held = jobs ? holdOwnedJob(jobs, true) : undefined;
		if (held) {
			vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockResolvedValueOnce({
				continuationScheduled: false,
				automaticContinuationBlocked: true,
			});
		}
		await prompt(f);
		if (held) {
			expect(f.events).toEqual(waiting);
			held.result.resolve("Background result");
			await held.job.promise;
			await idle(f);
		}

		expect(f.session.isRunActive).toBe(false);
		expect(passCount(f)).toBe(1);
		expect(f.events).toEqual([...waiting, stop(TARGET), end(TARGET)]);
		expect(f.mock.calls).toHaveLength(1);
	});
}

for (const route of ["compaction-blocked", "maintenance-failed"] as const) {
	for (const skipStopHandler of [false, true]) {
		it(`a waiter already present at ${route} gets a notice ${skipStopHandler ? "without" : "with"} a stop handler`, async () => {
			const registry = setupStallRegistry();
			const f = await setup([reply(TARGET), reply(FOLLOW_UP)], "observe", { registry, skipStopHandler });
			registerWaitingChild(registry);
			const check = vi.spyOn(SessionMaintenance.prototype, "checkCompaction");
			if (route === "maintenance-failed") check.mockRejectedValueOnce(new Error("Maintenance failed"));
			else check.mockResolvedValueOnce({ continuationScheduled: false, automaticContinuationBlocked: true });

			await prompt(f);

			expect(f.session.isRunActive).toBe(false);
			expect(f.mock.calls).toHaveLength(2);
			expect(requestContains(f, 1, "waiting for your next message")).toBe(true);
			expect(f.events).toEqual([end(TARGET, true), ...(skipStopHandler ? [] : [stop(FOLLOW_UP)]), end(FOLLOW_UP)]);
		});
	}
}

it("a waiter arriving during a background pause started by a stop handler gets a notice", async () => {
	const registry = setupStallRegistry();
	const jobs = ownedJobs();
	let completeJob: (() => Promise<unknown>) | undefined;
	const f = await setup([reply(TARGET), reply(FOLLOW_UP)], "observe", {
		registry,
		jobs,
		onStop() {
			const { job, result } = holdOwnedJob(jobs, true);
			completeJob = () => {
				result.resolve("Background result");
				return job.promise;
			};
		},
	});
	await prompt(f);
	const waiting = end(TARGET, true, true);
	expect(f.events).toEqual([stop(TARGET), waiting]);
	expect(f.session.isRunActive).toBe(true);
	if (!completeJob) throw new Error("Expected the stop handler to register a background job");

	registerWaitingChild(registry);
	await completeJob();
	await idle(f);

	expect(f.session.isRunActive).toBe(false);
	expect(f.mock.calls).toHaveLength(2);
	expect(requestContains(f, 1, "waiting for your next message")).toBe(true);
	expect(f.events).toEqual([stop(TARGET), waiting, stop(FOLLOW_UP), end(FOLLOW_UP)]);
});

it("user interrupt during the reply runs no stop handler", async () => {
	const entered = Promise.withResolvers<void>();
	const f = await setup(
		[
			() => {
				entered.resolve();
				return { ...reply(TARGET), delayMs: 30_000 };
			},
		],
		"observe",
	);
	const turn = f.session.prompt("Interrupt the reply.");
	await reached(entered.promise, "the model request");
	await f.session.abort({ reason: USER_INTERRUPT_LABEL });
	await turn;
	await idle(f);
	expect(f.mock.calls).toHaveLength(1);
	expect(f.session.getLastAssistantMessage()).toMatchObject({ stopReason: "aborted" });
	expect(passCount(f)).toBe(0);
});

it("disposal during settle runs no stop handler", async () => {
	const f = await setup([reply(TARGET)], "observe");
	const { entered, release } = holdCompactionCheck({ continuationScheduled: false });
	const turn = f.session.prompt("Dispose during settle.");
	await reached(entered.promise, "the settle's compaction check");
	const disposed = f.session.dispose();
	release.resolve();
	await Promise.all([turn, disposed]);
	await idle(f);
	expect(f.mock.calls).toHaveLength(1);
	expect(passCount(f)).toBe(0);
});

for (const autoContinue of [false, true]) {
	it(`manual compaction during the reply runs no stop handler before ${autoContinue ? "the resume" : "going idle"}`, async () => {
		const entered = Promise.withResolvers<void>();
		const f = await setup(
			[
				reply(SEED),
				() => {
					entered.resolve();
					return { ...reply(TARGET), delayMs: 30_000 };
				},
				reply(FOLLOW_UP),
			],
			"observe",
			{
				family: "anthropic-messages",
				settings: { "compaction.methodOrder": ["soft"], "compaction.autoContinue": autoContinue },
			},
		);
		await prompt(f, "Establish earlier context.");
		f.events.length = 0;
		const held = holdSoftCompaction();
		const turn = f.session.prompt("Compact during the reply.");
		await reached(entered.promise, "the model request to interrupt");
		const compacting = f.session.compact();
		try {
			await reached(held.started.promise, "the manual summary request");
			expect(passCount(f)).toBe(0);
		} finally {
			held.finish.resolve();
			await Promise.all([compacting, turn]);
		}
		await idle(f);
		expect(f.mock.calls).toHaveLength(autoContinue ? 3 : 2);
		expect(f.events.filter(event => event.kind === "stop")).toEqual(autoContinue ? [stop(FOLLOW_UP)] : []);
	});
}

it("subagent terminal reply emits agent_end but not session_stop", async () => {
	const f = await setup([reply(TARGET)], "observe", { kind: "sub" });
	await prompt(f);
	expect(f.mock.calls).toHaveLength(1);
	expect(f.events).toEqual([end(TARGET)]);
});

it("speculative states: no speculation at stop notifies normally", async () => {
	const f = await setup([reply(TARGET)], "observe", { family: "openai-responses" });
	const held = holdHandoff();
	await prompt(f);
	expect(held.spy).not.toHaveBeenCalled();
	verifyAllowed(f, "observe", 1);
});

it("speculative states: armed handoff at stop notifies normally", async () => {
	const f = await setup([reply(SEED, BAND), reply(TARGET, BAND)], "observe", { family: "openai-responses" });
	const held = holdHandoff();
	await startSpeculation(f, held, "Stored context to summarize. ".repeat(100));
	const speculation = held.completion("handoff");
	if (!speculation) throw new Error("Expected the speculation to be running");
	held.finish.resolve(SUMMARY);
	await speculation;
	expect(held.completion("handoff")).toBeUndefined();
	expect(held.completion()).toBe(speculation);
	await prompt(f);
	expect(held.spy).toHaveBeenCalledTimes(1);
	verifyAllowed(f, "observe", 2);
});

it("speculative states: a length stop waits for the handoff and then notifies", () => withLengthStop("observe", false));

it("speculative states: retryable error retries before any stop notification", async () => {
	const f = await setup(
		[reply(SEED, BAND), { stopReason: "error", errorMessage: "503 Service Unavailable" }, reply(TARGET)],
		"observe",
		{
			family: "openai-responses",
			settings: { "retry.enabled": true, "retry.baseDelayMs": 1, "retry.maxRetries": 1 },
		},
	);
	const held = holdHandoff();
	await startSpeculation(f, held);
	await prompt(f);
	expect(held.spy).toHaveBeenCalledTimes(1);
	expect(held.completion("handoff")).toBeDefined();
	expect(passCount(f)).toBe(1);
	expect(f.mock.calls).toHaveLength(3);
	expect(f.events.map(event => event.kind)).toEqual(["end", "stop", "end"]);
	expect(f.events[0]).toMatchObject({ kind: "end", willContinue: true });
	expect(f.events.slice(1)).toEqual([stop(TARGET), end(TARGET)]);
});

it("speculative states: grace-band stop notifies without starting a threshold handoff", () =>
	runningSpeculation("openai-responses", "observe", GRACE_BAND));

// A per-turn system prompt from `before_agent_start` must reach the provider for the turn it
// prepares and not leak past it: even when a base-prompt rebuild (compaction, memory promotion,
// tool refresh, MM-TTL refresh) lands in the prompt window (#7755), and for a turn an idle
// `sendCustomMessage(..., { triggerTurn: true })` or a background delivery starts. A message
// whose preparation gets no turn of its own is kept, once.
import { afterEach, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-9";

const OVERRIDE = "OVERRIDE-SYSTEM-PROMPT-LIFEOS_ROUTE";
const REBUILT_BASE = "REBUILT-BASE-WITH-TOOL-CATALOG";
const h = useSessionHarness({ openai: "test-key" });

afterEach(() => {
	vi.restoreAllMocks();
});

const model = buildModel({
	id: "mock",
	name: "mock",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 2048,
});

/**
 * `beforeAgentStart` answers each `before_agent_start` (given its reason) unless `extensionRunner` replaces the hook;
 * `holdRequest` may hold a request, given its messages as JSON, until the promise it returns settles.
 */
function createSession(
	rebuiltBase = "base",
	beforeAgentStart: (reason: string) => Promise<{ systemPrompt: string[] }> = async () => ({
		systemPrompt: [OVERRIDE],
	}),
	holdRequest?: (messages: string) => Promise<void> | undefined,
	runner?: { extensionRunner: ExtensionRunner; sessionManager: SessionManager },
) {
	const systemPrompts: string[][] = [];
	const requestTexts: string[] = [];
	const hookReasons: string[] = [];
	const created = h.create({
		model,
		systemPrompt: ["base"],
		streamFn: async (model, context, options) => {
			const messages = JSON.stringify(context.messages);
			systemPrompts.push([...(context.systemPrompt ?? [])]);
			requestTexts.push(messages);
			await holdRequest?.(messages);
			return created.mock.stream(model, context, options);
		},
		settings: { "compaction.enabled": false, "todo.enabled": false },
		sessionManager: runner?.sessionManager,
		extensionRunner:
			runner?.extensionRunner ??
			({
				emitBeforeAgentStart: async (
					_prompt: string,
					_images: unknown,
					_systemPrompt: string[],
					reason: string,
				) => {
					hookReasons.push(reason);
					return beforeAgentStart(reason);
				},
				emit: async () => undefined,
			} as unknown as ExtensionRunner),
		rebuildSystemPrompt: async () => ({ systemPrompt: [rebuiltBase] }),
	});
	return { ...created, systemPrompts, requestTexts, hookReasons };
}

/** Registers a delivery with no receipt on `session`, as an advisor note, an MCP notification or a late diagnostic. */
function registerNote(session: AgentSession): void {
	session.yieldQueue.register<string>("note", {
		build: notes => ({
			role: "custom",
			customType: "note",
			content: notes.join("\n"),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		}),
	});
}

/** The custom messages of `customType` in `session`'s context. */
function customMessages(session: AgentSession, customType: string): CustomMessage[] {
	return session.messages.filter(
		(message): message is CustomMessage => message.role === "custom" && message.customType === customType,
	);
}

it("keeps the override when a base rebuild fires in the prompt window", async () => {
	const { session, agent, systemPrompts } = createSession(REBUILT_BASE);
	// beforeModelCall runs right before the loop re-reads `state.systemPrompt` for the request.
	let fired = false;
	agent.addBeforeModelCallHook(async () => {
		if (fired) return;
		fired = true;
		await session.refreshBaseSystemPrompt();
	});

	await session.prompt("hello");
	await session.waitForIdle();

	expect(systemPrompts).toEqual([[OVERRIDE]]);
});

it.each([
	{ label: "a prompt", start: (s: AgentSession) => s.prompt("hello") },
	{
		label: "a user-attributed triggered custom message",
		start: (s: AgentSession) =>
			s.sendCustomMessage(
				{ customType: "relayed-user", content: "hello", display: true, attribution: "user" },
				{ triggerTurn: true },
			),
	},
])("applies the override to the turn $label starts, then falls back to the rebuilt base", async ({ start }) => {
	const { session, systemPrompts } = createSession(REBUILT_BASE);
	await start(session);
	await session.waitForIdle();

	expect(systemPrompts).toEqual([[OVERRIDE]]);
	await session.refreshBaseSystemPrompt();
	expect(session.systemPrompt).toEqual([REBUILT_BASE]);
});

// This row used to pin the wake as unprepared (no hook call, the base prompt sent). That run then sent a system prompt
// no other run sent, and the provider wrote the whole prompt to its cache again on each switch between the two.
it("prepares an agent-attributed triggered wake as a wake, so its system prompt reaches the provider", async () => {
	const { session, systemPrompts, hookReasons } = createSession();
	await session.sendCustomMessage({ customType: "wake", content: "job done", display: true }, { triggerTurn: true });
	await session.waitForIdle();

	expect(hookReasons).toEqual(["wake"]);
	expect(systemPrompts).toEqual([[OVERRIDE]]);
});

it("keeps a triggered message without a turn when abort cancels its preparation", async () => {
	const hookEntered = Promise.withResolvers<void>();
	const { session, systemPrompts } = createSession("base", async () => {
		hookEntered.resolve();
		await Bun.sleep(50);
		return { systemPrompt: [OVERRIDE] };
	});

	const sent = session.sendCustomMessage(
		{ customType: "relayed-user", content: "kept", display: true, attribution: "user" },
		{ triggerTurn: true },
	);
	await hookEntered.promise;
	await session.abort();
	await sent;
	await session.waitForIdle();

	expect(systemPrompts).toEqual([]);
	expect(session.messages.filter(m => m.role === "custom" && m.customType === "relayed-user")).toEqual([
		expect.objectContaining({ content: "kept" }),
	]);
});

it("keeps an agent-attributed aside once when abort cancels its preparation", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session, systemPrompts } = createSession("base", async () => {
		entered.resolve();
		await release.promise;
		return { systemPrompt: [OVERRIDE] };
	});

	const sent = session.sendCustomMessage(
		{ customType: "card", content: "kept", display: true },
		{ deliverAs: "aside", triggerTurn: true },
	);
	// A build that prepares no turn for the aside sends it at once, before the abort.
	await Promise.race([entered.promise, sent]);
	const aborted = session.abort();
	release.resolve();
	await aborted;
	await sent;
	await session.waitForIdle();

	expect(systemPrompts).toEqual([]);
	expect(customMessages(session, "card").map(message => message.content)).toEqual(["kept"]);
	const entries = session.sessionManager
		.getEntries()
		.filter(entry => entry.type === "custom_message" && entry.customType === "card");
	expect(entries).toHaveLength(1);
});

it.each([
	["a user-attributed", "user"],
	["an agent-attributed", "agent"],
] as const)("does not read idle while %s message's turn is prepared, before it starts", async (_kind, attribution) => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { session, systemPrompts } = createSession("base", async () => {
		entered.resolve();
		await release.promise;
		return { systemPrompt: [OVERRIDE] };
	});

	// An extension's `sendMessage` does not await the send; the host then waits for the session to be idle.
	const sent = session.sendCustomMessage(
		{ customType: "card", content: "card text", display: true, attribution },
		{ triggerTurn: true },
	);
	// A build that prepares no turn for the message sends it at once.
	await Promise.race([entered.promise, sent]);
	let requestsWhenIdle: string[][] | undefined;
	const idle = session.waitForIdle().then(() => {
		requestsWhenIdle = [...systemPrompts];
	});
	// One macrotask turn runs every pending microtask, so a wait that read idle has settled by now.
	await setImmediate();
	release.resolve();
	await Promise.all([sent, idle]);

	// Idle only once the prepared turn's request went out.
	expect(requestsWhenIdle).toEqual([[OVERRIDE]]);
});

it.each([
	["an agent-attributed aside", { deliverAs: "aside" as const, attribution: "agent" as const }],
	["a user-attributed message", { deliverAs: undefined, attribution: "user" as const }],
])(
	"hands %s to a run that started during its preparation, which keeps its own system prompt",
	async (_kind, { deliverAs, attribution }) => {
		const decided = Promise.withResolvers<void>();
		let otherRun = false;
		const { session, systemPrompts, requestTexts } = createSession(
			"base",
			async () => {
				// Another run takes the agent while the message's turn is prepared, as a scheduled continue can.
				if (!otherRun) {
					otherRun = true;
					void session.agent.prompt("other work");
				}
				return { systemPrompt: [OVERRIDE] };
			},
			// That run's requests wait until the send has decided where the message goes.
			messages => (messages.includes("other work") ? decided.promise : undefined),
		);

		let started: boolean | undefined;
		try {
			started = await session.sendCustomMessage(
				{ customType: "card", content: "card text", display: true, attribution },
				{ deliverAs, triggerTurn: true },
			);
		} finally {
			decided.resolve();
		}
		await session.waitForIdle();

		expect(started).toBe(false);
		expect(systemPrompts).toEqual([["base"], ["base"]]);
		expect(requestTexts[0]).not.toContain("card text");
		expect(requestTexts[1]).toContain("card text");
	},
);

it("hands a background delivery to a run that started during its preparation", async () => {
	const flushed = Promise.withResolvers<void>();
	const { session, systemPrompts, requestTexts, hookReasons } = createSession(
		"base",
		async reason => {
			if (reason === "wake") void session.agent.prompt("other work");
			return { systemPrompt: [OVERRIDE] };
		},
		// That run's requests wait until the delivery's flush has ended.
		messages => (messages.includes("other work") ? flushed.promise : undefined),
	);
	const flush = session.yieldQueue.flush.bind(session.yieldQueue);
	vi.spyOn(session.yieldQueue, "flush").mockImplementation(async (mode, signal) => {
		try {
			await flush(mode, signal);
		} finally {
			flushed.resolve();
		}
	});
	registerNote(session);
	session.yieldQueue.enqueue("note", "late diagnostic");
	await session.waitForIdle();

	expect(hookReasons).toEqual(["wake"]);
	expect(systemPrompts).toEqual([["base"], ["base"]]);
	expect(requestTexts[0]).not.toContain("late diagnostic");
	expect(requestTexts[1]).toContain("late diagnostic");
});

it("settles an abort during a background delivery's preparation before the hook it waits on, and keeps the delivery", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const requested = Promise.withResolvers<void>();
	const sessionManager = SessionManager.inMemory(h.dir.path());
	const extensionRunner = await h.extensions(pi => {
		pi.on("before_agent_start", async event => {
			if (event.reason === "wake") {
				entered.resolve();
				await release.promise;
			}
			return { systemPrompt: [OVERRIDE] };
		});
	}, sessionManager);
	const { session, systemPrompts } = createSession(
		"base",
		undefined,
		() => {
			requested.resolve();
			return undefined;
		},
		{ extensionRunner, sessionManager },
	);
	registerNote(session);

	try {
		session.yieldQueue.enqueue("note", "late diagnostic");
		// A build that prepares no turn for the delivery sends it at once.
		const reached = await Promise.race([entered.promise.then(() => "hook"), requested.promise.then(() => "request")]);
		expect(reached).toBe("hook");
		// abort() waits for the delivery's flush, so it settles only once the preparation stops waiting on the hook,
		// which waits until the release below: a build whose preparation ignores the abort never gets past this line.
		await session.abort();
	} finally {
		release.resolve();
	}
	await session.waitForIdle();

	expect(systemPrompts).toEqual([]);
	expect(customMessages(session, "note").map(message => message.content)).toEqual(["late diagnostic"]);
});

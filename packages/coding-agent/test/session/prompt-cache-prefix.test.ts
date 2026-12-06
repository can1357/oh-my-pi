/**
 * A provider's prompt cache reads a request's prefix only while it is byte-identical to the prefix an earlier request
 * wrote: on Anthropic the tools, then the system prompt, then the messages, and a change of `tool_choice` or of the
 * thinking parameters invalidates the cached messages. Each row drives a session against a mocked Anthropic gateway
 * (a plain-HTTP base URL, so requests go through `globalThis.fetch`) and checks that a later request continues an
 * earlier one, naming the first byte where it stops on failure.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { isAnthropicMessagesModel } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { cfgCompactionThresholdTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { TaskLaunchSession } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { withOfficialAnthropicEndpoint } from "../helpers/anthropic-endpoint";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { LEAN_STARTUP } from "../helpers/sdk-lean-session";

// A base URL in the environment would replace the gateway's.
withOfficialAnthropicEndpoint();

afterEach(() => {
	vi.restoreAllMocks();
});

const GATEWAY = "http://gateway.test.local:4000";
const MESSAGES_URL = `${GATEWAY}/v1/messages`;
/** The bundled Anthropic models, served by {@link GATEWAY}. */
const MODELS_YML = `providers:\n  anthropic:\n    baseUrl: ${GATEWAY}\n`;

/** A `/v1/messages` request body, as far as the rows read it. */
interface MessagesRequest {
	model?: string;
	system?: unknown;
	tools?: unknown[];
	messages: { role: string; content: unknown }[];
	thinking?: unknown;
	output_config?: { effort?: unknown };
	tool_choice?: unknown;
}

/** A streamed reply of one content block, the endpoint's `turn`th, to a request of `inputTokens` uncached tokens. */
function streamedAnswer(
	turn: number,
	block: Record<string, unknown>,
	deltas: unknown[],
	stopReason: string,
	inputTokens = 10,
): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude",
				stop_reason: null,
				stop_sequence: null,
				usage: {
					input_tokens: inputTokens,
					output_tokens: 0,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 100,
				},
			},
		},
		{ type: "content_block_start", index: 0, content_block: block },
		...deltas.map(delta => ({ type: "content_block_delta", index: 0, delta })),
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A streamed text reply, `seen <turn>`. */
function answer(turn: number): Response {
	return streamedAnswer(turn, { type: "text", text: "" }, [{ type: "text_delta", text: `seen ${turn}` }], "end_turn");
}

/** Records each `/v1/messages` request body and answers it with `reply` of its 1-based number. */
function mockMessagesFetch(reply: (turn: number) => Response = answer): MessagesRequest[] {
	const requests: MessagesRequest[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.startsWith(MESSAGES_URL)) throw new Error(`Unexpected request to ${url}`);
			requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
			return reply(requests.length);
		}),
	);
	return requests;
}

/** Every text a wire value carries: text blocks, string contents and nested tool results. */
function textOf(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(textOf).join("\n");
	if (typeof value !== "object" || value === null) return "";
	const record = value as Record<string, unknown>;
	return [record.text, record.content].map(textOf).join("\n");
}

/** Cache breakpoints follow the end of each request, so they are left out of the comparison. */
function withoutCacheControl(value: unknown): string {
	return JSON.stringify(value, (key, inner) => (key === "cache_control" ? undefined : inner));
}

const CACHE_ORDER = ["tools", "system", "messages"] as const;
const utf8 = new TextEncoder();

/**
 * Where `later` stops sending `earlier`'s prompt in cache order (each tool, system block and message without its cache
 * breakpoints), as `byte <n> of <part> block <i>`; undefined when `later` sends all of it.
 */
function firstPromptDifference(earlier: MessagesRequest, later: MessagesRequest): string | undefined {
	const items = (request: MessagesRequest) =>
		CACHE_ORDER.flatMap(part => {
			const value: unknown = request[part] ?? [];
			return (Array.isArray(value) ? value : [value]).map((item: unknown, block) => ({
				part,
				block,
				bytes: utf8.encode(withoutCacheControl(item)),
			}));
		});
	const after = items(later);
	let offset = 0;
	for (const [index, was] of items(earlier).entries()) {
		const now = after[index] ?? { part: was.part, block: was.block, bytes: new Uint8Array() };
		let shared = 0;
		while (shared < was.bytes.length && was.bytes[shared] === now.bytes[shared]) shared++;
		if (now.part !== was.part || shared !== was.bytes.length || now.bytes.length !== was.bytes.length) {
			const named = CACHE_ORDER.indexOf(now.part) < CACHE_ORDER.indexOf(was.part) ? now : was;
			return `byte ${offset + shared} of ${named.part} block ${named.block}`;
		}
		offset += was.bytes.length;
	}
	return undefined;
}

/** `later` reads all of `earlier`'s prompt from the cache; a failure names the first byte where it stops. */
function expectContinues(earlier: MessagesRequest | undefined, later: MessagesRequest | undefined): void {
	if (!earlier || !later) throw new Error("Expected both requests");
	expect(firstPromptDifference(earlier, later)).toBeUndefined();
}

/** The request fields besides the prompt that Anthropic keys the cached messages on. */
function messagesCacheSettings(request: MessagesRequest | undefined) {
	return { tool_choice: request?.tool_choice, thinking: request?.thinking, output_config: request?.output_config };
}

/**
 * Each request after the first continues the one before it and sends its tool choice and thinking settings; a failure
 * names the request, the first byte where its prompt stops, and the settings it sent.
 */
function expectEachContinuesWithSettings(requests: MessagesRequest[]): void {
	for (const [index, earlier] of requests.slice(0, -1).entries()) {
		const later = requests[index + 1]!;
		expect({
			request: index + 2,
			difference: firstPromptDifference(earlier, later),
			settings: messagesCacheSettings(later),
		}).toEqual({ request: index + 2, difference: undefined, settings: messagesCacheSettings(earlier) });
	}
}

interface ProcessOptions extends Omit<Partial<CreateAgentSessionOptions>, "settings"> {
	/** The gateway's model the session runs on; claude-opus-5-5 unless given. */
	modelId?: string;
	/** Compat flags over the gateway model's own. */
	compat?: Partial<Model<"anthropic-messages">["compat"]>;
	settings?: Record<string, unknown>;
}

/**
 * Runs `steps` on one process of a session in `dir`, a new session or the one in `sessionFile`, on the gateway's
 * {@link ProcessOptions.modelId}; returns the session file.
 */
async function runProcess(
	dir: TempDir,
	sessionFile: string | undefined,
	steps: (session: AgentSession) => Promise<void>,
	{ modelId = "claude-opus-5-5", compat, settings, ...options }: ProcessOptions = {},
): Promise<string> {
	await Bun.write(dir.join("models.yml"), MODELS_YML);
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const model = modelRegistry.find("anthropic", modelId);
	if (!model) throw new Error(`Expected the gateway's ${modelId}`);
	if (compat) {
		if (!isAnthropicMessagesModel(model)) throw new Error(`Expected the gateway's Anthropic ${modelId}`);
		model.compat = { ...model.compat, ...compat };
	}
	const sessionManager = sessionFile
		? await SessionManager.open(sessionFile)
		: SessionManager.create(dir.path(), dir.join("sessions"));
	const { session } = await createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		...LEAN_STARTUP,
		authStorage,
		modelRegistry,
		sessionManager,
		settings: Settings.isolated(settings),
		model,
		toolNames: ["read"],
		...options,
	});
	try {
		await steps(session);
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		return file;
	} finally {
		await session.dispose();
		authStorage.close();
	}
}

// A reasoning-only reply that stops at the output limit is dropped and retried with a hidden length-stop reminder. The
// retry request carries the reminder, so a resumed process must rebuild it at the same place and continue that request.
it("a relaunch after a length-stopped reply and its retry keeps the request prefix", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-length-stop-");
	const retried = Promise.withResolvers<void>();
	const requests = mockMessagesFetch(turn => {
		if (turn === 1) {
			return streamedAnswer(
				turn,
				{ type: "thinking", thinking: "" },
				[
					{ type: "thinking_delta", thinking: "Planning the whole task." },
					{ type: "signature_delta", signature: "sig_length_stop" },
				],
				"max_tokens",
			);
		}
		retried.resolve();
		return answer(turn);
	});
	const sessionFile = await runProcess(dir, undefined, async session => {
		await session.prompt("task");
		await retried.promise;
		await session.waitForIdle();
	});
	expect(requests).toHaveLength(2);
	const retryRequest = requests[1];
	// Precondition: the retry request carries the reminder.
	expect(textOf(retryRequest?.messages)).toContain("output limit");

	await runProcess(dir, sessionFile, async session => {
		await session.prompt("next task");
	});

	expect(requests).toHaveLength(3);
	expectContinues(retryRequest, requests[2]);
}, 60_000);

// `ultrathink` raises the automatic level to the top effort for the prompt that names it, and only for that prompt. On
// claude-sonnet-4-5, which takes no per-message effort, the ordinary prompt after it must go back to the level the
// classifier gave the first prompt, even though that changes the request's thinking settings again.
it("the automatic thinking level goes back to its ordinary effort after an ultrathink prompt", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-auto-ultrathink-");
	vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Low);
	const requests = mockMessagesFetch();
	await runProcess(
		dir,
		undefined,
		async session => {
			await session.prompt("Task 1");
			await session.prompt("ultrathink Task 2");
			await session.prompt("Task 3");
		},
		{ modelId: "claude-sonnet-4-5", thinkingLevel: AUTO_THINKING },
	);

	expect(requests).toHaveLength(3);
	const [ordinary, ultrathink, next] = requests;
	// Precondition: the `ultrathink` prompt's request thinks on another budget than the first one.
	expect(ultrathink?.thinking).not.toEqual(ordinary?.thinking);
	expect(next?.thinking).toEqual(ordinary?.thinking);
}, 60_000);

// On claude-opus-5-5, which takes per-message effort, each ordinary prompt is classified again. After an `ultrathink`
// prompt the next ordinary prompt's classification fails: its run must fall back to the level the last ordinary prompt
// resolved, not to the top effort `ultrathink` asked for that prompt alone.
it("a failed classification after an ultrathink prompt falls back to the ordinary effort", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-auto-ultrathink-failed-");
	const classify = vi
		.spyOn(autoThinkingClassifier, "classifyDifficulty")
		.mockResolvedValueOnce(Effort.Low)
		.mockRejectedValueOnce(new Error("classifier unavailable"));
	mockMessagesFetch();
	const levels: (string | undefined)[] = [];
	await runProcess(
		dir,
		undefined,
		async session => {
			for (const text of ["Task 1", "ultrathink Task 2", "Task 3"]) {
				await session.prompt(text);
				levels.push(session.agent.state.thinkingLevel);
			}
		},
		{ thinkingLevel: AUTO_THINKING },
	);

	// Precondition: the classifier ran for the ordinary prompts only, and failed on the second of them.
	expect(classify).toHaveBeenCalledTimes(2);
	expect(levels).toEqual([Effort.Low, Effort.Max, Effort.Low]);
}, 60_000);

/** A session file in `dir` saved on a model no process can restore, so a switch to it falls back to the current one. */
async function sessionOnUnavailableModel(dir: TempDir): Promise<string> {
	const file = dir.join("unavailable-model.jsonl");
	const timestamp = new Date().toISOString();
	const entries = [
		{ type: "session", version: 3, id: "unavailable-model", timestamp, cwd: dir.path() },
		{
			type: "model_change",
			id: "entry-1",
			parentId: null,
			timestamp,
			model: "missing/missing-model",
			role: "default",
		},
		{
			type: "message",
			id: "entry-2",
			parentId: "entry-1",
			timestamp,
			message: { role: "user", content: "Earlier task", timestamp: Date.parse(timestamp) },
		},
	];
	await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

/** A switch to `target` whose host fails on the model fallback warning, so the switch rolls back. */
async function failedSwitch(session: AgentSession, target: string): Promise<void> {
	await expect(
		session.switchSession(target, {
			onModelFallback: () => {
				throw new Error("The host could not show the warning");
			},
		}),
	).rejects.toThrow("The host could not show the warning");
}

// On claude-opus-5-5 at thinking level `auto`, the classifier rates the first prompt `low`. A switch to another session
// then fails and rolls back, and the next prompt's classification fails: its run must fall back to `low`, the level the
// last ordinary prompt resolved, as it does without the failed switch.
it("a failed classification after a session switch that rolled back falls back to the ordinary effort", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-auto-failed-switch-");
	const classify = vi
		.spyOn(autoThinkingClassifier, "classifyDifficulty")
		.mockResolvedValueOnce(Effort.Low)
		.mockRejectedValueOnce(new Error("classifier unavailable"));
	mockMessagesFetch();
	const levels: (string | undefined)[] = [];
	await runProcess(
		dir,
		undefined,
		async session => {
			await session.prompt("Task 1");
			levels.push(session.agent.state.thinkingLevel);
			await failedSwitch(session, await sessionOnUnavailableModel(dir));
			await session.prompt("Task 2");
			levels.push(session.agent.state.thinkingLevel);
		},
		{ thinkingLevel: AUTO_THINKING, hasUI: true },
	);

	// Precondition: the classifier ran for both prompts, and failed on the second.
	expect(classify).toHaveBeenCalledTimes(2);
	expect(levels).toEqual([Effort.Low, Effort.Low]);
}, 60_000);

// At thinking level `auto` the classifier rates the first prompt `low` and the second `high`. claude-sonnet-4-5 takes no
// per-message effort: its level goes out as the request's thinking budget, ahead of every cached message, so the
// second request must keep the first's thinking settings.
it("the automatic thinking level keeps its effort on a model with no per-message effort control", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-auto-thinking-");
	vi.spyOn(autoThinkingClassifier, "classifyDifficulty")
		.mockResolvedValueOnce(Effort.Low)
		.mockResolvedValueOnce(Effort.High);
	const requests = mockMessagesFetch();
	const resolved: (string | undefined)[] = [];
	await runProcess(
		dir,
		undefined,
		async session => {
			await session.prompt("Task 1");
			resolved.push(session.autoResolvedThinkingLevel());
			await session.prompt("Task 2");
		},
		{ modelId: "claude-sonnet-4-5", thinkingLevel: AUTO_THINKING },
	);

	// Precondition: the classifier's level reached the first request.
	expect(resolved).toEqual([Effort.Low]);
	expect(requests).toHaveLength(2);
	expectEachContinuesWithSettings(requests);
}, 60_000);

// On claude-sonnet-4-5 at `auto` the first prompt is rated `low`, and the next prompt finds the session over its
// compaction threshold, so it compacts before its own request. The compaction request keeps the first run's thinking
// budget, which the cached conversation was sent with. The compaction rewrote that conversation, so the prompt that
// triggered it is classified (`high`) for its own request over the rewritten history, and the prompt after it keeps
// that level: a change there would write the just-compacted conversation to the cache again.
it("the automatic thinking level is classified for the prompt whose pre-prompt compaction released it", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-auto-pre-prompt-compaction-");
	const classify = vi
		.spyOn(autoThinkingClassifier, "classifyDifficulty")
		.mockResolvedValueOnce(Effort.Low)
		.mockResolvedValueOnce(Effort.High)
		.mockResolvedValueOnce(Effort.Medium);
	// The first run reports 24,000 prompt tokens, under the default threshold; the threshold then drops to 20,000.
	const requests = mockMessagesFetch(turn =>
		turn === 1
			? streamedAnswer(
					turn,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: "seen 1" }],
					"end_turn",
					24_000,
				)
			: turn === 2
				? streamedAnswer(turn, { type: "compaction", content: "Summary", signature: "sig" }, [], "compaction")
				: answer(turn),
	);
	await runProcess(
		dir,
		undefined,
		async session => {
			await session.prompt("Task 1");
			cfgCompactionThresholdTokens.set(session.settings, 20_000);
			await session.prompt("Task 2");
			await session.prompt("Task 3");
		},
		{
			modelId: "claude-sonnet-4-5",
			thinkingLevel: AUTO_THINKING,
			compat: { supportsServerCompaction: true, bedrockMessagesApi: true },
			settings: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
			},
		},
	);

	expect(requests).toHaveLength(4);
	const [first, compaction, compacted, next] = requests;
	// Preconditions: the second request is the pre-prompt compaction, at the first run's thinking budget.
	expect(compaction).toMatchObject({ compaction: { type: "summarize" } });
	expect(compaction?.thinking).toEqual(first?.thinking);
	expect(classify).toHaveBeenCalledTimes(2);
	expect(compacted?.thinking).not.toEqual(first?.thinking);
	expectEachContinuesWithSettings([compacted!, next!]);
}, 60_000);

// `/clear` drops the conversation, and the cached one with it: on claude-sonnet-4-5 at `auto` the first prompt after
// it must be classified for its own level, as the first prompt of a new session is.
it("the automatic thinking level is classified again after the conversation is cleared", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-auto-clear-");
	const classify = vi
		.spyOn(autoThinkingClassifier, "classifyDifficulty")
		.mockResolvedValueOnce(Effort.Low)
		.mockResolvedValueOnce(Effort.High);
	const requests = mockMessagesFetch();
	await runProcess(
		dir,
		undefined,
		async session => {
			await session.prompt("Task 1");
			await session.resetSessionContext();
			await session.prompt("Task 2");
		},
		{ modelId: "claude-sonnet-4-5", thinkingLevel: AUTO_THINKING },
	);

	expect(requests).toHaveLength(2);
	expect(classify).toHaveBeenCalledTimes(2);
	expect(requests[1]?.thinking).not.toEqual(requests[0]?.thinking);
}, 60_000);

// A `thinking_level_changed` subscriber cancels the first prompt once its level is classified, before the prompt is
// sent. The canceled prompt fixed no level: on claude-sonnet-4-5 at `auto` the next prompt must be classified for its
// own level instead of keeping the canceled prompt's.
it("a prompt canceled before it is sent leaves the automatic thinking level for the next prompt to classify", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-auto-canceled-");
	const classify = vi
		.spyOn(autoThinkingClassifier, "classifyDifficulty")
		.mockResolvedValueOnce(Effort.Low)
		.mockResolvedValueOnce(Effort.High);
	const requests = mockMessagesFetch();
	const resolved: (string | undefined)[] = [];
	await runProcess(
		dir,
		undefined,
		async session => {
			let canceled: Promise<void> | undefined;
			const unsubscribe = session.subscribe(event => {
				if (event.type === "thinking_level_changed" && !canceled) canceled = session.abort();
			});
			await session.prompt("Task 1");
			unsubscribe();
			await canceled;
			await session.prompt("Task 2");
			resolved.push(session.autoResolvedThinkingLevel());
		},
		{ modelId: "claude-sonnet-4-5", thinkingLevel: AUTO_THINKING },
	);

	// Precondition: the canceled prompt never reached the provider.
	expect(requests).toHaveLength(1);
	expect(classify).toHaveBeenCalledTimes(2);
	expect(resolved).toEqual([Effort.High]);
}, 60_000);

/**
 * A prompt run on the gateway's `modelId` with `setLevels` applied first, then the side request `side` sends over the
 * run's history: the side request continues the run's request and sends its tool choice and thinking settings.
 * Returns both requests.
 */
async function expectSideRequestReadsRun(
	modelId: string,
	setLevels: (session: AgentSession) => void,
	side: (session: AgentSession) => Promise<unknown>,
): Promise<MessagesRequest[]> {
	using dir = TempDir.createSync("@pi-prompt-cache-side-request-");
	const requests = mockMessagesFetch();
	await runProcess(
		dir,
		undefined,
		async session => {
			setLevels(session);
			await session.prompt("task");
			await side(session);
		},
		{ modelId },
	);

	expect(requests).toHaveLength(2);
	expectEachContinuesWithSettings(requests);
	return requests;
}

/** A `/btw` side turn over the session's history. */
function btw(session: AgentSession) {
	return runBtwTurn(session, {
		question: "What was the last answer?",
		conversationKey: "btw:prefix",
		onTextDelta: () => {},
		signal: new AbortController().signal,
	});
}

// A `/btw` side turn after a run on claude-sonnet-4-5, which thinks on a token budget, must send the run's
// `thinkingBudgets.low` budget, not the provider's own default for `low`.
it("a side turn on a budget-thinking model sends the main loop's thinking budget", async () => {
	const [run] = await expectSideRequestReadsRun(
		"claude-sonnet-4-5",
		session => session.setThinkingLevel(ThinkingLevel.Low),
		btw,
	);
	// Precondition: the run thinks on the `thinkingBudgets.low` budget.
	expect(run?.thinking).toMatchObject({ type: "enabled", budget_tokens: 2048 });
}, 60_000);

// The agent alone runs with thinking off while the session's level stays `low`, as a collab guest applies its host's
// level. A cap on a side turn then changes no thinking parameter, so the cap check must allow it, and the capped side
// turn must send the thinking settings the run sent.
it("the side-turn cap check reads the thinking settings the main loop sends", async () => {
	let capPreservesRequest: boolean | undefined;
	await expectSideRequestReadsRun(
		"claude-sonnet-4-5",
		session => {
			session.setThinkingLevel(ThinkingLevel.Low);
			session.agent.setDisableReasoning(true);
		},
		async session => {
			capPreservesRequest = session.ephemeralMaxTokensPreservesRequest();
			await session.runEphemeralTurn({ promptText: "Predict.", maxTokens: capPreservesRequest ? 64 : undefined });
		},
	);
	expect(capPreservesRequest).toBe(true);
}, 60_000);

/** A streamed reply calling `name` with `input`, the endpoint's `turn`th. */
function toolCallAnswer(turn: number, name: string, input: Record<string, unknown>): Response {
	return streamedAnswer(
		turn,
		{ type: "tool_use", id: `toolu_${turn}`, name, input: {} },
		[{ type: "input_json_delta", partial_json: JSON.stringify(input) }],
		"tool_use",
	);
}

/** The endpoint's replies: a call of `read` to requests 2 to `lastRead`, a text answer to every other one. */
function readsUpTo(lastRead: number): (turn: number) => Response {
	return turn => (turn >= 2 && turn <= lastRead ? toolCallAnswer(turn, "read", { path: "README.md" }) : answer(turn));
}

/** The hidden reminder's own words: the request asks for no tool call in its messages. */
const NO_TOOL_REMINDER = "Tools disabled for this reply";

/** Runs `run` on a session on the gateway's `modelId` at thinking level `high` with `toolNames`; returns its requests. */
async function forcedChoiceRequests(
	modelId: string,
	reply: (turn: number) => Response,
	run: (session: AgentSession) => Promise<void>,
	toolNames = ["read", "write"],
): Promise<MessagesRequest[]> {
	using dir = TempDir.createSync("@pi-prompt-cache-forced-choice-");
	const requests = mockMessagesFetch(reply);
	await runProcess(dir, undefined, run, { modelId, thinkingLevel: ThinkingLevel.High, toolNames });
	return requests;
}

// The user forces `read` for the next turn, as `/force:read` does, on claude-opus-5-5, which takes no forced choice and
// gets none: its forced request goes out as `auto`, and the model may or may not call the tool. That request must send
// `auto` as no `tool_choice`, as the requests before it do, not as an explicit `auto` of its own.
it("a forced tool choice on a model that does not take it sends no tool_choice rather than an explicit auto", async () => {
	const requests = await forcedChoiceRequests("claude-opus-5-5", readsUpTo(2), async session => {
		await session.prompt("task");
		session.setForcedToolChoice("read");
		await session.prompt("read the README");
	});

	const [before, forced] = requests;
	if (!before || !forced) throw new Error("Expected the forced request");
	expect(forced.tool_choice).toBeUndefined();
	expectEachContinuesWithSettings([before, forced]);
}, 60_000);

// `/force:read` forces `read` for one turn and takes no tool call in the turn after it, which went out with
// `tool_choice: none`. That turn holds the forced turn's reply: it must send no `tool_choice`, as the requests before
// it, ask for no tool call in its messages instead, and run no tool call its reply makes anyway. Its reply stops for
// that call, so the turn asks once more with `tool_choice: none`, as the wrap-up row below shows.
it("the turn after a forced turn sends no tool_choice", async () => {
	let declined: unknown;
	const requests = await forcedChoiceRequests("claude-opus-5-5", readsUpTo(3), async session => {
		await session.prompt("task");
		session.setForcedToolChoice("read");
		await session.prompt("read the README");
		declined = session.messages.at(-2);
	});

	expectEachContinuesWithSettings(requests.slice(0, 3));
	expect(textOf(requests[2]?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
	// The forced turn's `read` ran; the next turn's did not.
	expect(requests).toHaveLength(4);
	expect(declined).toMatchObject({ role: "toolResult", toolName: "read", details: { executed: false } });
}, 60_000);

// The turn after a `/force:read` turn takes no tool call, and its reply makes a complete `read` call but stops at its
// output limit. The loop pairs the call with a skipped result and asks once for the rest of the reply, with
// `tool_choice: none`: a tool call that continuation makes does not run either, and ends the turn, also when it stops
// at its output limit again, where a continuation that kept the request open to tool calls could go on without end.
it("a reply that takes no tool call and stops at its output limit after one gets one continuation with tool_choice none", async () => {
	let last: unknown;
	const requests = await forcedChoiceRequests(
		"claude-opus-5-5",
		turn =>
			turn >= 3 && turn <= 5
				? streamedAnswer(
						turn,
						{ type: "tool_use", id: `toolu_${turn}`, name: "read", input: {} },
						[{ type: "input_json_delta", partial_json: JSON.stringify({ path: "README.md" }) }],
						"max_tokens",
					)
				: readsUpTo(2)(turn),
		async session => {
			await session.prompt("task");
			session.setForcedToolChoice("read");
			await session.prompt("read the README");
			last = session.messages.at(-1);
		},
	);

	// Precondition: the turn after the forced one takes no tool call.
	expect(textOf(requests[2]?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
	// One continuation followed, with `tool_choice: none`; its `read` did not run, and no request followed it.
	expect(requests).toHaveLength(4);
	expect(requests[3]?.tool_choice).toEqual({ type: "none" });
	expect(last).toMatchObject({ role: "toolResult", toolName: "read", details: { executed: false } });
}, 60_000);

// A prompt that takes no tool call (`toolChoice: "none"`), as a subagent's wrap-up after its request budget is spent
// sends it, holds the earlier replies of the session: the same rule holds for it. Its reply here is only a `read`
// call, which does not run, and holds no answer: the turn asks once more with `tool_choice: none` and ends with that
// request's answer. That request writes the conversation to the cache again, but only after the model called a tool it
// was told it has none of; a turn that ended on the declined call would leave the wrap-up with no answer.
it("a prompt that takes no tool call sends no tool_choice, and asks once more with tool_choice none after a tool call", async () => {
	let declined: unknown;
	let last: unknown;
	const requests = await forcedChoiceRequests("claude-opus-5-5", readsUpTo(2), async session => {
		await session.prompt("task");
		await session.prompt("wrap up", { toolChoice: "none" });
		declined = session.messages.at(-2);
		last = session.messages.at(-1);
	});

	expect(requests).toHaveLength(3);
	const [before, toolFree, again] = requests;
	expectEachContinuesWithSettings([before!, toolFree!]);
	expect(textOf(toolFree?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
	expect(declined).toMatchObject({ role: "toolResult", toolName: "read", details: { executed: false } });
	expect(again?.tool_choice).toEqual({ type: "none" });
	expectContinues(toolFree, again);
	expect(last).toMatchObject({ role: "assistant", content: [{ type: "text", text: "seen 3" }] });
}, 60_000);

// The same on a session's first prompt, before any reply: with no tool attached that keeps `none` (the gateway's own
// `web_search` while its header is on, an MCP server, or any typed tool, a server tool or a typed client tool), the
// request sends no `tool_choice` and asks for no tool call in its messages.
it("a session's first prompt that takes no tool call sends no tool_choice", async () => {
	const requests = await forcedChoiceRequests("claude-opus-5-5", answer, async session => {
		await session.prompt("wrap up", { toolChoice: "none" });
	});

	expect(requests).toHaveLength(1);
	expect(requests[0]?.tool_choice).toBeUndefined();
	expect(textOf(requests[0]?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
}, 60_000);

// The user forces `read` on claude-opus-5, which takes a forced choice, while the session thinks and holds an earlier
// reply. The caller's directive comes first: the forced request must send the named `tool_choice` (writing its
// messages to the cache once), the tool must run, and the request after it must continue the forced request's prompt.
it("a forced tool choice on a thinking model that takes it goes out as given after an earlier reply, and its tool runs", async () => {
	const requests = await forcedChoiceRequests(
		"claude-opus-5",
		turn => (turn === 2 ? toolCallAnswer(turn, "read", { path: "models.yml" }) : answer(turn)),
		async session => {
			await session.prompt("task");
			session.setForcedToolChoice("read");
			await session.prompt("read the models file");
		},
	);

	expect(requests).toHaveLength(3);
	const [before, forced, after] = requests;
	// Precondition: the request before the forced one thinks and forces nothing.
	expect(before?.tool_choice).toBeUndefined();
	expect(before?.thinking).toBeDefined();
	expectContinues(before, forced);
	expect(forced?.tool_choice).toEqual({ type: "tool", name: "read" });
	expectContinues(forced, after);
	// The forced `read` ran: the request after it carries the file's text as its result.
	expect(textOf(after?.messages)).toContain("baseUrl: http://gateway.test.local:4000");
}, 60_000);

/** `reply`, its stream held after its content block until `gate` settles: the block streamed, the reply not ended. */
function heldAfterBlock(reply: Response, gate: Promise<void>): Response {
	const body = reply.text();
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const text = await body;
			const end = text.indexOf("event: message_delta");
			controller.enqueue(encoder.encode(text.slice(0, end)));
			await gate;
			controller.enqueue(encoder.encode(text.slice(end)));
			controller.close();
		},
	});
	return new Response(stream, { status: reply.status, headers: reply.headers });
}

// A prompt that takes no tool call goes out here with no `tool_choice` (its `read` and `task` are untyped client tools,
// and it declares no MCP server), so the model can still stream a tool call, which never runs. A batch `task` call it
// streams must start no speculative work while it streams: no launch session reads its items, no subagent starts, and
// in worker mode no subagent worker boots for it.
it("a prompt that takes no tool call starts no speculative tool work or subagent from a tool call it streams", async () => {
	const batch = { context: "Shared context.", tasks: [{ name: "Alpha", agent: "task", task: "Do A." }] };
	const fed = vi.spyOn(TaskLaunchSession.prototype, "update");
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [
			{
				name: "task",
				description: "General-purpose task agent",
				systemPrompt: "You are a task agent.",
				source: "bundled",
			},
		],
		projectAgentsDir: null,
	});
	const subagents = vi.spyOn(executorModule, "runSubprocess").mockRejectedValue(new Error("No subagent may start"));
	// Worker mode: a streamed spawning call boots a worker through the pool's prewarm.
	const pool = new SubagentWorkerPool({
		maxWorkers: () => 1,
		idleMs: 600_000,
		hostsOnMain: false,
		worker: { initTimeoutMs: 60_000 },
	});
	const prewarmed = vi.spyOn(pool, "prewarm").mockImplementation(() => {});
	setSubagentWorkerPoolForTests(pool);
	// The loop has handled the end of the streamed call.
	const streamed = Promise.withResolvers<void>();
	let declined: unknown;
	let requests: MessagesRequest[];
	try {
		requests = await forcedChoiceRequests(
			"claude-opus-5-5",
			turn => (turn === 2 ? heldAfterBlock(toolCallAnswer(turn, "task", batch), streamed.promise) : answer(turn)),
			async session => {
				session.subscribe(event => {
					if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_end") {
						streamed.resolve();
					}
				});
				await session.prompt("task");
				await session.prompt("wrap up", { toolChoice: "none" });
				declined = session.messages.findLast(message => message.role === "toolResult");
			},
			["read", "task"],
		);
	} finally {
		setSubagentWorkerPoolForTests(undefined);
		pool.dispose();
	}

	// Preconditions: the turn takes no tool call, and the `task` call its reply streamed did not run.
	expect(textOf(requests[1]?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
	expect(declined).toMatchObject({ role: "toolResult", toolName: "task", details: { executed: false } });
	expect({
		fed: fed.mock.calls.length,
		started: subagents.mock.calls.length,
		prewarmed: prewarmed.mock.calls.length,
	}).toEqual({ fed: 0, started: 0, prewarmed: 0 });
	// The reply ended on the declined call, so the turn made its one continuation: three requests in all.
	expect(requests).toHaveLength(3);
}, 60_000);

// The same for an `edit` call the reply streams, whose patch does not apply: its arguments must reach no preview while
// they stream, so no failed preview stops the turn and schedules a recovery run for an edit that was never to run. The
// reply stays open after the call until the call has streamed and any preview it opened has reported, as when the
// preview's report lands mid-stream.
it("a prompt that takes no tool call opens no preview of an edit call it streams", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-no-tool-edit-");
	await Bun.write(dir.join("sample.txt"), "alpha\n");
	const previews = vi.spyOn(EditTool.prototype, "openArgStream");
	const settled = Promise.withResolvers<void>();
	const call = { path: "sample.txt", edits: [{ diff: "@@\n-missing\n+replacement\n" }] };
	const requests = mockMessagesFetch(turn =>
		turn === 2 ? heldAfterBlock(toolCallAnswer(turn, "edit", call), settled.promise) : answer(turn),
	);
	let declined: unknown;
	// What the streaming edit guard reads to stop the turn and schedule its recovery run.
	let previewUpdates = 0;
	await runProcess(
		dir,
		undefined,
		async session => {
			session.subscribe(event => {
				if (event.type === "tool_stream_update") {
					previewUpdates++;
					const { update } = event;
					if (typeof update === "object" && update !== null && "streaming" in update && !update.streaming) {
						settled.resolve();
					}
				} else if (
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "toolcall_end" &&
					previews.mock.calls.length === 0
				) {
					settled.resolve();
				}
			});
			await session.prompt("task");
			await session.prompt("wrap up", { toolChoice: "none" });
			await session.waitForIdle();
			declined = session.messages.at(-2);
		},
		{ toolNames: ["read", "edit"], settings: { "edit.mode": "patch", "edit.streamingAbort": true } },
	);

	// Precondition: the turn takes no tool call.
	expect(textOf(requests[1]?.messages.at(-1)?.content)).toContain(NO_TOOL_REMINDER);
	// No preview opened or reported, and no recovery request followed the declined call: only the turn's one
	// continuation, with `tool_choice: none`.
	expect({ previews: previews.mock.calls.length, previewUpdates, requests: requests.length }).toEqual({
		previews: 0,
		previewUpdates: 0,
		requests: 3,
	});
	expect(requests[2]?.tool_choice).toEqual({ type: "none" });
	expect(declined).toMatchObject({ role: "toolResult", toolName: "edit", details: { executed: false } });
}, 60_000);

/** The guidelines block the extension below appends to the system prompt of each run it prepares. */
const GUIDE = "Look a symbol up in the code graph before you read the files that may define it.";

// A run whose extension appends a block to the system prompt, then a handoff (`/handoff`, or a handoff-method
// compaction) right after it: the handoff request must send the run's system prompt (the block included), no
// `tool_choice` and the run's thinking settings, so it reads the run's cached prompt.
it("a handoff right after a run reads the run's cached prompt", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-handoff-");
	const requests = mockMessagesFetch(turn =>
		turn === 2
			? streamedAnswer(
					turn,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: "## Goal\nGo on." }],
					"end_turn",
				)
			: answer(turn),
	);
	await runProcess(
		dir,
		undefined,
		async session => {
			await session.prompt("task");
			await session.compact(undefined, { mode: "handoff" });
		},
		{
			settings: { "compaction.autoContinue": false, "compaction.keepRecentTokens": 1 },
			extensions: [
				pi => {
					pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
				},
			],
		},
	);

	expect(requests).toHaveLength(2);
	// Precondition: the run sent the extension's block.
	expect(withoutCacheControl(requests[0]?.system)).toContain(GUIDE);
	expectEachContinuesWithSettings(requests);
}, 60_000);

/** `reply`, whose stream sends nothing until `released` settles: the request stays in flight until then. */
function heldOpen(reply: Response, released: Promise<void>): Response {
	const body = reply.arrayBuffer();
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			await released;
			controller.enqueue(new Uint8Array(await body));
			controller.close();
		},
	});
	return new Response(stream, { status: reply.status, headers: reply.headers });
}

/** A 429 the endpoint answers before any output, which the provider does not retry. */
function emptyRateLimit(): Response {
	return Response.json(
		{ type: "error", error: { type: "rate_limit_error", message: "Rate limited before sending output" } },
		{ status: 429, headers: { "x-should-retry": "false" } },
	);
}

/** A hidden notice an extension adds to a prompt's run as the agent's own words, as a workspace notice does. */
const HIDDEN_NOTICE = "The workspace was recreated: files outside the repository are gone.";

/**
 * Runs a session whose extension adds {@link HIDDEN_NOTICE} to the first prompt's run and to no later one. `failFirst`
 * makes the first prompt, whose reply stops or fails; `next` (the next prompt unless given) starts another run, and a
 * process that reopens the session file prompts once more. The endpoint answers with `reply` of each request's number;
 * `settings` add to the processes' settings.
 */
async function promptsAfterStoppedReply(
	reply: (turn: number) => Response,
	failFirst: (session: AgentSession) => Promise<void>,
	next: (session: AgentSession) => Promise<unknown> = session => session.prompt("next task"),
	settings: Record<string, unknown> = {},
): Promise<MessagesRequest[]> {
	using dir = TempDir.createSync("@pi-prompt-cache-hidden-role-");
	const requests = mockMessagesFetch(reply);
	let noticed = false;
	const options: ProcessOptions = {
		settings: { "retry.enabled": false, ...settings },
		extensions: [
			pi => {
				pi.on("before_agent_start", () => {
					if (noticed) return undefined;
					noticed = true;
					return {
						message: {
							customType: "workspace-notice",
							content: HIDDEN_NOTICE,
							display: false,
							attribution: "agent",
						},
					};
				});
			},
		],
	};
	const sessionFile = await runProcess(
		dir,
		undefined,
		async session => {
			await failFirst(session);
			await next(session);
		},
		options,
	);
	await runProcess(dir, sessionFile, session => session.prompt("task after the restart").then(() => {}), options);
	return requests;
}

/**
 * The first of `requests` sent {@link HIDDEN_NOTICE} last, as a mid-conversation `system` message, and each later one
 * continues the one before it; a failure names the first byte where it stops.
 */
function expectNoticeKeepsRole(requests: MessagesRequest[]): void {
	expect(requests).toHaveLength(3);
	const [failed, next, resumed] = requests;
	expect(failed?.messages.at(-1)).toMatchObject({ role: "system" });
	expect(textOf(failed?.messages.at(-1)?.content)).toContain(HIDDEN_NOTICE);
	expectContinues(failed, next);
	expectContinues(next, resumed);
}

// The first request ends with the hidden notice, so it goes as a mid-conversation `system` message. The user stops the
// turn before the reply sends anything, and the next prompt follows the notice: its request, and the first request of a
// process that resumes the session, must still send the notice as `system`, as the request that cached it did.
it("a hidden message keeps its role after an empty aborted turn", async () => {
	const sent = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const requests = await promptsAfterStoppedReply(
		turn => {
			if (turn !== 1) return answer(turn);
			sent.resolve();
			return heldOpen(answer(turn), released.promise);
		},
		async session => {
			const run = session.prompt("task");
			await sent.promise;
			await session.abort();
			released.resolve();
			await run;
			expect(session.agent.state.messages.at(-1)).toMatchObject({ stopReason: "aborted", content: [] });
		},
	);
	expectNoticeKeepsRole(requests);
}, 60_000);

/** The first prompt's reply: a 429 before any output, an empty error turn that the live context keeps. */
async function failsEmpty(session: AgentSession): Promise<void> {
	await session.prompt("task");
	expect(session.agent.state.messages.at(-1)).toMatchObject({ stopReason: "error", content: [] });
}

// After that empty error turn an extension starts the next run with a hidden message of its own and no user prompt.
// The adapter must put the left-out reply's stand-in after the first notice before it places the second one: the
// request must still send the first notice as `system`, as the request that cached it did.
it("a hidden message keeps its role when another hidden message starts the next run", async () => {
	const requests = await promptsAfterStoppedReply(
		turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
		failsEmpty,
		session =>
			session.sendCustomMessage(
				{
					customType: "index-notice",
					content: "The code index was rebuilt.",
					display: false,
					attribution: "agent",
				},
				{ triggerTurn: true },
			),
	);
	expectNoticeKeepsRole(requests);
}, 60_000);

// The user stops the first turn after its reply wrote text. A resumed process's rebuild leaves that reply out of the
// conversation, but the reply was not empty: the resumed request must not stand a turn in its place that says the turn
// wrote nothing.
it("a reply that wrote text before the user stopped it is not described as empty after a resume", async () => {
	const streamed = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const requests = await promptsAfterStoppedReply(
		turn => (turn === 1 ? heldAfterBlock(answer(turn), released.promise) : answer(turn)),
		async session => {
			session.subscribe(event => {
				if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
					streamed.resolve();
				}
			});
			const run = session.prompt("task");
			await streamed.promise;
			await session.abort();
			released.resolve();
			await run;
			expect(session.agent.state.messages.at(-1)).toMatchObject({
				stopReason: "aborted",
				content: [{ type: "text", text: "seen 1" }],
			});
		},
	);

	expect(requests).toHaveLength(3);
	expect(textOf(requests[2]?.messages)).not.toContain("No reply recorded");
}, 60_000);

// The same when the endpoint refuses the first request with a 429 before any output: the live context keeps the empty
// error turn after the notice, and the resumed process's rebuild leaves it out.
it("a hidden message keeps its role after an empty error turn", async () => {
	const requests = await promptsAfterStoppedReply(turn => (turn === 1 ? emptyRateLimit() : answer(turn)), failsEmpty);
	expectNoticeKeepsRole(requests);
}, 60_000);

// With context promotion and compaction off, a reply that only thought and stopped at its output limit has no recovery:
// the live context drops it, while the session file keeps it, and a resumed process's request leaves it out with a
// stand-in turn after the notice. The next live request must send the notice and that stand-in as the resumed one
// does, as the request that cached the notice sent it.
it("a hidden message keeps its role after a reply that only thought and stopped at its output limit", async () => {
	const requests = await promptsAfterStoppedReply(
		turn =>
			turn === 1
				? streamedAnswer(
						turn,
						{ type: "thinking", thinking: "" },
						[
							{ type: "thinking_delta", thinking: "Planning the whole task." },
							{ type: "signature_delta", signature: "sig_length_stop" },
						],
						"max_tokens",
					)
				: answer(turn),
		async session => {
			await session.prompt("task");
			// Precondition: the live context dropped the cut-off reply.
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "custom", customType: "workspace-notice" });
		},
		undefined,
		{ "compaction.enabled": false, "contextPromotion.enabled": false },
	);
	expectNoticeKeepsRole(requests);
}, 60_000);

/**
 * Process options under which a run whose reply goes over 20,000 tokens makes the session compact on its own after the
 * run, through the provider-native lane on Anthropic's Messages route (as on Bedrock) rather than `session.compact()`.
 */
const AUTOMATIC_NATIVE_COMPACTION: ProcessOptions = {
	compat: { supportsServerCompaction: true, bedrockMessagesApi: true },
	settings: {
		"compaction.enabled": true,
		"compaction.asyncEnabled": false,
		"compaction.autoContinue": false,
		"compaction.methodOrder": ["remote"],
		"compaction.keepRecentTokens": 1,
		"compaction.thresholdTokens": 20_000,
		"contextPromotion.enabled": false,
	},
};

// A run on claude-haiku-5-5, which takes per-message effort, thinks at `high`, and the next run thinks with thinking off.
// Its reply makes the session compact on its own over a prefix whose effort control still holds `high`: the
// compaction request must send thinking off, as the request before it did, not the effort that control left in force.
it("an automatic native compaction after a run with thinking off sends thinking off", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-auto-compaction-off-");
	const requests = mockMessagesFetch(turn =>
		turn === 3
			? streamedAnswer(turn, { type: "compaction", content: "Summary", signature: "sig" }, [], "compaction")
			: streamedAnswer(
					turn,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: `seen ${turn}` }],
					"end_turn",
					turn === 2 ? 24_000 : 10,
				),
	);
	await runProcess(
		dir,
		undefined,
		async session => {
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("task");
			session.setThinkingLevel(ThinkingLevel.Off);
			await session.prompt("next task");
			await session.waitForIdle();
		},
		{ modelId: "claude-haiku-5-5", ...AUTOMATIC_NATIVE_COMPACTION },
	);

	expect(requests).toHaveLength(3);
	const [, prompted, compaction] = requests;
	// Preconditions: the second run sends thinking off, and the third request is the compaction the session started on
	// its own.
	expect(prompted?.thinking).toEqual({ type: "disabled" });
	expect(compaction).toMatchObject({ compaction: { type: "summarize" } });
	expect(compaction?.thinking).toEqual(prompted?.thinking);
}, 60_000);

// A run whose reply puts the session over its compaction threshold compacts on its own after the run, through the
// automatic path rather than `session.compact()`. On claude-sonnet-4-5, standing in for a budget-thinking model that
// compacts on Anthropic's Messages route (as Bedrock's Sonnet does), the compaction request sends the summarized prefix
// as the run sent it, so it reads the run's cached prompt only with the run's `thinkingBudgets.low` budget.
it("an automatic compaction on a budget-thinking model sends the main loop's thinking budget", async () => {
	using dir = TempDir.createSync("@pi-prompt-cache-auto-compaction-budget-");
	const requests = mockMessagesFetch(turn =>
		turn === 1
			? streamedAnswer(
					turn,
					{ type: "text", text: "" },
					[{ type: "text_delta", text: "seen 1" }],
					"end_turn",
					24_000,
				)
			: streamedAnswer(turn, { type: "compaction", content: "Summary", signature: "sig" }, [], "compaction"),
	);
	await runProcess(
		dir,
		undefined,
		async session => {
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("task");
			await session.waitForIdle();
		},
		{ modelId: "claude-sonnet-4-5", ...AUTOMATIC_NATIVE_COMPACTION },
	);

	expect(requests).toHaveLength(2);
	const [prompted, compaction] = requests;
	// Preconditions: the run thinks on the `thinkingBudgets.low` budget, and the second request is the compaction the
	// session started on its own.
	expect(prompted?.thinking).toMatchObject({ budget_tokens: 2048 });
	expect(compaction).toMatchObject({ compaction: { type: "summarize" } });
	expectContinues(prompted, compaction);
	expect(compaction?.thinking).toEqual(prompted?.thinking);
}, 60_000);

/**
 * Every run applies the extensions' `before_agent_start` system prompt from its first request, whatever starts it: a
 * prompt, an agent-attributed custom message that triggers a turn, an IRC wake, a background job's result, a batch
 * of agent messages, a manual retry, a direct stream-guard recovery or a continuation whose pending steer was taken
 * back before delivery, in a restarted process too. A run that sent the base prompt without an extension's block
 * would make the provider write the whole prompt to its cache again, and so would the next run that sends the block.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type AgentMessage, TERMINAL_TOOL_RESULT_ABORT_REASON, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ModelUsageHealth, ToolCall } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	continuesCachedPrompt,
	copiesIn,
	firstPromptDifference,
	GATEWAY,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
} from "../helpers/anthropic-gateway";

/** The guidelines block the extension below appends. */
const GUIDE = "Look a symbol up in the code graph before you read the files that may define it.";

/** Appends {@link GUIDE} to the system prompt it is given, as a code-graph extension adds its guidelines. */
const appendsGuide: ExtensionFactory = pi => {
	pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
};

/** `later` reads all of `earlier`'s prompt from the cache; a failure names the first byte at which it stops. */
function expectContinues(earlier: MessagesRequest | undefined, later: MessagesRequest | undefined): void {
	if (!earlier || !later) throw new Error("Expected both requests");
	expect({
		continues: continuesCachedPrompt(earlier, later),
		difference: firstPromptDifference(earlier, later),
	}).toEqual({ continues: true, difference: undefined });
}

/** Sends a peer's card as an aside that asks for a turn, and waits for that turn. */
async function sendCard(session: AgentSession, text: string): Promise<void> {
	await session.sendCustomMessage(
		{ customType: "peer-card", content: text, display: true },
		{ deliverAs: "aside", triggerTurn: true },
	);
	await session.waitForIdle();
}

/** An HTTP 429 that refuses the request before any output, which no automatic retry repeats. */
function emptyRateLimit(): Response {
	return Response.json(
		{ type: "error", error: { type: "rate_limit_error", message: "Rate limited before sending output" } },
		{ status: 429, headers: { "x-should-retry": "false", "retry-after-ms": "1" } },
	);
}
/** A streamed assistant turn with no text or tool blocks, which triggers an `empty-stop-retry` continuation. */
function emptyAssistantStop(turn: number): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 },
			},
		},
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** The gateway's `models.yml` with two Claude models that take their effort per message. */
function twoClaudeModelsYml(): string {
	return `providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-5-5, name: Claude Sonnet 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`;
}

/** {@link twoClaudeModelsYml} with a third Claude model that thinks only at `low` and `medium`. */
function threeClaudeModelsYml(): string {
	return `${twoClaudeModelsYml()}      - {id: claude-haiku-5-5, name: Claude Haiku 5.5, reasoning: true, thinking: {mode: anthropic-adaptive, efforts: [low, medium]}, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25}}
`;
}

/**
 * Reports every model healthy until it is asked while a steer is queued: that call clears the steer, as a withdrawal
 * while the dequeue hook awaits does, and reports healthy. Every later call reports the model in reserve.
 */
function healthClearsSteerThenReserve(authStorage: AuthStorage, session: () => AgentSession | undefined): void {
	let cleared = false;
	vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
		const current = session();
		let inReserve = cleared;
		if (!cleared && current && current.agent.peekSteeringQueue().length > 0) {
			current.agent.clearSteeringQueue();
			cleared = true;
			inReserve = false;
		}
		const report: ModelUsageHealth = {
			state: inReserve ? "reserve" : "healthy",
			accounts: [
				{
					credentialId: 1,
					credentialType: "api_key",
					selected: true,
					state: inReserve ? "reserve" : "healthy",
					remainingFraction: inReserve ? 0.05 : 0.8,
				},
			],
		};
		return report;
	});
}

/**
 * A streamed `edit` tool call whose patch preview fails against `sample.txt`, kept open after `content_block_stop`
 * until the guard's abort closes the stream, as a failing preview arrives mid-stream.
 */
function openFailingEditResponse(turn: number): Response {
	const args = JSON.stringify({ path: "sample.txt", edits: [{ diff: "@@\n-missing\n+replacement\n" }] });
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 },
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: `edit_call_${turn}`, name: "edit", input: {} },
		},
		{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } },
		{ type: "content_block_stop", index: 0 },
	];
	const encoder = new TextEncoder();
	const chunk = encoder.encode(
		events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
	);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(chunk);
		},
	});
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Runs a background job of the session's to its end, and the run its result starts. */
async function runJob(session: AgentSession, result: string): Promise<void> {
	const manager = session.asyncJobManager;
	const ownerId = session.getAgentId() ?? MAIN_AGENT_ID;
	if (!manager) throw new Error("Expected the session's job manager");
	manager.register("bash", "build", async () => result, { id: "job-1", ownerId });
	await manager.waitForOwnerJobs(ownerId);
	await manager.drainDeliveries({ filter: { ownerId } });
	await session.waitForRunEnd();
}

describe("an extension's before_agent_start system prompt at every kind of run start", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	/**
	 * One process on the session file (a new session without one), with {@link appendsGuide} loaded. `nextRequest`
	 * resolves once the gateway answered one more request than it had when it was called. The gateway answers with
	 * `reply` (a text reply by default), and `settings` override the session's settings.
	 */
	async function runProcess(
		dir: TempDir,
		sessionFile: string | undefined,
		steps: (session: AgentSession, nextRequest: () => Promise<void>, requests: MessagesRequest[]) => Promise<void>,
		options: {
			reply?: (turn: number) => Response;
			settings?: Record<string, unknown>;
			toolNames?: string[];
			extensions?: ExtensionFactory[];
			model?: [provider: string, id: string];
			setupAuth?: (authStorage: AuthStorage) => void;
			bindExtensions?: boolean;
		} = {},
	): Promise<{ requests: MessagesRequest[]; sessionFile: string }> {
		const waiting: (() => void)[] = [];
		const { requests, restore } = mockGatewayFetch(turn => {
			for (const resolve of waiting.splice(0)) resolve();
			return options.reply?.(turn) ?? answer(turn);
		});
		cleanups.push(restore);
		const nextRequest = () => {
			const arrived = Promise.withResolvers<void>();
			waiting.push(arrived.resolve);
			return arrived.promise;
		};
		const authStorage = createInMemoryAuthStorage();
		options.setupAuth?.(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const [provider, modelId] = options.model ?? ["anthropic", "claude-opus-5-5"];
		const model = modelRegistry.find(provider, modelId);
		if (!model) throw new Error(`Expected the gateway's ${provider}/${modelId}`);
		const sessionManager = sessionFile
			? await SessionManager.open(sessionFile)
			: SessionManager.create(dir.path(), dir.join("sessions"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager,
			authStorage,
			modelRegistry,
			settings: Settings.isolated(options.settings),
			model,
			toolNames: options.toolNames ?? ["read", "bash"],
			contextFiles: [{ path: dir.join("AGENTS.md"), content: "Build with make." }],
			skills: [],
			extensions: options.extensions ?? [appendsGuide],
		});
		try {
			if (options.bindExtensions) {
				await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
			}
			await steps(session, nextRequest, requests);
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			return { requests, sessionFile: file };
		} finally {
			await session.dispose();
			authStorage.close();
		}
	}

	it("a run an agent-attributed aside starts and the prompt-started run after it keep the request prefix", async () => {
		using dir = TempDir.createSync("@pi-run-start-card-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async session => {
			await sendCard(session, "A card from a peer.");
			await session.prompt("task");
		});

		const [card, prompted] = requests;
		expectContinues(card, prompted);
		expect(copiesIn(card?.system, GUIDE)).toBe(1);
	}, 60_000);

	it("a base rebuild after a prompt-started run does not drop the hook's block from the next aside-started run", async () => {
		using dir = TempDir.createSync("@pi-run-start-rebuild-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async session => {
			await session.prompt("task");
			await session.refreshBaseSystemPrompt();
			await sendCard(session, "A card from a peer.");
		});

		const [prompted, card] = requests;
		expectContinues(prompted, card);
	}, 60_000);

	it("a batch of agent messages that starts a run after a base rebuild carries the hook's block", async () => {
		using dir = TempDir.createSync("@pi-run-start-batch-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async (session, nextRequest) => {
			await session.prompt("task");
			await session.refreshBaseSystemPrompt();
			const continued = nextRequest();
			await session.followUp("Carry on with the task.", undefined, { synthetic: true });
			await continued;
			await session.waitForIdle();
		});

		const [prompted, continuation] = requests;
		expectContinues(prompted, continuation);
	}, 60_000);

	it("a job result's run, the first of its process, and an IRC wake after a base rebuild carry the hook's block", async () => {
		using dir = TempDir.createSync("@pi-run-start-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(dir, undefined, async (session, nextRequest) => {
			await runJob(session, "build passed");
			// The rebuilt base leaves the job run's override behind, so only the wake's own preparation adds the block.
			await session.refreshBaseSystemPrompt();
			const woken = nextRequest();
			await session.deliverIrcMessage({
				id: "irc-1",
				from: "Peer",
				to: session.getAgentId() ?? MAIN_AGENT_ID,
				body: "ping",
				ts: Date.now(),
			});
			await woken;
			await session.waitForIdle();
			await session.prompt("task");
		});

		const [jobResult, wake, prompted] = requests;
		expectContinues(jobResult, wake);
		expectContinues(wake, prompted);
		expect(copiesIn(jobResult?.system, GUIDE)).toBe(1);
	}, 60_000);

	it("a restarted process's first aside-started request continues the last request before the restart", async () => {
		using dir = TempDir.createSync("@pi-run-start-restart-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const live = await runProcess(dir, undefined, async session => {
			await session.prompt("task");
		});
		// Nothing the prompt is built from changed while no process ran, so the restarted process restores it.
		const resumed = await runProcess(dir, live.sessionFile, async session => {
			await sendCard(session, "A card from a peer.");
		});

		expectContinues(live.requests.at(-1), resumed.requests[0]);
	}, 60_000);

	it("a run that a manual retry starts after an idle base rebuild keeps the extension's system prompt", async () => {
		using dir = TempDir.createSync("@pi-run-start-retry-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				// The failed prompt's run has ended, so the rebuilt base leaves its override behind.
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(requests).toHaveLength(2);
		const [failed, retried] = requests;
		expectContinues(failed, retried);
	}, 60_000);

	it("a stream guard's direct recovery with no queued input keeps the extension's system prompt after a base rebuild", async () => {
		using dir = TempDir.createSync("@pi-run-start-stream-guard-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		await Bun.write(dir.join("sample.txt"), "alpha\n");
		let rebuildOnSecondRequest: Promise<void> | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				let call = 0;
				// Idle delivery starts a run whose edit preview fails; its finalizer clears the turn override before
				// the recovery run calls continueAgent() directly. Rebuilding the base during the first recovery
				// exposes an unprepared direct recovery on the second recovery request.
				session.agent.addBeforeModelCallHook(async () => {
					if (++call === 2) {
						rebuildOnSecondRequest = session.refreshBaseSystemPrompt();
						await rebuildOnSecondRequest;
					}
				});
				session.yieldQueue.register<string>("delivery", {
					build: ([text]) => ({
						role: "custom",
						customType: "delivery",
						content: text ?? "",
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					}),
				});
				session.yieldQueue.enqueue("delivery", "Fix sample.txt");
				await session.waitForIdle();
			},
			{
				reply: turn => (turn <= 2 ? openFailingEditResponse(turn) : answer(turn)),
				toolNames: ["read", "edit"],
				settings: {
					"edit.mode": "patch",
					"edit.streamingAbort": true,
					"todo.enabled": false,
					"advisor.enabled": false,
					"retry.enabled": false,
					"retry.usageAwareFallback": false,
				},
			},
		);

		expect(rebuildOnSecondRequest).toBeDefined();
		expect(requests).toHaveLength(3);
		expectContinues(requests[0], requests[1]);
		expectContinues(requests[1], requests[2]);
		expect(copiesIn(requests[2]?.system, GUIDE)).toBe(1);
	}, 60_000);

	/**
	 * Runs a stream guard's direct recovery against a fail-closed reserve account with a user steer queued right as the
	 * recovery note appends, in a session `createAgentSession` builds with its built-in handlers left intact.
	 */
	async function runRefusedStreamGuardRecovery(dir: TempDir, extensions: ExtensionFactory[]) {
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		await Bun.write(dir.join("sample.txt"), "alpha\n");
		type Summary = [role: string, stopReason: string | null, errorMessage: string | null];
		const summary = (message: AgentMessage): Summary => [
			message.role,
			"stopReason" in message ? (message.stopReason ?? null) : null,
			"errorMessage" in message ? (message.errorMessage ?? null) : null,
		];
		let reserve = false;
		const trace: string[] = [];
		let state: Summary[] = [];
		let entries: Summary[] = [];
		let steering: AgentMessage[] = [];
		let stateError: string | undefined;
		let hadBeforeAgentStartHandler = false;
		const warnings: string[] = [];
		const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
			warnings.push(message);
		});
		cleanups.push(() => warn.mockRestore());
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				hadBeforeAgentStartHandler = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
				session.subscribe(event => {
					if (event.type === "agent_start" || event.type === "agent_end") trace.push(event.type);
				});
				// The user steers as the guard appends its recovery note, so the recovery run's first steering poll finds
				// the steer.
				const append = session.agent.appendMessage.bind(session.agent);
				session.agent.appendMessage = message => {
					append(message);
					if (message.role === "custom" && message.customType === "streaming-edit-recovery") {
						session.agent.steer({
							role: "user",
							content: [{ type: "text", text: "a steer queued for the recovery" }],
							timestamp: Date.now(),
						});
					}
				};
				session.yieldQueue.register<string>("delivery", {
					build: ([text]) => ({
						role: "custom",
						customType: "delivery",
						content: text ?? "",
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					}),
				});
				session.yieldQueue.enqueue("delivery", "Fix sample.txt");
				await session.waitForIdle();
				state = session.messages.map(summary);
				entries = session.sessionManager
					.getEntries()
					.flatMap(entry => (entry.type === "message" ? [summary(entry.message)] : []));
				steering = [...session.agent.peekSteeringQueue()];
				stateError = session.agent.state.error;
			},
			{
				reply: turn => {
					reserve = true;
					return turn === 1 ? openFailingEditResponse(turn) : answer(turn);
				},
				toolNames: ["read", "edit"],
				extensions,
				settings: {
					"edit.mode": "patch",
					"edit.streamingAbort": true,
					"todo.enabled": false,
					"advisor.enabled": false,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						const report: ModelUsageHealth = {
							state: reserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: reserve ? "reserve" : "healthy",
									remainingFraction: reserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);
		return { requests, trace, state, entries, steering, stateError, warnings, hadBeforeAgentStartHandler };
	}

	it("a stream guard's direct recovery that the fail-closed check refuses leaves a queued user steer queued, as main does, with only built-in handlers", async () => {
		using dir = TempDir.createSync("@pi-run-start-stream-guard-refused-steer-");
		const result = await runRefusedStreamGuardRecovery(dir, []);

		// Built-in autoresearch is still registered in the session, and its keeps-model mark leaves the run in main's
		// no-switch path: the check refuses before the dequeue, so the recovery run's one error turn has no input, the
		// steer stays queued, and the guard's own call ends without an error of its own.
		const refused = expect.stringContaining("Usage preflight blocked: ");
		expect(result.hadBeforeAgentStartHandler).toBe(true);
		expect(result.requests).toHaveLength(1);
		expect(result.trace).toEqual(["agent_start", "agent_start", "agent_end"]);
		expect(result.state).toEqual([
			["custom", null, null],
			["assistant", "aborted", "Streaming edit preview failed"],
			["toolResult", null, null],
			["custom", null, null],
			["assistant", "error", refused],
		]);
		expect(result.entries).toEqual([
			["assistant", "aborted", "Streaming edit preview failed"],
			["toolResult", null, null],
			["assistant", "error", refused],
		]);
		expect(result.steering.map(message => (message.role === "user" ? message.content : undefined))).toEqual([
			[{ type: "text", text: "a steer queued for the recovery" }],
		]);
		expect(result.stateError).toContain("Usage preflight blocked: ");
		expect(result.warnings).not.toContain("streaming edit recovery continue failed");
	}, 60_000);

	it("a stream guard's direct recovery with a user before_agent_start handler is refused at step 4 with the steer delivered", async () => {
		using dir = TempDir.createSync("@pi-run-start-stream-guard-refused-steer-user-handler-");
		const result = await runRefusedStreamGuardRecovery(dir, [appendsGuide]);

		// A user extension's before_agent_start handler puts the run in the can-switch column: the dequeue hook skips
		// its check, so the steer is prepared and delivered with the error turn, leaving the steering queue empty.
		const refused = expect.stringContaining("Usage preflight blocked: ");
		expect(result.requests).toHaveLength(1);
		expect(result.trace).toEqual(["agent_start", "agent_start", "agent_end"]);
		expect(result.state).toEqual([
			["custom", null, null],
			["assistant", "aborted", "Streaming edit preview failed"],
			["toolResult", null, null],
			["custom", null, null],
			["user", null, null],
			["assistant", "error", refused],
		]);
		expect(result.entries).toEqual([
			["assistant", "aborted", "Streaming edit preview failed"],
			["toolResult", null, null],
			["user", null, null],
			["assistant", "error", refused],
		]);
		expect(result.steering).toEqual([]);
		expect(result.stateError).toContain("Usage preflight blocked: ");
		expect(result.warnings).not.toContain("streaming edit recovery continue failed");
	}, 60_000);

	it("the marked built-in autoresearch handler still runs and adds its system prompt on a continuation after a base rebuild", async () => {
		using dir = TempDir.createSync("@pi-run-start-autoresearch-still-runs-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let hasAny = false;
		let maySwitch = true;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				hasAny = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
				maySwitch = session.extensionRunner?.hasHandlersThatMaySwitchModel("before_agent_start") ?? true;
				session.sessionManager.appendCustomEntry("autoresearch-control", {
					mode: "on",
					goal: "cut tail latency",
				});
				await session.extensionRunner?.emit({ type: "session_start" });
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				extensions: [],
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(hasAny).toBe(true);
		expect(maySwitch).toBe(false);
		expect(requests).toHaveLength(2);
		expect(copiesIn(requests[0]?.system, "Autoresearch Mode")).toBeGreaterThanOrEqual(1);
		expect(copiesIn(requests[1]?.system, "Autoresearch Mode")).toBeGreaterThanOrEqual(1);
	}, 60_000);

	it("a run whose pending steer is taken back before delivery still keeps the extension's system prompt", async () => {
		using dir = TempDir.createSync("@pi-run-start-withdrawn-steer-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				// The failed prompt's run ended; the base rebuild leaves its override behind.
				await session.refreshBaseSystemPrompt();
				// A steer is pending when the retry schedules, then the UI reclaims it at dequeue.
				const pendingSteer = {
					role: "user" as const,
					content: [{ type: "text" as const, text: "withdrawn steer" }],
					timestamp: Date.now(),
				};
				session.agent.steer(pendingSteer);
				session.agent.queuedMessageGate = {
					claim: (_queue, candidates) => candidates.filter(candidate => candidate === pendingSteer),
					release: () => {},
				};
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(requests).toHaveLength(2);
		const [failed, retried] = requests;
		expectContinues(failed, retried);
		expect(copiesIn(retried?.system, GUIDE)).toBe(1);
	}, 60_000);

	it("a queued-only attempt whose follow-up is cleared during its hook does not leave a stale preparation for an agent-only batch", async () => {
		using dir = TempDir.createSync("@pi-run-start-stale-prep-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let wakeCalls = 0;
		let clearedDuringHook = false;
		const freshOnEachWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "wake") {
					wakeCalls++;
					// Simulate the user clearing the queued follow-up while a queued-only attempt is preparing.
					if (!clearedDuringHook && sessionRef && sessionRef.agent.peekFollowUpQueue().length > 0) {
						clearedDuringHook = true;
						sessionRef.agent.clearFollowUpQueue();
					}
				}
				return { systemPrompt: [...event.systemPrompt, `${GUIDE} #${wakeCalls}`] };
			});
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, nextRequest) => {
				sessionRef = session;
				await session.prompt("task");
				// Leave an unpaired assistant tool-call tail, then enqueue a follow-up so queued-message-drain schedules
				// a queuedOnly continuation. If the drain prepares before continue() and the follow-up is cleared during
				// that hook, core returns without starting a run and would leave #preparedRun behind.
				const unpairedToolCall: ToolCall = {
					type: "toolCall",
					id: "unpaired_read_1",
					name: "read",
					arguments: { path: "AGENTS.md" },
				};
				const lastAssistant = session.agent.state.messages.findLast(m => m.role === "assistant");
				if (!lastAssistant || lastAssistant.role !== "assistant") {
					throw new Error("Expected settled assistant reply");
				}
				session.agent.replaceMessages([
					...session.agent.state.messages.slice(0, -1),
					{ ...lastAssistant, content: [unpairedToolCall], stopReason: "toolUse" },
				]);
				// Queue a follow-up so queued-message-drain fires (queuedOnly: true). When the wake hook clears it
				// (on the buggy code), no run starts; on the fixed code, the hook runs only once the run starts, so
				// restore a settled reply before sending the agent-only batch.
				await session.followUp("follow-up cleared during hook");
				await session.waitForIdle();
				// Now settle the transcript and send an agent-only batch: it must run its own wake hook, never reuse an
				// abandoned preparation from the queued-only attempt.
				const callsBeforeBatch = wakeCalls;
				session.agent.replaceMessages([...session.agent.state.messages.slice(0, 1), lastAssistant]);
				const batchSent = nextRequest();
				await session.followUp("agent-only follow-up", undefined, { synthetic: true });
				await batchSent;
				await session.waitForIdle();
				expect(wakeCalls).toBe(callsBeforeBatch + 1);
			},
			{
				extensions: [freshOnEachWake],
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		const lastRequest = requests.at(-1);
		expect(copiesIn(lastRequest?.system, `${GUIDE} #${wakeCalls}`)).toBe(1);
	}, 60_000);

	it("a claimed follow-up withdrawn during preparation starts no run and leaves no stale preparation for an agent-only batch", async () => {
		using dir = TempDir.createSync("@pi-run-start-withdrawn-followup-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let hookCalls = 0;
		let wakeCalls = 0;
		const freshOnEachHook: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				hookCalls++;
				if (event.reason === "wake") wakeCalls++;
				return { systemPrompt: [...event.systemPrompt, `${GUIDE} #${hookCalls}`] };
			});
		};
		let agentStartsAfterPrompt = 0;
		let withdrew = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, nextRequest, sentRequests) => {
				await session.prompt("task");
				expect(sentRequests).toHaveLength(1);
				// High thinking lets a `chillax` follow-up emit `thinking_level_changed` synchronously inside
				// `preparation.commit()`, withdrawing the claimed follow-up before `Agent.#continue` enters `#runLoop`.
				session.setThinkingLevel(ThinkingLevel.High);
				session.subscribe(event => {
					if (event.type === "agent_start") agentStartsAfterPrompt++;
					if (!withdrew && event.type === "thinking_level_changed") {
						withdrew = true;
						session.clearQueue();
					}
				});
				await session.followUp("chillax withdrawn follow-up");
				await session.waitForIdle();
				expect(withdrew).toBe(true);
				expect(agentStartsAfterPrompt).toBe(0);
				expect(sentRequests).toHaveLength(1);
				expect(wakeCalls).toBe(0);

				// The withdrawn attempt committed `#preparedRun` without `agent_start`; cleanup must have dropped it
				// so the next agent-only batch gets a fresh wake preparation.
				const batchSent = nextRequest();
				await session.followUp("agent-only follow-up", undefined, { synthetic: true });
				await batchSent;
				await session.waitForIdle();
				expect(wakeCalls).toBe(1);
				expect(agentStartsAfterPrompt).toBe(1);
			},
			{
				extensions: [freshOnEachHook],
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(requests).toHaveLength(2);
		expect(copiesIn(requests[1]?.system, `${GUIDE} #${hookCalls}`)).toBe(1);
	}, 60_000);

	it("a wake that switches to a model in reserve is checked and blocked under fail-closed usage policy", async () => {
		using dir = TempDir.createSync("@pi-run-start-wake-fail-closed-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
		);
		const healthChecks: string[] = [];
		const switchToReserveOnWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake") {
					const reserveModel = ctx.modelRegistry.find("anthropic", "claude-sonnet-4-6");
					if (!reserveModel) throw new Error("Expected claude-sonnet-4-6");
					await pi.setModel(reserveModel);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalSystemPrompt: string[] = [];
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalSystemPrompt = [...session.systemPrompt];
				finalError = session.agent.state.error;
			},
			{
				extensions: [switchToReserveOnWake],
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						healthChecks.push(modelId);
						const inReserve = modelId === "claude-sonnet-4-6";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(1);
		expect((requests[0] as MessagesRequest & { model?: string }).model).toBe("claude-opus-5-5");
		expect(copiesIn(requests[0]?.system, GUIDE)).toBe(1);
		expect(healthChecks).toContain("claude-sonnet-4-6");
		expect(finalModelId).toBe("claude-sonnet-4-6");
		expect(finalSystemPrompt).toContain(GUIDE);
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	it("a wake that switches to a model that cannot read the last native compaction sends the rebuilt history", async () => {
		using dir = TempDir.createSync("@pi-run-start-wake-compaction-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  openai:
    baseUrl: ${GATEWAY}
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: gpt-5.4, name: GPT-5.4, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0}}
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		const FACT = "COMPACTED-FACT: build target is arm64.";
		const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
		const NATIVE_STATE = "opaque-native-state";
		const gptAssistant = (
			content: AssistantMessage["content"],
			extra: Partial<AssistantMessage> = {},
		): AssistantMessage => ({
			role: "assistant",
			content,
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
			...extra,
		});
		const seedManager = SessionManager.create(dir.path(), dir.join("sessions"));
		seedManager.appendMessage({ role: "user", content: FACT, timestamp: Date.now() });
		const compactedId = seedManager.appendMessage(gptAssistant([{ type: "text", text: "Noted arm64." }]));
		const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
		seedManager.appendCompaction(PLACEHOLDER, "Remote compaction", compactedId, 800, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
			},
		});
		seedManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
		seedManager.appendMessage(gptAssistant([{ type: "text", text: "Post-compaction reply." }]));
		seedManager.appendMessage({ role: "user", content: "Retry this on Claude.", timestamp: Date.now() });
		seedManager.appendMessage(
			gptAssistant([], { stopReason: "error", errorStatus: 429, errorMessage: "Rate limited" }),
		);
		await seedManager.flush();
		const sessionFile = seedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted seed session");

		const switchToClaudeOnWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake") {
					const claude = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!claude) throw new Error("Expected claude-opus-5-5");
					await pi.setModel(claude);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			sessionFile,
			async session => {
				// Precondition: while on gpt-5.4, active history starts at the OpenAI remote compaction boundary.
				const beforeWake = JSON.stringify(session.agent.state.messages);
				expect(beforeWake).toContain(PLACEHOLDER);
				expect(beforeWake).not.toContain(FACT);
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				model: ["openai", "gpt-5.4"],
				extensions: [switchToClaudeOnWake],
				bindExtensions: true,
				settings: { "compaction.enabled": false, "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(requests).toHaveLength(1);
		const sent = requests[0] as MessagesRequest & { model?: string };
		expect(sent.model).toBe("claude-opus-5-5");
		expect(copiesIn(sent.system, GUIDE)).toBe(1);
		const history = JSON.stringify(sent.messages);
		expect(history).toContain(FACT);
		expect(history).toContain("Post-compaction reply.");
		expect(history).toContain("Retry this on Claude.");
		expect(history).not.toContain(PLACEHOLDER);
		expect(history).not.toContain(NATIVE_STATE);
	}, 60_000);

	it("a scheduled continuation on an account in reserve whose wake selects a healthy model goes out on the healthy model", async () => {
		using dir = TempDir.createSync("@pi-run-start-wake-reserve-to-healthy-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		let sonnetInReserve = false;
		const switchToHealthyOnWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake") {
					const healthy = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!healthy) throw new Error("Expected claude-opus-5-5");
					await pi.setModel(healthy);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				// Sonnet enters reserve before the scheduled retry; the scheduler must not refuse before the wake
				// handler has a chance to switch to healthy Opus.
				sonnetInReserve = true;
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				model: ["anthropic", "claude-sonnet-4-6"],
				extensions: [switchToHealthyOnWake],
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = sonnetInReserve && opts?.modelId === "claude-sonnet-4-6";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(2);
		const retried = requests[1] as MessagesRequest & { model?: string };
		expect(retried.model).toBe("claude-opus-5-5");
		expect(copiesIn(retried.system, GUIDE)).toBe(1);
		expect(JSON.stringify(retried.messages)).toContain("task");
	}, 60_000);

	it("a usage fallback across a compaction boundary preserves a delivered batch staged for the request", async () => {
		using dir = TempDir.createSync("@pi-run-start-fallback-staged-batch-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  openai:
    baseUrl: ${GATEWAY}
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: gpt-5.4, name: GPT-5.4, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0}}
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		const FACT = "COMPACTED-FACT: preserve staged batch across fallback.";
		const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
		const NATIVE_STATE = "opaque-native-state";
		const STAGED_BATCH = "Staged follow-up batch that must reach the request.";
		const gptAssistant = (content: AssistantMessage["content"]): AssistantMessage => ({
			role: "assistant",
			content,
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const seedManager = SessionManager.create(dir.path(), dir.join("sessions"));
		seedManager.appendMessage({ role: "user", content: FACT, timestamp: Date.now() });
		const compactedId = seedManager.appendMessage(gptAssistant([{ type: "text", text: "Noted fact." }]));
		const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
		seedManager.appendCompaction(PLACEHOLDER, "Remote compaction", compactedId, 800, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
			},
		});
		seedManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
		seedManager.appendMessage(gptAssistant([{ type: "text", text: "Post-compaction reply." }]));
		await seedManager.flush();
		const sessionFile = seedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted seed session");

		// The queued-only run skips the pre-dequeue usage check; the batch's `before_agent_start` switches to reserve
		// `gpt-5.4`; step 4's usage admission then falls back to Claude across the compaction boundary while the
		// delivered follow-up is staged in `context.messages` and not yet persisted.
		const switchToReserveGptOnBatch: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes(STAGED_BATCH)) {
					const gpt = ctx.modelRegistry.find("openai", "gpt-5.4");
					if (!gpt) throw new Error("Expected openai/gpt-5.4");
					await pi.setModel(gpt);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			sessionFile,
			async (session, nextRequest) => {
				const sent = nextRequest();
				await session.followUp(STAGED_BATCH);
				await sent;
				await session.waitForIdle();
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchToReserveGptOnBatch],
				bindExtensions: true,
				settings: {
					"compaction.enabled": false,
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "openai/gpt-5.4": ["anthropic/claude-opus-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "gpt-5.4";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(1);
		const sent = requests[0] as MessagesRequest & { model?: string };
		expect(sent.model).toBe("claude-opus-5-5");
		expect(copiesIn(sent.system, GUIDE)).toBe(1);
		const history = JSON.stringify(sent.messages);
		expect(history).toContain(FACT);
		expect(history).toContain("Post-compaction reply.");
		expect(history).toContain(STAGED_BATCH);
		expect(history).not.toContain(PLACEHOLDER);
		expect(history).not.toContain(NATIVE_STATE);
	}, 60_000);

	it("a steer withdrawn after its preparation committed still gives the continuing run the wake's system prompt", async () => {
		using dir = TempDir.createSync("@pi-run-start-steer-post-commit-withdraw-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const STEER_OVERRIDE = "WITHDRAWN-STEER-OVERRIDE-MUST-NOT-BE-SENT";
		const WAKE_GUIDE = "WAKE-PROMPT-FOR-CONTINUING-RUN";
		const separateSteerAndWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					return { systemPrompt: [...event.systemPrompt, STEER_OVERRIDE] };
				}
				if (event.reason === "wake") {
					return { systemPrompt: [...event.systemPrompt, WAKE_GUIDE] };
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				session.setThinkingLevel(ThinkingLevel.High);
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				// Withdraw the claimed steer synchronously when `applyChillax` fires inside `commit()`.
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed") {
						withdrew = true;
						session.clearQueue();
					}
				});
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				extensions: [separateSteerAndWake],
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(2);
		const retried = requests[1]!;
		expect(JSON.stringify(retried.messages)).not.toContain("chillax withdrawn steer");
		expect(copiesIn(retried.system, STEER_OVERRIDE)).toBe(0);
		expect(copiesIn(retried.system, WAKE_GUIDE)).toBe(1);
	}, 60_000);

	it("a dropped steer under a reserve account whose wake selects a healthy model goes out on the healthy model", async () => {
		using dir = TempDir.createSync("@pi-run-start-dropped-steer-reserve-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		let sonnetInReserve = false;
		const switchToHealthyOnWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake") {
					const healthy = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!healthy) throw new Error("Expected claude-opus-5-5");
					await pi.setModel(healthy);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				// Sonnet enters reserve before retry, while a pending steer sits in the steering queue and is vetoed
				// at dequeue by the gate. The dequeue hook must not refuse on pre-wake Sonnet before the wake runs.
				sonnetInReserve = true;
				const pendingSteer = {
					role: "user" as const,
					content: [{ type: "text" as const, text: "dropped steer" }],
					timestamp: Date.now(),
				};
				session.agent.steer(pendingSteer);
				session.agent.queuedMessageGate = {
					claim: (_queue, candidates) => candidates.filter(candidate => candidate === pendingSteer),
					release: () => {},
				};
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				model: ["anthropic", "claude-sonnet-4-6"],
				extensions: [switchToHealthyOnWake],
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = sonnetInReserve && opts?.modelId === "claude-sonnet-4-6";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(2);
		const retried = requests[1] as MessagesRequest & { model?: string };
		expect(retried.model).toBe("claude-opus-5-5");
		expect(copiesIn(retried.system, GUIDE)).toBe(1);
		expect(JSON.stringify(retried.messages)).not.toContain("dropped steer");
	}, 60_000);

	it("a withdrawn steer's thinking level and model switch are rolled back before the continuing request", async () => {
		using dir = TempDir.createSync("@pi-run-start-steer-rollback-model-thinking-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-5-5, name: Claude Sonnet 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
		);
		const STEER_OVERRIDE = "WITHDRAWN-STEER-OVERRIDE";
		const WAKE_GUIDE = "WAKE-GUIDE-ON-ORIGINAL-MODEL";
		const switchModelOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					return { systemPrompt: [...event.systemPrompt, STEER_OVERRIDE] };
				}
				if (event.reason === "wake") {
					return { systemPrompt: [...event.systemPrompt, WAKE_GUIDE] };
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				// Withdraw the steer synchronously when `applyChillax` lowers thinking inside `commit()`.
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed") {
						withdrew = true;
						session.clearQueue();
					}
				});
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchModelOnSteer],
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(2);
		const retried = requests[1] as MessagesRequest & {
			model?: string;
			output_config?: { effort?: string };
		};
		expect(retried.model).toBe("claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
		expect(retried.output_config?.effort).toBe("high");
		expect(JSON.stringify(retried.messages)).not.toContain("chillax withdrawn steer");
		expect(copiesIn(retried.system, STEER_OVERRIDE)).toBe(0);
		expect(copiesIn(retried.system, WAKE_GUIDE)).toBe(1);
	}, 60_000);

	it("disposing the session during wake preparation ends the attempt with no request and no preparation left", async () => {
		using dir = TempDir.createSync("@pi-run-start-dispose-during-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let disposedInWake = false;
		const disposeOnWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "wake" && !disposedInWake && sessionRef) {
					disposedInWake = true;
					// beginDispose() flips `#isDisposed` without aborting `agent`'s signal first.
					sessionRef.beginDispose();
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let systemPromptAfter: string[] = [];
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				systemPromptAfter = [...session.systemPrompt];
			},
			{
				extensions: [disposeOnWake],
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(disposedInWake).toBe(true);
		expect(requests).toHaveLength(1);
		expect(copiesIn(systemPromptAfter, GUIDE)).toBe(0);
	}, 60_000);

	it("an automatic retry scheduled inside an open prompt turn keeps the prompt's override and gets no wake", async () => {
		using dir = TempDir.createSync("@pi-run-start-open-turn-auto-retry-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const PROMPT_OVERRIDE = "OPEN-PROMPT-TURN-OVERRIDE";
		const WAKE_OVERRIDE = "UNEXPECTED-WAKE-OVERRIDE";
		const reasons: string[] = [];
		const trackReasons: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				reasons.push(event.reason);
				const block = event.reason === "wake" ? WAKE_OVERRIDE : PROMPT_OVERRIDE;
				return { systemPrompt: [...event.systemPrompt, block] };
			});
		};
		let autoRetryStarted = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				let call = 0;
				session.subscribe(event => {
					if (event.type === "auto_retry_start") autoRetryStarted = true;
				});
				session.agent.addBeforeModelCallHook(async () => {
					if (++call === 2) await session.refreshBaseSystemPrompt();
				});
				await session.prompt("task");
				await session.waitForIdle();
			},
			{
				extensions: [trackReasons],
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: {
					"retry.enabled": true,
					"retry.maxRetries": 1,
					"retry.baseDelayMs": 1,
					"retry.usageAwareFallback": false,
				},
			},
		);

		expect(autoRetryStarted).toBe(true);
		expect(requests).toHaveLength(2);
		expect(reasons).toEqual(["prompt"]);
		expect(copiesIn(requests[0]?.system, PROMPT_OVERRIDE)).toBe(1);
		expect(copiesIn(requests[1]?.system, PROMPT_OVERRIDE)).toBe(1);
		expect(copiesIn(requests[1]?.system, WAKE_OVERRIDE)).toBe(0);
	}, 60_000);

	it("a queued-only batch whose preparation switches from a model in reserve to a healthy one goes out on the healthy model", async () => {
		using dir = TempDir.createSync("@pi-run-start-d1-queued-only-healthy-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
		);
		const BATCH_GUIDE = "QUEUED-ONLY-HEALTHY-SWITCH-GUIDE";
		let opusInReserve = false;
		const switchToHealthyOnFollowUp: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("queued-only switch to healthy")) {
					const healthy = ctx.modelRegistry.find("anthropic", "claude-sonnet-4-6");
					if (!healthy) throw new Error("Expected claude-sonnet-4-6");
					await pi.setModel(healthy);
					return { systemPrompt: [...event.systemPrompt, BATCH_GUIDE] };
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("initial task");
				opusInReserve = true;
				await session.followUp("queued-only switch to healthy");
				await session.waitForIdle();
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchToHealthyOnFollowUp],
				bindExtensions: true,
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						const inReserve = opusInReserve && modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(2);
		const queuedReq = requests[1] as MessagesRequest & { model?: string };
		expect(queuedReq.model).toBe("claude-sonnet-4-6");
		expect(copiesIn(queuedReq.system, BATCH_GUIDE)).toBe(1);
		expect(JSON.stringify(queuedReq.messages)).toContain("queued-only switch to healthy");
	}, 60_000);

	it("a queued-only batch that stays in reserve is prepared and then refused at step 4 with no request sent", async () => {
		using dir = TempDir.createSync("@pi-run-start-d1-queued-only-refused-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let opusInReserve = false;
		let queuedHookRan = false;
		const trackQueuedHook: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "prompt" && event.prompt.includes("queued-only stays in reserve")) {
					queuedHookRan = true;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("initial task");
				opusInReserve = true;
				await session.followUp("queued-only stays in reserve");
				await session.waitForIdle();
				finalError = session.agent.state.error;
			},
			{
				extensions: [trackQueuedHook],
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						const report: ModelUsageHealth = {
							state: opusInReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: opusInReserve ? "reserve" : "healthy",
									remainingFraction: opusInReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(queuedHookRan).toBe(true);
		expect(requests).toHaveLength(1);
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	it("inside an open prompt turn, an agent-only batch delivered at a continuation's first dequeue keeps the turn's preparation", async () => {
		using dir = TempDir.createSync("@pi-run-start-d2-open-turn-agent-batch-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const PROMPT_OVERRIDE = "OPEN-TURN-PROMPT-OVERRIDE-D2";
		const WAKE_OVERRIDE = "UNEXPECTED-WAKE-OVERRIDE-D2";
		const reasons: string[] = [];
		const trackReasons: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				reasons.push(event.reason);
				const block = event.reason === "wake" ? WAKE_OVERRIDE : PROMPT_OVERRIDE;
				return { systemPrompt: [...event.systemPrompt, block] };
			});
		};
		let queuedNote = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.subscribe(event => {
					if (!queuedNote && event.type === "auto_retry_start") {
						queuedNote = true;
						session.agent.steer({
							role: "custom",
							customType: "agent-continuation-note",
							content: "agent-only continuation note",
							display: false,
							attribution: "agent",
							timestamp: Date.now(),
						});
					}
				});
				await session.prompt("task");
				await session.waitForIdle();
			},
			{
				extensions: [trackReasons],
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: {
					"retry.enabled": true,
					"retry.maxRetries": 1,
					"retry.baseDelayMs": 1,
					"retry.usageAwareFallback": false,
				},
			},
		);

		expect(queuedNote).toBe(true);
		expect(requests).toHaveLength(2);
		expect(reasons).toEqual(["prompt"]);
		expect(copiesIn(requests[0]?.system, PROMPT_OVERRIDE)).toBe(1);
		expect(copiesIn(requests[1]?.system, PROMPT_OVERRIDE)).toBe(1);
		expect(copiesIn(requests[1]?.system, WAKE_OVERRIDE)).toBe(0);
		expect(JSON.stringify(requests[1]?.messages)).toContain("agent-only continuation note");
	}, 60_000);

	it("undoing a withdrawn steer's cross-provider model switch restores state, log, compaction history, and tools through the session setter", async () => {
		using dir = TempDir.createSync("@pi-run-start-d3-cross-provider-rollback-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  openai:
    baseUrl: ${GATEWAY}
    api: openai-responses
    auth: apiKey
    apiKey: gateway-test-key
    compat:
      supportsConfigurationUpdate: true
    models:
      - {id: gpt-5.4, name: GPT-5.4, reasoning: true, input: [text], contextWindow: 400000, maxTokens: 128000, cost: {input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0}}
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
		);
		const FACT = "COMPACTED-FACT-D3: target is linux-arm64.";
		const PLACEHOLDER = "Remote compaction preserved provider-native history for this session.";
		const NATIVE_STATE = "opaque-native-state-d3";
		const STEER_OVERRIDE = "WITHDRAWN-CROSS-PROVIDER-STEER-OVERRIDE";
		const WAKE_GUIDE = "WAKE-GUIDE-AFTER-CROSS-PROVIDER-ROLLBACK";
		const gptAssistant = (
			content: AssistantMessage["content"],
			extra: Partial<AssistantMessage> = {},
		): AssistantMessage => ({
			role: "assistant",
			content,
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
			...extra,
		});
		const seedManager = SessionManager.create(dir.path(), dir.join("sessions"));
		seedManager.appendMessage({ role: "user", content: FACT, timestamp: Date.now() });
		const compactedId = seedManager.appendMessage(gptAssistant([{ type: "text", text: "Noted linux-arm64." }]));
		const compactionItem = { type: "compaction", encrypted_content: NATIVE_STATE };
		seedManager.appendCompaction(PLACEHOLDER, "Remote compaction", compactedId, 800, {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
			},
		});
		seedManager.appendMessage({ role: "user", content: "After compaction.", timestamp: Date.now() });
		seedManager.appendMessage(gptAssistant([{ type: "text", text: "Post-compaction reply." }]));
		seedManager.appendMessage({
			role: "user",
			content: "Retry this on Claude after steer rollback.",
			timestamp: Date.now(),
		});
		seedManager.appendMessage(
			gptAssistant([], { stopReason: "error", errorStatus: 429, errorMessage: "Rate limited" }),
		);
		await seedManager.flush();
		const sessionFile = seedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted seed session");

		const switchToOpenAiOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const gpt = ctx.modelRegistry.find("openai", "gpt-5.4");
					if (!gpt) throw new Error("Expected openai/gpt-5.4");
					if (ctx.model?.id !== "gpt-5.4") await pi.setModel(gpt);
					return { systemPrompt: [...event.systemPrompt, STEER_OVERRIDE] };
				}
				if (event.reason === "wake") {
					return { systemPrompt: [...event.systemPrompt, WAKE_GUIDE] };
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};

		let withdrew = false;
		const modelChangedEvents: string[] = [];
		let modelChangeLogEntries: string[] = [];
		let finalModelKey: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		let finalStateMessages = "";
		let editToolBefore = "";
		let editToolAfter = "";
		const { requests } = await runProcess(
			dir,
			sessionFile,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				// Precondition: on Anthropic, rebuilt history sees FACT behind the OpenAI remote compaction boundary.
				const initialState = JSON.stringify(session.agent.state.messages);
				expect(initialState).toContain(FACT);
				expect(initialState).not.toContain(PLACEHOLDER);
				editToolBefore = JSON.stringify(session.agent.state.tools.find(tool => tool.name === "edit")?.parameters);

				session.subscribe(event => {
					if (event.type === "model_changed") {
						modelChangedEvents.push(`${session.model?.provider}/${session.model?.id}`);
					}
					if (!withdrew && event.type === "thinking_level_changed") {
						withdrew = true;
						session.clearQueue();
					}
				});
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				finalModelKey = `${session.model?.provider}/${session.model?.id}`;
				finalThinkingLevel = session.thinkingLevel;
				finalStateMessages = JSON.stringify(session.agent.state.messages);
				editToolAfter = JSON.stringify(session.agent.state.tools.find(tool => tool.name === "edit")?.parameters);
				modelChangeLogEntries = session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "model_change")
					.map(entry => entry.model);
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				toolNames: ["read", "edit"],
				extensions: [switchToOpenAiOnSteer],
				bindExtensions: true,
				settings: { "compaction.enabled": false, "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(1);
		const retried = requests[0] as MessagesRequest & {
			model?: string;
			output_config?: { effort?: string };
		};
		expect(retried.model).toBe("claude-opus-5-5");
		expect(retried.output_config?.effort).toBe("high");
		expect(finalModelKey).toBe("anthropic/claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
		// Exactly two model_changed events: one for the steer's switch to openai/gpt-5.4, one for the undo back to claude-opus-5-5.
		expect(modelChangedEvents).toEqual(["openai/gpt-5.4", "anthropic/claude-opus-5-5"]);
		// Session log records the handler switch and the single undo back to anthropic/claude-opus-5-5.
		expect(modelChangeLogEntries).toEqual(["openai/gpt-5.4", "anthropic/claude-opus-5-5"]);
		// Rebuilt state history and outgoing request both reflect Anthropic's compaction boundary (FACT, no PLACEHOLDER).
		expect(finalStateMessages).toContain(FACT);
		expect(finalStateMessages).not.toContain(PLACEHOLDER);
		const wireHistory = JSON.stringify(retried.messages);
		expect(wireHistory).toContain(FACT);
		expect(wireHistory).not.toContain(PLACEHOLDER);
		expect(wireHistory).not.toContain("chillax withdrawn steer");
		// Tool definitions synced back to Anthropic's edit mode.
		expect(editToolAfter).toBe(editToolBefore);
		expect(copiesIn(retried.system, STEER_OVERRIDE)).toBe(0);
		expect(copiesIn(retried.system, WAKE_GUIDE)).toBe(1);
	}, 60_000);

	it("an agent-only batch withdrawn while its wake preparation runs rolls back model and thinking level", async () => {
		using dir = TempDir.createSync("@pi-run-start-d4-agent-batch-rollback-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-5-5, name: Claude Sonnet 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
		);
		let sessionRef: AgentSession | undefined;
		let withdrewDuringWake = false;
		const mutateAndWithdrawAgentWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake" && !withdrewDuringWake && sessionRef) {
					withdrewDuringWake = true;
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					sessionRef.setThinkingLevel(ThinkingLevel.Low);
					sessionRef.agent.clearFollowUpQueue();
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		let lastLoggedModel: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				await session.followUp("agent-only withdrawn during wake", undefined, { synthetic: true });
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
				lastLoggedModel = session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "model_change")
					.at(-1)?.model;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [mutateAndWithdrawAgentWake],
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(withdrewDuringWake).toBe(true);
		expect(requests).toHaveLength(1);
		expect(finalModelId).toBe("claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
		expect(lastLoggedModel).toBe("anthropic/claude-opus-5-5");
	}, 60_000);

	it("disposing the session while step 4's usage check awaits sends no request", async () => {
		using dir = TempDir.createSync("@pi-run-start-dispose-during-step4-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let disposedInStep4 = false;
		let healthCalls = 0;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						healthCalls++;
						// First call is prompt()'s usage check; second call is retry()'s step 4 check inside #admitModelCall.
						if (healthCalls === 2 && sessionRef && !disposedInStep4) {
							disposedInStep4 = true;
							sessionRef.beginDispose();
						}
						const report: ModelUsageHealth = {
							state: "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: "healthy",
									remainingFraction: 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(disposedInStep4).toBe(true);
		expect(requests).toHaveLength(1);
	}, 60_000);

	it("a confirmed delivered steer on a non-queued-only continuation governs the request with no wake", async () => {
		using dir = TempDir.createSync("@pi-run-start-4a-confirmed-steer-");
		await Bun.write(
			dir.join("models.yml"),
			`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
`,
		);
		const STEER_GUIDE = "CONFIRMED-STEER-OVERRIDE-4A";
		const WAKE_GUIDE = "UNEXPECTED-WAKE-4A";
		let opusInReserve = false;
		const reasons: string[] = [];
		const steerSwitchesToHealthy: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				reasons.push(event.reason);
				if (event.reason === "prompt" && event.prompt.includes("confirmed steer switches model")) {
					const healthy = ctx.modelRegistry.find("anthropic", "claude-sonnet-4-6");
					if (!healthy) throw new Error("Expected claude-sonnet-4-6");
					await pi.setModel(healthy);
					return { systemPrompt: [...event.systemPrompt, STEER_GUIDE] };
				}
				if (event.reason === "wake") {
					return { systemPrompt: [...event.systemPrompt, WAKE_GUIDE] };
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				opusInReserve = true;
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "confirmed steer switches model" }],
					timestamp: Date.now(),
				});
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [steerSwitchesToHealthy],
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const modelId = opts?.modelId ?? "";
						const inReserve = opusInReserve && modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(2);
		expect(reasons).not.toContain("wake");
		expect(reasons[0]).toBe("prompt");
		const retried = requests[1] as MessagesRequest & { model?: string };
		expect(retried.model).toBe("claude-sonnet-4-6");
		expect(copiesIn(retried.system, STEER_GUIDE)).toBe(1);
		expect(copiesIn(retried.system, WAKE_GUIDE)).toBe(0);
		expect(JSON.stringify(retried.messages)).toContain("confirmed steer switches model");
	}, 60_000);

	it("an automatic retry scheduled inside an open IRC-wake turn keeps the wake's override and gets no second wake", async () => {
		using dir = TempDir.createSync("@pi-run-start-8b-open-irc-wake-retry-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let wakeCalls = 0;
		const trackWakes: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "wake") wakeCalls++;
				return { systemPrompt: [...event.systemPrompt, `${GUIDE} #${wakeCalls}`] };
			});
		};
		let autoRetryStarted = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, nextRequest) => {
				let call = 0;
				session.subscribe(event => {
					if (event.type === "auto_retry_start") autoRetryStarted = true;
				});
				session.agent.addBeforeModelCallHook(async () => {
					if (++call === 2) await session.refreshBaseSystemPrompt();
				});
				const firstAttempt = nextRequest();
				await session.deliverIrcMessage({
					id: "irc-8b",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping for retry",
					ts: Date.now(),
				});
				await firstAttempt;
				await session.waitForIdle();
			},
			{
				extensions: [trackWakes],
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: {
					"retry.enabled": true,
					"retry.maxRetries": 1,
					"retry.baseDelayMs": 1,
					"retry.usageAwareFallback": false,
				},
			},
		);

		expect(autoRetryStarted).toBe(true);
		expect(requests).toHaveLength(2);
		expect(wakeCalls).toBe(1);
		expect(copiesIn(requests[0]?.system, `${GUIDE} #1`)).toBe(1);
		expect(copiesIn(requests[1]?.system, `${GUIDE} #1`)).toBe(1);
	}, 60_000);

	it("a tool replay that ends before a model call sends no request and leaves no wake preparation behind", async () => {
		using dir = TempDir.createSync("@pi-run-start-9a-terminal-tool-replay-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let wakeCalls = 0;
		const trackWakes: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (event.reason === "wake") wakeCalls++;
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let replayedTool = false;
		let promptAfterReplay: string[] = [];
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				await session.refreshBaseSystemPrompt();
				const unpairedToolCall: ToolCall = {
					type: "toolCall",
					id: "unpaired_read_9a",
					name: "read",
					arguments: { path: "AGENTS.md" },
				};
				const lastAssistant = session.agent.state.messages.findLast(m => m.role === "assistant");
				if (!lastAssistant || lastAssistant.role !== "assistant") {
					throw new Error("Expected settled assistant reply");
				}
				session.agent.replaceMessages([
					...session.agent.state.messages.slice(0, -1),
					{ ...lastAssistant, content: [unpairedToolCall], stopReason: "toolUse" },
				]);
				const unsub = session.subscribe(event => {
					if (event.type === "tool_execution_end" && event.toolCallId === "unpaired_read_9a") {
						replayedTool = true;
						session.agent.clearFollowUpQueue();
						session.agent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
					}
				});
				try {
					await session.followUp("after terminal replay");
					await session.waitForIdle();
				} finally {
					unsub();
				}
				promptAfterReplay = [...session.systemPrompt];
			},
			{
				extensions: [trackWakes],
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(replayedTool).toBe(true);
		expect(requests).toHaveLength(1);
		expect(wakeCalls).toBe(0);
		expect(copiesIn(promptAfterReplay, GUIDE)).toBe(0);
	}, 60_000);

	it("a withdrawn steer's model switch is undone before the follow-up behind it prepares", async () => {
		using dir = TempDir.createSync("@pi-run-start-steer-undo-before-followup-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		let followUpSawModelId: string | undefined;
		const switchOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					if (ctx.model?.id !== "claude-sonnet-5-5") await pi.setModel(sonnet);
				} else if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn follow-up")) {
					followUpSawModelId ??= ctx.model?.id;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrewSteer = false;
		let withdrewFollowUp = false;
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				// The steer is dequeued first (ag:1881) and withdrawn after its commit; the follow-up is dequeued right
				// behind it (ag:1888), before any model call, and is withdrawn too.
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				session.subscribe(event => {
					if (event.type !== "thinking_level_changed" || event.thinkingLevel === ThinkingLevel.High) return;
					if (!withdrewSteer) {
						withdrewSteer = true;
						session.agent.clearSteeringQueue();
					} else if (!withdrewFollowUp) {
						withdrewFollowUp = true;
						session.agent.clearFollowUpQueue();
					}
				});
				await session.followUp("chillax withdrawn follow-up");
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchOnSteer],
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(withdrewSteer).toBe(true);
		expect(withdrewFollowUp).toBe(true);
		expect(requests).toHaveLength(1);
		expect(followUpSawModelId).toBe("claude-opus-5-5");
		expect(finalModelId).toBe("claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
	}, 60_000);

	it("a queued batch whose preparation throws rolls back its model switch and thinking level", async () => {
		using dir = TempDir.createSync("@pi-run-start-throw-rollback-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		let sessionRef: AgentSession | undefined;
		let attempts = 0;
		// Every attempt switches to the other model, so the base prompt it was prepared from is never current when
		// the attempt ends and `#prepareAgentStart` throws `AgentStartPolicyChangedError` after its last attempt.
		const switchModelEveryAttempt: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("policy-changing follow-up") && sessionRef) {
					attempts++;
					const target = ctx.model?.id === "claude-sonnet-5-5" ? "claude-opus-5-5" : "claude-sonnet-5-5";
					const model = ctx.modelRegistry.find("anthropic", target);
					if (!model) throw new Error(`Expected ${target}`);
					await pi.setModel(model);
					sessionRef.setThinkingLevel(ThinkingLevel.Low);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		let lastLoggedModel: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				await session.followUp("policy-changing follow-up");
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
				lastLoggedModel = session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "model_change")
					.at(-1)?.model;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchModelEveryAttempt],
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(attempts).toBe(3);
		expect(requests).toHaveLength(1);
		expect(finalModelId).toBe("claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
		expect(lastLoggedModel).toBe("anthropic/claude-opus-5-5");
	}, 60_000);

	it("undoing a withdrawn steer's model switch brings back the retry-fallback state the switch cleared", async () => {
		using dir = TempDir.createSync("@pi-run-start-undo-restores-fallback-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const switchToPrimaryOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const opus = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!opus) throw new Error("Expected claude-opus-5-5");
					if (ctx.model?.id !== "claude-opus-5-5") await pi.setModel(opus);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		let fallbackBeforeSteer: boolean | undefined;
		let fallbackAfterSteer: boolean | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				// Opus is in reserve: the usage fallback runs this turn on sonnet and arms the retry-fallback state.
				await session.prompt("task");
				fallbackBeforeSteer = session.servingModel?.isFallback;
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearSteeringQueue();
					}
				});
				await session.followUp("plain follow-up behind the withdrawn steer");
				await session.waitForIdle();
				fallbackAfterSteer = session.servingModel?.isFallback;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchToPrimaryOnSteer],
				bindExtensions: true,
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(withdrew).toBe(true);
		expect(fallbackBeforeSteer).toBe(true);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-sonnet-5-5");
		expect(fallbackAfterSteer).toBe(true);
	}, 60_000);

	it("an answer the retry fallback serves while a withdrawn steer prepares reports retry_fallback_succeeded once", async () => {
		using dir = TempDir.createSync("@pi-run-start-fallback-served-during-rollback-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const observerReleased = Promise.withResolvers<void>();
		const fallbackSucceeded = Promise.withResolvers<void>();
		// An observer whose `message_end` handler awaits holds the session's settle of the first answer, while the loop
		// goes on to the steer queued during that answer.
		let stalled = false;
		const slowObserver: ExtensionFactory = pi => {
			pi.on("message_end", async event => {
				if (stalled || event.message.role !== "assistant") return;
				stalled = true;
				await observerReleased.promise;
			});
		};
		// The first answer settles on the fallback after the steer's preparation began and before its handler switches.
		const switchToPrimaryOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					observerReleased.resolve();
					await fallbackSucceeded.promise;
					const opus = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!opus) throw new Error("Expected claude-opus-5-5");
					await pi.setModel(opus);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let sessionRef: AgentSession | undefined;
		let queuedBatches = false;
		let withdrew = false;
		const succeeded: string[] = [];
		let serving: AgentSession["servingModel"];
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				session.subscribe(event => {
					if (event.type === "retry_fallback_succeeded") {
						succeeded.push(event.model);
						fallbackSucceeded.resolve();
					}
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearSteeringQueue();
					}
				});
				// Opus is in reserve: the usage fallback runs the prompt on sonnet and arms the retry-fallback state.
				await session.prompt("task");
				await session.waitForIdle();
				serving = session.servingModel;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [slowObserver, switchToPrimaryOnSteer],
				bindExtensions: true,
				// Both batches are queued while the first request streams: the run takes the steer after the first answer,
				// withdraws it at its commit, and answers the follow-up on the fallback the undo brought back.
				reply: turn => {
					if (!queuedBatches && sessionRef) {
						queuedBatches = true;
						sessionRef.agent.steer({
							role: "user",
							content: [{ type: "text", text: "chillax withdrawn steer" }],
							timestamp: Date.now(),
						});
						sessionRef.agent.followUp({
							role: "user",
							content: [{ type: "text", text: "plain follow-up behind the withdrawn steer" }],
							timestamp: Date.now(),
						});
					}
					return answer(turn);
				},
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(withdrew).toBe(true);
		expect(requests.map(request => (request as MessagesRequest & { model?: string }).model)).toEqual([
			"claude-sonnet-5-5",
			"claude-sonnet-5-5",
		]);
		// The undo brings back the fallback the first answer already proved: the follow-up's answer is no new success.
		expect(succeeded).toEqual(["anthropic/claude-sonnet-5-5:high"]);
		expect(serving).toMatchObject({ selector: "anthropic/claude-sonnet-5-5:high", isFallback: true });
	}, 60_000);

	it("step 4 does not reuse a ready flag left by a batch withdrawn inside an IRC-wake run", async () => {
		using dir = TempDir.createSync("@pi-run-start-no-stale-preflight-flag-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let inReserve = false;
		let withdrew = false;
		let sessionRef: AgentSession | undefined;
		let queuedDuringWake = false;
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async (session, nextRequest) => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearFollowUpQueue();
					}
				});
				const woken = nextRequest();
				await session.deliverIrcMessage({
					id: "irc-stale-flag",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
				await woken;
				await session.waitForIdle();
				// The model is in reserve now: step 4 must check it instead of reusing the withdrawn batch's check.
				inReserve = true;
				await session.followUp("must be refused at step 4");
				await session.waitForIdle();
				finalError = session.agent.state.error;
			},
			{
				reply: turn => {
					if (!queuedDuringWake && sessionRef) {
						queuedDuringWake = true;
						sessionRef.agent.followUp({
							role: "user",
							content: [{ type: "text", text: "chillax withdrawn during the wake" }],
							timestamp: Date.now(),
						});
					}
					return answer(turn);
				},
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(1);
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	it("a wake that throws in the admission point rolls back the model switch, thinking level and retry-fallback state its handler made", async () => {
		using dir = TempDir.createSync("@pi-run-start-wake-throw-rollback-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		let sessionRef: AgentSession | undefined;
		let attempts = 0;
		// Every attempt switches to the other model, so the base prompt the wake was prepared from is never current
		// when the attempt ends and the preparation throws `AgentStartPolicyChangedError` after its last attempt.
		const switchModelEveryWake: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "wake" && sessionRef) {
					attempts++;
					const target = ctx.model?.id === "claude-sonnet-5-5" ? "claude-opus-5-5" : "claude-sonnet-5-5";
					const model = ctx.modelRegistry.find("anthropic", target);
					if (!model) throw new Error(`Expected ${target}`);
					await pi.setModel(model);
					sessionRef.setThinkingLevel(ThinkingLevel.Low);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		let fallbackBeforeRetry: boolean | undefined;
		let fallbackAfterRetry: boolean | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				// Opus is in reserve: the usage fallback runs this turn on sonnet and arms the retry-fallback state.
				await session.prompt("task");
				fallbackBeforeRetry = session.servingModel?.isFallback;
				await session.refreshBaseSystemPrompt();
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
				fallbackAfterRetry = session.servingModel?.isFallback;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchModelEveryWake],
				bindExtensions: true,
				reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(attempts).toBe(3);
		expect(fallbackBeforeRetry).toBe(true);
		expect(requests).toHaveLength(1);
		expect(finalModelId).toBe("claude-sonnet-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
		expect(fallbackAfterRetry).toBe(true);
	}, 60_000);

	it("step 4 does not reuse a ready flag from a steer cleared while the dequeue hook awaited, in an IRC-wake run", async () => {
		using dir = TempDir.createSync("@pi-run-start-cleared-steer-irc-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "a steer that is cleared during the dequeue check" }],
					timestamp: Date.now(),
				});
				await session.deliverIrcMessage({
					id: "irc-cleared-steer",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
				await session.waitForIdle();
				finalError = session.agent.state.error;
			},
			{
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => healthClearsSteerThenReserve(authStorage, () => sessionRef),
			},
		);

		expect(requests).toHaveLength(0);
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	it("step 4 does not reuse a ready flag from a steer cleared while the dequeue hook awaited, in an idle-delivery run", async () => {
		using dir = TempDir.createSync("@pi-run-start-cleared-steer-idle-delivery-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "a steer that is cleared during the dequeue check" }],
					timestamp: Date.now(),
				});
				await runJob(session, "build passed");
				await session.waitForIdle();
				finalError = session.agent.state.error;
			},
			{
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => healthClearsSteerThenReserve(authStorage, () => sessionRef),
			},
		);

		expect(requests).toHaveLength(0);
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	it("step 4 does not reuse a ready flag from a steer cleared while the dequeue hook awaited, in a stream-guard run", async () => {
		using dir = TempDir.createSync("@pi-run-start-cleared-steer-stream-guard-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		await Bun.write(dir.join("sample.txt"), "alpha\n");
		let sessionRef: AgentSession | undefined;
		let queuedSteer = false;
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.yieldQueue.register<string>("delivery", {
					build: ([text]) => ({
						role: "custom",
						customType: "delivery",
						content: text ?? "",
						display: false,
						attribution: "agent",
						timestamp: Date.now(),
					}),
				});
				session.yieldQueue.enqueue("delivery", "Fix sample.txt");
				await session.waitForIdle();
				// The recovery run ended with its steer cleared during the dequeue check; the model is in reserve now.
				await session.followUp("a follow-up that step 4 must refuse");
				await session.waitForIdle();
				finalError = session.agent.state.error;
			},
			{
				reply: turn => {
					if (turn === 2 && !queuedSteer && sessionRef) {
						queuedSteer = true;
						sessionRef.agent.steer({
							role: "user",
							content: [{ type: "text", text: "a steer that is cleared during the dequeue check" }],
							timestamp: Date.now(),
						});
					}
					return turn === 1 ? openFailingEditResponse(turn) : answer(turn);
				},
				toolNames: ["read", "edit"],
				settings: {
					"edit.mode": "patch",
					"edit.streamingAbort": true,
					"todo.enabled": false,
					"advisor.enabled": false,
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => healthClearsSteerThenReserve(authStorage, () => sessionRef),
			},
		);

		expect(queuedSteer).toBe(true);
		expect(requests).toHaveLength(2);
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	it("a withdrawal at commit brings back the retry-fallback state a handler cleared without changing the model", async () => {
		using dir = TempDir.createSync("@pi-run-start-same-model-fallback-restore-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const resetModelOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					// Setting the model it already runs on still clears the active retry-fallback state.
					if (ctx.model) await pi.setModel(ctx.model);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		let fallbackBeforeSteer: boolean | undefined;
		let fallbackAfterSteer: boolean | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				// Opus is in reserve: the usage fallback runs this turn on sonnet and arms the retry-fallback state.
				await session.prompt("task");
				fallbackBeforeSteer = session.servingModel?.isFallback;
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "chillax withdrawn steer" }],
					timestamp: Date.now(),
				});
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearSteeringQueue();
					}
				});
				await session.followUp("plain follow-up behind the withdrawn steer");
				await session.waitForIdle();
				fallbackAfterSteer = session.servingModel?.isFallback;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [resetModelOnSteer],
				bindExtensions: true,
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(withdrew).toBe(true);
		expect(fallbackBeforeSteer).toBe(true);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-sonnet-5-5");
		expect(fallbackAfterSteer).toBe(true);
	}, 60_000);

	it("a mid-run follow-up's usage check reads the model the undo of a withdrawn steer restored", async () => {
		using dir = TempDir.createSync("@pi-run-start-mid-run-undo-before-check-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		let sessionRef: AgentSession | undefined;
		let queuedBatches = false;
		const healthChecks: string[] = [];
		const switchOnSteer: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("chillax withdrawn steer")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					if (ctx.model?.id !== "claude-sonnet-5-5") await pi.setModel(sonnet);
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrew = false;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				session.setThinkingLevel(ThinkingLevel.High);
				session.subscribe(event => {
					if (!withdrew && event.type === "thinking_level_changed" && event.thinkingLevel !== ThinkingLevel.High) {
						withdrew = true;
						session.agent.clearSteeringQueue();
					}
				});
				await session.prompt("task");
				await session.waitForIdle();
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchOnSteer],
				bindExtensions: true,
				// Both batches are queued while the first request streams, so the run takes them after its first request:
				// the steer is withdrawn after its commit and the follow-up is dequeued right behind it.
				reply: turn => {
					if (!queuedBatches && sessionRef) {
						queuedBatches = true;
						sessionRef.agent.steer({
							role: "user",
							content: [{ type: "text", text: "chillax withdrawn steer" }],
							timestamp: Date.now(),
						});
						sessionRef.agent.followUp({
							role: "user",
							content: [{ type: "text", text: "plain follow-up behind the withdrawn steer" }],
							timestamp: Date.now(),
						});
					}
					return answer(turn);
				},
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.modelFallback": false,
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						healthChecks.push(opts?.modelId ?? "");
						const report: ModelUsageHealth = {
							state: "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: "healthy",
									remainingFraction: 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(withdrew).toBe(true);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-opus-5-5");
		// Every check reads the model the next request goes to: the steer's switch to sonnet never reaches a request.
		expect(healthChecks).not.toContain("claude-sonnet-5-5");
		expect(healthChecks.length).toBeGreaterThanOrEqual(3);
	}, 60_000);

	it("a user's model switch made while a withdrawn steer's handlers await stays, and the handler's own thinking change is undone", async () => {
		using dir = TempDir.createSync("@pi-run-start-user-change-during-handlers-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const userDone = Promise.withResolvers<void>();
		const lowerThinkingAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					pi.setThinkingLevel(ThinkingLevel.Low);
					handlerWaiting.resolve();
					await userDone.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				// While the steer's handler awaits, the user switches the model and then takes the steer back.
				const sonnet = session.modelRegistry.find("anthropic", "claude-sonnet-5-5");
				if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
				await session.setModel(sonnet);
				session.agent.clearSteeringQueue();
				userDone.resolve();
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [lowerThinkingAndWait],
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-sonnet-5-5");
		expect(finalModelId).toBe("claude-sonnet-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.High);
	}, 60_000);

	it("a thinking level the user sets while a withdrawn steer's model undo awaits stays", async () => {
		using dir = TempDir.createSync("@pi-run-start-user-thinking-during-undo-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const steerWithdrawn = Promise.withResolvers<void>();
		const undoSwitched = Promise.withResolvers<void>();
		const switchLowerAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					pi.setThinkingLevel(ThinkingLevel.Low);
					handlerWaiting.resolve();
					await steerWithdrawn.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrawn = false;
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				session.subscribe(event => {
					// The rollback's undo switches back to opus; the rest of the undo still awaits after this event.
					if (withdrawn && event.type === "model_changed" && session.model?.id === "claude-opus-5-5") {
						undoSwitched.resolve();
					}
				});
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				session.agent.clearSteeringQueue();
				withdrawn = true;
				steerWithdrawn.resolve();
				await undoSwitched.promise;
				// While the undo awaits, the user picks a thinking level.
				session.setThinkingLevel(ThinkingLevel.Medium);
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchLowerAndWait],
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(finalModelId).toBe("claude-opus-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.Medium);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-opus-5-5");
	}, 60_000);

	it("a model the user picks while a withdrawn steer's model undo awaits gets no retry-fallback state", async () => {
		using dir = TempDir.createSync("@pi-run-start-user-model-during-undo-");
		await Bun.write(dir.join("models.yml"), threeClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const steerWithdrawn = Promise.withResolvers<void>();
		const undoSwitched = Promise.withResolvers<void>();
		const switchToPrimaryAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					const opus = ctx.modelRegistry.find("anthropic", "claude-opus-5-5");
					if (!opus) throw new Error("Expected claude-opus-5-5");
					await pi.setModel(opus);
					handlerWaiting.resolve();
					await steerWithdrawn.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrawn = false;
		let fallbackBeforeSteer: boolean | undefined;
		let finalModelId: string | undefined;
		let fallbackAfterSteer: boolean | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				// Opus is in reserve: the usage fallback runs this turn on sonnet and arms the retry-fallback state.
				await session.prompt("task");
				fallbackBeforeSteer = session.servingModel?.isFallback;
				session.subscribe(event => {
					// The rollback's undo switches back to sonnet; the rest of the undo still awaits after this event.
					if (withdrawn && event.type === "model_changed" && session.model?.id === "claude-sonnet-5-5") {
						undoSwitched.resolve();
					}
				});
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				session.agent.clearSteeringQueue();
				withdrawn = true;
				steerWithdrawn.resolve();
				await undoSwitched.promise;
				// While the undo awaits, the user picks another model, as `/model` does.
				const haiku = session.modelRegistry.find("anthropic", "claude-haiku-5-5");
				if (!haiku) throw new Error("Expected claude-haiku-5-5");
				await session.setModel(haiku);
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
				fallbackAfterSteer = session.servingModel?.isFallback;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchToPrimaryAndWait],
				bindExtensions: true,
				settings: {
					"retry.enabled": false,
					"retry.modelFallback": true,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "auto",
					"retry.fallbackChains": { "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5-5"] },
				},
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async (_provider, opts) => {
						const inReserve = opts?.modelId === "claude-opus-5-5";
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(fallbackBeforeSteer).toBe(true);
		expect(finalModelId).toBe("claude-haiku-5-5");
		expect(fallbackAfterSteer).toBe(false);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-haiku-5-5");
	}, 60_000);

	it("a thinking level a rollback brings back onto a model the user picked meanwhile is fitted to that model", async () => {
		using dir = TempDir.createSync("@pi-run-start-restored-thinking-fitted-");
		await Bun.write(dir.join("models.yml"), threeClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const userDone = Promise.withResolvers<void>();
		const switchLowerAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					pi.setThinkingLevel(ThinkingLevel.Low);
					handlerWaiting.resolve();
					await userDone.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				// Haiku thinks at the handler's `low` but not at the `high` the rollback brings back: the user's switch
				// leaves the handler's level in place, and the rollback keeps the user's model.
				const haiku = session.modelRegistry.find("anthropic", "claude-haiku-5-5");
				if (!haiku) throw new Error("Expected claude-haiku-5-5");
				await session.setModel(haiku);
				session.agent.clearSteeringQueue();
				userDone.resolve();
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchLowerAndWait],
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(finalModelId).toBe("claude-haiku-5-5");
		expect(finalThinkingLevel).toBe(ThinkingLevel.Medium);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-haiku-5-5");
	}, 60_000);

	it("a thinking level the user sets while a withdrawn steer's model undo refreshes the model's metadata stays", async () => {
		using dir = TempDir.createSync("@pi-run-start-user-thinking-during-undo-refresh-");
		await Bun.write(dir.join("models.yml"), threeClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const steerWithdrawn = Promise.withResolvers<void>();
		const undoRefreshing = Promise.withResolvers<void>();
		const userWrote = Promise.withResolvers<void>();
		const switchRaiseAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					pi.setThinkingLevel(ThinkingLevel.Medium);
					handlerWaiting.resolve();
					await steerWithdrawn.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrawn = false;
		let finalModelId: string | undefined;
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("task");
				// The undo's switch back to haiku first refreshes haiku's metadata: hold it until the user has written.
				const registry = session.modelRegistry;
				const refresh = registry.refreshSelectedModelMetadata.bind(registry);
				vi.spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
					if (withdrawn && model.id === "claude-haiku-5-5") {
						undoRefreshing.resolve();
						await userWrote.promise;
					}
					return refresh(model);
				});
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				session.agent.clearSteeringQueue();
				withdrawn = true;
				steerWithdrawn.resolve();
				await undoRefreshing.promise;
				// The user picks `high` on sonnet; the undo then fits it to haiku, a write of the undo's own after the user's.
				session.setThinkingLevel(ThinkingLevel.High);
				userWrote.resolve();
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: ["anthropic", "claude-haiku-5-5"],
				extensions: [switchRaiseAndWait],
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(finalModelId).toBe("claude-haiku-5-5");
		// The user's `high`, fitted to haiku, not the `low` from before the steer.
		expect(finalThinkingLevel).toBe(ThinkingLevel.Medium);
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-haiku-5-5");
	}, 60_000);

	it("a model the user picks while a withdrawn steer's model undo refreshes the model's metadata stays", async () => {
		using dir = TempDir.createSync("@pi-run-start-user-model-during-undo-refresh-");
		await Bun.write(dir.join("models.yml"), threeClaudeModelsYml());
		const handlerWaiting = Promise.withResolvers<void>();
		const steerWithdrawn = Promise.withResolvers<void>();
		const undoRefreshing = Promise.withResolvers<void>();
		const userPicked = Promise.withResolvers<void>();
		const switchAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					const sonnet = ctx.modelRegistry.find("anthropic", "claude-sonnet-5-5");
					if (!sonnet) throw new Error("Expected claude-sonnet-5-5");
					await pi.setModel(sonnet);
					handlerWaiting.resolve();
					await steerWithdrawn.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let withdrawn = false;
		let finalModelId: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				await session.prompt("task");
				// The undo's switch back to opus first refreshes opus's metadata: hold it until the user has picked.
				const registry = session.modelRegistry;
				const refresh = registry.refreshSelectedModelMetadata.bind(registry);
				vi.spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
					if (withdrawn && model.id === "claude-opus-5-5") {
						undoRefreshing.resolve();
						await userPicked.promise;
					}
					return refresh(model);
				});
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerWaiting.promise;
				session.agent.clearSteeringQueue();
				withdrawn = true;
				steerWithdrawn.resolve();
				await undoRefreshing.promise;
				// While the undo waits for opus's metadata, the user picks haiku, as `/model` does.
				const haiku = session.modelRegistry.find("anthropic", "claude-haiku-5-5");
				if (!haiku) throw new Error("Expected claude-haiku-5-5");
				await session.setModel(haiku);
				userPicked.resolve();
				await followUp;
				await session.waitForIdle();
				finalModelId = session.model?.id;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [switchAndWait],
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		expect(finalModelId).toBe("claude-haiku-5-5");
		expect(requests).toHaveLength(2);
		expect((requests[1] as MessagesRequest & { model?: string }).model).toBe("claude-haiku-5-5");
	}, 60_000);

	it("a thinking level the user sets before a withdrawn steer's handler sets its own is not rolled back", async () => {
		using dir = TempDir.createSync("@pi-run-start-user-thinking-before-handler-");
		await Bun.write(dir.join("models.yml"), twoClaudeModelsYml());
		const handlerStarted = Promise.withResolvers<void>();
		const userWrote = Promise.withResolvers<void>();
		const handlerWrote = Promise.withResolvers<void>();
		const steerWithdrawn = Promise.withResolvers<void>();
		const lowerAfterUserAndWait: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => {
				if (event.reason === "prompt" && event.prompt.includes("steer withdrawn while its handlers await")) {
					handlerStarted.resolve();
					await userWrote.promise;
					pi.setThinkingLevel(ThinkingLevel.Low);
					handlerWrote.resolve();
					await steerWithdrawn.promise;
				}
				return { systemPrompt: [...event.systemPrompt, GUIDE] };
			});
		};
		let finalThinkingLevel: ThinkingLevel | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("task");
				session.agent.steer({
					role: "user",
					content: [{ type: "text", text: "steer withdrawn while its handlers await" }],
					timestamp: Date.now(),
				});
				const followUp = session.followUp("plain follow-up behind the withdrawn steer");
				await handlerStarted.promise;
				// The user writes the thinking level after the preparation began and before the handler's own write.
				session.setThinkingLevel(ThinkingLevel.Medium);
				userWrote.resolve();
				await handlerWrote.promise;
				session.agent.clearSteeringQueue();
				steerWithdrawn.resolve();
				await followUp;
				await session.waitForIdle();
				finalThinkingLevel = session.thinkingLevel;
			},
			{
				model: ["anthropic", "claude-opus-5-5"],
				extensions: [lowerAfterUserAndWait],
				bindExtensions: true,
				settings: { "retry.enabled": false, "retry.usageAwareFallback": false },
			},
		);

		// Not every write since the preparation began was its own: the rollback does not bring `high` back.
		expect(finalThinkingLevel).toBe(ThinkingLevel.Low);
		expect(requests).toHaveLength(2);
	}, 60_000);

	it("step 4 does not reuse a ready flag from a steer the queue gate vetoed, in an IRC-wake run", async () => {
		using dir = TempDir.createSync("@pi-run-start-gate-vetoed-steer-irc-wake-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sessionRef: AgentSession | undefined;
		let finalError: string | undefined;
		const { requests } = await runProcess(
			dir,
			undefined,
			async session => {
				sessionRef = session;
				const vetoedSteer = {
					role: "user" as const,
					content: [{ type: "text" as const, text: "a steer the queue gate vetoes" }],
					timestamp: Date.now(),
				};
				session.agent.steer(vetoedSteer);
				session.agent.queuedMessageGate = {
					claim: (_queue, candidates) => candidates.filter(candidate => candidate === vetoedSteer),
					release: () => {},
				};
				await session.deliverIrcMessage({
					id: "irc-gate-vetoed-steer",
					from: "Peer",
					to: session.getAgentId() ?? MAIN_AGENT_ID,
					body: "ping",
					ts: Date.now(),
				});
				await session.waitForIdle();
				finalError = session.agent.state.error;
			},
			{
				settings: {
					"retry.enabled": false,
					"retry.usageAwareFallback": true,
					"retry.usageReservePolicy": "fail-closed",
					"retry.modelFallback": false,
				},
				// Healthy while the steer is queued, as at the dequeue check before the gate vetoes it; in reserve after.
				setupAuth: authStorage => {
					vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
						const inReserve = (sessionRef?.agent.peekSteeringQueue().length ?? 0) === 0;
						const report: ModelUsageHealth = {
							state: inReserve ? "reserve" : "healthy",
							accounts: [
								{
									credentialId: 1,
									credentialType: "api_key",
									selected: true,
									state: inReserve ? "reserve" : "healthy",
									remainingFraction: inReserve ? 0.05 : 0.8,
								},
							],
						};
						return report;
					});
				},
			},
		);

		expect(requests).toHaveLength(0);
		expect(finalError).toContain("reserve policy is fail-closed");
	}, 60_000);

	describe("a refused run whose preparation can switch the model leaves an error turn that reaches no later request", () => {
		const REFUSAL_SETTINGS = {
			"retry.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": "fail-closed",
			"retry.modelFallback": false,
		};
		const FOLLOW_UP = "a follow-up queued while the account is in reserve";

		/** Usage health that reads `state.reserve` at each check. */
		function healthOf(state: { reserve: boolean }): (authStorage: AuthStorage) => void {
			return authStorage => {
				vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
					const level = state.reserve ? "reserve" : "healthy";
					const report: ModelUsageHealth = {
						state: level,
						accounts: [
							{
								credentialId: 1,
								credentialType: "api_key",
								selected: true,
								state: level,
								remainingFraction: state.reserve ? 0.05 : 0.8,
							},
						],
					};
					return report;
				});
			};
		}

		/** An overload the provider asks not to retry at the transport, which the session's retry retries. */
		function overloaded(): Response {
			return Response.json(
				{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
				{ status: 529, headers: { "x-should-retry": "false" } },
			);
		}

		/** What the provider reads of a request: all of it but its metadata and cache breakpoints. */
		function sent(request: MessagesRequest | undefined): string {
			if (!request) throw new Error("Expected the request");
			return JSON.stringify(request, function (this: unknown, key, inner) {
				return key === "cache_control" || (this === request && key === "metadata") ? undefined : inner;
			});
		}

		/** The refusal error turns a session holds. */
		function refusals(session: AgentSession): number {
			return session.messages.filter(
				message =>
					message.role === "assistant" &&
					message.stopReason === "error" &&
					message.errorMessage?.startsWith("Usage preflight blocked") === true,
			).length;
		}

		/**
		 * A failed prompt, then a manual retry whose run fails again: with `refuse`, the usage check refuses the automatic
		 * retry that failure schedules after its wake; without it, the retry's wait is cancelled, so no refused run is
		 * left. Then the next prompt, live and after a reopen.
		 */
		async function automaticRetryAfterItsPreparationEnded(dir: TempDir, refuse: boolean) {
			const health = { reserve: false };
			let refused = 0;
			let retryEnd: string | undefined;
			const live = await runProcess(
				dir,
				undefined,
				async session => {
					await session.prompt("task");
					cfgRetryEnabled.override(session.settings, true);
					const ended = Promise.withResolvers<void>();
					session.subscribe(event => {
						// No event marks the start of the retry's wait, which begins once this event is out: the next
						// macrotask cancels it, and the long wait below keeps it from ending first.
						if (event.type === "auto_retry_start" && !refuse) setTimeout(() => session.abortRetry(), 0);
						if (event.type === "auto_retry_end") {
							retryEnd = event.finalError;
							ended.resolve();
						}
					});
					expect(await session.retry()).toBe(true);
					await ended.promise;
					await session.waitForIdle();
					refused = refusals(session);
					health.reserve = false;
					await session.prompt("next");
				},
				{
					reply: turn => {
						if (turn === 2) health.reserve = refuse;
						return turn === 1 ? emptyRateLimit() : turn === 2 ? overloaded() : answer(turn);
					},
					settings: { ...REFUSAL_SETTINGS, "retry.baseDelayMs": refuse ? 1 : 30_000 },
					setupAuth: healthOf(health),
				},
			);
			const reopened = await runProcess(
				dir,
				live.sessionFile,
				async session => {
					await session.prompt("after reopen");
				},
				{
					settings: REFUSAL_SETTINGS,
					setupAuth: healthOf(health),
				},
			);
			return { live: live.requests, reopened: reopened.requests, refused, retryEnd };
		}

		/**
		 * A prompt, then a follow-up, the user's or the agent's own: with `refuse`, queued while the account is in
		 * reserve, so the usage check refuses its run after its preparation (the user follow-up's own, or the agent-only
		 * batch's wake); without it, the same message is added to the transcript with no run. Then the next prompt, live
		 * and after a reopen.
		 */
		async function followUpDrain(dir: TempDir, refuse: boolean, agentOnly: boolean) {
			const health = { reserve: false };
			let refused = 0;
			const live = await runProcess(
				dir,
				undefined,
				async session => {
					await session.prompt("task");
					if (refuse) {
						health.reserve = true;
						await session.followUp(FOLLOW_UP, undefined, agentOnly ? { synthetic: true } : undefined);
						await session.waitForIdle();
						refused = refusals(session);
						health.reserve = false;
					} else {
						const content = [{ type: "text" as const, text: FOLLOW_UP }];
						const message: AgentMessage = agentOnly
							? { role: "developer", content, attribution: "agent", timestamp: Date.now(), synthetic: true }
							: { role: "user", content, timestamp: Date.now() };
						session.agent.appendMessage(message);
						session.sessionManager.appendMessage(message);
					}
					await session.prompt("next");
				},
				{ settings: REFUSAL_SETTINGS, setupAuth: healthOf(health) },
			);
			const reopened = await runProcess(
				dir,
				live.sessionFile,
				async session => {
					await session.prompt("after reopen");
				},
				{
					settings: REFUSAL_SETTINGS,
					setupAuth: healthOf(health),
				},
			);
			return { live: live.requests, reopened: reopened.requests, refused };
		}

		it("an automatic retry after its turn's preparation ended, with a before_agent_start handler", async () => {
			using dir = TempDir.createSync("@pi-run-start-refused-retry-reaches-no-request-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const withRefusal = await automaticRetryAfterItsPreparationEnded(dir, true);
			const without = await automaticRetryAfterItsPreparationEnded(dir, false);

			expect(withRefusal.refused).toBe(1);
			expect(withRefusal.retryEnd).toStartWith("Retry continuation failed locally: Usage preflight blocked");
			expect(without.refused).toBe(0);
			expect(without.retryEnd).toBe("Retry cancelled");
			expect(withRefusal.live).toHaveLength(3);
			expect(without.live).toHaveLength(3);
			expect(sent(withRefusal.live[2])).toBe(sent(without.live[2]));
			expect(sent(withRefusal.reopened[0])).toBe(sent(without.reopened[0]));
		}, 60_000);

		it("a drain of a user follow-up, with a before_agent_start handler", async () => {
			using dir = TempDir.createSync("@pi-run-start-refused-follow-up-reaches-no-request-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const withRefusal = await followUpDrain(dir, true, false);
			const without = await followUpDrain(dir, false, false);

			expect(withRefusal.refused).toBe(1);
			expect(without.refused).toBe(0);
			expect(withRefusal.live).toHaveLength(2);
			expect(without.live).toHaveLength(2);
			expect(sent(withRefusal.live[1])).toBe(sent(without.live[1]));
			expect(sent(withRefusal.reopened[0])).toBe(sent(without.reopened[0]));
		}, 60_000);

		it("a drain of agent-only follow-ups outside a turn, with a before_agent_start handler", async () => {
			using dir = TempDir.createSync("@pi-run-start-refused-agent-note-reaches-no-request-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const withRefusal = await followUpDrain(dir, true, true);
			const without = await followUpDrain(dir, false, true);

			expect(withRefusal.refused).toBe(1);
			expect(without.refused).toBe(0);
			expect(withRefusal.live).toHaveLength(2);
			expect(without.live).toHaveLength(2);
			expect(sent(withRefusal.live[1])).toBe(sent(without.live[1]));
			expect(sent(withRefusal.reopened[0])).toBe(sent(without.reopened[0]));
		}, 60_000);
	});
	describe("a refused continuation whose only before_agent_start handler is the marked built-in matches main's pre-dispatch refusal", () => {
		const PRE_SETTINGS = {
			"retry.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.usageAwareFallback": true,
			"retry.usageReservePolicy": "fail-closed",
			"retry.modelFallback": false,
		};

		type QueueState = "empty" | "steer" | "followUp";

		function userMessage(text: string): AgentMessage {
			return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
		}

		function queueForCell(session: AgentSession, queue: QueueState): void {
			if (queue === "steer") session.agent.steer(userMessage("queued user steer"));
			else if (queue === "followUp") session.agent.followUp(userMessage("queued user follow-up"));
		}

		function healthOf(state: { reserve: boolean }, onCheck?: () => void): (authStorage: AuthStorage) => void {
			return authStorage => {
				vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
					onCheck?.();
					const level = state.reserve ? "reserve" : "healthy";
					const report: ModelUsageHealth = {
						state: level,
						accounts: [
							{
								credentialId: 1,
								credentialType: "api_key",
								selected: true,
								state: level,
								remainingFraction: state.reserve ? 0.05 : 0.8,
							},
						],
					};
					return report;
				});
			};
		}

		function overloaded(): Response {
			return Response.json(
				{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
				{ status: 529, headers: { "x-should-retry": "false" } },
			);
		}

		function refusalTurnsIn(messages: readonly AgentMessage[]): number {
			return messages.filter(
				message =>
					message.role === "assistant" &&
					message.stopReason === "error" &&
					message.errorMessage?.startsWith("Usage preflight blocked") === true,
			).length;
		}

		function persistedRefusalTurns(session: AgentSession): number {
			return refusalTurnsIn(
				session.sessionManager.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
			);
		}

		function assertQueuePreserved(session: AgentSession, queue: QueueState): void {
			if (queue === "steer") {
				expect(session.agent.peekSteeringQueue().some(m => m.role === "user")).toBe(true);
			} else if (queue === "followUp") {
				expect(session.agent.peekFollowUpQueue().some(m => m.role === "user")).toBe(true);
			}
		}

		it("C1 2b: automatic retry inside an open prompt turn with a user steer queued refuses before dispatch", async () => {
			using dir = TempDir.createSync("@pi-run-start-pre-c1-2b-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const health = { reserve: false };
			let retryStarted = false;
			let recording = false;
			const eventsAfterRetryStart: string[] = [];
			let retryEnd: string | undefined;
			let stateRefusals = -1;
			let entryRefusals = -1;
			let steerKept = false;
			let hadBuiltIn = false;

			const { requests } = await runProcess(
				dir,
				undefined,
				async session => {
					hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
					session.subscribe(event => {
						if (event.type === "auto_retry_start") {
							health.reserve = true;
							queueForCell(session, "steer");
							retryStarted = true;
							return;
						}
						if (event.type === "auto_retry_end") {
							retryEnd = event.finalError;
							return;
						}
						if (retryStarted && !recording && event.type === "agent_end") {
							recording = true;
							return;
						}
						if (
							recording &&
							(event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end")
						) {
							eventsAfterRetryStart.push(event.type);
						}
					});
					await session.prompt("task");
					await session.waitForIdle();
					stateRefusals = refusalTurnsIn(session.messages);
					entryRefusals = persistedRefusalTurns(session);
					steerKept = session.agent.peekSteeringQueue().some(m => m.role === "user");
				},
				{
					extensions: [],
					reply: turn => (turn === 1 ? overloaded() : answer(turn)),
					settings: { ...PRE_SETTINGS, "retry.enabled": true },
					setupAuth: healthOf(health),
				},
			);

			expect(hadBuiltIn).toBe(true);
			expect(requests).toHaveLength(1);
			expect(eventsAfterRetryStart).toEqual([]);
			expect(retryEnd).toStartWith("Retry continuation failed locally: Usage preflight blocked");
			expect(stateRefusals).toBe(0);
			expect(entryRefusals).toBe(0);
			expect(steerKept).toBe(true);
		}, 60_000);

		it.each(["empty", "steer", "followUp"] as const)(
			"C2 2%s: automatic retry after its turn ended refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-run-start-pre-c2-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				let retryStarted = false;
				let recording = false;
				const eventsAfterRetryStart: string[] = [];
				let retryEnd: string | undefined;
				let stateRefusals = -1;
				let entryRefusals = -1;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async session => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						cfgRetryEnabled.override(session.settings, true);
						const ended = Promise.withResolvers<void>();
						session.subscribe(event => {
							if (event.type === "auto_retry_start") {
								health.reserve = true;
								queueForCell(session, queue);
								retryStarted = true;
								return;
							}
							if (event.type === "auto_retry_end") {
								retryEnd = event.finalError;
								ended.resolve();
								return;
							}
							if (retryStarted && !recording && event.type === "agent_end") {
								recording = true;
								return;
							}
							if (
								recording &&
								(event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end")
							) {
								eventsAfterRetryStart.push(event.type);
							}
						});
						expect(await session.retry()).toBe(true);
						await ended.promise;
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						reply: turn => (turn === 1 ? emptyRateLimit() : turn === 2 ? overloaded() : answer(turn)),
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requests).toHaveLength(2);
				expect(eventsAfterRetryStart).toEqual([]);
				expect(retryEnd).toStartWith("Retry continuation failed locally: Usage preflight blocked");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it.each(["empty", "steer", "followUp"] as const)(
			"C3 2%s: manual retry while idle refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-run-start-pre-c3-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				const events: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let stateRefusals = -1;
				let entryRefusals = -1;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async session => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						health.reserve = true;
						queueForCell(session, queue);
						session.subscribe(event => {
							if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
								events.push(event.type);
							}
						});
						expect(await session.retry()).toBe(true);
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requests).toHaveLength(1);
				expect(events).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it.each(["empty", "steer", "followUp"] as const)(
			"C4 2%s: bare resume while idle refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-run-start-pre-c4-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				const events: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let stateRefusals = -1;
				let entryRefusals = -1;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async session => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						health.reserve = true;
						// Queue right when prepareResume() strips the cut-off assistant turn so resume() takes the bare
						// manual-continue path (not interrupt-and-send) while the scheduled continue still sees the queue.
						const replace = session.agent.replaceMessages.bind(session.agent);
						session.agent.replaceMessages = messages => {
							replace(messages);
							queueForCell(session, queue);
						};
						session.subscribe(event => {
							if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
								events.push(event.type);
							}
						});
						await session.resume();
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requests).toHaveLength(1);
				expect(events).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it("C5 2b: empty-reply continuation inside an open prompt turn with a user steer queued refuses before dispatch", async () => {
			using dir = TempDir.createSync("@pi-run-start-pre-c5-2b-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const health = { reserve: false };
			let emptyStopScheduled = false;
			let recording = false;
			const eventsAfterEmptyStop: string[] = [];
			const warnings: string[] = [];
			const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
				warnings.push(message);
			});
			cleanups.push(() => warn.mockRestore());
			let requestsAtEmptyStop = 0;
			let stateRefusals = -1;
			let entryRefusals = -1;
			let hadBuiltIn = false;

			const { requests } = await runProcess(
				dir,
				undefined,
				async (session, _nextRequest, reqs) => {
					hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
					// Arm reserve and queue the steer right when #handleEmptyAssistantStop appends its developer
					// reminder, immediately before it schedules empty-stop-retry.
					const append = session.agent.appendMessage.bind(session.agent);
					session.agent.appendMessage = message => {
						append(message);
						if (!emptyStopScheduled && message.role === "developer" && message.attribution === "agent") {
							health.reserve = true;
							queueForCell(session, "steer");
							requestsAtEmptyStop = reqs.length;
							emptyStopScheduled = true;
						}
					};
					session.subscribe(event => {
						if (emptyStopScheduled && !recording && event.type === "agent_end") {
							recording = true;
							return;
						}
						if (
							recording &&
							(event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end")
						) {
							eventsAfterEmptyStop.push(event.type);
						}
					});
					await session.prompt("task");
					await session.waitForIdle();
					stateRefusals = refusalTurnsIn(session.messages);
					entryRefusals = persistedRefusalTurns(session);
					assertQueuePreserved(session, "steer");
				},
				{
					extensions: [],
					// Returning empty on every provider attempt lets Anthropic's transport empty-completion retry exhaust
					// and hand the empty assistant turn to #handleEmptyAssistantStop.
					reply: turn => emptyAssistantStop(turn),
					settings: PRE_SETTINGS,
					setupAuth: healthOf(health),
				},
			);

			expect(hadBuiltIn).toBe(true);
			expect(requestsAtEmptyStop).toBeGreaterThanOrEqual(1);
			expect(requests).toHaveLength(requestsAtEmptyStop);
			expect(eventsAfterEmptyStop).toEqual([]);
			expect(warnings).toContain("agent.continue failed after scheduling");
			expect(stateRefusals).toBe(0);
			expect(entryRefusals).toBe(0);
		}, 60_000);

		it.each(["empty", "followUp"] as const)(
			"C5 2%s: empty-reply continuation outside a prompt turn refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-run-start-pre-c5-out-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				let emptyStopScheduled = false;
				let recording = false;
				const eventsAfterEmptyStop: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let requestsAtEmptyStop = 0;
				let stateRefusals = -1;
				let entryRefusals = -1;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async (session, _nextRequest, reqs) => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						const append = session.agent.appendMessage.bind(session.agent);
						session.agent.appendMessage = message => {
							append(message);
							if (!emptyStopScheduled && message.role === "developer" && message.attribution === "agent") {
								health.reserve = true;
								queueForCell(session, queue);
								requestsAtEmptyStop = reqs.length;
								emptyStopScheduled = true;
							}
						};
						session.subscribe(event => {
							if (emptyStopScheduled && !recording && event.type === "agent_end") {
								recording = true;
								return;
							}
							if (
								recording &&
								(event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end")
							) {
								eventsAfterEmptyStop.push(event.type);
							}
						});
						expect(await session.retry()).toBe(true);
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						reply: turn => (turn === 1 ? emptyRateLimit() : emptyAssistantStop(turn)),
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requestsAtEmptyStop).toBeGreaterThanOrEqual(2);
				expect(requests).toHaveLength(requestsAtEmptyStop);
				expect(eventsAfterEmptyStop).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it.each(["empty", "steer", "followUp"] as const)(
			"C6 2%s: ask re-answer continuation while idle refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-run-start-pre-c6-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				const events: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let stateRefusals = -1;
				let entryRefusals = -1;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async session => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						// Mirror a committed `/tree` ask re-answer leaf: a user/toolResult tail ready for continue().
						session.agent.appendMessage({
							role: "toolResult",
							toolCallId: "ask_1",
							toolName: "ask",
							content: [{ type: "text", text: "re-answered" }],
							isError: false,
							timestamp: Date.now(),
						});
						health.reserve = true;
						queueForCell(session, queue);
						session.subscribe(event => {
							if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
								events.push(event.type);
							}
						});
						session.resumeAfterAskReanswer();
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requests).toHaveLength(1);
				expect(events).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it.each([
			{ cell: "C7 2b", agentOnly: true, withSteer: true },
			{ cell: "C7 2c", agentOnly: true, withSteer: false },
			{ cell: "C8 2b", agentOnly: false, withSteer: true },
			{ cell: "C8 2c", agentOnly: false, withSteer: false },
		] as const)(
			"$cell: queued-message drain refuses before dispatch and blocks further draining",
			async ({ agentOnly, withSteer }) => {
				using dir = TempDir.createSync(`@pi-run-start-pre-${agentOnly ? "c7" : "c8"}-${withSteer ? "b" : "c"}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				const events: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let stateRefusals = -1;
				let entryRefusals = -1;
				let steeringAfter = 0;
				let followUpsAfter = 0;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async session => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt("task");
						health.reserve = true;
						session.subscribe(event => {
							if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
								events.push(event.type);
							}
						});
						if (withSteer) session.agent.steer(userMessage("queued user steer"));
						await session.followUp(
							agentOnly ? "queued agent follow-up" : "queued user follow-up",
							undefined,
							agentOnly ? { synthetic: true } : undefined,
						);
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						steeringAfter = session.agent.peekSteeringQueue().length;
						followUpsAfter = session.agent.peekFollowUpQueue().length;
						// Drain must stay blocked after the refusal even once the account returns to healthy and an idle
						// drain check runs without a new explicit message clearing the block.
						health.reserve = false;
						await session.withQueueDrainPaused(async () => {});
						await session.waitForIdle();
					},
					{
						extensions: [],
						settings: PRE_SETTINGS,
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requests).toHaveLength(1);
				expect(events).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
				expect(steeringAfter).toBe(withSteer ? 1 : 0);
				expect(followUpsAfter).toBe(1);
			},
			60_000,
		);

		it.each(["steer", "followUp"] as const)(
			"C9 2%s: compaction-queued-message refuses before dispatch",
			async queue => {
				using dir = TempDir.createSync(`@pi-run-start-pre-c9-${queue}-`);
				await Bun.write(dir.join("models.yml"), gatewayModelsYml());
				const health = { reserve: false };
				let recording = false;
				const eventsAfterCompaction: string[] = [];
				const warnings: string[] = [];
				const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
					warnings.push(message);
				});
				cleanups.push(() => warn.mockRestore());
				let stateRefusals = -1;
				let entryRefusals = -1;
				let requestsBeforeCompactionEnd = 0;
				let hadBuiltIn = false;

				const { requests } = await runProcess(
					dir,
					undefined,
					async (session, _nextRequest, reqs) => {
						hadBuiltIn = session.extensionRunner?.hasHandlers("before_agent_start") ?? false;
						await session.prompt(`first task ${"context ".repeat(600)}`);
						await session.prompt("second task");
						session.subscribe(event => {
							if (event.type === "auto_compaction_start") {
								queueForCell(session, queue);
								return;
							}
							if (event.type === "auto_compaction_end") {
								health.reserve = true;
								requestsBeforeCompactionEnd = reqs.length;
								recording = true;
								return;
							}
							if (
								recording &&
								(event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end")
							) {
								eventsAfterCompaction.push(event.type);
							}
						});
						await session.runIdleCompaction();
						await session.waitForIdle();
						stateRefusals = refusalTurnsIn(session.messages);
						entryRefusals = persistedRefusalTurns(session);
						assertQueuePreserved(session, queue);
					},
					{
						extensions: [],
						settings: {
							...PRE_SETTINGS,
							"compaction.enabled": true,
							"compaction.methodOrder": ["soft"],
							"compaction.keepRecentTokens": 1,
							"compaction.thresholdTokens": 1_000_000,
						},
						setupAuth: healthOf(health),
					},
				);

				expect(hadBuiltIn).toBe(true);
				expect(requestsBeforeCompactionEnd).toBeGreaterThanOrEqual(2);
				expect(requests).toHaveLength(requestsBeforeCompactionEnd);
				expect(eventsAfterCompaction).toEqual([]);
				expect(warnings).toContain("agent.continue failed after scheduling");
				expect(stateRefusals).toBe(0);
				expect(entryRefusals).toBe(0);
			},
			60_000,
		);

		it("Q0 (C7 1a / C8 1a): a queued-only drain whose queue empties during pre-dispatch awaits still refuses before dispatch, as main does", async () => {
			using dir = TempDir.createSync("@pi-run-start-pre-q0-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			const health = { reserve: false };
			let healthChecksWhileReserve = 0;
			const events: string[] = [];
			const warnings: string[] = [];
			const warn = vi.spyOn(logger, "warn").mockImplementation((message: string) => {
				warnings.push(message);
			});
			cleanups.push(() => warn.mockRestore());

			const { requests } = await runProcess(
				dir,
				undefined,
				async session => {
					await session.prompt("task");
					health.reserve = true;
					session.subscribe(event => {
						if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
							events.push(event.type);
						}
					});
					// Deterministic Q0 race: #scheduleQueuedMessageDrain checks hasQueuedMessages() once to schedule, then
					// shouldContinue() checks it once synchronously before #runAgentContinue awaits
					// maybeRestoreRetryFallbackPrimary(). Clearing the queue on a microtask queued during that second
					// check empties the queue before #runAgentContinue reaches #continuationKeepsModel.
					const hasQueued = session.agent.hasQueuedMessages.bind(session.agent);
					let hasQueuedCalls = 0;
					session.agent.hasQueuedMessages = () => {
						hasQueuedCalls++;
						if (hasQueuedCalls === 2) queueMicrotask(() => session.agent.clearAllQueues());
						return hasQueued();
					};
					await session.followUp("ephemeral follow-up");
					await session.waitForIdle();
				},
				{
					extensions: [],
					settings: PRE_SETTINGS,
					setupAuth: healthOf(health, () => {
						if (health.reserve) healthChecksWhileReserve++;
					}),
				},
			);

			expect(requests).toHaveLength(1);
			expect(events).toEqual([]);
			expect(healthChecksWhileReserve).toBeGreaterThanOrEqual(1);
			expect(warnings).toContain("agent.continue failed after scheduling");
		}, 60_000);

		it("calling beginDispose while the pre-dispatch usage check awaits skips the continuation, as main does", async () => {
			using dir = TempDir.createSync("@pi-run-start-pre-begin-dispose-");
			await Bun.write(dir.join("models.yml"), gatewayModelsYml());
			let sessionRef: AgentSession | undefined;
			let disposeOnNextCheck = false;
			const events: string[] = [];

			const { requests } = await runProcess(
				dir,
				undefined,
				async session => {
					sessionRef = session;
					await session.prompt("task");
					session.subscribe(event => {
						if (event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") {
							events.push(event.type);
						}
					});
					disposeOnNextCheck = true;
					expect(await session.retry()).toBe(true);
					await session.waitForIdle();
				},
				{
					extensions: [],
					reply: turn => (turn === 1 ? emptyRateLimit() : answer(turn)),
					settings: PRE_SETTINGS,
					setupAuth: authStorage => {
						vi.spyOn(authStorage.health, "model").mockImplementation(async () => {
							if (disposeOnNextCheck) {
								disposeOnNextCheck = false;
								sessionRef?.beginDispose();
							}
							const report: ModelUsageHealth = {
								state: "healthy",
								accounts: [
									{
										credentialId: 1,
										credentialType: "api_key",
										selected: true,
										state: "healthy",
										remainingFraction: 0.8,
									},
								],
							};
							return report;
						});
					},
				},
			);

			expect(requests).toHaveLength(1);
			expect(events).toEqual([]);
		}, 60_000);
	});
});

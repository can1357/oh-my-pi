/**
 * A reply's settle work (`TurnRecovery.onAssistantSettledSuccessfully`) runs after the session's `message_end`
 * notifications and the reply's write, and the agent loop waits for neither. A reply can therefore settle after the
 * run went on to a newer request, met a 429 and began a retry attempt. If that late settle closes the saga, the
 * attempt's scheduled continuation finds no saga (`shouldContinue` reads the attempt count) and is skipped: no retry
 * is sent, the older reply stays the prompt's last reply, and `auto_retry_end` reports success for it.
 *
 * Each row holds one reply in an extension's `message_end` handler until the retry is under way, then lets it go and
 * asserts the retry still runs and the saga ends once, on the retry's own answer. Most rows hold a tool-call reply;
 * one holds a text reply while a follow-up queued from the hold takes the run to its next request.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { logger } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const SOURCE = "retry-saga-late-settle-test";

const RATE_LIMITED: MockResponse = {
	stopReason: "error",
	errorMessage:
		'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}} retry-after-ms=5',
};
const TOOL_CALL: MockResponse = { content: [{ type: "toolCall", name: "noop", arguments: {} }] };
const DONE: MockResponse = { content: ["Done."] };

const NOOP = {
	name: "noop",
	label: "Noop",
	description: "Does nothing",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
};

/** Where the held reply is let go; `watchdog` means the release point never came. */
type Release = "retry-start" | "retry-scheduled" | "watchdog";

/**
 * How long a hold waits for its release point before it lets go on its own, failing the row instead of hanging it.
 * Each row runs in well under 1 s here, and a release point that never comes is a fault.
 */
const WATCHDOG_MS = 2_000;

/** Whether `message` is an assistant reply that asks for a tool. */
function asksForTool(message: { role?: string; content?: unknown } | undefined): boolean {
	const content = message?.content;
	return (
		message?.role === "assistant" &&
		Array.isArray(content) &&
		content.some(block => typeof block === "object" && block !== null && "type" in block && block.type === "toolCall")
	);
}

describe("a reply that settles after a newer retry attempt began", () => {
	let kit: LeanSessionKit | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		unregisterCustomApis(SOURCE);
		await kit?.[Symbol.asyncDispose]();
		kit = undefined;
	});

	/**
	 * Runs one prompt whose replies, by request, are `replies`. With `release` set, an extension's `message_end`
	 * handler holds the first tool-call reply until the `releaseAt`-th retry reaches `release`. With `followUp` set, it
	 * holds the first reply, whatever it is, and queues a follow-up so the run goes on to a new request.
	 */
	async function run(
		replies: MockResponse[],
		release?: Exclude<Release, "watchdog">,
		releaseAt = 1,
		followUp = false,
	) {
		registerMockApi(SOURCE);
		let requests = 0;
		const model = createMockModel({
			provider: "anthropic",
			id: "claude-late-settle",
			handler: () => replies[requests++] ?? DONE,
		});
		const settings = Settings.isolated({
			"retry.enabled": true,
			"retry.maxRetries": 3,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 10,
			"retry.modelFallback": false,
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		kit = new LeanSessionKit("pi-late-settle-", {
			keys: ["anthropic"],
			registry: (authStorage, modelsPath) => new ModelRegistry(authStorage, modelsPath, { settings }),
		});

		const hold: { startedAtRequests?: number; releasedBy?: Release } = {};
		const gate = Promise.withResolvers<void>();
		const letGo = (by: Release) => {
			if (hold.releasedBy !== undefined) return;
			if (hold.startedAtRequests === undefined && by !== "watchdog") return;
			hold.releasedBy = by;
			gate.resolve();
		};
		let held = false;
		const session: AgentSession = await kit.start({
			model,
			getApiKey: async () => "test-key",
			settings,
			cacheWarming: "off",
			customTools: [NOOP],
			extensions:
				release === undefined
					? []
					: [
							pi => {
								pi.on("message_end", async event => {
									if (held || event.message.role !== "assistant") return;
									if (!followUp && !asksForTool(event.message)) return;
									held = true;
									hold.startedAtRequests = requests;
									if (followUp) {
										session.agent.followUp({
											role: "user",
											content: [{ type: "text", text: "One more thing" }],
											timestamp: Date.now(),
										});
									}
									await gate.promise;
								});
							},
						],
		});

		let count = 0;
		if (release === "retry-start") {
			session.subscribe(event => {
				if (event.type === "auto_retry_start" && ++count === releaseAt) letGo(release);
			});
		} else if (release === "retry-scheduled") {
			const debug = logger.debug.bind(logger);
			vi.spyOn(logger, "debug").mockImplementation((message: string, context?: Record<string, unknown>) => {
				if (
					message === "agent.continue scheduled" &&
					context?.source === "automatic-retry" &&
					++count === releaseAt
				) {
					letGo(release);
				}
				return debug(message, context);
			});
		}
		const ends: { success: boolean; attempt: number; afterRequests: number }[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_end")
				ends.push({ success: event.success, attempt: event.attempt, afterRequests: requests });
		});
		const watchdog = release === undefined ? undefined : setTimeout(() => letGo("watchdog"), WATCHDOG_MS);
		try {
			await session.prompt("Run the tool, then answer");
			await session.waitForIdle();
		} finally {
			clearTimeout(watchdog);
		}
		const last = session.agent.state.messages.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		return { requests, stopReason: last?.stopReason, ends, hold };
	}

	for (const release of ["retry-start", "retry-scheduled"] as const) {
		it(`the tool-call reply before a 429, let go at the retry's ${release}: the retry runs and its answer ends the saga`, async () => {
			const result = await run([TOOL_CALL, RATE_LIMITED, DONE], release);

			expect(result).toEqual({
				requests: 3,
				stopReason: "stop",
				ends: [{ success: true, attempt: 1, afterRequests: 3 }],
				// The handler held the tool-call reply from its own request until the retry was under way.
				hold: { startedAtRequests: 1, releasedBy: release },
			});
		});

		it(`a retry's own tool-call reply, let go at the next 429's retry ${release}: the saga goes on to its second attempt`, async () => {
			const result = await run([RATE_LIMITED, TOOL_CALL, RATE_LIMITED, DONE], release, 2);

			expect(result).toEqual({
				requests: 4,
				stopReason: "stop",
				ends: [{ success: true, attempt: 2, afterRequests: 4 }],
				hold: { startedAtRequests: 2, releasedBy: release },
			});
		});
	}

	it("a text reply before a queued follow-up's 429, let go at the retry's start: the retry runs and its answer ends the saga", async () => {
		const result = await run([{ content: ["First answer."] }, RATE_LIMITED, DONE], "retry-start", 1, true);

		expect(result).toEqual({
			requests: 3,
			stopReason: "stop",
			ends: [{ success: true, attempt: 1, afterRequests: 3 }],
			hold: { startedAtRequests: 1, releasedBy: "retry-start" },
		});
	});

	it("control: with nothing held, the retry runs and its answer ends the saga", async () => {
		const result = await run([TOOL_CALL, RATE_LIMITED, DONE]);

		expect(result).toEqual({
			requests: 3,
			stopReason: "stop",
			ends: [{ success: true, attempt: 1, afterRequests: 3 }],
			hold: {},
		});
	});
});

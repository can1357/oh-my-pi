/**
 * An abort during a TTSR interrupt's retry delay must not leave abortPending latched.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentOptions } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, isSilentAbort } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const UNWRAP = "let val = result.unwrap(";
const TTSR_RETRY_DELAY_MS = 50;
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const originalSchedulerWait = scheduler.wait.bind(scheduler);

let sharedDir: string;
let sharedAuthStorage: AuthStorage;
let sharedModelRegistry: ModelRegistry;
let session: AgentSession | undefined;

beforeAll(async () => {
	sharedDir = path.join(os.tmpdir(), `pi-ttsr-latch-${Snowflake.next()}`);
	fs.mkdirSync(sharedDir, { recursive: true });
	sharedAuthStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
	sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
	sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir, "models.yml"), {
		settings: Settings.isolated(),
	});
});

afterAll(() => {
	sharedAuthStorage.close();
	removeSyncWithRetries(sharedDir);
});

/** Set when `ttsr_triggered` fires; the next 50 ms `scheduler.wait` is the TTSR retry delay. */
let retryArmed = false;
let retryWaitStarted: PromiseWithResolvers<void>;

beforeEach(() => {
	retryArmed = false;
	retryWaitStarted = Promise.withResolvers<void>();
	// Hold the retry delay until abort; collapse other delays to a macrotask hop.
	vi.spyOn(scheduler, "wait").mockImplementation((delayMs, options) => {
		if (retryArmed && delayMs === TTSR_RETRY_DELAY_MS) {
			retryArmed = false;
			retryWaitStarted.resolve();
			const signal = options?.signal;
			const heldRetry = Promise.withResolvers<void>();
			if (signal?.aborted) {
				heldRetry.reject(signal.reason);
			} else {
				signal?.addEventListener("abort", () => heldRetry.reject(signal.reason), { once: true });
			}
			return heldRetry.promise;
		}
		return originalSchedulerWait(0, options);
	});
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
	vi.restoreAllMocks();
	AsyncJobManager.resetForTests();
});

type Turn = (stream: AssistantMessageEventStream, signal: AbortSignal | undefined, context: Context) => void;

function scriptedAgent(turns: Turn[]): { agent: Agent; calls: { count: number } } {
	const calls = { count: 0 };
	const streamFn: AgentOptions["streamFn"] = (_model, context, options) => {
		const turn = turns[Math.min(calls.count++, turns.length - 1)]!;
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => turn(stream, options?.signal, context));
		return stream;
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: MODEL, systemPrompt: ["Test"], tools: [] },
		streamFn,
		convertToLlm,
	});
	return { agent, calls };
}

const msg = (text: string, stopReason: "stop" | "aborted" = "stop"): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "mock",
	usage: ZERO_USAGE,
	stopReason,
	timestamp: Date.now(),
});

/** Streams `text` and ends only when aborted. */
function abortableText(text: string): Turn {
	return (stream, signal) => {
		signal?.addEventListener(
			"abort",
			() => stream.push({ type: "error", reason: "aborted", error: msg(text, "aborted") }),
			{ once: true },
		);
		stream.push({ type: "start", partial: msg("") });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: msg(text) });
	};
}

const rulePath = "/tmp/no-unwrap.md";
const testRule: Rule = {
	name: "no-unwrap",
	path: rulePath,
	content: "Do not use .unwrap()",
	condition: ["\\.unwrap\\("],
	_source: { provider: "test", providerName: "test", path: rulePath, level: "project" },
};

function ttsr(): TtsrManager {
	const manager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 10,
	});
	manager.addRule(testRule);
	return manager;
}

/** Prompt that trips the TTSR interrupt, then abort while its retry task sits in the 50 ms delay. */
async function abortInsideTtsrRetryWindow(s: AgentSession): Promise<void> {
	const unsubscribe = s.subscribe(event => {
		if (event.type === "ttsr_triggered") retryArmed = true;
	});
	const prompt = s.prompt("Write some Rust code").catch(() => {});
	await retryWaitStarted.promise;
	// The interrupt is in flight and the retry task is waiting out its delay.
	expect(s.isTtsrAbortPending).toBe(true);
	await s.abort();
	await prompt;
	await s.waitForIdle();
	unsubscribe();
}

describe("TTSR abort latch", () => {
	it("clears abortPending when a user abort lands inside the TTSR retry delay", async () => {
		const { agent } = scriptedAgent([abortableText(UNWRAP), abortableText("unused")]);
		const s = new AgentSession({
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: sharedModelRegistry,
			agent,
			ttsrManager: ttsr(),
		});
		session = s;

		await abortInsideTtsrRetryWindow(s);

		expect(s.isStreaming).toBe(false);
		expect(s.isTtsrAbortPending).toBe(false);
	});

	it("does not stamp a later unrelated abort as a silent TTSR rewind", async () => {
		const secondTurnStreaming = Promise.withResolvers<void>();
		const { agent, calls } = scriptedAgent([abortableText(UNWRAP), abortableText("Plain answer without violations")]);
		const s = new AgentSession({
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: sharedModelRegistry,
			agent,
			ttsrManager: ttsr(),
		});
		session = s;

		await abortInsideTtsrRetryWindow(s);

		const unsubscribe = s.subscribe(event => {
			if (
				event.type === "message_update" &&
				event.assistantMessageEvent.type === "text_delta" &&
				event.assistantMessageEvent.delta === "Plain answer without violations"
			) {
				secondTurnStreaming.resolve();
			}
		});

		const second = s.prompt("Tell me something else").catch(() => {});
		await secondTurnStreaming.promise;
		unsubscribe();
		await s.abort();
		await second;
		await s.waitForIdle();

		expect(calls.count).toBe(2);
		const last = s.messages.findLast((m): m is AssistantMessage => m.role === "assistant");
		expect(last?.stopReason).toBe("aborted");
		expect(last?.content).toEqual([{ type: "text", text: "Plain answer without violations" }]);
		expect(last ? isSilentAbort(last) : undefined).toBe(false);
	});
});

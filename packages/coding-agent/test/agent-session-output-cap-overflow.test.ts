import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Agent, outputFitReserveTokens } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// A self-hosted host counts more prompt than omp's local estimate and rejects prompt plus
// output cap with a 400. That is the output cap's fault, not the context's: the request is
// sent once more at a cap the host's own counts leave, and only a prompt-only overflow, or a
// replay that fails too, reaches compaction.

/** A vLLM/SGLang deployment: a 32,768-token window and a 12,500-token default cap. */
const host = buildModel({
	id: "qwen3-coder",
	name: "Qwen3 Coder",
	api: "openai-completions",
	provider: "local-vllm",
	baseUrl: "http://127.0.0.1:8000/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 12_500,
});

const VLLM_OVERFLOW =
	"This model's maximum context length is 32768 tokens. However, you requested 33000 tokens (20500 in the messages, 12500 in the completion). Please reduce the length of the messages or completion.";
/** The host's 31,900-token prompt leaves 868 tokens of its window, under omp's 1,024-token fitting floor. */
const NARROW_OVERFLOW =
	"This model's maximum context length is 32768 tokens. However, you requested 44400 tokens (31900 in the messages, 12500 in the completion). Please reduce the length of the messages or completion.";
const UNPARSEABLE_OVERFLOW = "Input plus max_tokens exceeds the context window of this model.";
const PROMPT_OVERFLOW =
	"This model's maximum context length is 32768 tokens. However, your request has 40000 input tokens. Please reduce the length of the input messages.";

const rejection = (errorMessage: string): MockResponse => ({ stopReason: "error", errorMessage });

describe("AgentSession output-cap overflow", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime(host.provider, "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	afterAll(() => {
		authStorage?.close();
	});

	/**
	 * Prompts once against a host that answers each request with the next of `replies`, then
	 * "done". Reports the output cap each request carried, how many requests went out before
	 * compaction began, and the session's turns.
	 */
	async function prompt(replies: MockResponse[]) {
		const mock = createMockModel({
			id: host.id,
			provider: host.provider,
			responses: replies,
			handler: { content: ["done"] },
		});
		const caps: Array<number | undefined> = [];
		const sessionManager = SessionManager.inMemory();
		const cwd = sessionManager.getCwd();
		const hello: Message = { role: "user", content: "hello", timestamp: Date.now() };
		sessionManager.appendMessage(hello);
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				// Answers compaction itself, so compacting makes no model call.
				pi.on("session_before_compact", async event => {
					const { firstKeptEntryId, tokensBefore } = event.preparation;
					return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} } };
				});
			},
			cwd,
			new EventBus(),
			runtime,
			"output-cap-overflow",
		);
		const agent = new Agent({
			initialState: { model: host, systemPrompt: ["Test"], tools: [], messages: [hello] },
			streamFn: createSettingsAwareStreamFn(Settings.isolated(), (model, context, options) => {
				caps.push(options?.maxTokens);
				return mock.stream(model, context, options);
			}),
		});
		const current = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.autoContinue": true,
				"compaction.methodOrder": ["soft"],
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
			extensionRunner: new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry),
		});
		session = current;
		let requestsBeforeCompaction: number | undefined;
		current.subscribe(event => {
			if (event.type === "auto_compaction_start") requestsBeforeCompaction ??= caps.length;
		});
		await current.prompt("work on it");
		await current.waitForIdle();
		const turns = sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		return {
			caps,
			requestsBeforeCompaction,
			last: current.getLastAssistantMessage(),
			keptErrors: turns.filter(message => message.role === "assistant" && message.stopReason === "error").length,
		};
	}

	it("replays a 400 its output cap caused once, at the room the host's prompt count leaves, without compacting", async () => {
		const r = await prompt([rejection(VLLM_OVERFLOW), { content: ["recovered"] }]);

		expect(r.caps).toHaveLength(2);
		expect(r.caps[1]).toBeLessThanOrEqual(32_768 - 20_500 - outputFitReserveTokens(32_768));
		expect(r.requestsBeforeCompaction).toBeUndefined();
		expect(r.last?.stopReason).toBe("stop");
		expect(r.last?.content).toContainEqual(expect.objectContaining({ text: "recovered" }));
		expect(r.keptErrors).toBe(0);
	});

	it("replays at all the room the host's prompt count leaves when that is under the 1,024-token floor", async () => {
		const r = await prompt([rejection(NARROW_OVERFLOW), { content: ["recovered"] }]);

		expect(r.caps).toHaveLength(2);
		expect(r.caps[1]).toBe(32_768 - 31_900);
		expect(r.requestsBeforeCompaction).toBeUndefined();
		expect(r.last?.stopReason).toBe("stop");
		expect(r.keptErrors).toBe(0);
	});

	it("halves the cap for the one replay when the host's error gives no prompt count", async () => {
		const r = await prompt([rejection(UNPARSEABLE_OVERFLOW), { content: ["recovered"] }]);

		expect(r.caps).toHaveLength(2);
		expect(r.caps[1]).toBe(Math.floor((r.caps[0] ?? 12_500) / 2));
		expect(r.requestsBeforeCompaction).toBeUndefined();
		expect(r.last?.stopReason).toBe("stop");
	});

	it.each([
		{ name: "a prompt-only overflow without replaying it", errors: [PROMPT_OVERFLOW], requests: 1 },
		{ name: "an output-cap overflow its one replay hit again", errors: [VLLM_OVERFLOW, VLLM_OVERFLOW], requests: 2 },
	])("compacts $name", async ({ errors, requests }) => {
		const r = await prompt(errors.map(error => rejection(error)));

		expect(r.requestsBeforeCompaction).toBe(requests);
	});
});

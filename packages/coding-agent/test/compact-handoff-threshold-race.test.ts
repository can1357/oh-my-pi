import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const usage = (input: number, output: number): AssistantMessage["usage"] => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + output,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const userMessage = (text: string, timestamp = Date.now()): Message => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp,
});

/** Bound any real wait so a regression hangs the test for at most `ms`. */
function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	const { promise: timeout, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe("background handoff and threshold auto-compaction", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;

	let tempDir: TempDir;
	let sessionManager: SessionManager;
	let session: AgentSession;

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@pi-handoff-race-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
		model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	});

	afterAll(async () => {
		authStorage.close();
		await sharedDir.remove().catch(() => {});
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-handoff-race-");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		session = new AgentSession({
			agent: new Agent({
				convertToLlm: compactionModule.defaultConvertToLlm,
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager,
			settings: Settings.isolated({
				// Cross the threshold during the tool turn; soft compaction uses a distinct summarizer.
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 2_000,
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
		});
		sessionManager.appendMessage(userMessage("seed", Date.now() - 2));
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: usage(16, 8),
			timestamp: Date.now() - 1,
		});
	});

	afterEach(async () => {
		await session?.dispose();
		await tempDir.remove().catch(() => {});
		vi.restoreAllMocks();
	});

	function useMock(responses: MockModelOptions["responses"]) {
		const mock = createMockModel({ responses });
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		return mock;
	}

	it("preserves the handoff without starting threshold compaction while it runs", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const handoffText = "## Goal\nContinue from the checkpoint";

		useMock([
			// The tool turn lands well past the 2k threshold.
			{
				content: [{ type: "toolCall", name: "checkpoint", arguments: {} }],
				usage: { input: 20_000, output: 10 },
			},
			{ content: ["Checkpoint processed"] },
		]);
		session.agent.setTools([
			{
				name: "checkpoint",
				label: "Checkpoint",
				description: "Read the checkpoint",
				parameters: type({}),
				async execute() {
					toolStarted.resolve();
					await releaseTool.promise;
					return { content: [{ type: "text", text: "checkpoint body" }], details: undefined };
				},
			},
		]);

		// Hold handoff generation until threshold maintenance has had a chance to run.
		const handoffStarted = Promise.withResolvers<void>();
		const handoffDocument = Promise.withResolvers<string>();
		const handoffSpy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockImplementation((_context, _model, options) => {
				handoffStarted.resolve();
				options.streamOptions.signal?.addEventListener(
					"abort",
					() => handoffDocument.reject(new Error("aborted")),
					{ once: true },
				);
				return handoffDocument.promise;
			});
		// Any automatic summary competes with the handoff.
		const summarizerSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "auto summary",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		const autoStartsDuringHandoff: string[] = [];
		const agentEnded = Promise.withResolvers<void>();
		session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "auto_compaction_start" && session.isBackgroundCompacting) {
				autoStartsDuringHandoff.push(`${event.reason}:${event.action}`);
			}
			if (event.type === "agent_end") agentEnded.resolve();
		});

		const run = session.prompt("Read the checkpoint");
		let compaction: Promise<compactionModule.CompactionResult> | undefined;
		try {
			await within(toolStarted.promise, 1_500, "tool start");
			compaction = session.compact(undefined, { mode: "handoff" });
			await within(handoffStarted.promise, 1_500, "handoff start");
			// Precondition: the user's handoff is a live background pass.
			expect(session.isBackgroundCompacting).toBe(true);

			// The tool turn ends over the threshold while the handoff is still generating.
			releaseTool.resolve();
			await within(agentEnded.promise, 1_500, "agent_end");

			handoffDocument.resolve(handoffText);
			const handoff = await within(
				compaction.then(
					result => (result.summary.includes(handoffText) ? "committed" : `wrong summary: ${result.summary}`),
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				),
				1_500,
				"handoff settle",
			);
			await within(run, 1_500, "prompt");

			expect({
				autoStartsDuringHandoff,
				extraSummaries: summarizerSpy.mock.calls.length,
				handoffGenerations: handoffSpy.mock.calls.length,
				handoff,
			}).toEqual({
				autoStartsDuringHandoff: [],
				extraSummaries: 0,
				handoffGenerations: 1,
				handoff: "committed",
			});
		} finally {
			releaseTool.resolve();
			handoffDocument.resolve(handoffText);
			await compaction?.catch(() => {});
			await run.catch(() => {});
		}
	});
});

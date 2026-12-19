import { describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { SessionCompactingResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

/** One extension per result; each handler returns its result from `session.compacting`. */
async function compactingRunner(
	cwd: string,
	sessionManager: SessionManager,
	modelRegistry: ModelRegistry,
	results: readonly SessionCompactingResult[],
): Promise<ExtensionRunner> {
	const extensions = await Promise.all(
		results.map((result, index) =>
			loadExtensionFromFactory(
				pi => {
					pi.on("session.compacting", async () => result);
				},
				cwd,
				new EventBus(),
				new ExtensionRuntime(),
				`compacting-${index}`,
			),
		),
	);
	return new ExtensionRunner(extensions, new ExtensionRuntime(), cwd, sessionManager, modelRegistry);
}

/** Emits `session.compacting` through handlers returning `results` in order. */
async function emitCompacting(results: readonly SessionCompactingResult[]) {
	const tempDir = TempDir.createSync("@pi-compacting-merge-");
	const authStorage = await AuthStorage.create(":memory:");
	try {
		const modelRegistry = new ModelRegistry(authStorage);
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const extensionRunner = await compactingRunner(tempDir.path(), sessionManager, modelRegistry, results);
		return await extensionRunner.emit({ type: "session.compacting", sessionId: "s", messages: [] });
	} finally {
		authStorage.close();
		await tempDir.remove();
	}
}

describe("session.compacting preserveData", () => {
	it.each<[string, SessionCompactingResult[], SessionCompactingResult]>([
		[
			"merges session.compacting preserveData from every handler",
			[
				{ prompt: "custom prompt", preserveData: { extA: { version: 1 } } },
				{ context: ["keep note"], preserveData: { extB: { version: 2 } } },
			],
			{
				prompt: "custom prompt",
				context: ["keep note"],
				preserveData: { extA: { version: 1 }, extB: { version: 2 } },
			},
		],
		[
			"keeps an earlier handler prompt and context when a later handler returns them as undefined",
			[
				{ prompt: "first prompt", context: ["first context"], preserveData: { extA: "a" } },
				{ prompt: undefined, context: undefined, preserveData: { extB: "b" } },
			],
			{ prompt: "first prompt", context: ["first context"], preserveData: { extA: "a", extB: "b" } },
		],
		[
			"concatenates a later handler explicit empty context array onto an earlier context",
			[{ context: ["first context"] }, { context: [] }],
			{ context: ["first context"] },
		],
	])("%s", async (_label, handlers, expected) => {
		expect(await emitCompacting(handlers)).toEqual(expected);
	});

	// Drives a real AgentSession compaction; `compactPreserve` is what the stubbed `compact` returns.
	it.each<[string, Record<string, unknown>, Record<string, unknown> | undefined, Record<string, unknown>]>([
		[
			"keeps fresh session.compacting preserveData over stale carried-over keys",
			{ shared: "fresh" },
			{ shared: "stale" },
			{ shared: "fresh" },
		],
		[
			"drops provider compaction replay and snapcompact archive keys a session.compacting hook returns",
			{
				openaiRemoteCompaction: { id: "remote" },
				anthropicCompaction: { id: "native" },
				snapcompact: { frames: [] },
				keep: "kept",
			},
			undefined,
			{ keep: "kept" },
		],
	])("%s", async (_label, hookPreserve, compactPreserve, expected) => {
		const localTempDir = TempDir.createSync("@pi-compacting-fresh-");
		const localSessionManager = SessionManager.inMemory(localTempDir.path());
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		const model = { ...bundled, contextWindow: 200_000, maxTokens: 64_000 };
		const firstKeptEntryId = localSessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept" }],
			timestamp: Date.now(),
		});
		const fixedPreparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId,
			messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 }],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "context-full" },
		};
		const extensionRunner = await compactingRunner(localTempDir.path(), localSessionManager, modelRegistry, [
			{ preserveData: hookPreserve },
		]);
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(fixedPreparation);
		vi.spyOn(compactionModule, "compact").mockResolvedValue({
			summary: "context-full summary",
			shortSummary: undefined,
			firstKeptEntryId,
			tokensBefore: 100,
			details: {},
			...(compactPreserve ? { preserveData: compactPreserve } : {}),
		});
		const localAgent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		const localSession = new AgentSession({
			agent: localAgent,
			sessionManager: localSessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
			}),
			modelRegistry,
			extensionRunner,
		});

		try {
			await localSession.compact();
			const compactionEntry = localSessionManager.getEntries().find(entry => entry.type === "compaction");
			if (compactionEntry?.type !== "compaction") throw new Error("Expected persisted compaction entry");
			expect(compactionEntry.preserveData).toEqual(expected);
		} finally {
			await localSession.dispose();
			await localTempDir.remove();
			authStorage.close();
			vi.restoreAllMocks();
		}
	});

	it("keeps session.compacting preserveData through a manual handoff", async () => {
		const localTempDir = TempDir.createSync("@pi-compacting-handoff-");
		const localSessionManager = SessionManager.create(localTempDir.path(), localTempDir.path());
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		localSessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		localSessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});
		const extensionRunner = await compactingRunner(localTempDir.path(), localSessionManager, modelRegistry, [
			{ preserveData: { handoffState: "keep-me" } },
		]);
		const localAgent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm: compactionModule.defaultConvertToLlm,
		});
		const localSession = new AgentSession({
			agent: localAgent,
			sessionManager: localSessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
			}),
			modelRegistry,
			extensionRunner,
		});

		try {
			vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from here");
			await localSession.compact(undefined, { mode: "handoff" });
			const compactionEntry = localSessionManager.getEntries().find(entry => entry.type === "compaction");
			if (compactionEntry?.type !== "compaction") throw new Error("Expected persisted compaction entry");
			expect(compactionEntry.preserveData).toEqual({ handoffState: "keep-me" });
		} finally {
			await localSession.dispose();
			await localTempDir.remove();
			authStorage.close();
			vi.restoreAllMocks();
		}
	});
});

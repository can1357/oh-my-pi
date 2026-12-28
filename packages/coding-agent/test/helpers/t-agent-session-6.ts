import { afterAll, afterEach, beforeAll, vi } from "bun:test";
import { Agent, type AgentMessage, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { computeNonMessageTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { ZERO_USAGE } from "./agent-session-9";

/** Bundled `provider/id` pinned to `contextWindow` with a 64k output cap. */
export function pinnedModel(provider: string, id: string, contextWindow = 200_000): Model {
	const bundled = getBundledModel(provider, id);
	if (!bundled) throw new Error(`Expected bundled ${provider}/${id}`);
	return { ...bundled, contextWindow, maxTokens: 64_000 };
}

/** A finished assistant turn on `model` reporting `input`/`output` usage. */
export function assistant(model: Model, text: string, input = 0, output = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: { ...ZERO_USAGE, input, output, totalTokens: input + output },
		timestamp: Date.now(),
	};
}

const FRAME = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };

/** `count` tiny PNG frames. */
export function frames(count: number): snapcompact.Archive["frames"] {
	return Array.from({ length: count }, () => FRAME);
}

/** A snapcompact result keeping `firstKeptEntryId` whose archive holds `frameCount` frames. */
export function archiveResult(firstKeptEntryId: string, frameCount: number) {
	return {
		summary: "archived onto frames",
		shortSummary: "archived",
		firstKeptEntryId,
		tokensBefore: 100_000,
		details: { readFiles: [], modifiedFiles: [] },
		preserveData: { snapcompact: { frames: frames(frameCount), totalChars: 12, truncatedChars: 0 } },
	};
}

/** Stub the summarizing compaction with a text-only `summary` over the prepared region. */
export function stubSummary(summary = "summarized") {
	return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary,
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
	}));
}

export function compactions(session: AgentSession): CompactionEntry[] {
	return session.sessionManager.getBranch().filter((entry): entry is CompactionEntry => entry.type === "compaction");
}

export function latestArchive(session: AgentSession): snapcompact.Archive | undefined {
	return snapcompact.getPreservedArchive(compactions(session).at(-1)?.preserveData);
}

/** What the compaction trigger counts for the session's current context (stored estimate). */
export function storedContextTokens(session: AgentSession): number {
	return (
		computeNonMessageTokens(session, session.agent.tokenizer, session.settings.revision) +
		session.agent.tokenizer.countMessages(session.messages as AgentMessage[], { excludeEncryptedReasoning: true })
	);
}

/**
 * Emit a finished turn and wait for its automatic compaction (the committing one when `untilResult`).
 * `resume` ends the run without appending `message`, like maintenance on resume.
 */
export async function endTurn(
	session: AgentSession,
	message: AssistantMessage,
	{ untilResult = false, resume = false } = {},
): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "auto_compaction_end" && (!untilResult || event.result !== undefined)) resolve();
	});
	if (!resume) session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	await promise;
	await session.waitForIdle();
}

export interface SessionSpec {
	sessionManager?: SessionManager;
	messages?: AgentMessage[];
	streamFn?: StreamFn;
	extensionRunner?: ExtensionRunner;
}

/** A registry shared by the file, plus sessions disposed (and mocks restored) after each test. */
export function useSnapcompactSessions() {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];
	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("fireworks", "test-key");
		// Isolated settings: the process-global ones may hold the user's context windows.
		modelRegistry = new ModelRegistry(authStorage, undefined, {
			settings: Settings.isolated(),
			cacheDbPath: ":memory:",
		});
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
	});
	afterAll(() => authStorage.close());
	return {
		get modelRegistry() {
			return modelRegistry;
		},
		create(model: Model, settings: Record<string, unknown>, spec: SessionSpec = {}): AgentSession {
			const session = new AgentSession({
				agent: new Agent({
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: spec.messages ?? [] },
					streamFn: spec.streamFn,
				}),
				sessionManager: spec.sessionManager ?? SessionManager.inMemory(),
				settings: Settings.isolated(settings),
				modelRegistry,
				extensionRunner: spec.extensionRunner,
			});
			sessions.push(session);
			return session;
		},
	};
}

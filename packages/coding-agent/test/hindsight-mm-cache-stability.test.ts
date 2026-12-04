/**
 * Regression guard for #11961: Hindsight mental models must not rewrite the
 * active session's cached system-prompt prefix. Two independent churn sources
 * are covered — volatile render metadata and the removed on-timer reload.
 */

import { afterEach, describe, expect, it, vi } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@oh-my-pi/pi-ai";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	HindsightApi,
	type MentalModelListResponse,
	type MentalModelSummary,
} from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { renderMentalModelsBlock } from "@oh-my-pi/pi-coding-agent/hindsight/mental-models";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { buildMemoryPromptPayload, resolveMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSessionEventListener } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory, type SessionMemoryHost } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

function makeConfig() {
	return {
		...loadHindsightConfig(Settings.isolated()),
		autoRecall: false,
		autoRetain: false,
		mentalModelsEnabled: true,
		mentalModelAutoSeed: false,
	};
}

describe("renderMentalModelsBlock cache stability", () => {
	it("is byte-identical when only last_refreshed_at changes", () => {
		const model: MentalModelSummary = { id: "u", bank_id: "b", name: "User Preferences", content: "prefers tabs" };
		const early = renderMentalModelsBlock([{ ...model, last_refreshed_at: "2026-09-12T20:00:00Z" }], 16_000);
		const late = renderMentalModelsBlock([{ ...model, last_refreshed_at: "2026-09-12T20:10:00Z" }], 16_000);
		expect(early).toBe(late);
		// And the volatile timestamp never leaks into the model-facing block.
		expect(early).not.toContain("refreshed");
	});
});

describe("HindsightSessionState mental-model freeze", () => {
	function makeState() {
		const listeners = new Set<AgentSessionEventListener>();
		const listMentalModels = vi.fn(async () => ({ items: [] }));
		const client = { listMentalModels } as unknown as HindsightApi;
		const state = new HindsightSessionState({
			sessionId: "s",
			client,
			bankId: "b",
			config: makeConfig(),
			session: {
				subscribe: (fn: AgentSessionEventListener) => {
					listeners.add(fn);
					return () => listeners.delete(fn);
				},
				refreshBaseSystemPrompt: async () => {},
				sessionManager: { getEntries: () => [] },
			} as never,
			banksSet: new Set(),
			lastRetainedTurn: 0,
			hasRecalledForFirstTurn: false,
		});
		return { state, listeners, listMentalModels };
	}

	it("does not reload the snippet on agent_end even long past the old TTL window", () => {
		const { state, listeners, listMentalModels } = makeState();
		const flush = vi.spyOn(state, "flushRetainQueue").mockResolvedValue();
		state.mentalModelsSnippet = "<mental_models>frozen</mental_models>";
		// Loaded well beyond any previous refresh interval — the timer path is gone.
		state.mentalModelsLoadedAt = Date.now() - 60 * 60 * 1000;

		state.attachSessionListeners();
		for (const fn of listeners) fn({ type: "agent_end", messages: [] } as never);

		// Listener is live (retain queue drained) but the frozen block is untouched.
		expect(flush).toHaveBeenCalled();
		expect(listMentalModels).not.toHaveBeenCalled();
		expect(state.mentalModelsSnippet).toBe("<mental_models>frozen</mental_models>");
	});
});

const OLD = "<mental_models>old</mental_models>";
const responseWith = (content: string): MentalModelListResponse => ({
	items: [{ id: "u", bank_id: "b", name: "User Preferences", content }],
});

describe("SessionMemory mental-model boundary reload", () => {
	function makeBoundaryHarness(response: Promise<MentalModelListResponse>, publicationGate?: Promise<void>) {
		const published: Array<string | undefined> = [];
		const client = { listMentalModels: () => response } as unknown as HindsightApi;
		const stateSession: {
			refreshBaseSystemPrompt: (commitIf?: () => boolean) => Promise<void>;
			sessionManager: { getEntries: () => never[] };
		} = {
			refreshBaseSystemPrompt: async () => {},
			sessionManager: { getEntries: () => [] },
		};
		const state = new HindsightSessionState({
			sessionId: "next-session",
			client,
			bankId: "b",
			config: makeConfig(),
			session: stateSession as never,
			banksSet: new Set(),
			lastRetainedTurn: 0,
			hasRecalledForFirstTurn: false,
		});
		const publishBoundary = async (commitIf?: () => boolean) => {
			await publicationGate;
			if (!commitIf || commitIf()) published.push(state.mentalModelsSnippet);
		};
		const publishReset = async () => {
			published.push(state.mentalModelsSnippet);
		};
		stateSession.refreshBaseSystemPrompt = publishBoundary;
		state.mentalModelsSnippet = OLD;
		state.mentalModelsLoadedAt = Date.now();
		const host = {
			agent: { sessionId: "next-session" },
			settings: Settings.isolated({ "memory.backend": "hindsight" }),
			modelRegistry: {},
			isDisposed: () => false,
			memoryBackendSession: () => ({}),
			getHindsightSessionState: () => state,
			setHindsightSessionState: () => {},
			getMnemopiSessionState: () => undefined,
			takeMnemopiSessionState: () => undefined,
			restoreBaseSystemPromptBeforeMemoryPromotion: () => {},
			refreshBaseSystemPrompt: publishReset,
			replaceMemoryTools: async () => {},
		} as unknown as SessionMemoryHost;
		return { memory: new SessionMemory(host, {}), published, state };
	}

	it("does not block the transition and publishes a refresh that meets the first-turn deadline", async () => {
		const response = Promise.withResolvers<MentalModelListResponse>();
		const { memory, published, state } = makeBoundaryHarness(response.promise);

		await memory.resetContextForNewTranscript();
		expect(published).toEqual([OLD]);

		response.resolve(responseWith("updated preference"));
		await state.mentalModelsLoadPromise;

		expect(published).toHaveLength(2);
		expect(published[1]).toContain("updated preference");
	});

	it.each(["failure", "empty"] as const)("handles a boundary fetch with %s", async outcome => {
		const response = Promise.withResolvers<MentalModelListResponse>();
		const { memory, published, state } = makeBoundaryHarness(response.promise);
		await memory.resetContextForNewTranscript();
		if (outcome === "empty") response.resolve({ items: [] });
		else response.reject(new Error("Hindsight unavailable"));
		await state.mentalModelsLoadPromise;
		expect(state.mentalModelsSnippet).toBe(outcome === "empty" ? undefined : OLD);
		expect(published).toEqual(outcome === "empty" ? [OLD, undefined] : [OLD]);
	});

	it.each(["fetch", "publication"] as const)(
		"does not publish a snapshot when %s misses the deadline",
		async phase => {
			vi.useFakeTimers();
			try {
				const pending = Promise.withResolvers<void>();
				const refreshed = responseWith("updated preference");
				const response = phase === "fetch" ? pending.promise.then(() => refreshed) : Promise.resolve(refreshed);
				const { memory, published, state } = makeBoundaryHarness(
					response,
					phase === "publication" ? pending.promise : undefined,
				);
				await memory.resetContextForNewTranscript();
				await Promise.resolve();
				vi.advanceTimersByTime(1_500);
				await state.mentalModelsLoadPromise;
				expect(state.mentalModelsSnippet).toBe(OLD);
				pending.resolve();
				await Promise.resolve();
				expect(published).toEqual([OLD]);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("discards a pending bootstrap write after a transcript boundary reload", async () => {
		const bootstrapResponse = Promise.withResolvers<MentalModelListResponse>();
		const boundaryResponse = Promise.withResolvers<MentalModelListResponse>();
		let request = 0;
		const client = {
			listMentalModels: () => (request++ === 0 ? bootstrapResponse.promise : boundaryResponse.promise),
		} as unknown as HindsightApi;
		const published: Array<string | undefined> = [];
		const stateSession: {
			refreshBaseSystemPrompt: (commitIf?: () => boolean) => Promise<void>;
			sessionManager: { getEntries: () => never[] };
		} = {
			refreshBaseSystemPrompt: async commitIf => {
				if (!commitIf || commitIf()) published.push(state.mentalModelsSnippet);
			},
			sessionManager: { getEntries: () => [] },
		};
		const state = new HindsightSessionState({
			sessionId: "s",
			client,
			bankId: "b",
			config: makeConfig(),
			session: stateSession as never,
			banksSet: new Set(["b"]),
			lastRetainedTurn: 0,
			hasRecalledForFirstTurn: false,
		});

		const bootstrap = state.runMentalModelLoad({ bankId: "b" });
		await Promise.resolve();
		state.beginMentalModelsTranscriptReload();
		boundaryResponse.resolve({
			items: [{ id: "new", bank_id: "b", name: "User Preferences", content: "boundary preference" }],
		});
		await state.mentalModelsLoadPromise;
		bootstrapResponse.resolve({
			items: [{ id: "old", bank_id: "b", name: "User Preferences", content: "stale bootstrap preference" }],
		});
		await bootstrap;

		expect(state.mentalModelsSnippet).toContain("boundary preference");
		expect(state.mentalModelsSnippet).not.toContain("stale bootstrap preference");
		expect(published).toHaveLength(1);
	});
});

function createOkStreamFn(capturedPrompts: Array<readonly string[] | undefined>): StreamFn {
	return (model: Model, context) => {
		capturedPrompts.push(context.systemPrompt ? [...context.systemPrompt] : undefined);
		const stream = createAssistantMessageEventStream();
		const msg: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 10,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 12,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		queueMicrotask(() => {
			stream.push({ type: "start", partial: msg });
			stream.push({ type: "done", reason: "stop", message: msg });
		});
		return stream;
	};
}

describe("Memory recall block cache stability across base-prompt rebuilds", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each(["hindsight", "mnemopi"] as const)(
		"keeps %s <memories> as a trailing block across refreshBaseSystemPrompt",
		async backendId => {
			using dir = TempDir.createSync(`@omp-recall-block-stability-${backendId}-`);
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("openai", "test-key");
			const modelRegistry = new ModelRegistry(authStorage);
			const settings = Settings.isolated({
				"tools.commands": false,
				"autolearn.enabled": true,
				"memory.backend": backendId,
				"hindsight.apiUrl": "http://hindsight.invalid",
				"hindsight.autoRecall": true,
				"hindsight.autoRetain": false,
				"hindsight.mentalModelsEnabled": false,
				"mnemopi.dbPath": dir.join("memory.db"),
				"mnemopi.scoping": "global",
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "none",
				"mnemopi.autoRecall": true,
				"mnemopi.autoRetain": false,
			});

			if (backendId === "hindsight") {
				vi.spyOn(HindsightApi.prototype, "recall").mockResolvedValue({
					results: [{ id: "m1", text: "Deploy host is alpha-7." }],
				} as never);
			}

			const capturedPrompts: Array<readonly string[] | undefined> = [];
			const { session } = await createAgentSession({
				...bareSessionOptions(),
				cwd: dir.path(),
				agentDir: dir.path(),
				modelRegistry,
				sessionManager: SessionManager.inMemory(dir.path()),
				settings,
				model: getBundledModel("openai", "gpt-4o-mini"),
				rules: [],
				workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
				appendSystemPrompt: "trailing user append marker",
				systemPrompt: blocks => [...blocks, "sdk callback marker"],
			});
			session.agent.streamFn = createOkStreamFn(capturedPrompts);

			try {
				await session.settleMemoryBackend();
				if (backendId === "mnemopi") {
					const mnemopiState = getMnemopiSessionState(session);
					if (!mnemopiState) throw new Error("expected mnemopi session state");
					vi.spyOn(mnemopiState.memory, "recallEnhanced").mockResolvedValue([
						{ id: "m1", content: "Deploy host is alpha-7.", source: null, timestamp: null, score: 1 },
					]);
				}

				await session.prompt("check deploy host");
				await session.waitForIdle();

				const promptAfterTurn1 = [...session.systemPrompt];
				expect(promptAfterTurn1.at(-1)?.startsWith("<memories>")).toBe(true);
				expect(promptAfterTurn1.at(-1)).toContain("Deploy host is alpha-7.");
				expect(promptAfterTurn1.at(-2)).toBe("sdk callback marker");
				expect(promptAfterTurn1.at(-3)).toContain("trailing user append marker");
				expect(promptAfterTurn1.at(-3)).not.toContain("Deploy host is alpha-7.");

				// Mid-session base-prompt rebuild must preserve the exact block layout (including
				// ordering after a custom `systemPrompt` callback) instead of relocating `<memories>`.
				await session.refreshBaseSystemPrompt();
				expect(session.systemPrompt).toEqual(promptAfterTurn1);

				await session.prompt("follow up");
				await session.waitForIdle();
				expect(capturedPrompts[1]).toEqual(capturedPrompts[0]);

				// `/memory view` payload still shows both developer instructions and recalled memories.
				const backend = await resolveMemoryBackend(settings);
				const viewPayload = await buildMemoryPromptPayload(backend, dir.path(), dir.path(), settings, session);
				expect(viewPayload).toContain("Deploy host is alpha-7.");
			} finally {
				await session.dispose();
			}
		},
	);
});

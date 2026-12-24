import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { normalizeOpenAIPromptCacheKey } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { getTestModel } from "./helpers/model-fixtures";
import { assistantMsg, userMsg } from "./utilities";

// Regression for PR16988 (PRRT_kwDOQxs0bc6wFtDX, PRRT_kwDOQxs0bc6wG-Mm): manual and auto compaction must not
// promote the sessionId fallback to an explicit cache key (flipping `x-opencode-session` to the `pc_` hash),
// yet must forward a Task child's family key that lives only in the session header.

// Both ids exceed the 64-char wire limit, so the body key normalizes to `pc_…`.
const RAW_SESSION_ID = `ses_${"0123456789abcdef".repeat(6)}`;
const FAMILY_CACHE_KEY = `ses_${"fedcba9876543210".repeat(4)}`;
const RAW_WIRE_KEY = normalizeOpenAIPromptCacheKey(RAW_SESSION_ID)!;
const FAMILY_WIRE_KEY = normalizeOpenAIPromptCacheKey(FAMILY_CACHE_KEY)!;

const COMPACTION_SSE = [
	{ type: "response.output_item.done", output_index: 0, item: { type: "compaction", encrypted_content: "enc" } },
	{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
]
	.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
	.join("");

describe("session-maintenance V2 compaction cache-key provenance", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let goModel: Model;
	let requests: Array<{ url: string; sessionHeader: string | null; promptCacheKey?: string }>;

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-compaction-provenance-");
		// Go model opted into task-sibling prompt-cache affinity, with V2 streaming compaction.
		goModel = {
			...getTestModel(
				"opencode-go",
				model => model.api === "openai-responses" && model.id === "muse-spark-1.2-contributor",
			),
			remoteCompaction: { enabled: true, v2StreamingEnabled: true },
		};
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime(goModel.provider, "go-token");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			settings: Settings.isolated(),
		});
		session = new AgentSession({
			agent: new Agent({ initialState: { model: goModel, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.autoContinue": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["remote"],
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
			// No providerPromptCacheKey in the header, so agent.promptCacheKey stays undefined.
			providerSessionId: RAW_SESSION_ID,
		});
		session.subscribe(() => {});
		for (const message of [userMsg("q1"), assistantMsg("a1"), userMsg("q2"), assistantMsg("a2")]) {
			session.agent.appendMessage(message);
			session.sessionManager.appendMessage(message);
		}
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([goModel]);
		vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");

		requests = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = String(input);
				const body = JSON.parse(String(init?.body ?? "{}"));
				if (body.input?.at(-1)?.type !== "compaction_trigger") throw new Error(`Unexpected request: ${url}`);
				const sessionHeader = new Headers(init?.headers).get("x-opencode-session");
				requests.push({ url, sessionHeader, promptCacheKey: body.prompt_cache_key });
				return new Response(COMPACTION_SSE, { headers: { "content-type": "text/event-stream" } });
			}),
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage?.close();
		tempDir.removeSync();
	});

	async function compactVia(mode: "manual" | "auto"): Promise<void> {
		if (mode === "manual") {
			const result = await session.compact();
			await session.waitForIdle();
			expect(result?.shortSummary).toBe("Remote compaction");
			return;
		}
		// Threshold-crossing assistant turn makes runAutoCompaction issue its V2 request.
		const { promise, resolve } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") resolve();
		});
		const base = assistantMsg("threshold reached");
		const contextWindow = goModel.contextWindow!;
		const assistant = {
			...base,
			api: goModel.api,
			provider: goModel.provider,
			model: goModel.id,
			usage: { ...base.usage, input: contextWindow, totalTokens: contextWindow + 1 },
		};
		session.agent.emitExternalEvent({ type: "message_end", message: assistant });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistant] });
		await promise;
		await session.waitForIdle();
	}

	function expectWire(sessionHeader: string, promptCacheKey: string): void {
		expect(promptCacheKey.startsWith("pc_")).toBe(true);
		expect(session.agent.promptCacheKey).toBeUndefined();
		expect(requests).toEqual([{ url: expect.stringMatching(/\/responses$/), sessionHeader, promptCacheKey }]);
	}

	it.each([
		["manual", false],
		["auto", false],
		["manual", true],
		["auto", true],
	] as const)("%s compaction (Task family key: %p) sends the right header and body key", async (mode, family) => {
		// The same header write createAgentSession performs for a Task child.
		if (family) await session.sessionManager.setTaskPromptCacheKey(FAMILY_CACHE_KEY);
		await compactVia(mode);
		// Without a family key the raw child id stays on the header while the body keeps its normalized id.
		if (family) expectWire(FAMILY_WIRE_KEY, FAMILY_WIRE_KEY);
		else expectWire(RAW_SESSION_ID, RAW_WIRE_KEY);
	});

	it("gates the remote compaction key on the override target, not the unopted active model", async () => {
		// Active grok-4.7 does not opt into shared caching, but compaction targets the opted Contributor id.
		Object.assign(goModel, {
			id: "grok-4.7",
			remoteCompaction: { enabled: true, v2StreamingEnabled: true, model: "muse-spark-1.2-contributor" },
		});
		await session.sessionManager.setTaskPromptCacheKey(FAMILY_CACHE_KEY);
		expect(session.getPromptCacheKeyForModel(goModel)).toBeUndefined();
		await compactVia("manual");
		expectWire(FAMILY_WIRE_KEY, FAMILY_WIRE_KEY);
	});
});

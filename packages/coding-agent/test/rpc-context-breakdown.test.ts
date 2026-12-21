import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	computeSessionContextBreakdown,
	getRpcContextBreakdown,
} from "@oh-my-pi/pi-coding-agent/session/context-usage-runtime";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ContextCategoryId } from "@oh-my-pi/pi-coding-agent/modes/rpc/wire/rpc-wire.generated";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";

/** `get_state` must stay cheap enough to poll; this is the per-call budget. */
const GET_STATE_BUDGET_MS = 5;
/** A long-session history size for the latency check. */
const LONG_HISTORY_MESSAGES = 2_000;
const CATEGORY_IDS: ContextCategoryId[] = [
	"systemPrompt",
	"systemTools",
	"systemContext",
	"instructionFiles",
	"skills",
	"messages",
];

describe("get_state contextBreakdown", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;

	beforeAll(async () => {
		dir = TempDir.createSync("@pi-rpc-context-breakdown-");
		authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		model = createMockModel({ id: "gpt-mock", provider: "openai", contextWindow: 200_000, responses: [] });
	});

	afterAll(async () => {
		authStorage.close();
		await dir.remove().catch(() => {});
	});

	function history(count: number): AgentMessage[] {
		return Array.from({ length: count }, (_, i) =>
			i % 2 === 0
				? ({ role: "user", content: `turn ${i}: git status --short`, timestamp: i } as AgentMessage)
				: ({
						role: "assistant",
						content: [{ type: "text", text: `M src/index.ts (${i})` }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						stopReason: "stop",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						timestamp: i,
					} as AgentMessage),
		);
	}

	function createSession(messages: AgentMessage[]): { session: AgentSession; agent: Agent } {
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["You are a helpful assistant."], tools: [], messages },
		});
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(dir.path()),
			settings: Settings.isolated({ "compaction.enabled": true, "compaction.thresholdTokens": 150_000 }),
			modelRegistry,
		});
		return { session, agent };
	}

	it("reports the six /context categories with consistent totals", () => {
		const { session } = createSession(history(10));
		const wire = getRpcContextBreakdown(session);
		const full = computeSessionContextBreakdown(session);

		expect(wire.categories.map(category => category.id)).toEqual(CATEGORY_IDS);
		expect(wire.categories).toEqual(full.categories);
		expect(wire.usedTokens).toBe(full.usedTokens);
		expect(wire.contextWindow).toBe(200_000);
		expect(wire.thresholdTokens).toBe(150_000);
		expect(wire.autoCompactBufferTokens).toBe(50_000);
		expect(wire.freeTokens).toBe(wire.contextWindow - wire.usedTokens - wire.autoCompactBufferTokens);
		expect(wire.categories.find(category => category.id === "messages")!.tokens).toBeGreaterThan(0);
		expect(wire.categories.find(category => category.id === "systemPrompt")!.tokens).toBeGreaterThan(0);
		// The wire shape carries no Model object or snapcompact planner output.
		expect(Object.keys(wire).sort()).toEqual(
			[
				"autoCompactBufferTokens",
				"categories",
				"contextWindow",
				"freeTokens",
				"thresholdTokens",
				"usedTokens",
			].sort(),
		);
	});

	it("reuses the cached value between turns and recomputes after a new message", () => {
		const { session, agent } = createSession(history(10));
		const first = getRpcContextBreakdown(session);
		expect(getRpcContextBreakdown(session)).toBe(first);

		agent.appendMessage({ role: "user", content: "one more message ".repeat(200), timestamp: 99 } as AgentMessage);
		const next = getRpcContextBreakdown(session);
		expect(next).not.toBe(first);
		expect(next.usedTokens).toBeGreaterThan(first.usedTokens);
	});

	it(`stays under ${GET_STATE_BUDGET_MS} ms on a ${LONG_HISTORY_MESSAGES}-message session`, () => {
		const { session } = createSession(history(LONG_HISTORY_MESSAGES));
		const coldStart = performance.now();
		getRpcContextBreakdown(session);
		const coldMs = performance.now() - coldStart;
		const warmStart = performance.now();
		for (let i = 0; i < 100; i++) getRpcContextBreakdown(session);
		const warmMs = (performance.now() - warmStart) / 100;
		expect(warmMs).toBeLessThan(GET_STATE_BUDGET_MS);
		// The cold walk counts every message once; keep it within a polling budget too.
		expect(coldMs).toBeLessThan(GET_STATE_BUDGET_MS * 20);
	});

	it("is exported on the real RPC get_state response", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-breakdown-"));
		const client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "queued-message-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", QUEUED_RPC_SCRIPT: "" },
		});
		try {
			await client.start();
			const state = await client.getState();
			const breakdown = state.contextBreakdown;
			expect(breakdown).toBeDefined();
			expect(breakdown!.categories.map(category => category.id)).toEqual(CATEGORY_IDS);
			expect(breakdown!.contextWindow).toBe(state.contextUsage?.contextWindow ?? 0);
			expect(breakdown!.usedTokens).toBe(breakdown!.categories.reduce((sum, c) => sum + c.tokens, 0));
		} finally {
			await client.stop();
			await removeWithRetries(directory);
		}
	});
});

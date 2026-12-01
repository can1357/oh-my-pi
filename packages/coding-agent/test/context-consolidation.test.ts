import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { computeSessionContextBreakdown } from "@oh-my-pi/pi-coding-agent/session/context-usage-runtime";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { disposeStatusLines, statusLine } from "./helpers/session-status-line";

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

describe("Context usage consolidation", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let mockModel: Model;
	const tempDirs: TempDir[] = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@pi-context-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		await Settings.init({ inMemory: true });
		mockModel = createMockModel({
			id: "gpt-mock",
			provider: "openai",
			contextWindow: 100_000,
			responses: [
				{
					content: ["response text"],
					stopReason: "stop",
					usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: zeroCost },
				},
			],
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const dir of tempDirs.splice(0)) await dir.remove();
	});

	afterAll(async () => {
		disposeStatusLines();
		authStorage.close();
		await sharedDir.remove().catch(() => {});
	});

	const user = (content: string, timestamp: number) => ({ role: "user", content, timestamp }) as Message;
	/** An assistant reply whose provider prompt count (and snapshot, unless `snapshot: false`) is `promptTokens`. */
	function assistant(
		promptTokens: number,
		timestamp: number,
		{ stopReason = "stop", snapshot = true }: { stopReason?: "stop" | "toolUse"; snapshot?: boolean } = {},
	): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text: `response ${timestamp}` }],
			api: mockModel.api,
			provider: mockModel.provider,
			model: mockModel.id,
			stopReason,
			usage: {
				input: promptTokens,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: promptTokens + 20,
				cost: zeroCost,
			},
			contextSnapshot: snapshot ? { promptTokens, nonMessageTokens: 10 } : undefined,
			timestamp,
		};
	}

	function createSession(systemPrompt: string[] = ["You are a helpful assistant."]) {
		const tempDir = TempDir.createSync("@context-consolidation-");
		tempDirs.push(tempDir);
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mockModel, systemPrompt, tools: [], messages: [] },
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 8000,
			}),
			modelRegistry,
		});
		/** Appends messages, then mirrors the display context into the agent. */
		const append = (...messages: (Message | AgentMessage)[]) => {
			let last = "";
			for (const message of messages) last = sessionManager.appendMessage(message as Message);
			sync();
			return last;
		};
		const sync = () => agent.replaceMessages(session.buildDisplaySessionContext().messages);
		sync();
		return { session, sessionManager, agent, append, sync };
	}

	/** Starts `session.prompt(text)` with the agent request hanging; resolves once it is in flight. */
	async function hangPrompt(session: AgentSession, agent: Agent, text: string) {
		const release = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		vi.spyOn(agent, "prompt").mockImplementation(async () => {
			started.resolve();
			await release.promise;
		});
		const prompting = session.prompt(text);
		await started.promise;
		return async () => {
			release.resolve();
			await prompting;
		};
	}

	it("keeps branch-local anchors safe from sibling branches", () => {
		const { session, sessionManager, agent, append } = createSession();
		const parentId = append(user("hello", 1000), assistant(100, 2000));
		append(assistant(500, 3000));
		sessionManager.branch(parentId);
		const activeResponse = assistant(200, 5000);
		append(user("active branch hello", 4000), activeResponse);
		// The active anchor's prompt, and its answer, which the next request carries.
		expect(session.getContextBreakdown()).toMatchObject({
			anchored: true,
			usedTokens: 200 + agent.tokenizer.countMessage(activeResponse),
		});
	});

	it("recovers correct anchor after rollback", () => {
		const { session, sessionManager, agent, append, sync } = createSession();
		const firstResponse = assistant(150, 2000);
		const firstId = append(user("first", 1000), firstResponse);
		append(user("second", 3000), assistant(300, 4000));
		sessionManager.branch(firstId);
		sync();
		expect(session.getContextBreakdown()).toMatchObject({
			anchored: true,
			usedTokens: 150 + agent.tokenizer.countMessage(firstResponse),
		});
	});

	it("uses speculative, always-numeric usage after compaction with no subsequent assistant snapshot", () => {
		const { session, sessionManager, append, sync } = createSession();
		const firstId = append(assistant(150, 1000));
		sessionManager.appendCompaction("compact summary", "compact summary", firstId, 50);
		sync();
		expect(session.getContextBreakdown()?.anchored).toBe(false);
		const usage = session.getContextUsage();
		expect(typeof usage?.tokens).toBe("number");
		expect(typeof usage?.percent).toBe("number");
	});

	it("includes custom messages in the resolved active tail", () => {
		const { session, agent, append } = createSession();
		const anchorResponse = assistant(150, 2000);
		const customMsg: AgentMessage = {
			role: "custom",
			customType: "test-custom",
			content: "custom content block",
			display: true,
			timestamp: 3000,
		};
		append(user("query", 1000), anchorResponse, customMsg);
		expect(session.getContextBreakdown()).toMatchObject({
			anchored: true,
			usedTokens: 150 + agent.tokenizer.countMessage(anchorResponse) + agent.tokenizer.countMessage(customMsg),
		});
	});

	it("ensures /context, status line, model selector, and idle compaction all agree on used tokens", () => {
		const { session, append } = createSession();
		append(user("query", 1000), assistant(250, 2000));
		const used = session.getContextBreakdown()?.usedTokens;
		expect(used).toBeNumber();
		expect(computeSessionContextBreakdown(session).usedTokens).toBe(used!);
		expect(statusLine(session).contextBreakdown().usedTokens).toBe(used!);
		expect(session.getContextUsage()?.tokens).toBe(used!);
	});

	it("uses live in-flight pending snapshot when request is active", async () => {
		const { session, agent } = createSession();
		const finish = await hangPrompt(session, agent, "query");
		const breakdown = session.getContextBreakdown();
		expect(breakdown?.anchored).toBe(true);
		expect(breakdown?.usedTokens).toBeGreaterThan(0);
		await finish();
	});

	it("prefers a completed in-turn provider anchor over the pending snapshot", async () => {
		const { session, agent, append } = createSession();
		const finish = await hangPrompt(session, agent, "new question");
		// While the request hangs, the turn's user message lands plus a completed tool step with a large prompt count.
		append(user("new question", 5000), assistant(9000, 6000, { stopReason: "toolUse" }));
		// The in-turn anchor must win over the tiny turn-start pending estimate.
		const breakdown = session.getContextBreakdown();
		expect(breakdown?.anchored).toBe(true);
		expect(breakdown?.usedTokens).toBeGreaterThanOrEqual(9000);
		await finish();
	});

	it("keeps the pending snapshot (not a pre-cutoff anchor) while the first turn response is pending", async () => {
		const { session, agent, append } = createSession();
		// A prior completed turn establishes a real anchor that predates the new prompt.
		append(user("old", 1000), assistant(5000, 2000));
		const finish = await hangPrompt(session, agent, "explain this in detail ".repeat(200));
		// Pending accounts for the just-submitted prompt on top of the prior anchor; the stale anchor alone reads ~5000.
		const breakdown = session.getContextBreakdown();
		expect(breakdown?.anchored).toBe(true);
		expect(breakdown?.usedTokens).toBeGreaterThan(5500);
		await finish();
	});

	// A before_agent_start extension can hand back a system prompt with an undefined section; both estimate
	// paths must tolerate it rather than throw "Failed to measure JavaScript string" (issue #9331).
	it("tolerates an undefined system-prompt section without throwing", () => {
		const { session } = createSession(["You are a helpful assistant.", undefined as unknown as string, "trailing"]);
		const breakdown = session.getContextBreakdown();
		expect(Number.isFinite(breakdown?.systemContextTokens ?? Number.NaN)).toBe(true);
		expect(breakdown?.usedTokens ?? -1).toBeGreaterThanOrEqual(0);
	});
});

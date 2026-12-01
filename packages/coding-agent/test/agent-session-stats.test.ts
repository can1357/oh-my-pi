import { afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model, ToolResultMessage, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import { redactSensitiveCredentials, withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { estimateToolSchemaTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import {
	createTestSession,
	disposeTestSessions,
	harnessDir,
	onDispose,
	sonnet,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function usage(input: number, output = 0, extra: Partial<Usage> = {}): Usage {
	return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: zeroCost, ...extra };
}

function reply(text: string, extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return { ...createAssistantMessage(text), model: sonnet().id, timestamp: 1, ...extra };
}

const resultBase = { role: "toolResult" as const, toolName: "read", isError: false, timestamp: 3 };

function toolResult(toolCallId: string, text: string, extra: Partial<ToolResultMessage> = {}): ToolResultMessage {
	return { ...resultBase, toolCallId, content: [{ type: "text", text }], ...extra };
}

function seeded(messages: Message[]): SessionManager {
	const manager = SessionManager.inMemory();
	for (const message of messages) manager.appendMessage(message);
	return manager;
}

function appendUsage(manager: SessionManager, input: number, cost = input, extra: Partial<Usage> = {}): void {
	const { api, provider, model, stopReason } = reply("");
	const spent = usage(input, 0, { cost: { ...zeroCost, total: cost }, ...extra });
	const context = { sessionId: manager.getSessionId(), parentId: manager.getLeafId() };
	manager.appendModelUsage(
		{ purpose: "auto-thinking", role: "smol", api, provider, model, stopReason, usage: spent },
		context,
	);
}

describe("AgentSession session stats", () => {
	afterEach(disposeTestSessions);

	it("includes non-transcript model usage without inflating message counts", () => {
		const sessionManager = SessionManager.inMemory();
		appendUsage(sessionManager, 11, 6, { output: 2, cacheRead: 3, totalTokens: 16, reasoningTokens: 1 });

		const stats = createTestSession({ sessionManager }).session.getSessionStats();

		expect(stats.tokens).toEqual({ input: 11, output: 2, reasoning: 1, cacheRead: 3, cacheWrite: 0, total: 16 });
		expect(stats).toMatchObject({ cost: 6, totalMessages: 0, assistantMessages: 0 });
	});

	it("keeps mixed peak and off-peak charges in session and footer totals after resume", async () => {
		const model = getBundledModel("deepseek", "deepseek-v4-flash")!;
		const target = { api: model.api, provider: model.provider, model: model.id };
		const cwd = harnessDir().path();
		const manager = SessionManager.create(cwd, cwd);
		manager.appendMessage({ role: "user", content: "First request", timestamp: 1 });
		for (const [timestamp, input, output] of [
			[Date.parse("2026-09-10T03:59:59Z"), 0.3, 1.2],
			[Date.parse("2026-09-10T04:00:00Z"), 0.15, 0.6],
		]) {
			const cost = { ...zeroCost, input, output, total: input + output };
			manager.appendMessage(reply("Recorded response", { ...target, timestamp, usage: usage(1e6, 1e6, { cost }) }));
		}
		const { session } = createTestSession({ model, sessionManager: manager });
		expect(session.getSessionStats().cost).toBeCloseTo(2.25, 8);
		// The production status line's cumulative usage aggregator.
		expect(manager.getUsageStatistics().cost).toBeCloseTo(2.25, 8);
		await manager.flush();
		await session.dispose();
		await manager.close();

		const options = { initialCwd: cwd, suppressBreadcrumb: true };
		const resumed = await SessionManager.open(manager.getSessionFile()!, undefined, undefined, options);
		onDispose(() => resumed.close());
		expect(createTestSession({ model, sessionManager: resumed }).session.getSessionStats().cost).toBeCloseTo(2.25, 8);
		expect(resumed.getUsageStatistics()).toMatchObject({ input: 2e6, output: 2e6, cost: 2.25 });
	});

	it.each([
		["reset", (manager: SessionManager) => manager.appendResetBoundary()],
		[
			"compaction",
			(manager: SessionManager) => {
				manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
				const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: 2 });
				manager.appendCompaction("summary", undefined, kept, 100);
			},
		],
	] as const)("excludes model usage outside the latest %s window", (_name, boundary) => {
		const sessionManager = SessionManager.inMemory();
		appendUsage(sessionManager, 100);
		boundary(sessionManager);
		appendUsage(sessionManager, 7);

		const { session } = createTestSession({ sessionManager });

		expect(session.getSessionStats()).toMatchObject({ tokens: { total: 7 }, cost: 7 });
	});

	it("preserves authoritative provider occupancy above the local transcript estimate", () => {
		const answer = reply("ok", { usage: usage(120_000, 2) });
		const { session, agent } = createTestSession({
			messages: [{ role: "user", content: "Hello", timestamp: 1 }, answer],
		});
		const contextWindow = sonnet().contextWindow!;

		const directUsage = session.getContextUsage();

		// The provider's prompt, and the answer the next request carries on top of it.
		const tokens = 120_000 + agent.tokenizer.countMessage(answer);
		expect(directUsage).toEqual({ tokens, contextWindow, percent: (tokens / contextWindow) * 100 });
		expect(session.getSessionStats().contextUsage).toEqual(directUsage);
	});

	// The context figure is what the next request sends: the provider's prompt for the latest turn, and
	// that turn's answer, which the prompt did not hold. Leaving the answer out read low by its size
	// until the next response. A provider-reported context occupancy already holds the answer, and so does
	// the total the prompt falls back to when the provider reported no prompt tokens.
	it.each<[string, Partial<Usage>, (answerTokens: number) => number]>([
		["counts the latest answer on top of the provider's prompt", {}, answerTokens => 10_000 + answerTokens],
		[
			"counts the answer at no more than the output the provider reported for it",
			{ output: 100, totalTokens: 10_100 },
			() => 10_100,
		],
		["takes a provider-reported context occupancy as holding the answer", { contextTokens: 12_000 }, () => 12_000],
		[
			"takes the total as holding the answer when the provider reported no prompt tokens",
			{ input: 0, output: 100, totalTokens: 10_100 },
			() => 10_100,
		],
	])("%s", (_name, overrides, expectedTokens) => {
		const target = sonnet();
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "Write the migration plan.", timestamp: 1 });
		const answer: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Move the table, then backfill its rows in batches. ".repeat(200) }],
			api: target.api,
			provider: target.provider,
			model: target.id,
			usage: {
				input: 10_000,
				output: 5_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				...overrides,
			},
			stopReason: "stop",
			timestamp: 2,
		};
		manager.appendMessage(answer);
		const { session } = createTestSession({ model: target, sessionManager: manager });

		const answerTokens = session.agent.tokenizer.countMessage(answer);
		expect(session.getContextUsage()?.tokens).toBe(expectedTokens(answerTokens));
	});

	// The next request replays the anchor turn as `transformMessages` sends it. On the Claude API the latest turn to
	// survive keeps the signed thinking of tool calls that ended without a tool-use stop (`stop` or `length`), and
	// Claude bills that reasoning at the turn's output; Bedrock's replay strips those signatures, and every replay
	// strips them from an older turn, so only the visible blocks count there. A turn cut off by `length` with nothing
	// but thinking is dropped from the replay, so it adds no answer. The cases run on the anchor of the session branch,
	// and one on the live anchor of a session whose branch is empty.
	describe("counts the anchor's answer as the next request replays it", () => {
		const claudeApi = getBundledModel("anthropic", "claude-opus-5-5");
		const bedrock = getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5-5");
		const signedThinking = {
			type: "thinking",
			thinking: "Check the call sites first.",
			thinkingSignature: "s".repeat(4_000),
		} as const;
		const toolCallTurn: AssistantMessage["content"] = [
			signedThinking,
			{ type: "text", text: "Reading the file first." },
			{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
		];
		const ask: UserMessage = { role: "user", content: "Find the call sites.", timestamp: 1 };
		// The agent pairs every tool call with a result.
		const readResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "export const a = 1;" }],
			isError: false,
			timestamp: 3,
		};
		const turn = (
			target: Model,
			content: AssistantMessage["content"],
			stopReason: AssistantMessage["stopReason"],
			timestamp = 2,
		): AssistantMessage => ({
			role: "assistant",
			content,
			api: target.api,
			provider: target.provider,
			model: target.id,
			usage: {
				input: 10_000,
				output: 3_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 13_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			timestamp,
		});
		// A stored anchor is on the session branch; a live one is only in the agent's messages.
		const anchoredSession = (
			target: Model,
			messages: Message[],
			anchor: "stored" | "live",
			options: TestSessionOptions = {},
		) => {
			const manager = SessionManager.inMemory();
			if (anchor === "stored") for (const message of messages) manager.appendMessage(message);
			const { session } = createTestSession({ model: target, sessionManager: manager, ...options });
			if (anchor === "live") session.agent.replaceMessages(messages);
			return session;
		};
		// The answer of `anchor` without its thinking, as a request that unbinds its reasoning sends it.
		const withoutThinking = (anchor: AssistantMessage): AssistantMessage => ({
			...anchor,
			content: anchor.content.filter(block => block.type !== "thinking"),
		});

		type Row = [
			name: string,
			target: Model,
			content: AssistantMessage["content"],
			stopReason: AssistantMessage["stopReason"],
			anchor: "stored" | "live",
			answerTokens: (visibleTokens: number) => number,
		];
		it.each<Row>([
			[
				"counts the reasoning of a Claude API turn that stopped after its tool call",
				claudeApi,
				toolCallTurn,
				"stop",
				"stored",
				() => 3_000,
			],
			[
				"counts the reasoning of a Claude API turn that stopped after its tool call (live anchor)",
				claudeApi,
				toolCallTurn,
				"stop",
				"live",
				() => 3_000,
			],
			[
				"counts only the visible blocks of a Bedrock turn that stopped after its tool call",
				bedrock,
				toolCallTurn,
				"stop",
				"stored",
				visible => visible,
			],
			[
				"adds nothing for a thinking-only turn cut off by length, which the replay drops",
				claudeApi,
				[signedThinking],
				"length",
				"stored",
				() => 0,
			],
		])("%s", (_name, target, content, stopReason, anchor, answerTokens) => {
			const answer = turn(target, content, stopReason);
			const tail: Message[] = content.some(block => block.type === "toolCall") ? [readResult] : [];
			const session = anchoredSession(target, [ask, answer, ...tail], anchor);

			const tokenizer = session.agent.tokenizer;
			const visibleTokens = tokenizer.countMessage(answer, { excludeEncryptedReasoning: true });
			expect(session.getContextUsage()?.tokens).toBe(
				10_000 + answerTokens(visibleTokens) + tokenizer.countMessages(tail),
			);
		});

		it("counts an anchor that a later surviving turn follows as an older turn", () => {
			const anchor = turn(claudeApi, toolCallTurn, "stop");
			// Interrupted while it streamed: an aborted turn anchors nothing, but its text survives the replay, so it
			// is the latest turn and the anchor replays with its signatures stripped.
			const interrupted = turn(claudeApi, [{ type: "text", text: "Opening a.ts" }], "aborted", 4);
			const messages = [ask, anchor, readResult, interrupted];
			const session = anchoredSession(claudeApi, messages, "stored");
			// The running session's transcript holds the aborted turn; a rebuild from the branch drops it.
			session.agent.replaceMessages(messages);

			const tokenizer = session.agent.tokenizer;
			expect(session.getContextUsage()?.tokens).toBe(
				10_000 +
					tokenizer.countMessage(anchor, { excludeEncryptedReasoning: true }) +
					tokenizer.countMessages([readResult, interrupted]),
			);
		});

		// The transcript can hold a copy of the branch entry (a rebuild can return copies), which the anchor then
		// matches by timestamp. The next request sends the transcript's copy, so the answer is counted from it.
		it("counts the transcript's copy of an anchor that the branch entry matches by timestamp", () => {
			const stored = turn(
				claudeApi,
				[{ type: "text", text: "Move the table, then backfill its rows in batches. ".repeat(100) }],
				"stop",
			);
			const transcribed: AssistantMessage = { ...stored, content: [{ type: "text", text: "Move the table." }] };
			const session = anchoredSession(claudeApi, [ask, stored], "stored");
			session.agent.replaceMessages([ask, transcribed]);

			expect(session.getContextUsage()?.tokens).toBe(10_000 + session.agent.tokenizer.countMessage(transcribed));
		});

		// The request sanitizer drops a tool call whose id the target cannot replay (an empty one here) and keeps the
		// rest of the turn, so that call's arguments reach no request, whatever their size: the turn meters as its text
		// alone. About 2,000 tokens of arguments stay under the turn's 3,000-token output, so the cap cannot hide them.
		it("charges nothing for a malformed tool call that the replay drops from the answer", () => {
			const text = { type: "text", text: "Writing the plan." } as const;
			const call = {
				type: "toolCall",
				id: "",
				name: "write",
				arguments: { path: "plan.md", content: "x".repeat(8_000) },
			} as const;
			const session = anchoredSession(claudeApi, [ask, turn(claudeApi, [text, call], "toolUse")], "stored");

			expect(session.getContextUsage()?.tokens).toBe(
				10_000 + session.agent.tokenizer.countMessage(turn(claudeApi, [text], "toolUse")),
			);
		});

		// An OpenAI Chat Completions request keeps a call to a tool it declares even when the name breaks the target's
		// charset (a dotted name here), so the call's arguments reach the request and the turn meters with them. They
		// are the same size as above and stay under the turn's 3,000-token output.
		it("counts a call to a dotted tool name that the request declares", () => {
			const completions = buildModel({
				id: "local/assistant",
				name: "Local Assistant",
				api: "openai-completions",
				provider: "local-openai",
				baseUrl: "http://127.0.0.1:18080/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 16_384,
				maxTokens: 4096,
			});
			const powerState: AgentTool = {
				name: "power.state",
				label: "Power state",
				description: "Read the device's power state.",
				parameters: type("object"),
				execute: async () => ({ content: [{ type: "text" as const, text: "on" }] }),
			};
			const answer = turn(
				completions,
				[
					{ type: "text", text: "Checking the power state." },
					{ type: "toolCall", id: "call-1", name: "power.state", arguments: { detail: "x".repeat(8_000) } },
				],
				"toolUse",
			);
			const result: ToolResultMessage = {
				...readResult,
				toolName: "power.state",
				content: [{ type: "text", text: "on" }],
			};
			const session = anchoredSession(completions, [ask, answer, result], "stored");
			session.agent.setTools([powerState]);

			const tokenizer = session.agent.tokenizer;
			expect(session.getContextUsage()?.tokens).toBe(
				10_000 + tokenizer.countMessage(answer) + tokenizer.countMessage(result),
			);
		});

		// Anthropic requires a native server tool's call and result replayed unchanged, and no other provider reads
		// them, so a session that moved from the Claude API to Bedrock is sent a Claude API answer's text alone. The
		// turn's `usage.output` counts only what the model wrote, not the result the server inserted, so the output
		// cap leaves the result out: the Claude API answer reports 300 output tokens, less than the result's size.
		it.each<
			[
				name: string,
				target: Model,
				output: number,
				answerTokens: (searchTokens: number, visibleTokens: number) => number,
			]
		>([
			[
				"counts a native web search in a Claude API answer that the Claude API replays",
				claudeApi,
				300,
				(searchTokens, visibleTokens) => searchTokens + visibleTokens,
			],
			[
				"counts no native web search in a Claude API answer that Bedrock replays",
				bedrock,
				3_000,
				(_searchTokens, visibleTokens) => visibleTokens,
			],
		])("%s", (_name, target, output, answerTokens) => {
			// The search's call and its ~2,500-token result.
			const searchTurn = turn(
				claudeApi,
				[
					{
						type: "anthropicServerTool",
						block: {
							type: "server_tool_use",
							id: "srvtoolu_1",
							name: "web_search",
							input: { query: "call sites" },
						},
					},
					{
						type: "anthropicServerTool",
						block: {
							type: "web_search_tool_result",
							tool_use_id: "srvtoolu_1",
							content: [
								{
									type: "web_search_result",
									url: "https://example.com/a.ts",
									title: "a.ts",
									encrypted_content: "e".repeat(10_000),
								},
							],
						},
					},
					{ type: "text", text: "The call sites are in a.ts." },
				],
				"stop",
			);
			const answer = { ...searchTurn, usage: { ...searchTurn.usage, output, totalTokens: 10_000 + output } };
			const session = anchoredSession(target, [ask, answer], "stored");

			const tokenizer = session.agent.tokenizer;
			// The floor count leaves the server-tool blocks out, so it is the answer's text alone.
			const visibleTokens = tokenizer.countMessage(answer, { excludeEncryptedReasoning: true });
			const searchTokens = tokenizer.countMessage(answer) - visibleTokens;
			expect(searchTokens).toBeGreaterThan(2_000);
			expect(session.getContextUsage()?.tokens).toBe(10_000 + answerTokens(searchTokens, visibleTokens));
		});

		// On a prefix-bound target (Claude Opus 5.5 on the Claude API), a turn's thinking is bound to the history before
		// it. A later rewrite of that history (a pruned tool result here) unbinds it, and the next request drops it; a
		// rewrite before the turn was written leaves it bound.
		it.each<[name: string, prunedAt: number, keepsThinking: boolean]>([
			["counts no thinking that a later rewrite of the history before its turn unbinds", 10, false],
			["counts the reasoning of a turn written after the history before it was rewritten", 3, true],
		])("%s", (_name, prunedAt, keepsThinking) => {
			expect(claudeApi.thinking?.prefixBinding).toBe(true);
			const earlier = turn(
				claudeApi,
				[{ type: "toolCall", id: "call-0", name: "read", arguments: { path: "b.ts" } }],
				"toolUse",
			);
			const pruned: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "call-0",
				toolName: "read",
				content: [{ type: "text", text: "[pruned]" }],
				isError: false,
				prunedAt,
				timestamp: 3,
			};
			const anchor = turn(claudeApi, toolCallTurn, "stop", 4);
			const result: ToolResultMessage = { ...readResult, timestamp: 5 };
			const session = anchoredSession(claudeApi, [ask, earlier, pruned, anchor, result], "stored");

			const tokenizer = session.agent.tokenizer;
			const answerTokens = keepsThinking ? 3_000 : tokenizer.countMessage(withoutThinking(anchor));
			expect(session.getContextUsage()?.tokens).toBe(10_000 + answerTokens + tokenizer.countMessage(result));
		});

		// A signing Anthropic target binds a turn's thinking to the credential that wrote it: when the session moves to
		// another account (an explicit pin here), the next request drops that thinking.
		it.each<[name: string, account: "writer" | "other", keepsThinking: boolean]>([
			["counts no thinking that another account than the session's wrote", "other", false],
			["counts the reasoning of a turn that the session's account wrote", "writer", true],
		])("%s", async (_name, account, keepsThinking) => {
			const storage = await AuthStorage.create(":memory:");
			// The session reads this store, so it is disposed before the store closes.
			onDispose(() => storage.close());
			// The figure reads the session's credential from `sessions.sticky`, which reports none while the provider
			// has an environment key, though stored OAuth accounts still serve the session first.
			const envKeys = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
			const savedEnv = envKeys.map(key => [key, process.env[key]] as const);
			for (const key of envKeys) delete process.env[key];
			try {
				for (const name of ["writer", "other"]) {
					await storage.credentials.upsert("anthropic", {
						type: "oauth",
						access: `access-${name}`,
						refresh: `refresh-${name}`,
						expires: Date.now() + 60_000,
						accountId: `account-${name}`,
						email: `${name}@example.com`,
					});
				}
				const accounts = storage.oauth.accounts("anthropic");
				const credentialId = (name: string): number => {
					const found = accounts.find(candidate => candidate.accountId === `account-${name}`);
					if (!found) throw new Error(`Expected the ${name} account`);
					return found.credentialId;
				};
				const anchor: AssistantMessage = {
					...turn(claudeApi, toolCallTurn, "stop"),
					credentialId: credentialId("writer"),
				};
				const session = anchoredSession(claudeApi, [ask, anchor, readResult], "stored", {
					registry: { authStorage: storage, modelRegistry: new ModelRegistry(storage) },
				});
				// The session's requests resolve their credential under its provider session id.
				const sessionId = session.agent.sessionId;
				if (!sessionId) throw new Error("Expected a provider session id");
				expect(storage.sessions.pin("anthropic", sessionId, credentialId(account))).toBe(true);

				const tokenizer = session.agent.tokenizer;
				const answerTokens = keepsThinking ? 3_000 : tokenizer.countMessage(withoutThinking(anchor));
				expect(session.getContextUsage()?.tokens).toBe(10_000 + answerTokens + tokenizer.countMessage(readResult));
			} finally {
				for (const [key, value] of savedEnv) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			}
		});

		// With `secrets.enabled`, the session's requests redact credential-shaped tokens, so the next request sends the
		// answer with each such token replaced by a short marker.
		it.each<[name: string, secrets: boolean]>([
			["counts an answer with the credential-shaped tokens that the session's requests redact", true],
			["counts an answer as written when the session's requests redact nothing", false],
		])("%s", (_name, secrets) => {
			const token = `ghp_${"Ab1".repeat(12)}`;
			const text = `Export GITHUB_TOKEN=${token}, then rerun the release. `.repeat(20);
			const answer = turn(claudeApi, [{ type: "text", text }], "stop");
			const session = anchoredSession(claudeApi, [ask, answer], "stored", {
				settings: Settings.isolated({ "compaction.enabled": false, "secrets.enabled": secrets }),
			});

			const sent = secrets ? withCredentialRedaction(true, () => redactSensitiveCredentials(text)) : text;
			expect(sent !== text).toBe(secrets);
			expect(session.getContextUsage()?.tokens).toBe(
				10_000 + session.agent.tokenizer.countMessage({ ...answer, content: [{ type: "text", text: sent }] }),
			);
		});
	});

	it("treats legacy assistant messages without usage as zero-cost history", async () => {
		// Written before assistant messages carried usage (or provider/model).
		const legacy = { role: "assistant", content: [], timestamp: 2 } as unknown as AssistantMessage;
		const sessionManager = seeded([{ role: "user", content: "Q", timestamp: 1 }, legacy]);
		const { session, agent } = createTestSession({ sessionManager });

		const stats = session.getSessionStats();
		expect(stats.assistantMessages).toBe(1);
		expect(stats.tokens).toEqual({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
		expect(stats.cost).toBe(0);

		// Lifecycle events still flow over the usage-less history.
		const lifecycleEvents: string[] = [];
		const agentEnd = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "turn_start" || event.type === "agent_end") lifecycleEvents.push(event.type);
			if (event.type === "agent_end") agentEnd.resolve();
		});
		agent.emitExternalEvent({ type: "turn_start" });
		agent.emitExternalEvent({ type: "agent_end", messages: [] });
		await agentEnd.promise;
		expect(lifecycleEvents).toEqual(["turn_start", "agent_end"]);
	});

	it.each([true, false])("reconstructs tool-loop context without provider prompt usage (persisted: %p)", persisted => {
		const outputOnly = usage(0, 29);
		const messages: Message[] = [
			{ role: "user", content: "Map the repository architecture.", timestamp: 1 },
			reply("", {
				content: [{ type: "toolCall", id: "read-1", name: "read", arguments: {} }],
				usage: outputOnly,
				stopReason: "toolUse",
				timestamp: 2,
			}),
			toolResult("read-1", "architecture findings\n".repeat(2_000)),
			reply("Done.", {
				usage: outputOnly,
				contextSnapshot: { promptTokens: 29, nonMessageTokens: 0 },
				timestamp: 4,
			}),
		];
		const sessionManager = persisted ? seeded(messages) : SessionManager.inMemory();

		const { session } = createTestSession({ sessionManager, messages });

		expect(session.getContextUsage()?.tokens).toBeGreaterThan(1_000);
	});

	it("aggregates provider credits and concrete routed models", () => {
		const routed = (upstreamModel: string, credits?: Usage["credits"]) =>
			reply("x", { upstreamModel, usage: usage(1, 1, { credits }) });
		const { session } = createTestSession({
			messages: [
				routed("claude-opus-4-6", { cost: 2.5, committedCost: 2, acuCost: 0.25 }),
				routed("claude-opus-4-6", { cost: 1.5, committedCost: 1, acuCost: 0.75 }),
				routed("swe-1-7-medium"),
			],
		});

		const stats = session.getSessionStats();

		expect(stats.credits).toEqual({ cost: 4, committedCost: 3, acuCost: 1 });
		expect(stats.routedModels).toEqual({ "claude-opus-4-6": 2, "swe-1-7-medium": 1 });
	});

	it("counts failed edits by the kind the engine recorded", () => {
		const results: Array<[toolName: string, isError: boolean, details?: object]> = [
			["edit", true, { diff: "", errorKind: "unseen_lines" }],
			["edit", true, { diff: "", errorKind: "stale_tag" }],
			["edit", true, { diff: "", errorKind: "unseen_lines" }],
			// Written before edits recorded a kind.
			["edit", true],
			["edit", false, { diff: "+1|x" }],
			["bash", true, { errorKind: "parse" }],
		];
		const { session } = createTestSession({
			messages: results.map(([toolName, isError, details], i) =>
				toolResult(`call-${i}`, "result", { toolName, isError, details, timestamp: i }),
			),
		});

		expect(session.getSessionStats().editRejections).toEqual({ unseen_lines: 2, stale_tag: 1 });
	});

	it("drops anchored tool schemas after switching to a model that defers them", () => {
		const inlineModel: Model = { ...sonnet(), toolSchemasInContext: true };
		const tool: AgentTool = {
			name: "mcp__catalog__search",
			label: "Search",
			description: "Search account records with detailed filters. ".repeat(2_000),
			parameters: type("object"),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		};
		const { session, agent, sessionManager } = createTestSession({ model: inlineModel, tools: [tool] });
		const schemaTokens = estimateToolSchemaTokens(agent.state.tools, agent.tokenizer);
		const promptTokens = schemaTokens + 1_000;
		const messages: Message[] = [
			{ role: "user", content: "Look up the account.", timestamp: 1 },
			reply("Found it.", {
				usage: usage(promptTokens),
				contextSnapshot: { promptTokens, nonMessageTokens: schemaTokens, toolSchemaTokens: schemaTokens },
				timestamp: 2,
			}),
		];
		for (const message of messages) sessionManager.appendMessage(message);
		agent.replaceMessages(messages);
		const inlineTokens = session.getContextUsage()?.tokens ?? 0;

		agent.setModel({ ...inlineModel, toolSchemasInContext: false });

		expect(inlineTokens).toBeGreaterThanOrEqual(promptTokens);
		expect(session.getContextUsage()?.tokens).toBe(inlineTokens - schemaTokens);
	});

	it("does not recount tool results a rebuilt Cursor turn's usage already holds (#20510)", () => {
		// Cursor ran the turn's tools server-side, so its reported context holds the results the host stored after it.
		const ids = Array.from({ length: 37 }, (_, i) => `t${i}`);
		const calls = ids.map(id => ({ type: "toolCall" as const, id, name: "bash", arguments: {} }));
		const sessionManager = seeded([
			{ role: "user", content: "go", timestamp: 999 },
			reply("", {
				content: [...calls, { type: "text", text: "done" }],
				api: "cursor-agent",
				provider: "cursor",
				model: "gemini-4-neon",
				usage: usage(0, 0, { contextTokens: 183_384 }),
				timestamp: 1_000,
				completedAt: 100_000,
			}),
			...calls.map(call => toolResult(call.id, "x".repeat(13_558), { toolName: "bash", timestamp: 2_000 })),
		]);

		expect(createTestSession({ sessionManager }).session.getContextUsage()?.tokens).toBe(183_384);
	});
});

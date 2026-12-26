/**
 * Contract: `SessionMaintenance.contextFitsModel(model)` judges the request `model` itself would receive.
 * Native Responses reasoning replays only to its producing model while its session replays native history,
 * so a different retry candidate is not charged the active model's replayed reasoning.
 */
import { constants, Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, Effort, type Message, type Model, type ProviderSessionState } from "@oh-my-pi/pi-ai";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import {
	conversationStorePath,
	deleteConversation,
	readConversationCheckpoint,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import { AgyHost, type AgyConnection } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { transcriptDigest } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { PromptResponse } from "@oh-my-pi/pi-utils/acp";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const active = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.1-sol");
// Same encoding, another model: it gets the turns re-encoded without their reasoning.
const candidate: Model<"openai-codex-responses"> = {
	...getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6-sol"),
	contextWindow: 2_000,
};
const reasoningItem = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e".repeat(16_000) };

function responsesTurn(producer: Model, text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: producer.api,
		provider: producer.provider,
		model: producer.id,
		providerPayload: {
			type: "openaiResponsesHistory",
			provider: producer.provider,
			dt: true,
			items: [reasoningItem, { type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
		},
		usage: {
			input: 0,
			output: 6_000,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 6_000,
			reasoningTokens: 5_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

const codexTurn = (text: string, timestamp: number) => responsesTurn(active, text, timestamp);

/** Maintenance over `messages`; `usageTokens` adds provider usage anchored to the active model's last request. */
function maintenance(
	messages: AgentMessage[],
	options: {
		usageTokens?: number;
		providerSessionState?: Map<string, ProviderSessionState>;
		sessionManager?: SessionManager;
		tools?: AgentTool[];
		systemPrompt?: string[];
		thinkingLevel?: Effort;
		cwd?: string;
	} = {},
): SessionMaintenance {
	const agent = new Agent({
		initialState: {
			model: active,
			systemPrompt: options.systemPrompt ?? [],
			tools: options.tools ?? [],
			thinkingLevel: options.thinkingLevel,
			messages,
		},
	});
	const sessionManager = options.sessionManager ?? SessionManager.inMemory(options.cwd);
	const host = {
		agent,
		settings: Settings.isolated({ "compaction.reserveTokens": 200 }),
		model: () => active,
		messages: () => agent.state.messages,
		nonMessageTokenSource: () => ({}),
		providerSessionState: options.providerSessionState,
		sessionManager,
		buildDisplaySessionContext: (model: Model = active) => sessionManager.buildSessionContext({ model }),
		getContextUsage: ({ contextWindow }: { contextWindow: number }) =>
			options.usageTokens === undefined
				? undefined
				: { tokens: options.usageTokens, contextWindow, percent: (options.usageTokens / contextWindow) * 100 },
	} as unknown as SessionMaintenanceHost;
	return new SessionMaintenance(host);
}

const user = (content: string, timestamp = 0) => ({ role: "user" as const, content, timestamp });
const smallActive = { ...active, contextWindow: 2_000 };
const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };

/** A session holding a remote compaction kept at the entry `beforeKept` returns. */
function remoteCompacted(beforeKept: (sessionManager: SessionManager) => string): SessionManager {
	const sessionManager = SessionManager.inMemory();
	const keptId = beforeKept(sessionManager);
	const compactionItem = { type: "compaction", encrypted_content: "native-state" };
	sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
		preserveData: {
			openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
		},
	});
	return sessionManager;
}

const unreported: AssistantMessage = {
	...codexTurn("Important conclusion.", 1),
	content: [
		{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoningItem) },
		{ type: "text", text: "Important conclusion." },
	],
};
delete unreported.usage.reasoningTokens;

describe("SessionMaintenance.contextFitsModel", () => {
	it("fits a candidate whose request drops the active model's replayed reasoning", () => {
		const turn = codexTurn("Important conclusion.", 1);
		expect(convertCodexResponsesMessages(candidate, { messages: [turn] }).some(i => i.type === "reasoning")).toBe(
			false,
		);
		expect(maintenance([turn]).contextFitsModel(candidate)).toBe(true);
		// Control: the producing model replays the 5,000 reasoning tokens, so the same window cannot hold them.
		expect(maintenance([turn]).contextFitsModel(smallActive)).toBe(false);
	});

	it.each([
		["reported reasoning tokens", codexTurn("Important conclusion.", 1)],
		["no reported reasoning tokens, at its signature price", unreported],
	])("moves provider usage off a replay with %s", (_label, turn) => {
		// The active model's last prompt replayed the turn's ~5,000 reasoning tokens.
		const retained = [user("Question?"), turn, user("And then?", 2)];
		expect(maintenance(retained, { usageTokens: 5_100 }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(retained, { usageTokens: 5_100 }).contextFitsModel(smallActive)).toBe(false);
	});

	it("does not charge a candidate whose cold session rebuilds its own reasoning out of the request", () => {
		const copilot = { ...getBundledModel<"openai-responses">("github-copilot", "gpt-5.2"), contextWindow: 2_000 };
		const turn = responsesTurn(copilot, "Important conclusion.", 1);
		// A connection-bound host starts cold until its first response; a warm one replays the reasoning.
		expect(maintenance([turn], { providerSessionState: new Map() }).contextFitsModel(copilot)).toBe(true);
		expect(maintenance([turn]).contextFitsModel(copilot)).toBe(false);
	});

	it("takes a failed turn off the candidate's floor at the candidate's own count", () => {
		// 1,900 tokens of retained text (bytes/4) overflow the candidate's 1,800-token budget either way.
		const failed = codexTurn("Partial answer.", 1);
		expect(maintenance([user("x".repeat(7_600)), failed]).contextFitsModel(candidate, failed)).toBe(false);
	});

	it("judges a candidate that cannot replay a remote compaction on the history behind it", () => {
		const sessionManager = remoteCompacted(sm => {
			sm.appendMessage(user("x".repeat(16_000)));
			return sm.appendMessage(codexTurn("Compacted answer.", 1));
		});
		sessionManager.appendMessage(user("After compaction.", 2));
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		// The codex candidate replays the payload; Claude reads the ~4,000-token history behind it.
		expect(maintenance(live, { sessionManager }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
	});

	it("drops only the failed turn from a candidate's rebuilt history, not an earlier reply sharing its millisecond", () => {
		const sessionManager = remoteCompacted(sm => {
			sm.appendMessage(user("Question?"));
			// ~4,000 tokens of earlier reply, stamped the same millisecond as the failed turn.
			sm.appendMessage(responsesTurn(active, "x".repeat(16_000), 5));
			return sm.appendMessage(user("And then?", 6));
		});
		const failed: AssistantMessage = { ...responsesTurn(active, "Partial answer.", 5), stopReason: "error" };
		sessionManager.appendMessage(failed);
		// The failed turn is live in the agent; the rebuilt context leaves a trailing error turn out.
		const live = [...sessionManager.buildSessionContext({ model: active }).messages, failed];
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude, failed)).toBe(false);
	});

	it("counts the snapcompact archive behind a remote compaction as the text a reader of text in place of frames gets", () => {
		// DeepSeek V4.1 Flash cannot replay the remote compaction, so it reads the older archive, as text
		// (catalog `snapcompact-text-archive`).
		const deepseek = { ...getBundledModel("opencode-go", "deepseek-v4.1-flash"), contextWindow: 60_000 };
		const sessionManager = SessionManager.inMemory();
		const archivedId = sessionManager.appendMessage(user("Archived turn."));
		// ~33,000 tokens of kept source behind one frame; the reader takes 60% of its threshold of it.
		const text = "archived history line\n".repeat(6_000);
		const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
		sessionManager.appendCompaction("Archived onto frames.", undefined, archivedId, 40_000, {
			method: "snapcompact",
			preserveData: {
				snapcompact: {
					frames: [frame],
					text,
					textHead: text.slice(0, 100),
					textTail: text.slice(-100),
					totalChars: 216,
					truncatedChars: 0,
				},
			},
		});
		// ~25,000 tokens the remote compaction summarized and the archive's readers still read.
		sessionManager.appendMessage(user("y".repeat(100_000), 1));
		const keptId = sessionManager.appendMessage(user("Kept question.", 2));
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		expect(maintenance(live, { sessionManager }).contextFitsModel(deepseek)).toBe(false);
		// Control: a reader of the frames fits the same window.
		expect(maintenance(live, { sessionManager }).contextFitsModel({ ...claude, contextWindow: 60_000 })).toBe(true);
	});

	describe("antigravity-acp replay text limit", () => {
		const REPLAY_TEXT_LIMIT = 150_000;
		const agyCarbon = getBundledModel<"antigravity-acp">("antigravity-cli", "gemini-4-carbon");
		const agySonnet = getBundledModel<"antigravity-acp">("antigravity-cli", "claude-sonnet-5-5");

		afterEach(() => {
			vi.restoreAllMocks();
		});

		function plainReply(producer: Model, text: string, timestamp = 1): AssistantMessage {
			return {
				role: "assistant",
				content: [{ type: "text", text }],
				api: producer.api,
				provider: producer.provider,
				model: producer.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp,
			};
		}

		function fixtureAgentTool(name: string): AgentTool {
			return {
				name,
				label: name,
				description: "tool",
				parameters: type({}),
				async execute() {
					return { content: [{ type: "text", text: "ok" }], details: {} };
				},
			};
		}

		/** Create a persisted agy SQLite conversation store and record a turn-end checkpoint for `prefix + reply`. */
		function createSavedCheckpointedReply(
			geminiDir: string,
			prefix: Message[],
			text: string,
			timestamp = 1,
		): { conversationId: string; reply: AssistantMessage } {
			const conversationId = crypto.randomUUID();
			const file = conversationStorePath(geminiDir, conversationId);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			const db = new Database(file);
			db.run("PRAGMA journal_mode = wal");
			db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
			for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
				db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY, data TEXT)`);
				db.run(`INSERT INTO ${table} VALUES (0, '${table} 0'), (1, '${table} 1')`);
			}
			db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [conversationId, crypto.randomUUID()]);
			db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
			db.close();

			const base = plainReply(agyCarbon, text, timestamp);
			const digest = transcriptDigest([...prefix, base]);
			const checkpoint = readConversationCheckpoint(geminiDir, conversationId, digest);
			return {
				conversationId,
				reply: {
					...base,
					providerPayload: {
						type: "antigravityCli",
						conversationId,
						digest,
						checkpoint,
					},
				},
			};
		}

		/** Drive one real `AgyHost.step` against a typed in-memory ACP transport so its live ledger holds `messages`. */
		async function seedLiveAgyHost(
			geminiDir: string,
			messages: Message[],
			mode: { kind: "stop"; text: string } | { kind: "parkTool"; text: string; toolName: string },
			stepInput: {
				tools?: AgentTool[];
				systemPrompt?: string[];
				cwd?: string;
				reasoning?: string;
			} = {},
		): Promise<{ host: AgyHost; output: AssistantMessage }> {
			const abort = new AbortController();
			const exited = Promise.withResolvers<number>();
			let pendingPrompt: PromiseWithResolvers<PromptResponse> | undefined;
			const host = new AgyHost({
				schedule: () => ({ cancel: () => {} }),
				startTransport: async input => {
					const connection: AgyConnection = {
						signal: abort.signal,
						initialize: async () => ({ protocolVersion: 1 }),
						newSession: async () => ({ sessionId: crypto.randomUUID(), configOptions: [] }),
						loadSession: async () => ({ configOptions: [] }),
						closeSession: async () => ({}),
						setSessionConfigOption: async () => ({ configOptions: [] }),
						cancel: async () => {
							pendingPrompt?.resolve({ stopReason: "cancelled" });
						},
						prompt: () => {
							const currentId = host.conversationId!;
							const response = Promise.withResolvers<PromptResponse>();
							pendingPrompt = response;
							queueMicrotask(() => {
								input.onUpdate({
									sessionId: currentId,
									update: {
										sessionUpdate: "agent_message_chunk",
										content: { type: "text", text: mode.text },
									},
								});
								if (mode.kind === "stop") {
									response.resolve({ stopReason: "end_turn" });
								} else {
									input.onUpdate({
										sessionId: currentId,
										update: {
											sessionUpdate: "tool_call",
											toolCallId: "call_1",
											title: `mcp_ide-tools_${mode.toolName}`,
											status: "in_progress",
										},
									});
									void input.onCall(mode.toolName, {}, currentId);
								}
							});
							return response.promise;
						},
					};
					return {
						exited: exited.promise,
						close: () => {
							abort.abort();
							pendingPrompt?.reject(new Error("closed"));
							exited.resolve(0);
						},
						connection,
					};
				},
			});
			const stream = new AssistantMessageEventStream();
			const writer = new StepWriter(agyCarbon, stream);
			const activeTools = stepInput.tools ?? (mode.kind === "parkTool" ? [fixtureAgentTool(mode.toolName)] : []);
			await host.step(
				agyCarbon,
				{
					messages,
					systemPrompt: stepInput.systemPrompt,
					tools: activeTools.map(tool => ({
						name: tool.name,
						description: tool.description,
						parameters: tool.parameters,
					})),
				},
				{
					geminiDir,
					cwd: stepInput.cwd,
					reasoning: stepInput.reasoning,
					credentialVersion: "v1",
				},
				writer,
			);
			return { host, output: writer.output };
		}

		it("rejects an un-checkpointed replay past REPLAY_TEXT_LIMIT despite ample token window, and fits one under it", () => {
			const oversized = [user("q"), plainReply(claude, "x".repeat(REPLAY_TEXT_LIMIT)), user("follow up", 2)];
			const fitting = [user("q"), plainReply(claude, "x".repeat(40_000)), user("follow up", 2)];

			expect(maintenance(oversized).contextFitsModel(agyCarbon)).toBe(false);
			expect(maintenance(fitting).contextFitsModel(agyCarbon)).toBe(true);
		});

		it("fits past REPLAY_TEXT_LIMIT only when a usable saved checkpoint store covers the prefix, and rejects once the store is missing", async () => {
			const tempDir = await TempDir.create("agy-ckpt-fit-");
			try {
				const accountDir = path.join(tempDir.path(), "acct");
				vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(tempDir.path());
				const q1 = user("initial");
				const { conversationId, reply: checkpointed } = createSavedCheckpointedReply(
					accountDir,
					[q1],
					"x".repeat(REPLAY_TEXT_LIMIT + 10_000),
					1,
				);
				const shortTail = [q1, checkpointed, user("short follow-up", 2)];

				expect(maintenance(shortTail).contextFitsModel(agyCarbon)).toBe(true);
				expect(
					maintenance([
						q1,
						checkpointed,
						user("next", 2),
						plainReply(claude, "y".repeat(REPLAY_TEXT_LIMIT), 3),
						user("again", 4),
					]).contextFitsModel(agyCarbon),
				).toBe(false);

				// Once the native store is swept or missing, metadata alone cannot discount the oversized prefix,
				// matching AgyHost.step()'s fallback to a full fresh replay.
				await deleteConversation(accountDir, conversationId);
				expect(maintenance(shortTail).contextFitsModel(agyCarbon)).toBe(false);
				await expect(seedLiveAgyHost(accountDir, shortTail, { kind: "stop", text: "never" })).rejects.toThrow(
					"above the 150000-byte limit",
				);
			} finally {
				await tempDir.remove();
			}
		});

		it("excludes a failed turn and includes pending messages when judging antigravity-acp replay fit", () => {
			const base = [user("q"), plainReply(claude, "x".repeat(120_000), 1)];
			const failed: AssistantMessage = { ...plainReply(claude, "y".repeat(40_000), 2), stopReason: "error" };

			expect(maintenance([...base, failed, user("retry", 3)]).contextFitsModel(agyCarbon)).toBe(false);
			expect(maintenance([...base, failed, user("retry", 3)]).contextFitsModel(agyCarbon, failed)).toBe(true);
			expect(maintenance(base).contextFitsModel(agyCarbon, undefined, [user("z".repeat(40_000), 2)])).toBe(false);
		});

		it("rejects an antigravity-acp candidate whose rebuilt history behind a remote compaction exceeds REPLAY_TEXT_LIMIT", () => {
			const sessionManager = remoteCompacted(sm => {
				sm.appendMessage(user("x".repeat(REPLAY_TEXT_LIMIT + 5_000)));
				return sm.appendMessage(codexTurn("Compacted answer.", 1));
			});
			sessionManager.appendMessage(user("After compaction.", 2));
			const live = sessionManager.buildSessionContext({ model: active }).messages;

			expect(maintenance(live, { sessionManager }).contextFitsModel(agyCarbon)).toBe(false);
		});

		it("fits an oversized prefix held by the session's live AgyHost ledger, and rejects parked-turn invalidations across model, tools, cwd, system prompt, and effort", async () => {
			const tempDir = await TempDir.create("agy-fit-test-");
			try {
				const cwdA = path.join(tempDir.path(), "cwd-a");
				const cwdB = path.join(tempDir.path(), "cwd-b");
				const sessionManager = SessionManager.inMemory(cwdA);
				const sessionKey = `antigravity-acp:${sessionManager.getSessionId()}`;

				const q1 = user("start");
				const bigReply = "a".repeat(REPLAY_TEXT_LIMIT + 5_000);
				const stopped = await seedLiveAgyHost(
					tempDir.path(),
					[q1],
					{ kind: "stop", text: bigReply },
					{ cwd: cwdA },
				);
				try {
					const states = new Map<string, ProviderSessionState>([[sessionKey, stopped.host]]);
					// Without the live host ledger, the un-checkpointed 155 KB reply overflows REPLAY_TEXT_LIMIT.
					expect(maintenance([q1, stopped.output], { sessionManager }).contextFitsModel(agyCarbon)).toBe(false);
					// Both idle (exact ledger match) and with a new user prompt resume without replaying the prefix.
					expect(
						maintenance([q1, stopped.output], { providerSessionState: states, sessionManager }).contextFitsModel(
							agyCarbon,
						),
					).toBe(true);
					expect(
						maintenance([q1, stopped.output, user("next", 2)], {
							providerSessionState: states,
							sessionManager,
						}).contextFitsModel(agySonnet),
					).toBe(true);
				} finally {
					await stopped.host.dispose();
				}

				const readTool = fixtureAgentTool("read");
				const writeTool = fixtureAgentTool("write");
				const parked = await seedLiveAgyHost(
					tempDir.path(),
					[q1],
					{ kind: "parkTool", text: bigReply, toolName: "read" },
					{
						tools: [readTool],
						systemPrompt: ["System prompt A"],
						cwd: cwdA,
						reasoning: "medium",
					},
				);
				try {
					const states = new Map<string, ProviderSessionState>([[sessionKey, parked.host]]);
					const call = parked.output.content.find(part => part.type === "toolCall");
					if (!call || call.type !== "toolCall") throw new Error("Expected parked tool call");
					const withResult: AgentMessage[] = [
						q1,
						parked.output,
						{
							role: "toolResult",
							toolCallId: call.id,
							toolName: call.name,
							content: [{ type: "text", text: "ok" }],
							isError: false,
							timestamp: 2,
						},
					];
					const matching = {
						providerSessionState: states,
						sessionManager,
						tools: [readTool],
						systemPrompt: ["System prompt A"],
						thinkingLevel: Effort.Medium,
					};
					// Matching request inputs resume the parked MCP call without replaying the 155 KB prefix.
					expect(maintenance(withResult, matching).contextFitsModel(agyCarbon)).toBe(true);
					// Any parked-turn invalidation that forces AgyHost.step() to discard resume must fail fit.
					expect(maintenance(withResult, matching).contextFitsModel(agySonnet)).toBe(false);
					expect(
						maintenance(withResult, { ...matching, tools: [readTool, writeTool] }).contextFitsModel(agyCarbon),
					).toBe(false);
					expect(
						maintenance(withResult, {
							...matching,
							sessionManager: SessionManager.inMemory(cwdB),
						}).contextFitsModel(agyCarbon),
					).toBe(false);
					expect(
						maintenance(withResult, { ...matching, systemPrompt: ["System prompt B"] }).contextFitsModel(
							agyCarbon,
						),
					).toBe(false);
					expect(
						maintenance(withResult, { ...matching, thinkingLevel: Effort.High }).contextFitsModel(agyCarbon),
					).toBe(false);
				} finally {
					await parked.host.dispose();
				}
			} finally {
				await tempDir.remove();
			}
		});
	});
});

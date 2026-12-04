import * as fs from "node:fs/promises";
import { expect, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { isAnthropicMessagesModel } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession, type CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";
import { asGlobalFetch } from "./fetch-mock";

const GATEWAY = "http://gateway.test.local:4000";
const MODEL = "claude-opus-5-5";
export const PROBE = "probe_result";

export interface MessagesRequest {
	system?: unknown;
	tools?: { name: string; description?: string; input_schema?: unknown }[];
	messages: { role: string; content: unknown }[];
}

interface ReplyUsage {
	inputTokens?: number;
	cacheWriteTokens?: number;
}

export function streamedAnswer(
	turn: number,
	block: Record<string, unknown>,
	deltas: unknown[],
	stopReason: string,
	{ inputTokens = 10, cacheWriteTokens = 0 }: ReplyUsage = {},
): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: MODEL,
				stop_reason: null,
				stop_sequence: null,
				usage: {
					input_tokens: inputTokens,
					output_tokens: 0,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: cacheWriteTokens,
				},
			},
		},
		{ type: "content_block_start", index: 0, content_block: block },
		...deltas.map(delta => ({ type: "content_block_delta", index: 0, delta })),
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

export function answer(turn: number, usage?: ReplyUsage): Response {
	return streamedAnswer(
		turn,
		{ type: "text", text: "" },
		[{ type: "text_delta", text: `seen ${turn}` }],
		"end_turn",
		usage,
	);
}

export function probeAnswer(turn: number, usage?: ReplyUsage): Response {
	return streamedAnswer(
		turn,
		{ type: "tool_use", id: `toolu_${turn}`, name: PROBE, input: {} },
		[{ type: "input_json_delta", partial_json: "{}" }],
		"tool_use",
		usage,
	);
}

export function textOf(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(textOf).join("\n");
	if (typeof value !== "object" || value === null) return "";
	const record = value as Record<string, unknown>;
	return [record.text, record.content].map(textOf).join("\n");
}

export function toolResultOf(request: MessagesRequest, toolUseId: string): Record<string, unknown> | undefined {
	return request.messages
		.flatMap(message => (Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : []))
		.find(block => block.type === "tool_result" && block.tool_use_id === toolUseId);
}

/** Cache breakpoints move as the prompt grows. Compare only the data they cover. */
export function withoutCacheControl(value: unknown): string {
	return JSON.stringify(value, (key, inner) => (key === "cache_control" ? undefined : inner));
}

function promptPrefix(request: MessagesRequest, length: number): unknown[] {
	return [request.tools, request.system, request.messages.slice(0, length)];
}

export function continuesCachedPrompt(earlier: MessagesRequest, later: MessagesRequest): boolean {
	const length = earlier.messages.length;
	return withoutCacheControl(promptPrefix(earlier, length)) === withoutCacheControl(promptPrefix(later, length));
}

export function expectContinues(earlier: MessagesRequest, later: MessagesRequest): void {
	// A structural diff names changed blocks. The byte comparison also catches key-order changes.
	const length = earlier.messages.length;
	expect(JSON.parse(withoutCacheControl(promptPrefix(later, length)))).toEqual(
		JSON.parse(withoutCacheControl(promptPrefix(earlier, length))),
	);
	expect(continuesCachedPrompt(earlier, later)).toBe(true);
}

export function prunedToolResultCount(session: AgentSession): number {
	return session.sessionManager
		.getBranch()
		.filter(
			entry =>
				entry.type === "message" && entry.message.role === "toolResult" && entry.message.prunedAt !== undefined,
		).length;
}

export async function withMaintenanceSession(
	settings: Record<string, unknown>,
	toolText: string,
	reply: (turn: number) => Response,
	run: (session: AgentSession, requests: MessagesRequest[]) => Promise<void>,
	options?: {
		seedPrompt?: string;
		nativeCompaction?: boolean;
		toolNames?: string[];
		extensions?: readonly ExtensionFactory[];
		rules?: readonly Rule[];
		sessionFile?: string;
		secretsYml?: string;
		resume?: (session: AgentSession, requests: MessagesRequest[]) => Promise<void>;
	},
): Promise<void> {
	using dir = TempDir.createSync("@pi-anthropic-maintenance-");
	const modelsPath = dir.join("models.yml");
	await Bun.write(
		modelsPath,
		`providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    compat:
      replayUnsignedThinking: false
      supportsLongCacheRetention: true
    models:
      - {id: ${MODEL}, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`,
	);
	const authStorage = createInMemoryAuthStorage();
	const requests: MessagesRequest[] = [];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			if (String(input) !== `${GATEWAY}/v1/messages`) throw new Error(`Unexpected request to ${String(input)}`);
			requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
			return reply(requests.length);
		}),
	);
	try {
		const modelRegistry = new ModelRegistry(authStorage, modelsPath);
		const model = modelRegistry.find("anthropic", MODEL);
		if (!model || !isAnthropicMessagesModel(model)) throw new Error(`Expected an Anthropic ${MODEL} model`);
		if (options?.nativeCompaction) model.compat = { ...model.compat, bedrockMessagesApi: true };
		const tool: NonNullable<CreateAgentSessionOptions["customTools"]>[number] = {
			name: PROBE,
			label: PROBE,
			description: "Return the fixture's tool result",
			parameters: type({}),
			execute: async () => ({
				content: [{ type: "text" as const, text: toolText }],
				details: undefined,
				useless: true,
			}),
		};
		if (options?.secretsYml !== undefined) {
			await fs.mkdir(dir.join(".omp"), { recursive: true });
			await Bun.write(dir.join(".omp", "secrets.yml"), options.secretsYml);
		}
		let manager: SessionManager;
		if (options?.sessionFile) {
			const sessionsDir = dir.join("sessions");
			await fs.mkdir(sessionsDir, { recursive: true });
			const copyPath = dir.join("sessions", "fixture.jsonl");
			await fs.copyFile(options.sessionFile, copyPath);
			manager = await SessionManager.open(copyPath);
		} else {
			manager = SessionManager.create(dir.path(), dir.join("sessions"));
		}
		const withSession = async (use: (session: AgentSession) => Promise<void>) => {
			const { session } = await createAgentSession({
				cwd: dir.path(),
				agentDir: dir.path(),
				disableExtensionDiscovery: true,
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				sessionManager: manager,
				authStorage,
				modelRegistry,
				// A prefix-bound model does not prune inside a warm prefix.
				model:
					settings["compaction.dropUseless"] && model.thinking
						? { ...model, thinking: { ...model.thinking, prefixBinding: false } }
						: model,
				settings: Settings.isolated({
					"providers.cacheRetention": "long",
					"retry.enabled": false,
					"retry.usageAwareFallback": false,
					"todo.enabled": false,
					"compaction.dropUseless": false,
					"compaction.supersedeReads": false,
					...settings,
				}),
				toolNames: options?.toolNames ?? [PROBE],
				customTools: [tool],
				contextFiles: [],
				skills: [],
				extensions: options?.extensions ? [...options.extensions] : undefined,
				rules: options?.rules ? [...options.rules] : undefined,
			});
			try {
				await use(session);
			} finally {
				await session.dispose();
			}
		};
		const reopen = async () => {
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session to reopen");
			manager = await SessionManager.open(file);
		};
		const seed = options?.seedPrompt;
		if (seed !== undefined) {
			await withSession(async session => {
				await session.prompt(seed);
				await session.waitForIdle();
			});
			await reopen();
		}
		await withSession(session => run(session, requests));
		const resume = options?.resume;
		if (resume) {
			await reopen();
			await withSession(session => resume(session, requests));
		}
	} finally {
		spy.mockRestore();
		authStorage.close();
	}
}

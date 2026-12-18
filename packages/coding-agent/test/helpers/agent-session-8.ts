import { afterAll, afterEach, beforeAll, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentOptions, type AgentState, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import type { AssistantMessage, Message, Model, ToolCall, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, MockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { resolveLocalUrlToPath } from "../../src/internal-urls";
import { AgentSession } from "../../src/session/agent-session";
import type { AgentSessionConfig } from "../../src/session/agent-session-types";
import type { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { createInMemoryAuthStorage } from "./agent-session-setup";
import type { CompactionPreparation, CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import { ExtensionRuntime, loadExtensionFromFactory } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import type { ExtensionFactory } from "../../src/extensibility/extensions/types";
import { EventBus } from "../../src/utils/event-bus";

/** A summary-only compaction over `preparation`, for stubbed summarizers and `session_before_compact` hooks. */
export function compactionResult(preparation: CompactionPreparation, summary = "compacted"): CompactionResult {
	return { summary, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore };
}

/** A real ExtensionRunner over one inline extension, on the harness cwd and model registry. */
export async function inlineExtensionRunner(
	harness: SessionHarness,
	sessionManager: SessionManager,
	factory: ExtensionFactory,
): Promise<ExtensionRunner> {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, harness.cwd, new EventBus(), runtime, "test-extension");
	return new ExtensionRunner([extension], runtime, harness.cwd, sessionManager, harness.modelRegistry);
}

/** The bundled model AgentSession tests run against. */
export function sonnet(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
	return model;
}

export function userMessage(content: UserMessage["content"]): UserMessage {
	return { role: "user", content, timestamp: Date.now() };
}

/** A finished anthropic assistant turn; `content` as text or blocks, overrides for stop reason/usage. */
export function assistantMessage(
	content: string | AssistantMessage["content"] = "Done.",
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
		...overrides,
	};
}

/** A mock turn that calls one tool. */
export function toolCallResponse(name: string, args: Record<string, unknown> = {}, id?: string): MockResponse {
	const call: ToolCall = { type: "toolCall", id: id ?? `${name}-call`, name, arguments: args };
	return { content: [call] };
}

/** A no-argument tool answering "ok" unless `execute` is given. */
export function stubTool(name: string, execute?: AgentTool["execute"]): AgentTool {
	return {
		name,
		label: name,
		description: `${name} fixture`,
		parameters: type({}),
		execute: execute ?? (async () => ({ content: [{ type: "text", text: "ok" }] })),
	};
}

/** Replays a finished assistant turn as external `message_end` + `agent_end` events. */
export function emitTurnEnd(agent: Agent, message: AssistantMessage = assistantMessage()): void {
	agent.emitExternalEvent({ type: "message_end", message });
	agent.emitExternalEvent({ type: "agent_end", messages: [message] });
}

/** Text of each LLM message: text blocks joined by newlines, other content ignored. */
export function messageTexts(messages: readonly Message[]): string[] {
	return messages.map(message =>
		typeof message.content === "string"
			? message.content
			: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n"),
	);
}

/** Writes `content` where the session resolves a `local://` URL. */
export function writeLocalUrl(sessionManager: SessionManager, url: string, content: string): void {
	const resolved = resolveLocalUrlToPath(url, {
		getArtifactsDir: () => sessionManager.getArtifactsDir(),
		getSessionId: () => sessionManager.getSessionId(),
	});
	fs.mkdirSync(path.dirname(resolved), { recursive: true });
	fs.writeFileSync(resolved, content);
}

export interface TestSessionOptions {
	/** Script for the main stream (or a ready mock). Defaults to a mock with no responses. */
	mock?: MockModelOptions | MockModel;
	model?: Model;
	/** Merged over `{ "compaction.enabled": false, "retry.enabled": false }`. */
	settings?: Record<string, unknown>;
	messages?: AgentMessage[];
	/** Agent tools, also registered as the session's tool registry (override via `config.toolRegistry`). */
	tools?: AgentState["tools"];
	sessionManager?: SessionManager;
	modelRegistry?: ModelRegistry;
	agent?: Partial<AgentOptions>;
	config?: Partial<AgentSessionConfig>;
}

export interface TestSession {
	session: AgentSession;
	agent: Agent;
	mock: MockModel;
	settings: Settings;
	sessionManager: SessionManager;
}

/**
 * Suite-scoped AgentSession fixture: one temp dir, in-memory auth with an anthropic key and a model registry,
 * created in `beforeAll`; every session built by `create` is disposed (and mocks restored) after each test.
 */
export class SessionHarness {
	tempDir!: TempDir;
	authStorage!: AuthStorage;
	modelRegistry!: ModelRegistry;
	readonly #sessions: AgentSession[] = [];

	get cwd(): string {
		return this.tempDir.path();
	}

	create(options: TestSessionOptions = {}): TestSession {
		const mock = options.mock instanceof MockModel ? options.mock : createMockModel(options.mock);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			...options.settings,
		});
		const tools = options.tools ?? [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: options.model ?? sonnet(),
				systemPrompt: ["Test"],
				tools,
				messages: options.messages ?? [],
			},
			streamFn: mock.stream,
			...options.agent,
		});
		const sessionManager = options.sessionManager ?? SessionManager.inMemory(this.cwd);
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: options.modelRegistry ?? this.modelRegistry,
			toolRegistry: options.tools && new Map(tools.map(tool => [tool.name, tool])),
			...options.config,
		});
		this.#sessions.push(session);
		return { session, agent, mock, settings, sessionManager };
	}

	async disposeAll(): Promise<void> {
		const sessions = this.#sessions.splice(0);
		await Promise.all(sessions.map(session => session.dispose()));
	}
}

/** Clears `PI_NO_TITLE` for the suite: full-suite files that boot main() in ACP/RPC mode leave it set, gating auto-titling off. */
export function useTitlingEnabled(): void {
	let previous: string | undefined;
	beforeAll(() => {
		previous = Bun.env.PI_NO_TITLE;
		delete Bun.env.PI_NO_TITLE;
	});
	afterAll(() => {
		if (previous === undefined) delete Bun.env.PI_NO_TITLE;
		else Bun.env.PI_NO_TITLE = previous;
	});
}

/** Resolves on the session's next title change. */
export function nextTitle(session: AgentSession): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const unsubscribe = session.sessionManager.onSessionNameChanged(() => {
		unsubscribe();
		resolve();
	});
	return promise;
}

/** Answers title-model requests with `replies` in order, then `<title/>`; returns each request's input text. */
export function stubTitleModel(...replies: string[]): string[] {
	const inputs: string[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
		const content = context.messages[0]?.content;
		inputs.push(typeof content === "string" ? content : "");
		return assistantMessage(replies[inputs.length - 1] ?? "<title/>");
	});
	return inputs;
}

export function useSessionHarness(): SessionHarness {
	const harness = new SessionHarness();
	beforeAll(() => {
		harness.tempDir = TempDir.createSync("pi-session-8-");
		harness.authStorage = createInMemoryAuthStorage();
		harness.authStorage.keys.setRuntime("anthropic", "test-key");
		harness.modelRegistry = new ModelRegistry(harness.authStorage, path.join(harness.cwd, "models.yml"), {
			cacheDbPath: ":memory:",
		});
	});
	afterEach(async () => {
		await harness.disposeAll();
		vi.restoreAllMocks();
	});
	afterAll(() => {
		harness.authStorage.close();
		harness.tempDir.removeSync();
	});
	return harness;
}

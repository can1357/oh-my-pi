import { afterEach, vi } from "bun:test";
import { Agent, type AgentMessage, type AgentOptions, type AgentState, type StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession, type AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	assistantMessage as baseAssistantMessage,
	createInMemoryAuthStorage,
	sonnet,
	stubTool,
	ZERO_USAGE,
} from "./agent-session-setup";

export { sonnet, stubTool, ZERO_USAGE };

/** An assistant message attributed to `model`; stop reason follows the content unless overridden. */
export function assistantMessage(
	model: Model,
	content: AssistantMessage["content"],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return baseAssistantMessage(content, {
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE,
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		...overrides,
	});
}

export interface SessionOptions extends Partial<Omit<AgentSessionConfig, "agent" | "settings">> {
	model?: Model;
	tools?: AgentState["tools"];
	messages?: AgentMessage[];
	systemPrompt?: string[];
	/** Scripted mock responses; ignored when `streamFn` is given. Defaults to always answering "Done". */
	mock?: MockModelOptions;
	streamFn?: StreamFn;
	/** Settings instance or isolated overrides; defaults to `{ "compaction.enabled": false }`. */
	settings?: Settings | Record<string, unknown>;
	/** Pin the `default` model role to the session model. */
	defaultRole?: boolean;
	agent?: Partial<AgentOptions>;
}

export interface CreatedSession {
	session: AgentSession;
	agent: Agent;
	mock: MockModel;
	settings: Settings;
}

/**
 * Per-test AgentSession scaffolding: a lazy temp dir, in-memory auth seeded with
 * runtime `keys`, a model registry, and disposal of every created session.
 */
export function useSessionHarness(keys: Record<string, string> = { anthropic: "test-key" }) {
	let dir: TempDir | undefined;
	let auth: AuthStorage | undefined;
	let registry: ModelRegistry | undefined;
	const cleanups: Array<() => unknown> = [];

	afterEach(async () => {
		const pending = cleanups.splice(0).reverse();
		pending.push(
			() => {
				registry = undefined;
				const closed = auth;
				auth = undefined;
				closed?.close();
			},
			() => {
				const removed = dir;
				dir = undefined;
				removed?.removeSync();
			},
			() => vi.restoreAllMocks(),
		);
		// A failing invariant must not leave spies or live sessions in the next test.
		const errors: unknown[] = [];
		for (const cleanup of pending) {
			try {
				await cleanup();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, "Session harness cleanup failed");
	});

	const getDir = (): TempDir => {
		dir ??= TempDir.createSync("pi-session-harness-");
		return dir;
	};
	const getAuth = (): AuthStorage => {
		if (!auth) {
			auth = createInMemoryAuthStorage();
			for (const provider in keys) auth.keys.setRuntime(provider, keys[provider]);
		}
		return auth;
	};
	const getRegistry = (): ModelRegistry => {
		registry ??= new ModelRegistry(getAuth(), getDir().join("models.yml"));
		return registry;
	};

	return {
		get dir(): TempDir {
			return getDir();
		},
		get auth(): AuthStorage {
			return getAuth();
		},
		get registry(): ModelRegistry {
			return getRegistry();
		},
		/** Run `cleanup` after the current test, before the harness's own state is torn down. */
		defer(cleanup: () => unknown): void {
			cleanups.push(cleanup);
		},
		create(options: SessionOptions = {}): CreatedSession {
			const {
				model = sonnet(),
				tools = [],
				messages = [],
				systemPrompt = ["Test"],
				mock: mockOptions,
				streamFn,
				settings: settingsOption = { "compaction.enabled": false },
				defaultRole,
				agent: agentOptions,
				...config
			} = options;
			const mock = createMockModel(mockOptions ?? { handler: { content: ["Done"] } });
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt, tools, messages },
				convertToLlm: (messages, model) =>
					convertToLlm(messages, model, options.secrets?.obfuscator ?? options.obfuscator),
				streamFn: streamFn ?? mock.stream,
				...agentOptions,
			});
			const settings = settingsOption instanceof Settings ? settingsOption : Settings.isolated(settingsOption);
			if (defaultRole) settings.setModelRole("default", `${model.provider}/${model.id}`);
			const session = new AgentSession({
				...config,
				agent,
				sessionManager: config.sessionManager ?? SessionManager.inMemory(getDir().path()),
				modelRegistry: config.modelRegistry ?? getRegistry(),
				settings,
			});
			cleanups.push(() => session.dispose());
			return { session, agent, mock, settings };
		},
		/** An extension runner loaded from one inline factory. */
		async extensions(
			factory: ExtensionFactory,
			sessionManager: SessionManager,
			modelRegistry: ModelRegistry = getRegistry(),
		): Promise<ExtensionRunner> {
			const runtime = new ExtensionRuntime();
			const cwd = getDir().path();
			const extension = await loadExtensionFromFactory(factory, cwd, new EventBus(), runtime, "test-extension");
			return new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry);
		},
	};
}

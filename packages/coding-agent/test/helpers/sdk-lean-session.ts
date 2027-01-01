import { vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./agent-session-setup";
import { asGlobalFetch } from "./fetch-mock";

/** Startup options that skip every ambient scan; spread before per-test overrides. */
export const LEAN_STARTUP = {
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
	skipPythonPreflight: true,
} satisfies Partial<CreateAgentSessionOptions>;

export interface LeanKitOptions {
	/** Providers that get a runtime `test-key`. */
	keys?: string[];
	/** Builds the registry; defaults to one reading `<dir>/models.yml`. */
	registry?: (authStorage: AuthStorage, modelsPath: string) => ModelRegistry;
}

/**
 * A temp dir, in-memory auth and a registry shared by the SDK sessions it starts. Sessions default to
 * the temp dir as cwd/agentDir, isolated settings, an in-memory session manager, `openai/gpt-4o-mini`
 * and {@link LEAN_STARTUP}. Disposing the kit disposes its live sessions, then removes the dir.
 */
export class LeanSessionKit {
	readonly dir: TempDir;
	readonly authStorage: AuthStorage;
	readonly modelRegistry: ModelRegistry;
	readonly sessions: AgentSession[] = [];

	constructor(prefix = "pi-sdk-lean-", { keys = [], registry }: LeanKitOptions = {}) {
		this.dir = TempDir.createSync(prefix);
		this.authStorage = createInMemoryAuthStorage();
		for (const provider of keys) this.authStorage.keys.setRuntime(provider, "test-key");
		const modelsPath = this.dir.join("models.yml");
		this.modelRegistry =
			registry?.(this.authStorage, modelsPath) ??
			new ModelRegistry(this.authStorage, modelsPath, { settings: Settings.isolated() });
	}

	async create(options: Partial<CreateAgentSessionOptions> = {}): Promise<CreateAgentSessionResult> {
		const result = await createAgentSession({
			cwd: this.dir.path(),
			agentDir: this.dir.path(),
			authStorage: this.authStorage,
			modelRegistry: this.modelRegistry,
			sessionManager: SessionManager.inMemory(options.cwd ?? this.dir.path()),
			settings: Settings.isolated({}),
			model: getBundledModel("openai", "gpt-4o-mini"),
			...LEAN_STARTUP,
			...options,
		});
		this.sessions.push(result.session);
		return result;
	}

	async start(options: Partial<CreateAgentSessionOptions> = {}): Promise<AgentSession> {
		return (await this.create(options)).session;
	}

	async disposeSessions(): Promise<void> {
		for (const session of this.sessions.splice(0).reverse()) {
			if (!session.isDisposed) await session.dispose();
		}
	}

	async [Symbol.asyncDispose](): Promise<void> {
		try {
			await this.disposeSessions();
		} finally {
			this.authStorage.close();
			this.dir.removeSync();
		}
	}
}

/**
 * Answers every `fetch` with {@link sseOk} and returns the bodies of requests sent under `options.url`
 * (every request without it), so a stray request from other work cannot take a slot; undo with
 * `vi.restoreAllMocks()`.
 */
export function captureFetchBodies(onRequest?: (bodies: string[]) => void, options?: { url?: string }): string[] {
	const bodies: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!options?.url || url.startsWith(options.url)) {
				bodies.push(String(init?.body ?? ""));
				onRequest?.(bodies);
			}
			return sseOk();
		}),
	);
	return bodies;
}

/** One OpenAI-style SSE completion that says "ok". */
function sseOk(): Response {
	const chunk = {
		choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

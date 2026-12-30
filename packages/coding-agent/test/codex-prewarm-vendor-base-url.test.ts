/**
 * The Codex WebSocket prewarm that `createAgentSession` starts opens its socket
 * where the session's first turn goes, and so sends the key only there. A turn
 * applies `OPENAI_BASE_URL` to an `openai` model at OpenAI's own address; the
 * prewarm must apply it too, or it sends the key to OpenAI while the turns go
 * to the variable's host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const OPENAI_URL = "https://api.openai.com/v1";
const VARIABLE_URL = "https://gateway.prewarm.test/v1";
const OPENAI_KEY = "sk-test-unmanaged-openai-key";
const MODEL_ID = "codex-on-openai";

class CapturingWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	static instances: CapturingWebSocket[] = [];
	static created?: PromiseWithResolvers<CapturingWebSocket>;

	readonly headers: Record<string, string>;
	readonly frames: Array<Record<string, unknown>> = [];
	readyState = CapturingWebSocket.CONNECTING;
	binaryType = "arraybuffer";
	onopen: ((event: Event) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onclose: ((event: CloseEvent) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;

	constructor(
		readonly url: string,
		options?: { headers?: Record<string, string>; proxy?: string },
	) {
		this.headers = options?.headers ?? {};
		CapturingWebSocket.instances.push(this);
		CapturingWebSocket.created?.resolve(this);
		queueMicrotask(() => {
			if (this.readyState !== CapturingWebSocket.CONNECTING) return;
			this.readyState = CapturingWebSocket.OPEN;
			this.onopen?.(new Event("open"));
		});
	}

	send(data: unknown): void {
		if (typeof data !== "string") throw new Error("Expected a JSON WebSocket frame");
		const frame = JSON.parse(data) as Record<string, unknown>;
		this.frames.push(frame);
		if (frame.type !== "response.create") return;
		const responseId = `resp_prewarm_${CapturingWebSocket.instances.indexOf(this)}_${this.frames.length}`;
		queueMicrotask(() => this.#emitTextResponse(responseId));
	}

	close(code = 1000, reason = "closed"): void {
		if (this.readyState === CapturingWebSocket.CLOSED) return;
		this.readyState = CapturingWebSocket.CLOSED;
		this.onclose?.({ code, reason } as CloseEvent);
	}

	/** Whether the handshake carried `key` as its bearer credential. */
	carries(key: string): boolean {
		return Object.entries(this.headers).some(
			([name, value]) => name.toLowerCase() === "authorization" && value.includes(key),
		);
	}

	#emitTextResponse(responseId: string): void {
		this.#sendJson({ type: "response.created", response: { id: responseId } });
		this.#sendJson({
			type: "response.output_item.added",
			item: { type: "message", id: `msg_${responseId}`, role: "assistant", status: "in_progress", content: [] },
		});
		this.#sendJson({ type: "response.content_part.added", part: { type: "output_text", text: "" } });
		this.#sendJson({ type: "response.output_text.delta", delta: "offline response" });
		this.#sendJson({
			type: "response.output_item.done",
			item: {
				type: "message",
				id: `msg_${responseId}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "offline response" }],
			},
		});
		this.#sendJson({
			type: "response.completed",
			response: {
				id: responseId,
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
			},
		});
	}

	#sendJson(payload: Record<string, unknown>): void {
		this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
	}
}

const originalWebSocket = globalThis.WebSocket;
const originalNoTitle = Bun.env.PI_NO_TITLE;
const originalOpenAIBaseUrl = Bun.env.OPENAI_BASE_URL;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete Bun.env[name];
	else Bun.env[name] = value;
}

/** A models file whose `openai` provider serves one Codex-API model at OpenAI's own address. */
function writeModelsFile(dir: string): string {
	const modelsPath = path.join(dir, "models.json");
	fs.writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				openai: {
					baseUrl: OPENAI_URL,
					apiKey: OPENAI_KEY,
					api: "openai-codex-responses",
					models: [
						{
							id: MODEL_ID,
							name: "Codex API on the openai provider",
							api: "openai-codex-responses",
							baseUrl: OPENAI_URL,
							reasoning: true,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 8192,
						},
					],
				},
			},
		}),
	);
	return modelsPath;
}

describe.serial("Codex WebSocket prewarm address", () => {
	const authStorages: AuthStorage[] = [];

	beforeEach(() => {
		Bun.env.PI_NO_TITLE = "1";
		delete Bun.env.OPENAI_BASE_URL;
		CapturingWebSocket.instances = [];
		CapturingWebSocket.created = Promise.withResolvers<CapturingWebSocket>();
		globalThis.WebSocket = CapturingWebSocket as unknown as typeof WebSocket;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () => {
					throw new Error("Unexpected network request in the Codex prewarm address test");
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
	});

	afterEach(() => {
		globalThis.WebSocket = originalWebSocket;
		vi.restoreAllMocks();
		for (const authStorage of authStorages) authStorage.close();
		authStorages.length = 0;
		restoreEnv("PI_NO_TITLE", originalNoTitle);
		restoreEnv("OPENAI_BASE_URL", originalOpenAIBaseUrl);
	});

	for (const [label, variable, expectedOrigin] of [
		["OPENAI_BASE_URL unset", undefined, "wss://api.openai.com"],
		["OPENAI_BASE_URL set", VARIABLE_URL, "wss://gateway.prewarm.test"],
	] as const) {
		// Session start, prewarm and one turn. Where the turn leaves the socket for HTTP, its retries
		// outlast bun's 5 s default; the limit lets that run end on the assertion.
		it(`opens the prewarm socket where the first turn goes, and sends the key only there (${label})`, async () => {
			if (variable) Bun.env.OPENAI_BASE_URL = variable;
			using tempDir = TempDir.createSync("@omp-codex-prewarm-vendor-base-url-");
			const cwd = tempDir.path();
			const authStorage = createInMemoryAuthStorage();
			authStorages.push(authStorage);
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, writeModelsFile(cwd)),
				settings: Settings.isolated({
					"providers.openaiWebsockets": "on",
					enabledModels: [`openai/${MODEL_ID}`],
				}),
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: ["read"],
				modelPattern: `openai/${MODEL_ID}`,
			});
			try {
				expect(`${session.model?.provider}/${session.model?.id}`).toBe(`openai/${MODEL_ID}`);
				const created = CapturingWebSocket.created;
				if (!created) throw new Error("Capturing WebSocket was not installed");
				const prewarm = await withTimeout(
					created.promise,
					10_000,
					"Codex prewarm WebSocket did not open within 10 seconds",
				);

				await session.prompt("first turn");
				const turn = CapturingWebSocket.instances.find(socket =>
					socket.frames.some(frame => frame.type === "response.create"),
				);
				expect({
					prewarm: new URL(prewarm.url).origin,
					turn: turn && new URL(turn.url).origin,
					keySentTo: CapturingWebSocket.instances
						.filter(socket => socket.carries(OPENAI_KEY))
						.map(socket => new URL(socket.url).origin),
					sockets: CapturingWebSocket.instances.length,
				}).toEqual({
					prewarm: expectedOrigin,
					turn: expectedOrigin,
					keySentTo: [expectedOrigin],
					sockets: 1,
				});
			} finally {
				await session.dispose();
			}
		}, 30_000);
	}
});

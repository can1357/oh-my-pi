import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveAgentServiceTierOverride } from "@oh-my-pi/pi-coding-agent/config/service-tier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

function providerExtension(provider: string, api: string, baseUrl: string, modelIdent: string): ExtensionFactory {
	return pi => {
		pi.registerProvider(provider, {
			baseUrl,
			apiKey: "RUNTIME_KEY",
			api,
			models: [
				{
					id: modelIdent,
					name: modelIdent,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 8192,
				},
			],
		});
	};
}

const runtimeProviderExtension = providerExtension(
	"runtime-provider",
	"openai-completions",
	"https://runtime.example.com/v1",
	"runtime-model",
);
const deferredCodexProviderExtension = providerExtension(
	"openai-codex",
	"openai-codex-responses",
	"https://chatgpt.com/backend-api",
	"deferred-model",
);

const originalNoTitle = Bun.env.PI_NO_TITLE;
const originalWebSocket = globalThis.WebSocket;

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
		const responseId = `resp_sdk_${this.frames.filter(candidate => candidate.type === "response.create").length}`;
		queueMicrotask(() => this.#emitTextResponse(responseId));
	}

	close(code = 1000, reason = "closed"): void {
		if (this.readyState === CapturingWebSocket.CLOSED) return;
		this.readyState = CapturingWebSocket.CLOSED;
		this.onclose?.({ code, reason } as CloseEvent);
	}

	#emitTextResponse(id: string): void {
		const message = { type: "message", id: `msg_${id}`, role: "assistant" };
		const text = "offline response";
		const usage = { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } };
		for (const payload of [
			{ type: "response.created", response: { id } },
			{ type: "response.output_item.added", item: { ...message, status: "in_progress", content: [] } },
			{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
			{ type: "response.output_text.delta", delta: text },
			{
				type: "response.output_item.done",
				item: { ...message, status: "completed", content: [{ type: "output_text", text }] },
			},
			{ type: "response.completed", response: { id, status: "completed", usage } },
		]) {
			this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
		}
	}
}

function installCapturingWebSocket(): void {
	CapturingWebSocket.instances = [];
	CapturingWebSocket.created = Promise.withResolvers<CapturingWebSocket>();
	globalThis.WebSocket = CapturingWebSocket as unknown as typeof WebSocket;
}

async function waitForPrewarmSocket(): Promise<CapturingWebSocket> {
	return (
		CapturingWebSocket.instances[0] ??
		(await withTimeout(CapturingWebSocket.created!.promise, 10_000, "Codex prewarm WebSocket did not open in 10s"))
	);
}

describe.serial("createAgentSession resolveServiceTierByFamily", () => {
	const authStorages: AuthStorage[] = [];
	let tempDir: TempDir;

	beforeEach(() => {
		Bun.env.PI_NO_TITLE = "1";
		tempDir = TempDir.createSync("omp-service-tier-");
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () => {
					throw new Error("Unexpected network request in SDK service-tier regression test");
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
	});

	afterEach(() => {
		globalThis.WebSocket = originalWebSocket;
		vi.restoreAllMocks();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		tempDir.removeSync();
		if (originalNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
		else Bun.env.PI_NO_TITLE = originalNoTitle;
	});

	function sessionOptions(
		settings: Settings,
		extra: Partial<CreateAgentSessionOptions> = {},
		authStorage = createInMemoryAuthStorage(),
	): CreateAgentSessionOptions {
		if (!authStorages.includes(authStorage)) authStorages.push(authStorage);
		return {
			...bareSessionOptions(),
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			settings,
			sessionManager: SessionManager.inMemory(),
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			...extra,
		};
	}

	const allTiers = (tier: string) => ({ "tier.openai": tier, "tier.anthropic": tier, "tier.google": tier });

	it.each([
		{
			name: "an exact-agent override over configured tiers",
			tiers: { "tier.openai": "default", "tier.anthropic": "priority", "tier.google": "flex" },
			override: "priority",
			expected: "priority",
		},
		{ name: "an omitted resolver", tiers: allTiers("none"), override: undefined, expected: undefined },
		{ name: "an explicit default override", tiers: allTiers("none"), override: "default", expected: "default" },
	] as const)(
		"routes Codex prewarm and the first turn from the final model with $name",
		async ({ tiers, override, expected }) => {
			installCapturingWebSocket();
			const { session } = await createAgentSession(
				sessionOptions(
					Settings.isolated({
						"providers.openaiWebsockets": "on",
						enabledModels: ["openai-codex/deferred-model"],
						...tiers,
					}),
					{
						extensions: [deferredCodexProviderExtension],
						modelPattern: "openai-codex/deferred-model",
						...(override
							? { resolveServiceTierByFamily: model => resolveAgentServiceTierOverride(override, model, {}) }
							: {}),
					},
				),
			);
			try {
				const socket = await waitForPrewarmSocket();
				expect(session.model?.id).toBe("deferred-model");
				expect(session.serviceTierByFamily).toEqual(expected ? { openai: expected } : {});
				expect(socket.headers["x-codex-routing-hint"]).toBe(
					expected ? `model=deferred-model;tier=${expected}` : "model=deferred-model",
				);
				await session.prompt("first turn");
				const firstFrame = socket.frames.find(frame => frame.type === "response.create");
				expect(firstFrame?.model).toBe("deferred-model");
				expect(firstFrame?.service_tier).toBe(expected);
				expect(CapturingWebSocket.instances).toHaveLength(1);
			} finally {
				await session.dispose();
			}
		},
	);

	it("does not resolve a subscription credential to prewarm a Codex WebSocket", async () => {
		const subscription = getBundledModel("openai-chatgpt", "gpt-6.2-sol");
		if (!subscription) throw new Error("Expected the bundled subscription model");
		const getApiKey = vi.fn(() => undefined);
		const { session } = await createAgentSession(
			sessionOptions(Settings.isolated({ "providers.openaiWebsockets": "on" }), {
				model: { ...subscription, api: "openai-codex-responses" },
				getApiKey,
			}),
		);
		try {
			expect(getApiKey).not.toHaveBeenCalled();
		} finally {
			await session.dispose();
		}
	});

	it("evaluates the resolver against the model resolved from a deferred pattern and replaces the configured tiers", async () => {
		const resolvedModels: Array<Model | undefined> = [];
		const { session } = await createAgentSession(
			sessionOptions(Settings.isolated({ "tier.anthropic": "priority" }), {
				extensions: [runtimeProviderExtension],
				// Only the extension can resolve this pattern, so dispatch-time resolution would see no model.
				modelPattern: "runtime-provider/runtime-model",
				resolveServiceTierByFamily: model => {
					resolvedModels.push(model);
					return { openai: "scale" };
				},
			}),
		);
		try {
			expect(resolvedModels.map(model => model && `${model.provider}/${model.id}`)).toEqual([
				"runtime-provider/runtime-model",
			]);
			expect(session.serviceTierByFamily).toEqual({ openai: "scale" });
		} finally {
			await session.dispose();
		}
	});

	it("persists an empty resolved tier map so a reopened session does not re-derive tiers from settings", async () => {
		const authStorage = createInMemoryAuthStorage();
		const sessionFile = path.join(tempDir.path(), "session.jsonl");
		// A cold revival rebuilds from `priority` settings; the spawn's per-agent override resolved to no tier.
		const settings = Settings.isolated({ "tier.openai": "priority" });
		for (const resolveServiceTierByFamily of [() => ({}), undefined]) {
			const sessionManager = await SessionManager.open(sessionFile, tempDir.path());
			const { session } = await createAgentSession(
				sessionOptions(settings, { sessionManager, resolveServiceTierByFamily }, authStorage),
			);
			try {
				expect(session.serviceTierByFamily).toEqual({});
			} finally {
				await session.dispose();
			}
		}
	});
});

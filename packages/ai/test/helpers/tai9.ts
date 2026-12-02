import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	type AuthBrokerClientOptions,
	type AuthBrokerServerHandle,
	type AuthBrokerServerOptions,
	type FetchSnapshotOptions,
	type FetchSnapshotResult,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import type { BlockState } from "@oh-my-pi/pi-ai/providers/cursor";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";

export const BROKER_TOKEN = "test-bearer";

export function mintOAuthCredential(suffix: string, expires = Date.now() + 60_000) {
	return {
		type: "oauth" as const,
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires,
		accountId: `account-${suffix}`,
		email: `${suffix}@example.com`,
	};
}

/** Clears ambient Anthropic credentials for every test of the current file. */
export function isolateAnthropicEnv(): void {
	const saved = new Map<string, string | undefined>();
	beforeEach(() => {
		for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"]) {
			saved.set(key, Bun.env[key]);
			delete Bun.env[key];
		}
	});
	afterEach(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});
}

export async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("waitUntil timeout");
		await Bun.sleep(10);
	}
}

export async function fetchSnapshotOk(
	client: AuthBrokerClient,
	options?: FetchSnapshotOptions,
): Promise<Extract<FetchSnapshotResult, { status: 200 }>> {
	const result = await client.fetchSnapshot(options);
	if (result.status !== 200) throw new Error(`expected snapshot, got ${result.status}`);
	return result;
}

export interface BrokerFixture {
	store: SqliteAuthCredentialStore;
	storage: AuthStorage;
	handle: AuthBrokerServerHandle;
	client(options?: Partial<AuthBrokerClientOptions>): AuthBrokerClient;
	/** Replaces the broker over the same storage. */
	restart(options: Partial<AuthBrokerServerOptions>): Promise<void>;
	close(): Promise<void>;
}

/**
 * Serves `store` (default: in-memory, seeded with the anthropic OAuth login "a")
 * through a broker accepting {@link BROKER_TOKEN}, refresher disabled.
 */
export async function startBrokerFixture({
	store,
	...options
}: Partial<AuthBrokerServerOptions> & { store?: SqliteAuthCredentialStore } = {}): Promise<BrokerFixture> {
	const db = store ?? new SqliteAuthCredentialStore(new Database(":memory:"));
	if (!store) await db.saveOAuth("anthropic", mintOAuthCredential("a"));
	const storage = new AuthStorage(db);
	await storage.credentials.reload();
	const start = (extra: Partial<AuthBrokerServerOptions>) =>
		startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [BROKER_TOKEN],
			disableRefresher: true,
			...options,
			...extra,
		});
	const fixture: BrokerFixture = {
		store: db,
		storage,
		handle: start({}),
		client: clientOptions => new AuthBrokerClient({ url: fixture.handle.url, token: BROKER_TOKEN, ...clientOptions }),
		async restart(extra) {
			await fixture.handle.close();
			fixture.handle = start(extra);
		},
		async close() {
			await fixture.handle.close();
			storage.close();
			db.close();
		},
	};
	return fixture;
}

/** An empty-usage Cursor assistant message. */
export function cursorAssistant(
	content: AssistantMessage["content"] = [],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		api: "cursor-agent",
		provider: "cursor",
		model: "cursor-composer-2.5",
		content,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
		...overrides,
	};
}

/** A fresh Cursor stream block state whose setters write the plain fields. */
export function cursorBlockState(): BlockState {
	return {
		currentTextBlock: null,
		currentThinkingBlock: null,
		currentToolCall: null,
		openToolCalls: new Map(),
		resolvedMcpToolCallIds: new Set(),
		firstTokenTime: undefined,
		setTextBlock(b) {
			this.currentTextBlock = b;
		},
		setThinkingBlock(b) {
			this.currentThinkingBlock = b;
		},
		setToolCall(t) {
			this.currentToolCall = t;
		},
		setFirstTokenTime() {},
	};
}

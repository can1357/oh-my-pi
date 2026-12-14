import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Model, OAuthCredential, UsageReport } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { registrationIdentityHash } from "@oh-my-pi/pi-ai/auth-storage";
import {
	clearChatGPTRegistration,
	saveChatGPTRegistration,
	selectChatGPTRegistration,
} from "@oh-my-pi/pi-ai/oauth/openai-chatgpt-state";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { credentialPinHash, recordCredentialPin } from "@oh-my-pi/pi-coding-agent/session/credential-pin";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const PARENT = "parent-provider-session";
const model = getBundledModel("anthropic", "claude-sonnet-4-5");

function oauthCredential(suffix: string, orgId?: string): OAuthCredential {
	return {
		type: "oauth",
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 60 * 60_000,
		accountId: `account-${suffix}`,
		email: `${suffix}@example.com`,
		...(orgId ? { orgId } : {}),
	};
}

function claudeUsage(accountId: string, usedFraction: number): UsageReport {
	const used = usedFraction * 100;
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		metadata: { accountId },
		limits: [
			{
				id: "anthropic:5h",
				label: "Claude 5 Hour",
				scope: { provider: "anthropic", windowId: "5h", shared: true },
				window: {
					id: "5h",
					label: "Claude 5 Hour",
					durationMs: 5 * 60 * 60_000,
					resetsAt: Date.now() + 60 * 60_000,
				},
				amount: {
					unit: "percent",
					used,
					limit: 100,
					remaining: 100 - used,
					usedFraction,
					remainingFraction: 1 - usedFraction,
				},
				status: "ok",
			},
		],
	};
}

/** Account B is 70% used and inside its 50% reserve; A is 20% used, so only an explicit pin keeps B. */
function reserveAuthStorage(): AuthStorage {
	const usedFractionByAccount: Record<string, number> = { "account-a": 0.2, "account-b": 0.7 };
	return new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageProviderResolver: provider =>
			provider === "anthropic"
				? {
						id: "anthropic",
						async fetchUsage({ credential }) {
							const accountId = credential.accountId;
							const usedFraction = accountId ? usedFractionByAccount[accountId] : undefined;
							return accountId && usedFraction !== undefined ? claudeUsage(accountId, usedFraction) : null;
						},
					}
				: undefined,
		accountPolicies: [{ provider: "anthropic", account: { accountId: "account-b" }, reservePct: 50 }],
	});
}

function userMeta(session: AgentSession): { session_id: unknown; account_uuid: unknown } {
	return JSON.parse(session.agent.metadataForProvider("anthropic")?.user_id as string);
}

const keyOf = async (session: AgentSession, target: Model = model) =>
	resolveApiKeyOnce(await session.agent.getApiKey!(target));

/** Routes the task tool to a recorder instead of spawning subprocesses. */
function recordTaskDispatch(): executorModule.ExecutorOptions[] {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [{ name: "task", description: "General-purpose task agent", systemPrompt: "Do it.", source: "bundled" }],
		projectAgentsDir: null,
	});
	const dispatched: executorModule.ExecutorOptions[] = [];
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		dispatched.push(options);
		return {
			index: 0,
			id: options.id ?? "task",
			agent: "task",
			agentSource: "bundled",
			task: "Inspect the target.",
			assignment: "Inspect the target.",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		};
	});
	return dispatched;
}

async function runTasks(session: AgentSession, ...names: string[]): Promise<void> {
	await session.getToolByName("task")!.execute("task-call", {
		context: "Check the targets.",
		tasks: names.map(name => ({ agent: "task", name, task: `Inspect ${name}.` })),
	});
	await session.asyncJobManager?.waitForAll();
}

describe("task subagent OAuth pin inheritance", () => {
	let tempDir: TempDir;
	const sessions: AgentSession[] = [];
	const storages: AuthStorage[] = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("pi-subagent-auth-pin-");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) if (!session.isDisposed) await session.dispose();
		for (const storage of storages.splice(0)) storage.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/** Seeds `credentials` (default accounts a and b) and returns a session opener sharing one registry. */
	async function env(
		auth: AuthStorage,
		settings: Record<string, unknown> = {},
		credentials = [oauthCredential("a"), oauthCredential("b")],
	) {
		storages.push(auth);
		await auth.credentials.set("anthropic", credentials);
		const modelRegistry = new ModelRegistry(auth, tempDir.join("models.yml"));
		const resolvedSettings = Settings.isolated({
			"compaction.enabled": false,
			"task.batch": true,
			"task.isolation.enabled": false,
			"todo.enabled": false,
			...settings,
		});
		const open = async (extra: Partial<CreateAgentSessionOptions>): Promise<AgentSession> => {
			const { session } = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				authStorage: auth,
				modelRegistry,
				settings: resolvedSettings,
				model,
				toolNames: ["read"],
				disableExtensionDiscovery: true,
				...extra,
			});
			sessions.push(session);
			return session;
		};
		const pin = (account: string, options?: { restoredAtMs: number }) => {
			const stored = auth.oauth
				.accounts("anthropic", PARENT)
				.find(entry => entry.accountId === `account-${account}`);
			expect(auth.sessions.pin("anthropic", PARENT, stored!.credentialId, options)).toBe(true);
		};
		return { modelRegistry, open, pin };
	}

	it("keeps inherited credentials and metadata on the parent's account affinity", async () => {
		const auth = createInMemoryAuthStorage();
		const { open, pin } = await env(auth);
		auth.keys.setRuntime("openai", "openai-key");
		pin("b");
		const dispatched = recordTaskDispatch();
		const parent = await open({ providerSessionId: PARENT, toolNames: ["task"] });
		await runTasks(parent, "ChildA", "ChildB");

		expect(dispatched.map(o => [o.getApiKey, o.credentialSourceSessionId])).toEqual([
			[undefined, PARENT],
			[undefined, PARENT],
		]);
		// The spawn captured the old affinity; a later parent `/fresh` cannot change it.
		parent.agent.sessionId = "rotated-parent-session";
		const openChild = async (options: executorModule.ExecutorOptions, providerSessionId: string) => {
			const child = await open({
				providerSessionId,
				getApiKey: options.getApiKey,
				credentialSourceSessionId: options.credentialSourceSessionId,
				toolNames: ["task"],
			});
			expect(await keyOf(child)).toBe("access-b");
			expect(userMeta(child)).toMatchObject({ session_id: providerSessionId, account_uuid: "account-b" });
			return child;
		};
		const child = await openChild(dispatched[0]!, "child-provider-session-1");
		await openChild(dispatched[1]!, "child-provider-session-2");
		expect(await keyOf(child, getBundledModel("openai", "gpt-5-mini"))).toBe("openai-key");

		await runTasks(child, "Grandchild");
		expect(dispatched[2]?.getApiKey).toBeUndefined();
		expect(dispatched[2]?.credentialSourceSessionId).toBe("child-provider-session-1");
		await openChild(dispatched[2]!, "grandchild-provider-session");
	});

	// A parked subagent is revived by re-running createAgentSession with its spawn options over
	// its reopened transcript, where its earlier run pinned `childAccount`.
	it.each([
		{
			name: "keeps its warm transcript pin over the parent's automatic affinity",
			parent: "a",
			restored: true,
			expected: "access-b",
		},
		{ name: "moves onto the parent's explicit pin over its transcript pin", parent: "a", expected: "access-a" },
		{
			name: "keeps the parent's same-account explicit pin explicit",
			parent: "b",
			reserve: true,
			expected: "access-b",
		},
		{
			name: "stays inside its account pool over the parent's explicit pin",
			parent: "a",
			pool: true,
			expected: "access-b",
		},
	])("revived child $name", async ({ parent, restored, reserve, pool, expected }) => {
		const { open, pin } = await env(reserve ? reserveAuthStorage() : createInMemoryAuthStorage());
		const sessionManager = SessionManager.inMemory(tempDir.path());
		sessionManager.appendCredentialPin(
			"anthropic",
			credentialPinHash("anthropic", { accountId: "account-b", email: "b@example.com" })!,
		);
		pin(parent, restored ? { restoredAtMs: Date.now() } : undefined);
		const child = await open({
			sessionManager,
			credentialSourceSessionId: PARENT,
			oauthAccountPools: pool ? { anthropic: ["email:b@example.com"] } : undefined,
		});
		expect(await keyOf(child)).toBe(expected);
	});
	it("restores a deferred child pattern through its saved registration without a profile default", async () => {
		const previousAgentDir = getAgentDir();
		setAgentDir(tempDir.path());
		const provider = "openai-chatgpt";
		const credential = {
			type: "oauth" as const,
			access: "child-access",
			refresh: "child-refresh",
			expires: Date.now() + 3_600_000,
			issuer: "https://auth.openai.com",
			subject: "child-subject",
			clientId: "child-client",
		};
		try {
			const auth = createInMemoryAuthStorage();
			const { open } = await env(auth);
			await auth.credentials.set(provider, [credential]);
			await saveChatGPTRegistration(credential);
			await selectChatGPTRegistration(credential);
			const transcript = SessionManager.create(tempDir.path(), tempDir.join("child-sessions"));
			transcript.appendMessage({ role: "user", content: "revive", timestamp: Date.now() });
			transcript.appendMessage(createAssistantMessage("earlier reply"));
			transcript.appendCredentialPin(provider, registrationIdentityHash(provider, credential)!);
			await transcript.flush();
			const file = transcript.getSessionFile()!;
			await clearChatGPTRegistration(credential);
			const child = await open({
				model: undefined,
				sessionManager: await SessionManager.open(file),
				modelPattern: `${provider}/gpt-6.2-sol`,
				modelPatternParentFallback: "anthropic/claude-sonnet-4-5",
				credentialSourceSessionId: PARENT,
			});
			expect(child.model?.provider).toBe(provider);
			expect(child.model?.id).toBe("gpt-6.2-sol");
			expect(await keyOf(child, child.model!)).toBe("child-access");
		} finally {
			setAgentDir(previousAgentDir);
		}
	});
	it("looks up destination models using the saved registration, not the active session", async () => {
		const previousAgentDir = getAgentDir();
		setAgentDir(tempDir.path());
		const provider = "openai-chatgpt";
		const b = {
			type: "oauth" as const,
			access: "access-b",
			refresh: "refresh-b",
			expires: Date.now() + 3_600_000,
			issuer: "https://auth.openai.com",
			subject: "subject-b",
			clientId: "client-b",
		};
		const a = { ...b, subject: "subject-a", clientId: "client-a" };
		try {
			const auth = createInMemoryAuthStorage();
			const { open } = await env(auth);
			await auth.credentials.set(provider, [b]);
			await saveChatGPTRegistration(b);
			await selectChatGPTRegistration(b);
			const session = await open({});
			const storage = session.sessionManager.getStorage();
			const makeDestination = async (credential: typeof b) => {
				const manager = SessionManager.create(tempDir.path(), tempDir.join("destinations"), storage);
				manager.appendMessage({ role: "user", content: "saved", timestamp: Date.now() });
				manager.appendMessage(createAssistantMessage("saved reply"));
				manager.appendCredentialPin(provider, registrationIdentityHash(provider, credential)!);
				await manager.flush();
				const file = manager.getSessionFile()!;
				await manager.close();
				return file;
			};
			const disconnected = await makeDestination(a);
			const connected = await makeDestination(b);
			const hasTarget = (models: Model[]) =>
				models.some(candidate => candidate.provider === provider && candidate.id === "gpt-6.2-sol");
			expect(hasTarget(await session.getAvailableModelsForDestination(disconnected))).toBe(false);
			expect(hasTarget(await session.getAvailableModelsForDestination(connected))).toBe(true);
		} finally {
			setAgentDir(previousAgentDir);
		}
	});
	it("preflights a new destination in custom storage against the prospective account pool", async () => {
		const previousAgentDir = getAgentDir();
		setAgentDir(tempDir.path());
		const provider = "openai-chatgpt";
		const a = {
			type: "oauth" as const,
			access: "access-a",
			refresh: "refresh-a",
			expires: Date.now() + 3_600_000,
			issuer: "https://auth.openai.com",
			subject: "subject-a",
			clientId: "client-a",
		};
		const b = { ...a, access: "access-b", refresh: "refresh-b", subject: "subject-b", clientId: "client-b" };
		try {
			const auth = createInMemoryAuthStorage();
			const { open } = await env(auth);
			await auth.credentials.set(provider, [a, b]);
			await saveChatGPTRegistration(a);
			await saveChatGPTRegistration(b);
			await selectChatGPTRegistration(a);
			const storage = new MemorySessionStorage();
			const destination = SessionManager.create(tempDir.path(), tempDir.join("memory-destinations"), storage);
			destination.appendMessage({ role: "user", content: "saved", timestamp: Date.now() });
			destination.appendMessage(createAssistantMessage("saved reply"));
			destination.appendCredentialPin(provider, registrationIdentityHash(provider, b)!);
			await destination.flush();
			const file = destination.getSessionFile()!;
			const destinationId = destination.getSessionId();
			await destination.close();
			const current = SessionManager.create(tempDir.path(), tempDir.join("memory-current"), storage);
			const session = await open({
				sessionManager: current,
				oauthAccountPools: { [provider]: [`oidc:${JSON.stringify([a.issuer, a.subject, a.clientId])}`] },
			});
			expect(auth.oauth.accounts(provider, destinationId).some(account => account.pinned)).toBe(false);
			expect((await session.getAvailableModelsForDestination(file)).some(model => model.provider === provider)).toBe(
				false,
			);
			expect(auth.oauth.accounts(provider, destinationId).some(account => account.pinned)).toBe(false);
			// A read-only probe must not install the prospective restriction on the destination.
			expect(
				auth.keys.source(provider, {
					sessionId: destinationId,
					prospectiveRegistration: {
						hash: registrationIdentityHash(provider, b)!,
					},
				}),
			).toBeDefined();
		} finally {
			setAgentDir(previousAgentDir);
		}
	});

	it("does not bind a fixed provider session during a prospective destination lookup", async () => {
		const previousAgentDir = getAgentDir();
		setAgentDir(tempDir.path());
		const provider = "openai-chatgpt";
		const a = {
			type: "oauth" as const,
			access: "access-a",
			refresh: "refresh-a",
			expires: Date.now() + 3_600_000,
			issuer: "https://auth.openai.com",
			subject: "subject-a",
			clientId: "client-a",
		};
		const b = { ...a, access: "access-b", refresh: "refresh-b", subject: "subject-b", clientId: "client-b" };
		try {
			const auth = createInMemoryAuthStorage();
			const { open } = await env(auth);
			await auth.credentials.set(provider, [a, b]);
			await saveChatGPTRegistration(a);
			await saveChatGPTRegistration(b);
			await selectChatGPTRegistration(a);
			const fixed = "fixed-provider-session";
			const session = await open({ providerSessionId: fixed });
			const destination = SessionManager.create(
				tempDir.path(),
				tempDir.join("fixed-destination"),
				session.sessionManager.getStorage(),
			);
			destination.appendMessage({ role: "user", content: "saved", timestamp: Date.now() });
			destination.appendMessage(createAssistantMessage("saved reply"));
			destination.appendCredentialPin(provider, registrationIdentityHash(provider, b)!);
			await destination.flush();
			const file = destination.getSessionFile()!;
			await destination.close();
			expect(auth.oauth.accounts(provider, fixed).some(account => account.pinned)).toBe(false);
			expect((await session.getAvailableModelsForDestination(file)).some(model => model.provider === provider)).toBe(
				true,
			);
			expect(auth.oauth.accounts(provider, fixed).some(account => account.pinned)).toBe(false);
			expect((await auth.oauth.access(provider, fixed))?.accessToken).toBe("access-a");
			expect((await session.getAvailableModelsForDestination(file)).some(model => model.provider === provider)).toBe(
				false,
			);
			expect((await auth.oauth.access(provider, fixed))?.accessToken).toBe("access-a");
		} finally {
			setAgentDir(previousAgentDir);
		}
	});

	it("keeps a child explicit through revival when the parent's pin predates its first run", async () => {
		const auth = reserveAuthStorage();
		const { open, pin } = await env(auth);
		pin("b");
		const transcript = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		// The child's first run records B in its transcript, then a later turn.
		const firstRun = await open({ sessionManager: transcript, credentialSourceSessionId: PARENT });
		expect(await keyOf(firstRun)).toBe("access-b");
		const childSessionId = transcript.getSessionId();
		recordCredentialPin(auth, transcript, childSessionId, "anthropic");
		const laterTurn = createAssistantMessage("earlier child turn");
		laterTurn.timestamp = Date.now() + 1000;
		transcript.appendMessage(laterTurn);
		const sessionFile = transcript.getSessionFile()!;
		await firstRun.dispose();
		auth.sessions.release("anthropic", childSessionId);

		// Its reopened transcript pin is newer than the inherited explicit pin; restoring it
		// must not downgrade B to an automatic pin that reserve ranks away to A.
		const reopened = await SessionManager.open(sessionFile);
		expect(reopened.getCredentialPins().has("anthropic")).toBe(true);
		expect(await keyOf(await open({ sessionManager: reopened, credentialSourceSessionId: PARENT }))).toBe("access-b");
	});

	it("restricts a spawned agent to its task.agentAccountPools entry over the parent's pin", async () => {
		const auth = createInMemoryAuthStorage();
		const pool = ["email:c@example.com|org:org-c"];
		const accountsAB = [oauthCredential("a", "org-a"), oauthCredential("b", "org-b")];
		const { open, pin } = await env(auth, { "task.agentAccountPools": { task: { anthropic: pool } } }, [
			...accountsAB,
			oauthCredential("c", "org-c"),
		]);
		pin("b");
		const dispatched = recordTaskDispatch();
		await runTasks(await open({ providerSessionId: PARENT, toolNames: ["task"] }), "Child");

		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]!.oauthAccountPools).toEqual({ anthropic: pool });
		const child = await open({
			providerSessionId: "child-provider-session",
			credentialSourceSessionId: dispatched[0]!.credentialSourceSessionId,
			oauthAccountPools: dispatched[0]!.oauthAccountPools,
		});
		expect(userMeta(child).account_uuid).toBe("account-c");
		expect(await keyOf(child)).toBe("access-c");

		// A fresh provider session id starts inside the pool too.
		child.freshSession();
		expect(child.agent.sessionId).not.toBe("child-provider-session");
		expect(userMeta(child).account_uuid).toBe("account-c");
		expect(await keyOf(child)).toBe("access-c");

		// Without its pooled account the child fails instead of borrowing another.
		await auth.credentials.set("anthropic", accountsAB);
		await expect(keyOf(child)).rejects.toThrow("restricted to its OAuth account pool");
	});

	it("keeps every key lookup of a pooled session in its pool, whatever session id it carries", async () => {
		const auth = createInMemoryAuthStorage();
		const { modelRegistry, open } = await env(auth, {}, [
			oauthCredential("a", "org-a"),
			oauthCredential("c", "org-c"),
		]);
		// An unrestricted lookup takes the runtime key first.
		auth.keys.setRuntime("anthropic", "runtime-key");
		const dispatched = recordTaskDispatch();
		const pooled = await open({
			providerSessionId: "pooled-provider-session",
			oauthAccountPools: { anthropic: ["email:c@example.com|org:org-c"] },
			toolNames: ["task"],
		});
		// Side requests (title generation, skill compression) mint their own provider
		// session ids or pass none; both stay in the pool.
		expect(await pooled.modelRegistry.getApiKey(model, "title-provider-session")).toBe("access-c");
		expect(await pooled.modelRegistry.getApiKey(model)).toBe("access-c");
		expect(await resolveApiKeyOnce(pooled.modelRegistry.resolver(model, "side-provider-session"))).toBe("access-c");
		// The shared registry the session was handed stays unrestricted.
		expect(await modelRegistry.getApiKey(model, "unpooled-provider-session")).toBe("runtime-key");

		// A subagent it spawns without its own pool entry resolves through the same pool.
		await runTasks(pooled, "Child");
		expect(await dispatched[0]!.modelRegistry!.getApiKey(model, "nested-provider-session")).toBe("access-c");

		// A config key (a models.yml apiKey, often for a proxy) fails the pool closed.
		auth.keys.setConfig("anthropic", "proxy-key");
		await expect(pooled.modelRegistry.getApiKey(model, "title-provider-session")).rejects.toThrow(
			"pooled OAuth tokens are never sent past it",
		);
	});
});

import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, type CredentialDisabledEvent, getOAuthProviders } from "@oh-my-pi/pi-ai";
import * as oauthUtils from "@oh-my-pi/pi-ai/oauth";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionError, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CREDENTIAL_DISABLED_NOTICE_SOURCE } from "@oh-my-pi/pi-coding-agent/session/credential-disabled-notice";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import {
	bareSessionOptions,
	initializeRunnerForTest,
	noopContextActions,
	noopExtensionActions,
} from "./helpers/sdk-bare-session";

const expiredOAuth = () => ({
	type: "oauth" as const,
	access: "expired-access",
	refresh: "stale-refresh",
	expires: Date.now() - 60_000,
});

/** AuthStorage refreshes before `getOAuthApiKey`, so fail the refresh to reach the disable classifier. */
const failOAuthRefresh = (): void => {
	vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
		throw new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}');
	});
};

const drainDispatch = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await Promise.resolve();
};

const invalidGrantEvent = (provider: string) => ({
	provider,
	disabledCause: expect.stringContaining("invalid_grant"),
	credentialId: expect.any(Number),
});

/** Records `credential_disabled` events; `next()` resolves with the next event observed. */
const makeRecordingExtension = () => {
	const events: CredentialDisabledEvent[] = [];
	const waiters: Array<(event: CredentialDisabledEvent) => void> = [];
	const factory: ExtensionFactory = pi => {
		pi.on("credential_disabled", event => {
			const observed = { provider: event.provider, disabledCause: event.disabledCause };
			events.push(observed);
			waiters.shift()?.(observed);
		});
	};
	const next = (): Promise<CredentialDisabledEvent> => {
		if (events.length > waiters.length) return Promise.resolve(events[waiters.length]!);
		const { promise, resolve } = Promise.withResolvers<CredentialDisabledEvent>();
		waiters.push(resolve);
		return promise;
	};
	return { factory, events, next, providers: () => events.map(e => e.provider) };
};

describe("createAgentSession credential_disabled subscription", () => {
	const tempDirs: string[] = [];
	// Windows cannot delete a file-backed auth DB while open.
	const authStorages: AuthStorage[] = [];

	const makeDirs = (label: string) => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-credential-disabled-${label}-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		return { cwd, agentDir };
	};

	/** Auth storage under fresh dirs; `embedder` collects constructor-handler events when given. */
	const setup = async (label: string, embedder?: CredentialDisabledEvent[]) => {
		const dirs = makeDirs(label);
		const authStorage = await AuthStorage.create(
			path.join(dirs.agentDir, "agent.db"),
			embedder ? { onCredentialDisabled: event => void embedder.push(event) } : undefined,
		);
		authStorages.push(authStorage);
		return { dirs, authStorage };
	};

	const baseOptions = (
		dirs: { cwd: string; agentDir: string },
		authStorage: AuthStorage,
		extensions: ExtensionFactory[] = [],
	): CreateAgentSessionOptions => ({
		...bareSessionOptions(),
		cwd: dirs.cwd,
		agentDir: dirs.agentDir,
		authStorage,
		// An explicit models.json path keeps the developer's ~/.omp config out and skips background discovery.
		modelRegistry: new ModelRegistry(authStorage, path.join(dirs.agentDir, "models.json"), {
			settings: Settings.isolated(),
		}),
		settings: Settings.isolated(),
		extensions,
		rules: [],
		workspaceTree: { rootPath: dirs.cwd, rendered: ".\n", truncated: false, totalLines: 1, agentsMdFiles: [] },
		toolNames: ["read"],
		preloadedCustomToolPaths: [],
	});

	const disable = async (authStorage: AuthStorage, provider: string, sessionId: string) => {
		await authStorage.credentials.set(provider, [expiredOAuth()]);
		await authStorage.keys.get(provider, sessionId);
	};

	afterEach(() => {
		vi.restoreAllMocks();
		for (const storage of authStorages.splice(0)) storage.close();
		for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
	});

	it("concurrent sessions each subscribe their own listener; each dispose only removes its own", async () => {
		const embedder: CredentialDisabledEvent[] = [];
		const { authStorage } = await setup("concurrent", embedder);
		const exts = [makeRecordingExtension(), makeRecordingExtension(), makeRecordingExtension()];
		const sessions = [];
		for (const [i, ext] of exts.entries()) {
			const { session } = await createAgentSession(baseOptions(makeDirs(`c${i}`), authStorage, [ext.factory]));
			initializeRunnerForTest(session.extensionRunner);
			sessions.push(session);
		}
		failOAuthRefresh();

		// Round k fires after k sessions were disposed; only the survivors (and the embedder) observe it.
		const providers = ["anthropic", "openai", "google", "anthropic"];
		for (const [round, provider] of providers.entries()) {
			if (round > 0) await sessions[round - 1]!.dispose();
			const live = exts.slice(round);
			const observed = Promise.all(live.map(ext => ext.next()));
			await disable(authStorage, provider, `concurrent-${round}`);
			await observed;
			await drainDispatch();
			expect(embedder.map(e => e.provider)).toEqual(providers.slice(0, round + 1));
			for (const [i, ext] of exts.entries()) {
				expect(ext.providers()).toEqual(providers.slice(0, Math.min(round, i) + 1));
			}
		}
	});

	// With a constructor handler the AuthStorage listener set is non-empty from construction, so only
	// the SDK's own early subscription can catch startup events for the (not yet initialized) runner.
	it.each([false, true])(
		"buffers startup events until runner.initialize, then replays them (embedder handler: %p)",
		async withEmbedder => {
			const embedder: CredentialDisabledEvent[] = [];
			const { dirs, authStorage } = await setup("pre-init", withEmbedder ? embedder : undefined);
			const ext = makeRecordingExtension();
			const { session } = await createAgentSession(baseOptions(dirs, authStorage, [ext.factory]));
			try {
				failOAuthRefresh();
				await disable(authStorage, "anthropic", "pre-init");
				await drainDispatch();
				expect(ext.events).toHaveLength(0);
				expect(embedder).toHaveLength(withEmbedder ? 1 : 0);

				const observed = ext.next();
				initializeRunnerForTest(session.extensionRunner);
				expect(await observed).toEqual({
					provider: "anthropic",
					disabledCause: expect.stringContaining("invalid_grant"),
				});
				expect(embedder).toHaveLength(withEmbedder ? 1 : 0);
			} finally {
				await session.dispose();
			}
		},
	);

	it.each([false, true])(
		"only borrowed registries keep notifying mirrors after session disposal (%p)",
		async borrowed => {
			const { dirs, authStorage } = await setup("registry-lifetime");
			const options = baseOptions(dirs, authStorage);
			if (!borrowed) {
				options.modelRegistry!.dispose();
				delete options.modelRegistry;
			}
			const { session } = await createAgentSession(options);
			const registry = session.modelRegistry;
			const providers: string[] = [];
			const { unsubscribe } = registry.subscribeMirror(batch => {
				for (const change of batch.changes) {
					if (change.kind === "invalidateCommands" && change.provider) providers.push(change.provider);
				}
			});
			registry.invalidateCommandConfigs("before");
			await Promise.resolve();
			await session.dispose();
			registry.invalidateCommandConfigs("after");
			await Promise.resolve();
			unsubscribe();
			expect(providers).toEqual(borrowed ? ["before", "after"] : ["before"]);
		},
	);

	it("releases the session subscription if createAgentSession throws mid-startup", async () => {
		const embedder: CredentialDisabledEvent[] = [];
		const { dirs, authStorage } = await setup("startup-failure", embedder);
		const throwingFactory: ExtensionFactory = () => {
			throw new Error("simulated mid-startup failure");
		};
		// A retry must also fail without accumulating stale subscribers.
		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(createAgentSession(baseOptions(dirs, authStorage, [throwingFactory]))).rejects.toThrow(
				/simulated mid-startup failure/,
			);
		}

		failOAuthRefresh();
		await disable(authStorage, "anthropic", "post-failure");
		await drainDispatch();
		expect(embedder).toEqual([invalidGrantEvent("anthropic")]);
	});

	it("subscribes through the registry's auth storage when only options.modelRegistry is provided", async () => {
		const embedder: CredentialDisabledEvent[] = [];
		const { dirs, authStorage } = await setup("registry-only", embedder);
		const ext = makeRecordingExtension();
		const { authStorage: _omitted, ...options } = baseOptions(dirs, authStorage, [ext.factory]);
		const { session } = await createAgentSession(options);
		initializeRunnerForTest(session.extensionRunner);
		try {
			await authStorage.credentials.set("anthropic", [expiredOAuth()]);
			failOAuthRefresh();
			const observed = ext.next();
			await options.modelRegistry!.getApiKeyForProvider("anthropic", "registry-only");
			expect((await observed).disabledCause).toContain("invalid_grant");
			expect(embedder).toEqual([invalidGrantEvent("anthropic")]);
		} finally {
			await session.dispose();
		}
	});

	it("rejects when options.authStorage and options.modelRegistry.authStorage are different instances", async () => {
		const { dirs, authStorage: registryStorage } = await setup("mismatch");
		const otherStorage = await AuthStorage.create(path.join(dirs.agentDir, "agent-other.db"));
		authStorages.push(otherStorage);
		await expect(
			createAgentSession({ ...baseOptions(dirs, registryStorage), authStorage: otherStorage }),
		).rejects.toThrow(/options\.authStorage.*modelRegistry\.authStorage/);
	});

	// Regression: the pre-init flush used to run synchronously inside initialize(), before mode
	// controllers could call onError(), so handler exceptions were dropped.
	it("routes handler errors through onError when listener is registered synchronously after initialize()", async () => {
		const { dirs, authStorage } = await setup("error-routing");
		const extensionPath = "test://throwing-credential-disabled";
		const runtime = new ExtensionRuntime();
		const throwingExtension = await loadExtensionFromFactory(
			pi =>
				pi.on("credential_disabled", async () => {
					throw new Error("boom");
				}),
			dirs.cwd,
			new EventBus(),
			runtime,
			extensionPath,
		);
		const runner = new ExtensionRunner(
			[throwingExtension],
			runtime,
			dirs.cwd,
			SessionManager.inMemory(),
			new ModelRegistry(authStorage, path.join(dirs.agentDir, "models.json"), { settings: Settings.isolated() }),
		);
		await runner.emitCredentialDisabled({ provider: "anthropic", disabledCause: "test" });
		runner.initialize(noopExtensionActions(), noopContextActions(), undefined, undefined);
		const receivedError = Promise.withResolvers<ExtensionError>();
		runner.onError(error => receivedError.resolve(error));

		expect(await receivedError.promise).toMatchObject({
			extensionPath,
			event: "credential_disabled",
			error: "boom",
		});
	});

	const recordNotices = async (dirs: { cwd: string; agentDir: string }, authStorage: AuthStorage) => {
		const { session } = await createAgentSession(baseOptions(dirs, authStorage));
		const notices: Array<Extract<AgentSessionEvent, { type: "notice" }>> = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event);
		});
		return { session, notices };
	};

	it("warns the live session, without the provider's text, when a signed-in account is disabled", async () => {
		const { dirs, authStorage } = await setup("notice");
		const { session, notices } = await recordNotices(dirs, authStorage);
		try {
			await authStorage.credentials.set("anthropic", [{ ...expiredOAuth(), email: "alice@example.com" }]);
			failOAuthRefresh();
			await authStorage.keys.get("anthropic", "session-notice");

			const name = getOAuthProviders().find(provider => provider.id === "anthropic")!.name;
			expect(notices).toEqual([
				{
					type: "notice",
					level: "warning",
					source: CREDENTIAL_DISABLED_NOTICE_SOURCE,
					message: `${name} account alice@example.com was signed out automatically. Run /login to sign in again.`,
				},
			]);
		} finally {
			await session.dispose();
		}
	});

	it("does not prescribe /login for a disabled credential that has no login entry", async () => {
		const embedder: CredentialDisabledEvent[] = [];
		const { dirs, authStorage } = await setup("notice-no-login", embedder);
		const { session, notices } = await recordNotices(dirs, authStorage);
		try {
			const provider = "mcp_oauth:https://mcp.example.test/sse";
			await authStorage.credentials.set(provider, [expiredOAuth()]);
			const [row] = authStorage.credentials.list(provider);
			expect(await authStorage.credentials.disable(row!.id, "oauth refresh failed: invalid_grant")).toBe(true);
			expect(embedder.map(event => event.provider)).toEqual([provider]);
			expect(notices).toEqual([]);
		} finally {
			await session.dispose();
		}
	});
});

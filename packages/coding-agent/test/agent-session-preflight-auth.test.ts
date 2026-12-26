// Prompt preflight explains disabled and org-policy-rejected credentials against a real SQLite store
// instead of reporting that no API key exists.
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { DisabledCredentialSummary } from "@oh-my-pi/pi-ai";
import { AuthStorage, OAUTH_ORG_POLICY_BLOCK_SCOPE, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sonnet } from "./helpers/agent-session-setup";
import { withEnv } from "./helpers/Ucodingagen4";

const NO_ANTHROPIC_ENV = { ANTHROPIC_API_KEY: undefined, ANTHROPIC_OAUTH_TOKEN: undefined } as const;
const tempDirs: string[] = [];
const authStorages: AuthStorage[] = [];
const sessions: AgentSession[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	while (sessions.length > 0) await sessions.pop()!.dispose();
	while (authStorages.length > 0) authStorages.pop()!.close();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function createRealAuthSession() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-preflight-auth-"));
	tempDirs.push(dir);
	const store = await SqliteAuthCredentialStore.open(path.join(dir, "agent.db"));
	const authStorage = new AuthStorage(store);
	await authStorage.credentials.reload();
	authStorages.push(authStorage);
	const agent = new Agent({
		getApiKey: () => undefined,
		initialState: { model: sonnet(), systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: createMockModel().stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(dir),
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage),
	});
	sessions.push(session);
	return { session, authStorage, store };
}

interface AddAnthropicOAuthOptions {
	orgId?: string;
	orgName?: string;
	access?: string;
	refresh?: string;
}

async function addAnthropicOAuth(
	authStorage: AuthStorage,
	email: string,
	options?: AddAnthropicOAuthOptions,
): Promise<number> {
	await authStorage.credentials.upsert("anthropic", {
		type: "oauth",
		access: options?.access ?? `access-${email}-${options?.orgId ?? "default"}`,
		refresh: options?.refresh ?? `refresh-${email}-${options?.orgId ?? "default"}`,
		expires: Date.now() + 3_600_000,
		email,
		...(options?.orgId ? { orgId: options.orgId } : {}),
		...(options?.orgName ? { orgName: options.orgName } : {}),
	});
	return authStorage.credentials
		.list("anthropic")
		.find(
			row =>
				row.credential.type === "oauth" &&
				row.credential.email === email &&
				row.credential.orgId === options?.orgId,
		)!.id;
}

function blockOrgPolicy(authStorage: AuthStorage, credentialId: number, durationMs = 2 * 3_600_000): void {
	authStorage.blocks.upsert({
		credentialId,
		providerKey: "anthropic:oauth",
		blockScope: OAUTH_ORG_POLICY_BLOCK_SCOPE,
		blockedUntilMs: Date.now() + durationMs,
	});
}

async function promptErrorMessage(session: AgentSession): Promise<string> {
	try {
		await session.prompt("hello");
	} catch (error) {
		if (error instanceof Error) return error.message;
		throw error;
	}
	throw new Error("expected prompt to reject");
}

describe("AgentSession prompt preflight unavailable-auth diagnostics", () => {
	it("explains disabled and org-policy-rejected accounts when no Anthropic credential is usable", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage } = await createRealAuthSession();
			const adaId = await addAnthropicOAuth(authStorage, "ada@example.com", { orgName: "Ada Workspace" });
			const graceId = await addAnthropicOAuth(authStorage, "grace@example.com", { orgName: "Grace Org" });
			await authStorage.credentials.disable(
				adaId,
				'oauth refresh failed: OAuthError: anthropic token refresh failed: 400 {"error_code": null, "error": "invalid_grant", "error_description": "Refresh token expired"}',
			);
			blockOrgPolicy(authStorage, graceId);

			const message = await promptErrorMessage(session);
			expect(message).toContain("No usable credentials for anthropic");
			expect(message).toContain("ada@example.com · Ada Workspace: Refresh token expired");
			expect(message).toContain("Rejected by org policy");
			expect(message).toContain("grace@example.com · Grace Org");
			expect(message).toContain("/login");
			expect(message).not.toContain("No API key found for anthropic");
		}));

	it("keeps a disabled personal grant visible when a sibling workspace with the same email is org-policy-blocked", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage } = await createRealAuthSession();
			const personalId = await addAnthropicOAuth(authStorage, "ada@example.com", {
				orgId: "org-personal",
				orgName: "Personal",
			});
			const teamId = await addAnthropicOAuth(authStorage, "ada@example.com", {
				orgId: "org-team",
				orgName: "Team",
			});
			await authStorage.credentials.disable(
				personalId,
				'oauth refresh failed: 400 {"error": "invalid_grant", "error_description": "Refresh token expired"}',
			);
			blockOrgPolicy(authStorage, teamId);

			const message = await promptErrorMessage(session);
			expect(message).toContain("Disabled accounts:");
			expect(message).toContain("ada@example.com · Personal: Refresh token expired");
			expect(message).toContain("Rejected by org policy:");
			expect(message).toContain("ada@example.com · Team");
		}));

	it("explains an in-memory-only org-policy block when persisting the block failed", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage, store } = await createRealAuthSession();
			const graceId = await addAnthropicOAuth(authStorage, "grace@example.com", { orgName: "Grace Org" });
			vi.spyOn(store, "upsertCredentialBlock").mockImplementation(() => {
				throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
			});

			await authStorage.limits.rotate("anthropic", undefined, {
				credentialId: graceId,
				error: "403 OAuth authentication is currently not allowed for this organization",
			});
			expect(authStorage.blocks.list([graceId])).toEqual([]);

			const message = await promptErrorMessage(session);
			expect(message).toContain("Rejected by org policy:");
			expect(message).toContain("grace@example.com · Grace Org");
			expect(message).not.toContain("No API key found for anthropic");
		}));

	it("falls back cleanly instead of throwing when reading persisted blocks fails with SQLITE_BUSY", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage, store } = await createRealAuthSession();
			await addAnthropicOAuth(authStorage, "grace@example.com", { access: "", refresh: "" });
			const readBlocksSpy = vi.spyOn(store, "getCredentialBlockScopes").mockImplementation(() => {
				throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
			});

			const message = await promptErrorMessage(session);
			expect(readBlocksSpy).toHaveBeenCalled();
			expect(message).toContain("No API key found for anthropic.");
			expect(message).not.toContain("database is locked");
		}));

	it("bounds the optional disabled-account lookup so an unresponsive broker does not stall org-policy diagnostics", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage } = await createRealAuthSession();
			const graceId = await addAnthropicOAuth(authStorage, "grace@example.com", { orgName: "Grace Org" });
			blockOrgPolicy(authStorage, graceId);

			const requestedTimeouts: number[] = [];
			const realTimeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
				requestedTimeouts.push(ms);
				return realTimeout(Math.min(ms, 40));
			});
			let listSignal: AbortSignal | undefined;
			vi.spyOn(authStorage.credentials, "listDisabled").mockImplementation((_provider, signal) => {
				listSignal = signal;
				const { promise, reject } = Promise.withResolvers<DisabledCredentialSummary[]>();
				if (signal?.aborted) reject(signal.reason ?? new Error("aborted"));
				else signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
				return promise;
			});

			const message = await promptErrorMessage(session);
			expect(requestedTimeouts.some(ms => ms > 0 && ms < 5_000)).toBe(true);
			expect(listSignal?.aborted).toBe(true);
			expect(message).toContain("Rejected by org policy:");
			expect(message).toContain("grace@example.com · Grace Org");
		}));

	it("flattens multiline fields, shortens home paths, and bounds embedded error_description length", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage } = await createRealAuthSession();
			const homePath = path.join(os.homedir(), "ws");
			const adaId = await addAnthropicOAuth(authStorage, "ada@example.com", {
				orgName: "Ada\n  - spoofed@example.com: forged\t\x1b[31mred\x1b[0m",
			});
			const graceId = await addAnthropicOAuth(authStorage, "grace@example.com", {
				orgName: `Grace ${homePath}\n  - fake@example.com (retry in 1m)`,
			});
			await authStorage.credentials.disable(
				adaId,
				`oauth refresh failed: {"error_description": "Token rejected\n  - injected@example.com: ok ${"x".repeat(120)}"}`,
			);
			blockOrgPolicy(authStorage, graceId);

			const message = await promptErrorMessage(session);
			expect(message).not.toContain("\t");
			expect(message).not.toContain("\x1b");
			expect(message).not.toContain(os.homedir());
			expect(message).toContain("~/ws");
			expect(message).toContain("…");
			expect(message).not.toContain("x".repeat(90));
			const bulletLines = message.split("\n").filter(line => line.startsWith("  - "));
			expect(bulletLines).toHaveLength(2);
		}));

	it("explains a lone disabled account and a lone org-policy-rejected account cleanly", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const disabledOnly = await createRealAuthSession();
			const adaId = await addAnthropicOAuth(disabledOnly.authStorage, "ada@example.com");
			await disabledOnly.authStorage.credentials.disable(adaId, "Encountered invalidated oauth token for user");
			const disabledMsg = await promptErrorMessage(disabledOnly.session);
			expect(disabledMsg).toContain("ada@example.com: Encountered invalidated oauth token");
			expect(disabledMsg).not.toContain("Rejected by org policy");

			const policyOnly = await createRealAuthSession();
			const graceId = await addAnthropicOAuth(policyOnly.authStorage, "grace@example.com");
			blockOrgPolicy(policyOnly.authStorage, graceId, 90 * 60_000);
			const policyMsg = await promptErrorMessage(policyOnly.session);
			expect(policyMsg).toContain("Rejected by org policy");
			expect(policyMsg).toContain("grace@example.com");
			expect(policyMsg).not.toContain("Disabled accounts");
		}));

	it("keeps the generic missing-key error when credentials were deleted by user or never added", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage } = await createRealAuthSession();
			expect(await promptErrorMessage(session)).toContain("No API key found for anthropic.");

			const adaId = await addAnthropicOAuth(authStorage, "ada@example.com");
			await authStorage.credentials.disable(adaId, "deleted by user");
			expect(await promptErrorMessage(session)).toContain("No API key found for anthropic.");
		}));
});

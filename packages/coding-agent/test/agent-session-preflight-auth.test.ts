// Prompt preflight explains disabled and org-policy-rejected credentials against a real SQLite store
// instead of reporting that no API key exists.
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, OAUTH_ORG_POLICY_BLOCK_SCOPE } from "@oh-my-pi/pi-ai/auth-storage";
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
	while (sessions.length > 0) {
		await sessions.pop()!.dispose();
	}
	while (authStorages.length > 0) {
		authStorages.pop()!.close();
	}
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

async function createRealAuthSession() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-preflight-auth-"));
	tempDirs.push(dir);
	const authStorage = await AuthStorage.create(path.join(dir, "agent.db"));
	authStorages.push(authStorage);
	const modelRegistry = new ModelRegistry(authStorage);
	const mock = createMockModel();
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
	});
	const agent = new Agent({
		getApiKey: () => undefined,
		initialState: {
			model: sonnet(),
			systemPrompt: ["Test"],
			tools: [],
			messages: [],
		},
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(dir),
		settings,
		modelRegistry,
	});
	sessions.push(session);
	return { session, authStorage, mock };
}

describe("AgentSession prompt preflight unavailable-auth diagnostics", () => {
	it("explains disabled and org-policy-rejected accounts when no Anthropic credential is usable", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage } = await createRealAuthSession();
			const now = Date.now();
			await authStorage.credentials.upsert("anthropic", {
				type: "oauth",
				access: "expired-access",
				refresh: "expired-refresh",
				expires: now - 60_000,
				email: "ada@example.com",
				accountId: "acct-ada",
				orgId: "org-ada",
				orgName: "Ada Workspace",
			});
			await authStorage.credentials.upsert("anthropic", {
				type: "oauth",
				access: "blocked-access",
				refresh: "blocked-refresh",
				expires: now + 3_600_000,
				email: "grace@example.com",
				accountId: "acct-grace",
				orgId: "org-grace",
				orgName: "Grace Org",
			});
			const rows = authStorage.credentials.list("anthropic");
			const adaRow = rows.find(
				row => row.credential.type === "oauth" && row.credential.email === "ada@example.com",
			)!;
			const graceRow = rows.find(
				row => row.credential.type === "oauth" && row.credential.email === "grace@example.com",
			)!;

			await authStorage.credentials.disable(
				adaRow.id,
				'oauth refresh failed: OAuthError: anthropic token refresh failed: 400 {"error_code": null, "error": "invalid_grant", "error_description": "Refresh token expired"}',
			);
			authStorage.blocks.upsert({
				credentialId: graceRow.id,
				providerKey: "anthropic:oauth",
				blockScope: OAUTH_ORG_POLICY_BLOCK_SCOPE,
				blockedUntilMs: now + 2 * 3_600_000,
			});

			let caught: unknown;
			try {
				await session.prompt("hello");
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			const message = (caught as Error).message;
			expect(message).toContain("No usable credentials for anthropic");
			expect(message).toContain("ada@example.com");
			expect(message).toContain("Refresh token expired");
			expect(message).toContain("grace@example.com");
			expect(message).toContain("Rejected by org policy");
			expect(message).toContain("/login");
			expect(message).not.toContain("No API key found for anthropic");
		}));

	it("explains a lone disabled account when no active Anthropic credentials remain", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage } = await createRealAuthSession();
			const now = Date.now();
			await authStorage.credentials.upsert("anthropic", {
				type: "oauth",
				access: "expired-access",
				refresh: "expired-refresh",
				expires: now - 60_000,
				email: "ada@example.com",
			});
			const [row] = authStorage.credentials.list("anthropic");
			await authStorage.credentials.disable(
				row!.id,
				"Encountered invalidated oauth token for user, failing request",
			);

			let caught: unknown;
			try {
				await session.prompt("hello");
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			const message = (caught as Error).message;
			expect(message).toContain("No usable credentials for anthropic");
			expect(message).toContain("ada@example.com");
			expect(message).toContain("Encountered invalidated oauth token");
			expect(message).not.toContain("Rejected by org policy");
		}));

	it("explains org-policy-rejected accounts when no disabled tombstones exist", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage } = await createRealAuthSession();
			const now = Date.now();
			await authStorage.credentials.upsert("anthropic", {
				type: "oauth",
				access: "blocked-access",
				refresh: "blocked-refresh",
				expires: now + 3_600_000,
				email: "grace@example.com",
			});
			const [row] = authStorage.credentials.list("anthropic");
			authStorage.blocks.upsert({
				credentialId: row!.id,
				providerKey: "anthropic:oauth",
				blockScope: OAUTH_ORG_POLICY_BLOCK_SCOPE,
				blockedUntilMs: now + 90 * 60_000,
			});

			let caught: unknown;
			try {
				await session.prompt("hello");
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			const message = (caught as Error).message;
			expect(message).toContain("No usable credentials for anthropic");
			expect(message).toContain("grace@example.com");
			expect(message).toContain("Rejected by org policy");
			expect(message).not.toContain("Disabled accounts");
		}));

	it("keeps the generic missing-key error when credentials were deleted by user or never added", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage } = await createRealAuthSession();
			await expect(session.prompt("hello")).rejects.toThrow("No API key found for anthropic.");

			const now = Date.now();
			await authStorage.credentials.upsert("anthropic", {
				type: "oauth",
				access: "old-access",
				refresh: "old-refresh",
				expires: now + 3_600_000,
				email: "ada@example.com",
			});
			const [row] = authStorage.credentials.list("anthropic");
			await authStorage.credentials.disable(row!.id, "deleted by user");

			await expect(session.prompt("hello")).rejects.toThrow("No API key found for anthropic.");
		}));
});

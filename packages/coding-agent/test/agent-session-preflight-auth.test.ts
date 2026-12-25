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
	while (sessions.length > 0) await sessions.pop()!.dispose();
	while (authStorages.length > 0) authStorages.pop()!.close();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function createRealAuthSession() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-preflight-auth-"));
	tempDirs.push(dir);
	const authStorage = await AuthStorage.create(path.join(dir, "agent.db"));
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
	return { session, authStorage };
}

async function addAnthropicOAuth(authStorage: AuthStorage, email: string, orgName?: string): Promise<number> {
	await authStorage.credentials.upsert("anthropic", {
		type: "oauth",
		access: `access-${email}`,
		refresh: `refresh-${email}`,
		expires: Date.now() + 3_600_000,
		email,
		...(orgName ? { orgName } : {}),
	});
	return authStorage.credentials
		.list("anthropic")
		.find(row => row.credential.type === "oauth" && row.credential.email === email)!.id;
}

async function promptErrorMessage(session: AgentSession): Promise<string> {
	try {
		await session.prompt("hello");
	} catch (error) {
		expect(error).toBeInstanceOf(Error);
		return (error as Error).message;
	}
	throw new Error("expected prompt to reject");
}

describe("AgentSession prompt preflight unavailable-auth diagnostics", () => {
	it("explains disabled and org-policy-rejected accounts when no Anthropic credential is usable", () =>
		withEnv(NO_ANTHROPIC_ENV, async () => {
			const { session, authStorage } = await createRealAuthSession();
			const adaId = await addAnthropicOAuth(authStorage, "ada@example.com", "Ada Workspace");
			const graceId = await addAnthropicOAuth(authStorage, "grace@example.com", "Grace Org");
			await authStorage.credentials.disable(
				adaId,
				'oauth refresh failed: OAuthError: anthropic token refresh failed: 400 {"error_code": null, "error": "invalid_grant", "error_description": "Refresh token expired"}',
			);
			authStorage.blocks.upsert({
				credentialId: graceId,
				providerKey: "anthropic:oauth",
				blockScope: OAUTH_ORG_POLICY_BLOCK_SCOPE,
				blockedUntilMs: Date.now() + 2 * 3_600_000,
			});

			const message = await promptErrorMessage(session);
			expect(message).toContain("No usable credentials for anthropic");
			expect(message).toContain("ada@example.com · Ada Workspace: Refresh token expired");
			expect(message).toContain("Rejected by org policy");
			expect(message).toContain("grace@example.com · Grace Org");
			expect(message).toContain("/login");
			expect(message).not.toContain("No API key found for anthropic");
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
			policyOnly.authStorage.blocks.upsert({
				credentialId: graceId,
				providerKey: "anthropic:oauth",
				blockScope: OAUTH_ORG_POLICY_BLOCK_SCOPE,
				blockedUntilMs: Date.now() + 90 * 60_000,
			});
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

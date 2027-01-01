import { afterEach, expect, test, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { restoreEnvValue } from "./helpers/settings-test-state";

const aws = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"] as const;

afterEach(() => vi.restoreAllMocks());

/** Signs into `provider` on a session started with `initial` (none = the "no-model" state), with ambient AWS credentials present. */
async function loginWith(provider: string, initial?: Model, refreshed: string[] = []): Promise<Model | undefined> {
	const saved = aws.map(key => process.env[key]);
	restoreEnvValue("AWS_ACCESS_KEY_ID", "test-ambient-access");
	restoreEnvValue("AWS_SECRET_ACCESS_KEY", "test-ambient-secret");
	using dir = TempDir.createSync("omp-login-adopt-");
	const auth = createInMemoryAuthStorage();
	const registry = new ModelRegistry(auth, dir.join("models.yml"), { settings: Settings.isolated() });
	// Discovery is network-bound; the bundled catalog already lists the provider's models.
	vi.spyOn(registry, "refreshProvider").mockImplementation(async refreshedProvider => {
		refreshed.push(refreshedProvider);
	});
	const session = new AgentSession({
		agent: new Agent({ initialState: { model: initial, systemPrompt: ["t"], tools: [], messages: [] } }),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({}),
		modelRegistry: registry,
	});
	try {
		await auth.credentials.set(provider, [{ type: "api_key", key: "test-key" }]);
		await session.refreshAfterLogin(provider);
		return session.model;
	} finally {
		await session.dispose();
		auth.close();
		for (const [index, key] of aws.entries()) restoreEnvValue(key, saved[index]);
	}
}

test("sign-in on a model-less session adopts the signed-in provider's default, not an ambient one", async () => {
	expect((await loginWith("google"))?.provider).toBe("google");
});

test("sign-in through an OAuth alias refreshes the provider its credential is stored under", async () => {
	const refreshed: string[] = [];
	await loginWith("openai-codex-device", getBundledModel("anthropic", "claude-sonnet-4-5"), refreshed);
	expect(refreshed).toEqual(["openai-codex"]);
});

test("sign-in keeps a model the session already runs", async () => {
	const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
	expect(await loginWith("google", sonnet)).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
});

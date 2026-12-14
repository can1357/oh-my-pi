import { expect, test } from "bun:test";
import { type Api, type FetchImpl, type Model, type OAuthAccess, streamSimple } from "@oh-my-pi/pi-ai";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { saveChatGPTRegistration, selectChatGPTRegistration } from "@oh-my-pi/pi-ai/oauth/openai-chatgpt-state";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type DryBalanceModelRegistry, runDryBalanceCommand } from "@oh-my-pi/pi-coding-agent/cli/dry-balance-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const model = buildModel({
	provider: "acme",
	id: "balance-model",
	name: "balance-model",
	api: "openai-completions",
	baseUrl: "https://example.test/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 4096,
	contextWindow: 128_000,
});
const fallback = "acme/balance-model";

function registry(
	authStorage: DryBalanceModelRegistry["authStorage"],
	models: Model<Api>[] = [model],
): DryBalanceModelRegistry {
	return { authStorage, getAll: () => models, getAvailable: () => models, getApiKey: async () => undefined };
}

const run = (
	request: Parameters<typeof runDryBalanceCommand>[0],
	modelRegistry: DryBalanceModelRegistry,
	settings = Settings.isolated(),
	overrides: Partial<Parameters<typeof runDryBalanceCommand>[1]> = {},
) =>
	runDryBalanceCommand(request, {
		createRuntime: async () => ({ modelRegistry, settings }),
		writeStdout: () => {},
		writeStderr: () => {},
		setExitCode: () => {},
		...overrides,
	});

const router = "openrouter/z-ai/glm-4.7";
test.each([
	{ name: "bare task role", selector: "task", roles: { task: fallback }, enabled: [], expected: fallback },
	{
		name: "conflicting pin",
		roles: { default: `${router}@sambanova` },
		enabled: [fallback, `${router}@cerebras`],
		expected: fallback,
	},
	{ name: "unrestricted pin", roles: { default: `${router}@sambanova` }, enabled: [], expected: router },
])("dry-balance resolves $name with a legacy registry", async row => {
	const routed = getBundledModel("openrouter", "z-ai/glm-4.7") as Model<Api>;
	const source = registry(
		{
			oauth: {
				access: async () => ({ accessToken: "test-token", email: "test@example.com" }) as unknown as OAuthAccess,
				accessAll: async () => [],
				accessById: async () => undefined,
			},
		},
		[model, routed],
	);
	const settings = Settings.isolated({ enabledModels: row.enabled, modelRoles: row.roles });
	const summary = await run({ flags: { model: row.selector, count: 1, json: true } }, source, settings);
	expect(summary.model).toBe(row.expected);
	expect(summary.success.total).toBe(1);
});

test("dry-balance samples leave no session pins in the credential store", async () => {
	const store = await SqliteAuthCredentialStore.open(":memory:");
	try {
		const authStorage = new AuthStorage(store);
		const account = (name: string) => ({
			type: "oauth" as const,
			access: `access-${name}`,
			refresh: `refresh-${name}`,
			expires: Date.now() + 60 * 60_000,
			email: `${name}@example.com`,
		});
		await authStorage.credentials.set("acme", [account("a"), account("b")]);
		const sessionIds = ["sample-1", "sample-2", "sample-3"];
		let next = 0;
		const summary = await run(
			{ model: fallback, flags: { count: sessionIds.length, concurrency: 1, json: true } },
			registry(authStorage),
			Settings.isolated(),
			{ randomSessionId: () => sessionIds[next++] ?? "unexpected-sample" },
		);
		expect(summary.success.total).toBe(sessionIds.length);
		// A later omp process reads pins from the store; the samples must not have left any.
		const laterProcess = new AuthStorage(store);
		await laterProcess.credentials.reload();
		for (const sessionId of sessionIds) {
			expect(laterProcess.oauth.accounts("acme", sessionId).some(stored => stored.active)).toBe(false);
		}
	} finally {
		store.close();
	}
});

test("dry-balance --bench retries a 401 with the same account's refreshed API key", async () => {
	// A structured-credential provider: the bearer it sends is not the raw access token.
	const resolution = (stage: string) => ({
		ok: true as const,
		credentialId: 7,
		email: "a@example.com",
		accessToken: `${stage}-access`,
		apiKey: `${stage}-key`,
	});
	const refreshCalls: Array<{ credentialId: number; forceRefresh?: boolean }> = [];
	const source = registry({
		oauth: {
			access: async () => undefined,
			accessAll: async () => [resolution("initial")],
			accessById: async (_provider, credentialId, options) => {
				refreshCalls.push({ credentialId, forceRefresh: options?.forceRefresh });
				return resolution("refreshed");
			},
		},
	});
	const bearers: Array<string | undefined> = [];
	const fetch: FetchImpl = async (_url, init) => {
		const bearer = (init?.headers as Record<string, string> | undefined)?.Authorization;
		bearers.push(bearer);
		if (bearer !== "Bearer refreshed-key") {
			return Response.json({ error: { message: "invalid api key", type: "authentication_error" } }, { status: 401 });
		}
		const chunks = [
			{ id: "cmpl", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "ok" } }] },
			{ id: "cmpl", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		];
		const body = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
		return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
	};

	const summary = await run({ model: fallback, flags: { bench: true, json: true } }, source, Settings.isolated(), {
		streamSimple: (streamModel, context, options) => streamSimple(streamModel, context, { ...options, fetch }),
		stderrIsTTY: false,
	});

	expect(bearers).toEqual(["Bearer initial-key", "Bearer refreshed-key"]);
	expect(refreshCalls).toEqual([{ credentialId: 7, forceRefresh: true }]);
	expect(summary.bench?.success.total).toBe(1);
});

test("dry-balance --bench uses only the selected ChatGPT account, including on a 401", async () => {
	const store = await SqliteAuthCredentialStore.open(":memory:");
	const previousAgentDir = getAgentDir();
	const dir = TempDir.createSync("omp-dry-balance-chatgpt-");
	setAgentDir(dir.path());
	try {
		const provider = "openai-chatgpt";
		const chatgpt = getBundledModel(provider, "gpt-6.2-sol");
		const authStorage = new AuthStorage(store);
		const [first, second] = ["first", "second"].map(name => ({
			type: "oauth" as const,
			access: `access-${name}`,
			refresh: `refresh-${name}`,
			expires: Date.now() + 60 * 60_000,
			clientId: `client-${name}`,
			issuer: "https://auth.openai.com",
			subject: name,
		}));
		await authStorage.credentials.set(provider, [first, second]);
		await saveChatGPTRegistration(first);
		await saveChatGPTRegistration(second);
		await selectChatGPTRegistration(first);

		const bearers: Array<string | null> = [];
		const fetch: FetchImpl = async (_url, init) => {
			bearers.push(new Headers(init?.headers).get("authorization"));
			await selectChatGPTRegistration(second);
			return Response.json({ error: { message: "invalid token", type: "authentication_error" } }, { status: 401 });
		};
		await run(
			{ model: `${provider}/${chatgpt.id}`, flags: { bench: true, json: true } },
			registry(authStorage, [chatgpt]),
			Settings.isolated(),
			{
				streamSimple: (streamModel, context, options) => streamSimple(streamModel, context, { ...options, fetch }),
				stderrIsTTY: false,
			},
		);
		expect(bearers).toEqual(["Bearer access-first"]);
	} finally {
		setAgentDir(previousAgentDir);
		dir.removeSync();
		store.close();
	}
});

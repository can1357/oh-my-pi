import { afterEach, describe, expect, it, vi } from "bun:test";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getOAuthApiKey } from "@oh-my-pi/pi-ai/registry/oauth";
import { loginGitHubCopilot } from "@oh-my-pi/pi-ai/registry/oauth/github-copilot";

afterEach(() => {
	vi.restoreAllMocks();
});

const BUSINESS_API = "https://api.business.githubcopilot.com";

interface FlowOptions {
	host?: string;
	device?: Record<string, unknown>;
	/** Successive device-flow poll bodies; the last one repeats. Default: an access token. */
	polls?: unknown[];
	user?: unknown;
	policy?: (url: string) => Response;
}

/** Fake GitHub device flow; records every request and the model-policy posts. */
function copilotFetch({ host = "github.com", device, polls = [], user, policy }: FlowOptions = {}) {
	const requests: { url: string; init?: RequestInit }[] = [];
	const policies: { url: string; integrationId: string | null }[] = [];
	let pollCount = 0;
	const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		requests.push({ url, init });
		if (url === `https://${host}/login/device/code`) {
			return Response.json({
				device_code: "dc_test",
				user_code: "ABCD-1234",
				verification_uri: "https://github.com/login/device",
				interval: 0,
				expires_in: 300,
				...device,
			});
		}
		if (url === `https://${host}/login/oauth/access_token`) {
			const body = polls[Math.min(pollCount++, polls.length - 1)];
			return Response.json(body ?? { access_token: "ghu_test", token_type: "bearer", scope: "read:user" });
		}
		if (user && url === "https://api.github.com/copilot_internal/user") return Response.json(user);
		if (url.includes("/models/") && url.includes("/policy")) {
			policies.push({ url, integrationId: new Headers(init?.headers).get("Copilot-Integration-Id") });
			return policy?.(url) ?? Response.json({});
		}
		throw new Error(`Unexpected URL: ${url}`);
	});
	return { fetch: fetch as unknown as typeof globalThis.fetch, requests, policies, polls: () => pollCount };
}

function login(fetch: typeof globalThis.fetch, domain = "", options: { copilotIntegrationId?: unknown } = {}) {
	return loginGitHubCopilot({
		pollIntervalFloorMs: 0,
		pollIntervalScaleMs: 1,
		fetch,
		onAuth: vi.fn(),
		onPrompt: async () => domain,
		...options,
	});
}

function expectOAuthRequest(init: RequestInit | undefined, body: Record<string, string>) {
	const headers = new Headers(init?.headers);
	expect(init?.method).toBe("POST");
	expect(headers.get("Accept")).toBe("application/json");
	expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
	expect(headers.get("User-Agent")).toBe("copilot-developer-action/0.0.1");
	if (!(init?.body instanceof URLSearchParams)) throw new Error("Expected URL-encoded OAuth request body");
	expect(Object.fromEntries(init.body)).toEqual(body);
}

describe("loginGitHubCopilot", () => {
	it.each([
		// github.com uses the minimal-grant OpenCode app; enterprise keeps the GitHub-owned Copilot CLI client.
		["", "github.com", "Ov23li8tweQw6odWQebz", undefined],
		["   ", "github.com", "Ov23li8tweQw6odWQebz", undefined],
		["ghe.example.com", "ghe.example.com", "Ov23ctDVkRmgkPke0Mmm", "ghe.example.com"],
	])(
		"domain %j logs in against %s with client %s and read:user only",
		async (domain, host, clientId, enterpriseUrl) => {
			const flow = copilotFetch({ host });
			const credentials = await login(flow.fetch, domain);

			const [deviceRequest, tokenRequest] = flow.requests;
			expectOAuthRequest(deviceRequest?.init, { client_id: clientId, scope: "read:user" });
			expectOAuthRequest(tokenRequest?.init, {
				client_id: clientId,
				device_code: "dc_test",
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			});
			expect(credentials).toMatchObject({ access: "ghu_test", refresh: "ghu_test", enterpriseUrl });
			expect(credentials.expires).toBeGreaterThan(Date.now());
		},
	);

	it.each([
		[undefined, "copilot-chat"],
		["vscode-chat", "vscode-chat"],
	])("sends integration id %s as %s on model-policy enablement", async (integrationId, expected) => {
		const flow = copilotFetch();
		await login(flow.fetch, "", { copilotIntegrationId: integrationId });
		expect(flow.policies.length).toBeGreaterThan(0);
		expect(flow.policies.every(policy => policy.integrationId === expected)).toBe(true);
	});

	it("preserves credentials minted by the former OAuth app", async () => {
		const refreshToken = getProviderDefinition("github-copilot")?.refreshToken;
		if (!refreshToken) throw new Error("expected github-copilot refresh");
		const stored = {
			access: "ghu_existing_opencode_token",
			refresh: "ghu_existing_opencode_token",
			enterpriseUrl: "ghe.example.com",
			apiEndpoint: BUSINESS_API,
		};
		const credentials = await refreshToken({ ...stored, expires: 0 });
		expect(credentials).toMatchObject(stored);
		expect(credentials.expires).toBeGreaterThan(Date.now());
	});

	it("stores business API endpoint and billing meter, and enables models against it", async () => {
		const flow = copilotFetch({
			user: { copilot_plan: "business", endpoints: { api: `${BUSINESS_API}/` }, token_based_billing: true },
		});
		const credentials = await login(flow.fetch);
		expect(credentials).toMatchObject({ apiEndpoint: BUSINESS_API, tokenBasedBilling: true });
		expect(flow.policies.length).toBeGreaterThan(0);
		expect(flow.policies.every(policy => policy.url.startsWith(`${BUSINESS_API}/models/`))).toBe(true);
	});

	it("serializes business API endpoint into structured api keys", async () => {
		const result = await getOAuthApiKey("github-copilot", {
			"github-copilot": {
				access: "ghu_test",
				refresh: "ghu_test",
				expires: Date.now() + 60_000,
				apiEndpoint: BUSINESS_API,
			},
		});
		expect(JSON.parse(result!.apiKey)).toMatchObject({ token: "ghu_test", apiEndpoint: BUSINESS_API });
	});

	it("invalid domain rejects through the registered custom hook", async () => {
		const provider = getProviderDefinition("github-copilot");
		if (!provider?.login) throw new Error("expected github-copilot provider");
		await expect(
			provider.login({ onAuth: vi.fn(), onPrompt: async () => "not a valid domain!!!://" }),
		).rejects.toThrow("Invalid GitHub Enterprise URL/domain");
	});

	it("abort cancellation", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(
			loginGitHubCopilot({ onAuth: vi.fn(), onPrompt: async () => "", signal: controller.signal }),
		).rejects.toThrow("Login cancelled");
	});

	it("poll handles authorization_pending and slow_down then succeeds", async () => {
		const flow = copilotFetch({
			polls: [{ error: "authorization_pending" }, { error: "slow_down", interval: 1 }, undefined],
		});
		expect((await login(flow.fetch)).access).toBe("ghu_test");
		expect(flow.polls()).toBeGreaterThanOrEqual(3);
	}, 15000);

	it.each([
		[{ expires_in: 0 }, { error: "authorization_pending" }, "Device flow timed out"],
		[
			{},
			{ error: "access_denied", error_description: "User denied" },
			"Device flow failed: access_denied: User denied",
		],
	])("device flow %j with poll %j rejects", async (device, poll, message) => {
		await expect(login(copilotFetch({ device, polls: [poll] }).fetch)).rejects.toThrow(message);
	});

	it("model enablement failure is silent", async () => {
		const flow = copilotFetch({ policy: () => new Response("Internal Server Error", { status: 500 }) });
		expect(await login(flow.fetch)).toMatchObject({ access: "ghu_test", refresh: "ghu_test" });
	});

	it("retries a denied chat-identity policy post once as the Copilot CLI", async () => {
		const outcomesByUrl = new Map<string, number[]>();
		let policyCalls = 0;
		const flow = copilotFetch({
			policy: url => {
				const status = ++policyCalls === 1 ? 403 : 200;
				outcomesByUrl.set(url, [...(outcomesByUrl.get(url) ?? []), status]);
				return Response.json(status === 403 ? { error: { message: "denied" } } : {}, { status });
			},
		});
		await login(flow.fetch);

		const ids = flow.policies.map(policy => policy.integrationId);
		expect(ids[0]).toBe("copilot-chat");
		expect(ids).toContain("copilot-developer-cli");
		expect(outcomesByUrl.size).toBeGreaterThan(0);
		for (const statuses of outcomesByUrl.values()) expect(statuses).toContain(200);
	});
});

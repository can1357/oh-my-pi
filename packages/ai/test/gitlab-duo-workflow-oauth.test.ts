import { afterEach, describe, expect, it, vi } from "bun:test";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { withEnv } from "./helpers";

const CLIENT_ID = "36f2a70cddeb5a0889d4fd8295c241b7e9848e89cf9e599d0eed2d8e5350fbf5";
const REDIRECT_URI = "vscode://gitlab.gitlab-workflow/authentication";
const BUNDLED_GITLAB_DUO_CLIENT_ID = "da4edff2e6ebd2bc3208611e2768bc1c1dd7be791dc5ff26ca34ca9ee44f7d4b";
const NO_OVERRIDES = { GITLAB_CLIENT_ID: undefined, GITLAB_REDIRECT_URI: undefined };

afterEach(() => vi.restoreAllMocks());

/** Token endpoint stub recording each POSTed form body. */
function tokenEndpoint(payload?: Record<string, unknown>) {
	const bodies: Record<string, string>[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		bodies.push(Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))));
		const token = {
			access_token: "access-token",
			refresh_token: "refresh-token",
			expires_in: 7200,
			created_at: 1000,
		};
		return Response.json({ ...token, ...payload });
	};
	return { bodies, fetch };
}

/** Logs in through `id` with `env` applied; the manual code input returns `code(authUrl)`. */
async function login(id: "gitlab-duo" | "gitlab-duo-agent", env: Record<string, string>, code: (url: URL) => string) {
	const endpoint = tokenEndpoint();
	const captured: { authUrl?: URL; credentials?: OAuthCredentials | string } = {};
	await withEnv({ ...NO_OVERRIDES, ...env }, async () => {
		captured.credentials = await getProviderDefinition(id)?.login?.({
			onAuth: info => {
				captured.authUrl = new URL(info.url);
			},
			onManualCodeInput: async () => code(captured.authUrl ?? new URL("about:blank")),
			onPrompt: async () => "",
			signal: AbortSignal.timeout(5_000),
			fetch: endpoint.fetch,
		});
	});
	const { authUrl, credentials } = captured;
	if (!authUrl || !credentials || typeof credentials === "string")
		throw new Error("expected browser auth and structured credentials");
	return { authUrl, authParams: Object.fromEntries(authUrl.searchParams), bodies: endpoint.bodies, credentials };
}

describe("gitlab duo workflow OAuth", () => {
	it("uses the official VS Code OAuth app and accepts pasted vscode callback URLs", async () => {
		const { authUrl, authParams, bodies, credentials } = await login(
			"gitlab-duo-agent",
			{},
			url => `${REDIRECT_URI}?code=oauth-code&state=${url.searchParams.get("state")}`,
		);
		expect(authUrl.toString()).toStartWith("https://gitlab.com/oauth/authorize?");
		expect(authParams).toMatchObject({
			client_id: CLIENT_ID,
			redirect_uri: REDIRECT_URI,
			response_type: "code",
			scope: "api",
			code_challenge_method: "S256",
		});
		expect(bodies).toEqual([
			expect.objectContaining({
				client_id: CLIENT_ID,
				redirect_uri: REDIRECT_URI,
				grant_type: "authorization_code",
				code: "oauth-code",
				code_verifier: expect.stringMatching(/./),
			}),
		]);
		expect(credentials).toMatchObject({
			access: "access-token",
			refresh: "refresh-token",
			expires: 1000 * 1000 + 7200 * 1000 - 5 * 60 * 1000,
		});
	});

	// `GITLAB_CLIENT_ID` and `GITLAB_REDIRECT_URI` override the bundled OAuth app
	// both in the authorize URL and in the token-exchange / refresh POSTs.
	it.each([
		[
			"threads GITLAB_CLIENT_ID and GITLAB_REDIRECT_URI through the authorize URL and token exchange",
			// Port 0 binds a random local port; the manual code input wins the race so no callback arrives.
			{ GITLAB_CLIENT_ID: "custom-client-abc", GITLAB_REDIRECT_URI: "http://127.0.0.1:0/oauth-cb" },
			{ client_id: "custom-client-abc", redirect_uri: "http://127.0.0.1:0/oauth-cb" },
		],
		[
			"falls back to the bundled defaults when no overrides are set",
			{},
			// callback-server.ts falls back to a random port when 8080 is busy, so match the shape only.
			{
				client_id: BUNDLED_GITLAB_DUO_CLIENT_ID,
				redirect_uri: expect.stringMatching(/^http:\/\/localhost:\d+\/callback$/),
			},
		],
	])("%s", async (_label, env, app) => {
		const { authParams, bodies, credentials } = await login("gitlab-duo", env, () => "auth-code");
		expect(authParams).toMatchObject(app);
		expect(bodies).toEqual([
			expect.objectContaining({ ...app, code: "auth-code", grant_type: "authorization_code" }),
		]);
		expect(credentials.access).toBe("access-token");
	});

	it.each([
		["an unparseable", "not a uri", /Invalid redirect URI override/],
		["an HTTPS loopback", "https://localhost:8443/callback", /Loopback redirect URI overrides must use http:\/\//],
	])("rejects %s GITLAB_REDIRECT_URI before opening browser auth", async (_label, redirectUri, error) => {
		const onAuth = vi.fn();
		const callbacks: OAuthLoginCallbacks = {
			onAuth,
			onManualCodeInput: async () => "x",
			onPrompt: async () => "",
			signal: AbortSignal.timeout(1_000),
		};
		await withEnv({ ...NO_OVERRIDES, GITLAB_REDIRECT_URI: redirectUri }, async () => {
			await expect(getProviderDefinition("gitlab-duo")?.login?.(callbacks)).rejects.toThrow(error);
		});
		// No authorize URL means the bundled client id never leaks to the browser.
		expect(onAuth).not.toHaveBeenCalled();
	});

	it.each([
		["gitlab-duo-agent", {}, { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI }],
		["gitlab-duo", { GITLAB_CLIENT_ID: "rotation-client" }, { client_id: "rotation-client" }],
	] as const)("%s refreshes with its OAuth app (env %o)", async (id, env, app) => {
		const endpoint = tokenEndpoint({ access_token: "fresh-access", refresh_token: "fresh-refresh" });
		vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(endpoint.fetch, { preconnect: fetch.preconnect }));
		let credentials: OAuthCredentials | undefined;
		await withEnv({ ...NO_OVERRIDES, ...env }, async () => {
			credentials = await getProviderDefinition(id)?.refreshToken?.({
				access: "old-access",
				refresh: "old-refresh",
				expires: 0,
			});
		});
		expect(endpoint.bodies).toEqual([
			expect.objectContaining({ ...app, grant_type: "refresh_token", refresh_token: "old-refresh" }),
		]);
		expect(credentials).toMatchObject({ access: "fresh-access", refresh: "fresh-refresh" });
	});
});

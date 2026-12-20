import { beforeEach, describe, expect, test, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import * as oauthFlow from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	acceptConnect,
	credentialFor,
	ENDPOINTS,
	EXPANDED_SERVER_URL,
	freshAuthStorage,
	freshTokens,
	loginReturns,
	loginViaAuthUrl,
	RAW_SERVER_URL,
	type Route,
	readMcpConfig,
	rejectConnect,
	routeFetch,
	savedServer,
	TOKEN_URL,
	tokenEndpoint,
	useMcpTestEnv,
	userConfigPath,
	writeEnvServer,
} from "./helpers/halve-mcp-command";
import {
	createInteractiveModeContext,
	createMcpManagerStub,
	type McpManagerOverrides,
} from "./helpers/interactive-mode-context";
import { restoreEnvValue } from "./helpers/settings-test-state";
import type { InputInterceptor } from "../src/ui/shell";

const AUTH_SERVER_METADATA = "https://auth.example.com/.well-known/oauth-authorization-server";
const MCP_SERVER_METADATA = "https://mcp.example.com/.well-known/oauth-authorization-server";

const resourceMetadataChallenge = (url: string) =>
	new Error(`HTTP 401: WWW-Authenticate: Bearer resource_metadata="${url}"`);

/** The interrupt-key claims `/mcp` OAuth flows take through `ctx.interceptInput`. */
function probeEscape(ctx: InteractiveModeContext) {
	const installed = Promise.withResolvers<void>();
	const live: InputInterceptor[] = [];
	vi.spyOn(ctx, "interceptInput").mockImplementation(handler => {
		live.push(handler);
		installed.resolve();
		const remove = ctx.shell.interceptInput(handler);
		return () => {
			live.splice(live.indexOf(handler), 1);
			remove();
		};
	});
	return {
		installed: installed.promise,
		/** Press Esc: claims see it newest first; whether one took it. */
		press: () =>
			live
				.toReversed()
				.some(handler => handler({ type: "key", key: { id: "escape", kind: "press", raw: "\x1b" } }) === true),
		active: () => live.length,
	};
}

/** Anonymous handshake, MCP-host metadata (`ENDPOINTS` plus `metadata`), and a real code exchange. */
function discoverAndExchange(metadata: object, routes: Record<string, Route> = {}) {
	acceptConnect();
	const tokenRequests: URLSearchParams[] = [];
	routeFetch({
		[MCP_SERVER_METADATA]: { ...ENDPOINTS, ...metadata },
		[TOKEN_URL]: tokenEndpoint(tokenRequests),
		...routes,
	});
	return { authUrls: loginViaAuthUrl(true), tokenRequests };
}

describe("/mcp auth commands", () => {
	const env = useMcpTestEnv();
	let authStorage: AuthStorage;

	function createController(mcpManagerOverrides: McpManagerOverrides = {}) {
		const prepareConfig = vi.fn(async (config: MCPServerConfig) => config);
		const mcpManager = createMcpManagerStub({ prepareConfig, ...mcpManagerOverrides });
		const ctx = createInteractiveModeContext({ session: { modelRegistry: { authStorage } }, mcpManager });
		const { showError, showStatus, oauthManualInput } = ctx;
		return { controller: new MCPCommandController(ctx), ctx, showError, showStatus, oauthManualInput, prepareConfig };
	}

	/** Runs `/mcp reauth envserver` and asserts it surfaced no error. */
	async function reauth() {
		const { controller, showError } = createController();
		await controller.handle("/mcp reauth envserver");
		expect(showError).not.toHaveBeenCalled();
	}

	beforeEach(async () => {
		authStorage = freshAuthStorage();
		await writeEnvServer();
		rejectConnect();
		loginReturns();
	});

	test("stores definition-only OAuth credentials under the expanded URL key", async () => {
		await writeEnvServer({}, "MaaS Slack");
		const connectToServer = rejectConnect();
		const { controller, showError, prepareConfig } = createController();

		await controller.handle("/mcp reauth MaaS Slack");

		expect(showError).not.toHaveBeenCalled();
		expect(prepareConfig).toHaveBeenCalledWith(
			expect.objectContaining({ url: EXPANDED_SERVER_URL }),
			expect.objectContaining({ oauth: false }),
		);
		// A live probe: the host's store must not answer for a server that now wants authorization.
		expect(connectToServer).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ url: EXPANDED_SERVER_URL }),
			{ live: true },
		);
		expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({
			type: "oauth",
			access: "fresh-access",
			tokenUrl: TOKEN_URL,
			resource: EXPANDED_SERVER_URL,
		});
		expect(credentialFor(authStorage, RAW_SERVER_URL)).toBeUndefined();
		expect(await savedServer("MaaS Slack")).toEqual({ type: "http", url: RAW_SERVER_URL });
	});

	test("prefers the registration endpoint discovered from a pathful issuer over an advertised client", async () => {
		const resourceMetadataUrl = "https://gateway.example.com/.well-known/oauth-protected-resource/my-service/mcp";
		rejectConnect(resourceMetadataChallenge(resourceMetadataUrl));
		const issuer = "https://auth.example.com/auth/v1";
		let registrations = 0;
		const tokenRequests: URLSearchParams[] = [];
		routeFetch({
			[resourceMetadataUrl]: {
				resource: "https://gateway.example.com/my-service/mcp",
				authorization_servers: [issuer],
			},
			"https://auth.example.com/.well-known/oauth-authorization-server/auth/v1": {
				issuer,
				authorization_endpoint: `${issuer}/oauth/authorize`,
				token_endpoint: `${issuer}/oauth/token`,
				registration_endpoint: `${issuer}/oauth/register`,
				client_id: "advertised-client",
			},
			[`${issuer}/oauth/register`]: () => {
				registrations++;
				return { client_id: "pathful-dcr-client" };
			},
			[`${issuer}/oauth/token`]: tokenEndpoint(tokenRequests),
		});
		const authUrls = loginViaAuthUrl(true);

		await reauth();

		expect(registrations).toBe(1);
		expect(authUrls[0]?.searchParams.get("client_id")).toBe("pathful-dcr-client");
		expect(tokenRequests[0]?.get("client_id")).toBe("pathful-dcr-client");
		expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({
			access: "fresh-access",
			tokenUrl: `${issuer}/oauth/token`,
			clientId: "pathful-dcr-client",
		});
	});

	// Issue #19641: Figma answers unlisted DCR clients with a bare 403; the reauth
	// engine must not fold it into a generic client-credentials error.
	test("surfaces a rejected dynamic client registration", async () => {
		routeFetch({
			[AUTH_SERVER_METADATA]: { registration_endpoint: "https://auth.example.com/register" },
			"https://auth.example.com/register": new Response("Forbidden", { status: 403 }),
			[ENDPOINTS.authorization_endpoint]: new Response("Missing required parameter: client_id", { status: 400 }),
		});
		loginViaAuthUrl();
		const { controller, showError } = createController();

		await controller.handle("/mcp reauth envserver");

		expect(showError).toHaveBeenCalledWith(
			expect.stringMatching(
				/dynamic client registration was rejected \(POST https:\/\/auth\.example\.com\/register → HTTP 403 — Forbidden\).*oauth\.clientId/s,
			),
		);
	});

	test("reauth does not request realm-wide scopes advertised by the issuer", async () => {
		await writeEnvServer({ oauth: { clientId: "mcp-client" } });
		const resourceMetadataUrl = "https://gateway.example.com/.well-known/oauth-protected-resource/mcp";
		rejectConnect(resourceMetadataChallenge(resourceMetadataUrl));
		const realm = "https://auth.example.com/realms/example";
		routeFetch({
			[resourceMetadataUrl]: { resource: EXPANDED_SERVER_URL, authorization_servers: [realm] },
			[`${realm}/.well-known/openid-configuration`]: {
				issuer: realm,
				authorization_endpoint: `${realm}/authorize`,
				token_endpoint: `${realm}/token`,
				scopes_supported: ["openid", "offline_access", "other-client.admin"],
			},
		});
		const authUrls = loginViaAuthUrl();

		await reauth();

		const params = authUrls[0]!.searchParams;
		expect(params.get("scope")).toBeNull();
		expect(params.get("client_id")).toBe("mcp-client");
		expect(params.get("code_challenge_method")).toBe("S256");
	});

	test.each([
		{ scope: undefined, expectedScope: "orders.read", anonymousHandshake: false },
		// An anonymous handshake must not skip reauthorization: only tool calls are protected.
		{ scope: "configured.read", expectedScope: "configured.read", anonymousHandshake: true },
	])(
		"uses tool challenge resource metadata with configured scope $scope (anonymous handshake: $anonymousHandshake)",
		async ({ scope, expectedScope, anonymousHandshake }) => {
			await writeEnvServer({ oauth: { scope } });
			if (anonymousHandshake) acceptConnect();
			else rejectConnect(new Error("HTTP 401: Unauthorized"));
			const resourceMetadataUrl = "https://gateway.example.com/.well-known/oauth-protected-resource";
			routeFetch({
				[resourceMetadataUrl]: {
					resource: "https://gateway.example.com/mcp",
					authorization_servers: ["https://auth.example.com"],
				},
				[AUTH_SERVER_METADATA]: { ...ENDPOINTS, client_id: "challenge-client" },
			});
			const authUrls = loginViaAuthUrl();
			const { controller, showError } = createController();

			const updated = await controller.handleMCPAuthChallenge("envserver", {
				wwwAuthenticate: [`Bearer resource_metadata="${resourceMetadataUrl}" scope="orders.read"`],
			});

			expect(updated).toEqual(expect.objectContaining({ type: "http", url: RAW_SERVER_URL }));
			expect(showError).not.toHaveBeenCalled();
			expect(authUrls[0]?.searchParams.get("scope")).toBe(expectedScope);
			expect(authUrls[0]?.searchParams.get("resource")).toBe("https://gateway.example.com/mcp");
		},
	);

	test("does not persist a whitespace-only embedded client id", async () => {
		rejectConnect(
			new Error(
				`HTTP 401: {"authorization_url":"https://auth.example.com/authorize?client_id=%20%09","token_url":"${TOKEN_URL}"}`,
			),
		);
		const tokenRequests: URLSearchParams[] = [];
		routeFetch({ [TOKEN_URL]: tokenEndpoint(tokenRequests) });
		const authUrls = loginViaAuthUrl(true);

		await reauth();

		expect(authUrls[0]?.searchParams.get("client_id")).toBeNull();
		expect(tokenRequests[0]?.has("client_id")).toBe(false);
		const credential = credentialFor(authStorage, EXPANDED_SERVER_URL);
		expect(credential).toMatchObject({ type: "oauth", access: "fresh-access" });
		expect(credential?.clientId).toBeUndefined();
		expect((await savedServer()).auth?.clientId).toBeUndefined();
	});

	test("uses configured OAuth client credentials as a pair when discovery advertises another client", async () => {
		const pair = { clientId: "configured-client", clientSecret: "configured-secret" };
		await writeEnvServer({ auth: { type: "oauth" }, oauth: pair });
		const { authUrls, tokenRequests } = discoverAndExchange({
			authorization_endpoint: "https://auth.example.com/authorize?client_id=embedded-client",
			client_id: "discovered-client",
		});

		await reauth();

		expect(authUrls[0]?.searchParams.get("client_id")).toBe("configured-client");
		expect(tokenRequests[0]?.get("client_id")).toBe("configured-client");
		expect(tokenRequests[0]?.get("client_secret")).toBe("configured-secret");
		const saved = await savedServer();
		expect(saved.auth).toEqual(expect.objectContaining(pair));
		expect(saved.oauth).toEqual(expect.objectContaining(pair));
	});

	test("does not persist or reuse a configured-only OAuth secret", async () => {
		await writeEnvServer({ auth: { type: "oauth" }, oauth: { clientId: " \t ", clientSecret: "configured-secret" } });
		const { authUrls, tokenRequests } = discoverAndExchange({ client_id: "discovered-client" });

		// The second reauth must not pick up a secret persisted (wrongly) by the first.
		for (const round of [0, 1]) {
			await reauth();
			expect(authUrls[round]?.searchParams.get("client_id")).toBe("discovered-client");
			expect(tokenRequests[round]?.get("client_id")).toBe("discovered-client");
			expect(tokenRequests[round]?.has("client_secret")).toBe(false);
			const saved = await savedServer();
			expect(saved.auth).toEqual(expect.objectContaining({ clientId: "discovered-client" }));
			expect(saved.auth?.clientSecret).toBeUndefined();
			expect(saved.oauth).toEqual({ clientSecret: "configured-secret" });
		}
		const credential = credentialFor(authStorage, EXPANDED_SERVER_URL);
		expect(credential).toMatchObject({ clientId: "discovered-client" });
		expect(credential?.clientSecret).toBeUndefined();
	});

	test("reuses embedded DCR client secret during reauth token exchange", async () => {
		await authStorage.credentials.set(oauthFlow.mcpOAuthCredentialId(EXPANDED_SERVER_URL), {
			type: "oauth",
			...freshTokens("old-access"),
			tokenUrl: TOKEN_URL,
			clientId: "dcr-client",
			clientSecret: "dcr-secret",
			resource: EXPANDED_SERVER_URL,
		} as oauthFlow.MCPStoredOAuthCredential);
		const { authUrls, tokenRequests } = discoverAndExchange({
			authorization_endpoint: "https://auth.example.com/authorize?client_id=discovered-client",
			client_id: "discovered-client",
		});

		await reauth();

		expect(authUrls[0]?.searchParams.get("client_id")).toBe("dcr-client");
		expect(tokenRequests[0]?.get("client_id")).toBe("dcr-client");
		expect(tokenRequests[0]?.get("client_secret")).toBe("dcr-secret");
		expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({
			access: "fresh-access",
			clientId: "dcr-client",
			clientSecret: "dcr-secret",
		});
	});

	describe("pinned authorization server", () => {
		const PIN = "https://auth.example.com";
		const A_TOKEN_URL = "https://other.example.com/token";
		const seedCredential = (tokenUrl: string, issuer?: string) =>
			authStorage.credentials.set(oauthFlow.mcpOAuthCredentialId(EXPANDED_SERVER_URL), {
				type: "oauth",
				...freshTokens("old-access"),
				tokenUrl,
				...(issuer === undefined ? {} : { issuer }),
				clientId: "a-client",
				clientSecret: "a-secret",
				scope: "foreign.scope",
				resource: EXPANDED_SERVER_URL,
			} as oauthFlow.MCPStoredOAuthCredential);
		const pinnedMetadata = { issuer: PIN, ...ENDPOINTS, client_id: "b-client" };
		const FOREIGN_ISSUER = "https://foreign.example.com";

		test("does not reuse credentials or scopes bound to a foreign token endpoint", async () => {
			await writeEnvServer({
				oauth: { authorizationServer: PIN, clientId: "a-client" },
				auth: {
					type: "oauth",
					tokenUrl: A_TOKEN_URL,
					issuer: FOREIGN_ISSUER,
					clientId: "a-client",
					clientSecret: "a-secret",
				},
			});
			await seedCredential(A_TOKEN_URL);
			acceptConnect();
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({
				[AUTH_SERVER_METADATA]: pinnedMetadata,
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
				"https://mcp.example.com/tool-prm": { scopes_supported: ["orders.read"] },
			});
			const authUrls = loginViaAuthUrl(true);

			await reauth();

			expect(authUrls[0]?.searchParams.get("client_id")).toBe("b-client");
			expect(tokenRequests[0]?.get("client_id")).toBe("b-client");
			expect(tokenRequests[0]?.has("client_secret")).toBe(false);

			// Step-up: the foreign grant's scope must not be merged in.
			await seedCredential(A_TOKEN_URL);
			const { controller } = createController();
			await controller.handleMCPAuthChallenge("envserver", {
				wwwAuthenticate: [
					'Bearer error="insufficient_scope" scope="orders.write" resource_metadata="https://mcp.example.com/tool-prm"',
				],
			});
			const scopes = authUrls.at(-1)?.searchParams.get("scope")?.split(" ") ?? [];
			expect(scopes).toContain("orders.read");
			expect(scopes).toContain("orders.write");
			expect(scopes).not.toContain("foreign.scope");
		});

		test("keeps a configured public client id when the auth block records no issuer", async () => {
			await writeEnvServer({
				oauth: { authorizationServer: PIN, clientId: "public-client" },
				auth: { type: "oauth", tokenUrl: A_TOKEN_URL, clientId: "public-client" },
			});
			acceptConnect();
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({
				[AUTH_SERVER_METADATA]: { issuer: PIN, ...ENDPOINTS },
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
			});
			const authUrls = loginViaAuthUrl(true);

			await reauth();

			expect(authUrls[0]?.searchParams.get("client_id")).toBe("public-client");
			expect(tokenRequests[0]?.get("client_id")).toBe("public-client");
			expect(tokenRequests[0]?.has("client_secret")).toBe(false);
			const saved = await savedServer();
			expect(saved.auth).toMatchObject({ issuer: PIN, clientId: "public-client" });
		});

		test("drops a legacy quick-add client mirror whose stored credential records another issuer", async () => {
			await writeEnvServer({
				oauth: { authorizationServer: PIN, clientId: "a-client" },
				auth: { type: "oauth", tokenUrl: TOKEN_URL, clientId: "a-client" },
			});
			await seedCredential(TOKEN_URL, FOREIGN_ISSUER);
			acceptConnect();
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({ [AUTH_SERVER_METADATA]: pinnedMetadata, [TOKEN_URL]: tokenEndpoint(tokenRequests) });
			const authUrls = loginViaAuthUrl(true);

			await reauth();

			expect(authUrls[0]?.searchParams.get("client_id")).toBe("b-client");
			expect(tokenRequests[0]?.get("client_id")).toBe("b-client");
			expect(tokenRequests[0]?.has("client_secret")).toBe(false);
			const saved = await savedServer();
			expect(saved.auth).toMatchObject({ issuer: PIN, clientId: "b-client" });
			expect(saved.oauth?.clientId).toBeUndefined();
		});

		test("drops a quick-add client mirror after the pin moves to another issuer", async () => {
			rejectConnect(new Error("HTTP 401: Unauthorized"));
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({
				"https://mcp.example.com/.well-known/oauth-protected-resource/mcp": {
					resource: EXPANDED_SERVER_URL,
					authorization_servers: [FOREIGN_ISSUER],
				},
				[`${FOREIGN_ISSUER}/.well-known/oauth-authorization-server`]: {
					issuer: FOREIGN_ISSUER,
					authorization_endpoint: `${FOREIGN_ISSUER}/authorize`,
					token_endpoint: TOKEN_URL,
					client_id: "a-client",
				},
				[AUTH_SERVER_METADATA]: pinnedMetadata,
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
			});
			const authUrls = loginViaAuthUrl(true);
			const { controller, showError } = createController();

			await controller.handle(`/mcp add quickadd --url ${EXPANDED_SERVER_URL}`);

			expect(showError).not.toHaveBeenCalled();
			const added = await savedServer("quickadd");
			expect(added.auth).toMatchObject({ issuer: FOREIGN_ISSUER, clientId: "a-client" });
			expect(added.oauth?.clientId).toBe("a-client");

			await writeEnvServer({ ...added, oauth: { ...added.oauth, authorizationServer: PIN } }, "quickadd");
			await controller.handle("/mcp reauth quickadd");

			expect(showError).not.toHaveBeenCalled();
			expect(authUrls.at(-1)?.searchParams.get("client_id")).toBe("b-client");
			expect(tokenRequests.at(-1)?.get("client_id")).toBe("b-client");
			const saved = await savedServer("quickadd");
			expect(saved.auth).toMatchObject({ issuer: PIN, clientId: "b-client" });
			expect(saved.oauth?.clientId).toBeUndefined();
		});

		test("reuses a stored credential bound to the pinned issuer", async () => {
			await writeEnvServer({ oauth: { authorizationServer: PIN } });
			await seedCredential(TOKEN_URL, PIN);
			acceptConnect();
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({ [AUTH_SERVER_METADATA]: pinnedMetadata, [TOKEN_URL]: tokenEndpoint(tokenRequests) });
			const authUrls = loginViaAuthUrl(true);

			await reauth();

			expect(authUrls[0]?.searchParams.get("client_id")).toBe("a-client");
			expect(tokenRequests[0]?.get("client_id")).toBe("a-client");
			expect(tokenRequests[0]?.get("client_secret")).toBe("a-secret");
		});

		test("registers a client through a pinned issuer's split metadata documents", async () => {
			await writeEnvServer({ oauth: { authorizationServer: PIN } });
			acceptConnect();
			let registrations = 0;
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({
				[AUTH_SERVER_METADATA]: { issuer: PIN, registration_endpoint: `${PIN}/register` },
				[`${PIN}/.well-known/openid-configuration`]: { issuer: PIN, ...ENDPOINTS },
				[`${PIN}/register`]: () => {
					registrations++;
					return { client_id: "pinned-dcr-client" };
				},
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
			});
			const authUrls = loginViaAuthUrl(true);

			await reauth();

			expect(registrations).toBe(1);
			expect(authUrls[0]?.searchParams.get("client_id")).toBe("pinned-dcr-client");
			expect(tokenRequests[0]?.get("client_id")).toBe("pinned-dcr-client");
			expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({ clientId: "pinned-dcr-client" });
		});

		test.each([
			["standard metadata", pinnedMetadata],
			[
				"nested metadata",
				{
					issuer: PIN,
					oauth: {
						issuer: FOREIGN_ISSUER,
						authorization_url: ENDPOINTS.authorization_endpoint,
						token_url: TOKEN_URL,
						client_id: "b-client",
					},
				},
			],
		])("does not reuse a client from another issuer sharing the token endpoint with %s", async (_, metadata) => {
			await writeEnvServer({
				oauth: { authorizationServer: PIN },
				auth: {
					type: "oauth",
					tokenUrl: TOKEN_URL,
					issuer: FOREIGN_ISSUER,
					clientId: "a-client",
					clientSecret: "a-secret",
				},
			});
			await seedCredential(TOKEN_URL, FOREIGN_ISSUER);
			acceptConnect();
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({ [AUTH_SERVER_METADATA]: metadata, [TOKEN_URL]: tokenEndpoint(tokenRequests) });
			const authUrls = loginViaAuthUrl(true);

			await reauth();

			expect(authUrls[0]?.searchParams.get("client_id")).toBe("b-client");
			expect(tokenRequests[0]?.get("client_id")).toBe("b-client");
			expect(tokenRequests[0]?.has("client_secret")).toBe(false);
			expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({ issuer: PIN });
			const saved = await savedServer();
			expect(saved.auth).toMatchObject({ issuer: PIN });
			// A managed id must not be echoed into explicit config, or it would bypass issuer binding next time.
			expect(saved.oauth?.clientId).toBeUndefined();
		});

		const CHALLENGED_RESOURCE = "https://api.example.com/mcp";
		const METADATA_RESOURCE = "https://gateway.example.com/mcp";
		const ISSUER_RESOURCE = "https://auth.example.com/issuer-default";

		test.each([
			["metadata is absent", undefined, CHALLENGED_RESOURCE, CHALLENGED_RESOURCE],
			["metadata omits resource", {}, CHALLENGED_RESOURCE, CHALLENGED_RESOURCE],
			["metadata names a resource", { resource: METADATA_RESOURCE }, CHALLENGED_RESOURCE, METADATA_RESOURCE],
			["neither metadata nor the challenge names a resource", undefined, undefined, ISSUER_RESOURCE],
		])("preserves pinned audience precedence when %s", async (_, metadata, challenged, resource) => {
			await writeEnvServer({ oauth: { authorizationServer: PIN } });
			const body = {
				authorization_url: "https://inline.example.com/authorize",
				token_url: "https://inline.example.com/token",
				resource: challenged,
			};
			rejectConnect(new Error(`HTTP 401: ${JSON.stringify(body)}`));
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({
				[AUTH_SERVER_METADATA]: { ...pinnedMetadata, resource: ISSUER_RESOURCE },
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
				...(metadata && { "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": metadata }),
			});
			const authUrls = loginViaAuthUrl(true);

			await reauth();

			expect(authUrls[0]?.origin).toBe("https://auth.example.com");
			expect(authUrls[0]?.searchParams.get("resource")).toBe(resource);
			expect(tokenRequests[0]?.get("resource")).toBe(resource);
			expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({ resource });
		});

		test.each([
			["a resource-only body", { resource: CHALLENGED_RESOURCE }],
			[
				"a resource beside an incomplete nested endpoint block",
				{ resource: CHALLENGED_RESOURCE, oauth: { authorization_url: "https://inline.example.com/authorize" } },
			],
			[
				"a resource inside an incomplete nested endpoint block",
				{ oauth: { authorization_url: "https://inline.example.com/authorize", resource: CHALLENGED_RESOURCE } },
			],
		])("pins audience to the resource named by %s in a JSON 401", async (_, body) => {
			await writeEnvServer({ oauth: { authorizationServer: PIN } });
			rejectConnect(new Error(`HTTP 401: ${JSON.stringify(body)}`));
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({
				[AUTH_SERVER_METADATA]: { ...pinnedMetadata, resource: ISSUER_RESOURCE },
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
			});
			const authUrls = loginViaAuthUrl(true);

			await reauth();

			expect(authUrls[0]?.origin).toBe(PIN);
			expect(authUrls[0]?.searchParams.get("resource")).toBe(CHALLENGED_RESOURCE);
			expect(tokenRequests[0]?.get("resource")).toBe(CHALLENGED_RESOURCE);
			expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({ resource: CHALLENGED_RESOURCE });
		});

		test("pins audience to a JSON 401 body's resource over a WWW-Authenticate endpoint challenge's resource", async () => {
			await writeEnvServer({ oauth: { authorizationServer: PIN } });
			const challenge = `Bearer realm="https://inline.example.com/authorize" token_url="https://inline.example.com/token" resource="https://header.example.com/mcp"`;
			rejectConnect(
				new Error(
					`HTTP 401: ${JSON.stringify({ resource: CHALLENGED_RESOURCE })} [WWW-Authenticate: ${challenge}]`,
				),
			);
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({
				[AUTH_SERVER_METADATA]: { ...pinnedMetadata, resource: ISSUER_RESOURCE },
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
			});
			const authUrls = loginViaAuthUrl(true);

			await reauth();

			expect(authUrls[0]?.origin).toBe(PIN);
			expect(authUrls[0]?.searchParams.get("resource")).toBe(CHALLENGED_RESOURCE);
			expect(tokenRequests[0]?.get("resource")).toBe(CHALLENGED_RESOURCE);
			expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({ resource: CHALLENGED_RESOURCE });
		});

		test.each([
			["connection rejection, metadata is absent", "connect", undefined],
			["connection rejection, metadata omits resource", "connect", {}],
			["tool authChallenge after an anonymous handshake", "challenge", undefined],
		] as const)("pins audience to a bare challenged resource for a %s", async (_, via, metadata) => {
			await writeEnvServer({ oauth: { authorizationServer: PIN } });
			const wwwAuthenticate = `Bearer resource="${CHALLENGED_RESOURCE}"`;
			if (via === "connect") rejectConnect(new Error(`HTTP 401: WWW-Authenticate: ${wwwAuthenticate}`));
			else acceptConnect();
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({
				[AUTH_SERVER_METADATA]: { ...pinnedMetadata, resource: ISSUER_RESOURCE },
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
				...(metadata && { "https://mcp.example.com/.well-known/oauth-protected-resource/mcp": metadata }),
			});
			const authUrls = loginViaAuthUrl(true);

			if (via === "connect") await reauth();
			else {
				const { controller, showError } = createController();
				await controller.handleMCPAuthChallenge("envserver", { wwwAuthenticate: [wwwAuthenticate] });
				expect(showError).not.toHaveBeenCalled();
			}

			expect(authUrls[0]?.origin).toBe(PIN);
			expect(authUrls[0]?.searchParams.get("resource")).toBe(CHALLENGED_RESOURCE);
			expect(tokenRequests[0]?.get("resource")).toBe(CHALLENGED_RESOURCE);
			expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({ resource: CHALLENGED_RESOURCE });
		});

		test("prefers the triggering tool challenge's resource over the probe's", async () => {
			await writeEnvServer({ oauth: { authorizationServer: PIN } });
			rejectConnect(new Error('HTTP 401: WWW-Authenticate: Bearer resource="https://probe.example.com/mcp"'));
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({
				[AUTH_SERVER_METADATA]: { ...pinnedMetadata, resource: ISSUER_RESOURCE },
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
			});
			const authUrls = loginViaAuthUrl(true);

			const { controller, showError } = createController();
			await controller.handleMCPAuthChallenge("envserver", {
				wwwAuthenticate: [`Bearer resource="${CHALLENGED_RESOURCE}"`],
			});

			expect(showError).not.toHaveBeenCalled();
			expect(authUrls[0]?.origin).toBe(PIN);
			expect(authUrls[0]?.searchParams.get("resource")).toBe(CHALLENGED_RESOURCE);
			expect(tokenRequests[0]?.get("resource")).toBe(CHALLENGED_RESOURCE);
			expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({ resource: CHALLENGED_RESOURCE });
		});

		test("prefers the triggering tool challenge's resource metadata over the probe's", async () => {
			await writeEnvServer({ oauth: { authorizationServer: PIN } });
			rejectConnect(
				new Error('HTTP 401: WWW-Authenticate: Bearer resource_metadata="https://mcp.example.com/probe-prm"'),
			);
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({
				[AUTH_SERVER_METADATA]: { ...pinnedMetadata, resource: ISSUER_RESOURCE },
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
				"https://mcp.example.com/probe-prm": { resource: "https://probe.example.com/mcp" },
				"https://mcp.example.com/tool-prm": { resource: CHALLENGED_RESOURCE },
			});
			const authUrls = loginViaAuthUrl(true);

			const { controller, showError } = createController();
			await controller.handleMCPAuthChallenge("envserver", {
				wwwAuthenticate: ['Bearer resource_metadata="https://mcp.example.com/tool-prm"'],
			});

			expect(showError).not.toHaveBeenCalled();
			expect(authUrls[0]?.searchParams.get("resource")).toBe(CHALLENGED_RESOURCE);
			expect(tokenRequests[0]?.get("resource")).toBe(CHALLENGED_RESOURCE);
			expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({ resource: CHALLENGED_RESOURCE });
		});

		test("prefers the triggering tool challenge's scope over the probe's", async () => {
			await writeEnvServer({ oauth: { authorizationServer: PIN } });
			rejectConnect(new Error('HTTP 401: WWW-Authenticate: Bearer scope="probe.read"'));
			routeFetch({
				[AUTH_SERVER_METADATA]: pinnedMetadata,
				[TOKEN_URL]: tokenEndpoint([]),
				"https://mcp.example.com/tool-prm": { scopes_supported: ["orders.read"] },
			});
			const authUrls = loginViaAuthUrl(true);

			const { controller, showError } = createController();
			await controller.handleMCPAuthChallenge("envserver", {
				wwwAuthenticate: ['Bearer scope="tool.write" resource_metadata="https://mcp.example.com/tool-prm"'],
			});

			expect(showError).not.toHaveBeenCalled();
			expect(authUrls[0]?.searchParams.get("scope")).toBe("tool.write");
		});

		test("explicit oauth client credentials win under a pin", async () => {
			await writeEnvServer({
				oauth: { authorizationServer: PIN, clientId: "cfg-client", clientSecret: "cfg-secret" },
			});
			await seedCredential(A_TOKEN_URL);
			acceptConnect();
			const tokenRequests: URLSearchParams[] = [];
			routeFetch({ [AUTH_SERVER_METADATA]: pinnedMetadata, [TOKEN_URL]: tokenEndpoint(tokenRequests) });
			const authUrls = loginViaAuthUrl(true);

			await reauth();

			expect(authUrls[0]?.searchParams.get("client_id")).toBe("cfg-client");
			expect(tokenRequests[0]?.get("client_id")).toBe("cfg-client");
			expect(tokenRequests[0]?.get("client_secret")).toBe("cfg-secret");
		});
	});

	test("Esc cancels even when OAuth login has not registered its signal listener yet", async () => {
		// Esc can land before OAuthCallbackFlow listens to ctrl.signal (e.g. during
		// DCR or discovery); #handleOAuthFlow must race the login against its own abort.
		vi.spyOn(oauthFlow.MCPOAuthFlow.prototype, "login").mockReturnValue(Promise.withResolvers<never>().promise);
		const { controller, ctx, showError, showStatus } = createController();
		const escape = probeEscape(ctx);

		const reauthPromise = controller.handle("/mcp reauth envserver");
		await escape.installed;
		expect(escape.press()).toBe(true);
		await reauthPromise;

		// A dismissed login is silent: no error and no "cancelled" echo.
		expect(showError).not.toHaveBeenCalled();
		expect(showStatus).not.toHaveBeenCalled();
		// The claim is released so later Esc presses keep their interrupt semantics.
		expect(escape.active()).toBe(0);
		expect(escape.press()).toBe(false);
	});

	test("reauth supersedes an unfinished MCP OAuth flow", async () => {
		let loginAttempt = 0;
		vi.spyOn(oauthFlow.MCPOAuthFlow.prototype, "login").mockImplementation(function (this: oauthFlow.MCPOAuthFlow) {
			if (++loginAttempt > 1) return Promise.resolve(freshTokens("replacement-access"));
			void this.ctrl.onManualCodeInput?.()?.catch(() => {});
			const pending = Promise.withResolvers<never>();
			this.ctrl.signal?.addEventListener("abort", () => pending.reject(new Error("OAuth callback cancelled")), {
				once: true,
			});
			return pending.promise;
		});
		const { controller, ctx, showError, showStatus, oauthManualInput } = createController();
		const escape = probeEscape(ctx);
		const claimed = Promise.withResolvers<void>();
		const tryClaimInput = oauthManualInput.tryClaimInput.bind(oauthManualInput);
		vi.spyOn(oauthManualInput, "tryClaimInput").mockImplementation(providerId => {
			const result = tryClaimInput(providerId);
			if (result) claimed.resolve();
			return result;
		});

		const firstReauth = controller.handle("/mcp reauth envserver");
		await claimed.promise;
		expect(oauthManualInput.pendingProviderId).toBe("mcp");
		await new MCPCommandController(ctx).handle("/mcp reauth envserver");
		if (oauthManualInput.hasPending()) escape.press();
		await firstReauth;

		expect(loginAttempt).toBe(2);
		expect(showError).not.toHaveBeenCalled();
		expect(showStatus).not.toHaveBeenCalled();
		expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({ access: "replacement-access" });
		expect(escape.active()).toBe(0);
	});

	test("OAuth deadline surfaces as a reauthorization error, not a cancellation", async () => {
		vi.spyOn(oauthFlow.MCPOAuthFlow.prototype, "login").mockRejectedValue(new Error("OAuth flow timed out after 5m"));
		const { controller, showError, showStatus } = createController();

		await controller.handle("/mcp reauth envserver");

		expect(showStatus).not.toHaveBeenCalledWith(expect.stringMatching(/cancel/i));
		expect(showError).toHaveBeenCalledWith(expect.stringMatching(/timed out/i));
	});

	test("clears both expanded and stale raw URL-keyed credentials on unauth", async () => {
		for (const url of [EXPANDED_SERVER_URL, RAW_SERVER_URL]) {
			await authStorage.credentials.set(oauthFlow.mcpOAuthCredentialId(url), { type: "oauth", ...freshTokens() });
		}
		const { controller, showError } = createController();

		await controller.handle("/mcp unauth envserver");

		expect(showError).not.toHaveBeenCalled();
		expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toBeUndefined();
		expect(credentialFor(authStorage, RAW_SERVER_URL)).toBeUndefined();
		expect(await savedServer()).toEqual({ type: "http", url: RAW_SERVER_URL });
	});

	test("clears url-keyed auth for discovered definition-only servers", async () => {
		const id = oauthFlow.mcpOAuthCredentialId(EXPANDED_SERVER_URL);
		await authStorage.credentials.set(id, { type: "oauth", ...freshTokens() });
		const source = {
			provider: "test",
			providerName: "Test",
			path: "/tmp/discovered.json",
			level: "project" as const,
		};
		const { controller, showError } = createController({
			getServerConfig: vi.fn((): MCPServerConfig => ({ type: "http", url: EXPANDED_SERVER_URL })),
			getSource: vi.fn(() => source),
		});

		await controller.handle("/mcp unauth discovered");

		expect(showError).not.toHaveBeenCalled();
		expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toBeUndefined();
		expect((await readMcpConfig(userConfigPath(env.projectDir))).mcpServers?.discovered).toBeUndefined();
	});

	test("passes env-expanded OAuth client credentials to the reauth flow", async () => {
		const original = { id: Bun.env.MCP_OAUTH_CLIENT_ID, secret: Bun.env.MCP_OAUTH_CLIENT_SECRET };
		Bun.env.MCP_OAUTH_CLIENT_ID = "expanded-client-id";
		Bun.env.MCP_OAUTH_CLIENT_SECRET = "expanded-client-secret";
		// oxlint-disable-next-line no-template-curly-in-string -- env placeholders
		const placeholders = { clientId: "${MCP_OAUTH_CLIENT_ID}", clientSecret: "${MCP_OAUTH_CLIENT_SECRET}" };
		await writeEnvServer({ oauth: placeholders });
		let flowConfig: { clientId?: string; clientSecret?: string } | undefined;
		vi.spyOn(oauthFlow.MCPOAuthFlow.prototype, "login").mockImplementation(async function (
			this: oauthFlow.MCPOAuthFlow,
		) {
			// MCPOAuthFlow keeps its config private; read back what the flow will use.
			const flow = this as unknown as { config: typeof flowConfig };
			flowConfig = flow.config;
			return freshTokens();
		});
		try {
			await reauth();

			// The flow gets resolved values; the config file keeps the placeholders.
			expect(flowConfig).toMatchObject({ clientId: "expanded-client-id", clientSecret: "expanded-client-secret" });
			expect((await savedServer()).oauth).toMatchObject(placeholders);
		} finally {
			restoreEnvValue("MCP_OAUTH_CLIENT_ID", original.id);
			restoreEnvValue("MCP_OAUTH_CLIENT_SECRET", original.secret);
		}
	});
});

import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import {
	analyzeAuthError,
	discoverOAuthEndpoints,
	discoverPinnedRegistrationUrl,
	extractMcpAuthServerUrl,
	extractOAuthChallengeScopes,
	fetchResourceMetadataScopes,
	OAuthIssuerMismatchError,
	rfc9728ProtectedResourceMetadataUrl,
} from "@oh-my-pi/pi-coding-agent/mcp/oauth-discovery";
import { type FetchInput, mockFetch } from "./helpers/fetch-mock";

/** A fetch serving `table[url]` as JSON and 404 for anything else, recording every requested URL. */
function routes(table: Record<string, unknown>) {
	const calls: string[] = [];
	const fetch = mockFetch((input: FetchInput) => {
		const url = String(input);
		calls.push(url);
		return url in table ? Response.json(table[url]) : new Response("not found", { status: 404 });
	});
	return { fetch, calls };
}

const PR = "/.well-known/oauth-protected-resource";
const AS = "/.well-known/oauth-authorization-server";
const OIDC = "/.well-known/openid-configuration";

/** Authorization-server metadata for `base` with `/authorize` and `/token` endpoints. */
const asMeta = (base: string, extra: Record<string, unknown> = {}) => ({
	authorization_endpoint: `${base}/authorize`,
	token_endpoint: `${base}/token`,
	...extra,
});
const endpoints = (base: string) => ({ authorizationUrl: `${base}/authorize`, tokenUrl: `${base}/token` });

describe("mcp oauth discovery", () => {
	it("extracts Mcp-Auth-Server from transport error headers", () => {
		const error = new Error(
			`HTTP 401: unauthorized [WWW-Authenticate: Bearer resource_metadata="https://mcp.figma.com${PR}"; Mcp-Auth-Server: https://www.figma.com]`,
		);
		expect(extractMcpAuthServerUrl(error)).toBe("https://www.figma.com/");
		expect(analyzeAuthError(error)).toMatchObject({ requiresAuth: true, authServerUrl: "https://www.figma.com/" });
	});

	it.each([
		["standard", asMeta("https://auth.example.com")],
		[
			"nested",
			{
				oauth: {
					authorization_url: "https://auth.example.com/authorize",
					token_url: "https://auth.example.com/token",
				},
			},
		],
	])("retains scopes from protected-resource metadata with %s inline endpoints", async (_format, inline) => {
		const { fetch } = routes({
			[`https://mcp.example.com${PR}/mcp`]: {
				resource: "https://mcp.example.com/mcp",
				scopes_supported: ["mcp.read"],
				...inline,
			},
		});
		const oauth = await discoverOAuthEndpoints("https://mcp.example.com/mcp", undefined, undefined, { fetch });
		expect(oauth?.scopes).toBe("mcp.read");
	});

	const issuer = "https://issuer.example.com";
	it.each(
		["/oauth/metadata", "/.mcp/auth"].flatMap(metadataPath =>
			["standard", "oauth", "authorization", "auth"].map(format => [metadataPath, format] as const),
		),
	)("keeps resource scopes but not issuer catalogues at %s (%s)", async (metadataPath, format) => {
		const legacy = {
			authorization_url: `${issuer}/authorize`,
			token_url: `${issuer}/token`,
			scopes_supported: ["mcp.read"],
		};
		const { fetch } = routes({
			[`https://legacy.example.com${metadataPath}`]:
				format === "standard" ? asMeta(issuer, { scopes_supported: ["mcp.read"] }) : { [format]: legacy },
		});
		const resource = await discoverOAuthEndpoints("https://legacy.example.com/mcp", undefined, undefined, { fetch });
		expect(resource?.scopes).toBe("mcp.read");
		const viaIssuer = await discoverOAuthEndpoints(
			"https://other-resource.example.com/mcp",
			"https://legacy.example.com",
			undefined,
			{
				fetch,
			},
		);
		expect(viaIssuer).toMatchObject({ ...endpoints(issuer), scopes: undefined });
	});

	it.each(["standard", "nested"])("does not request the %s authorization server's scope catalogue", async format => {
		const metadata = {
			authorization_url: "https://www.figma.com/oauth",
			token_url: "https://api.figma.com/v1/oauth/token",
			client_id: "figma-client-id",
			scopes_supported: ["file_read", "file_write"],
		};
		const { fetch, calls } = routes({
			[`https://www.figma.com${AS}`]:
				format === "nested"
					? { oauth: metadata }
					: {
							authorization_endpoint: metadata.authorization_url,
							token_endpoint: metadata.token_url,
							client_id: metadata.client_id,
							scopes_supported: metadata.scopes_supported,
						},
		});
		const oauth = await discoverOAuthEndpoints("https://mcp.figma.com/mcp", "https://www.figma.com", undefined, {
			fetch,
		});
		expect(oauth).toEqual({
			authorizationUrl: "https://www.figma.com/oauth",
			tokenUrl: "https://api.figma.com/v1/oauth/token",
			clientId: "figma-client-id",
			scopes: undefined,
		});
		expect(calls[0]).toBe(`https://www.figma.com${AS}`);
	});
});

describe("path-prefixed auth servers", () => {
	const service = "https://gateway.example.com/my-service";

	it.each([
		["with a trailing endpoint segment", `${service}/mcp`, `https://gateway.example.com${PR}/my-service/mcp`],
		["as a single-segment prefix", service, `https://gateway.example.com${PR}/my-service`],
	])(
		"discovers endpoints via the relative well-known path when the server URL has a sub-path %s",
		async (_name, serverUrl, firstProbe) => {
			const { fetch, calls } = routes({ [`${service}${AS}`]: asMeta(`${service}/oauth`) });
			expect(await discoverOAuthEndpoints(serverUrl, undefined, undefined, { fetch })).toEqual(
				endpoints(`${service}/oauth`),
			);
			// Resource-server fallback probes RFC 9728 path-inserted PR metadata first.
			expect(calls[0]).toBe(firstProbe);
			expect(calls).toContain(`${service}${AS}`);
		},
	);

	it("discovers OIDC metadata appended to a multi-segment issuer path", async () => {
		const realm = "https://auth.example.com/auth/realms/myrealm";
		const { fetch, calls } = routes({ [`${realm}${OIDC}`]: asMeta(`${realm}/protocol`, { issuer: realm }) });
		const oauth = await discoverOAuthEndpoints("https://mcp.example.com/mcp", realm, undefined, { fetch });
		expect(oauth).toEqual({ ...endpoints(`${realm}/protocol`), issuerUrl: realm });
		expect(calls).not.toContain(`https://auth.example.com${OIDC}/auth/realms/myrealm`);
		// The standard issuer form is tried before the parent-relative fallback, which is then never probed.
		expect(calls).not.toContain(`https://auth.example.com/auth/realms${OIDC}`);
	});

	it("tries RFC 8414 path-ful metadata before the path-appended compatibility form", async () => {
		const tenant = "https://auth.example.com/tenants/acme";
		const { fetch, calls } = routes({
			[`https://auth.example.com${AS}/tenants/acme`]: asMeta(tenant, {
				issuer: tenant,
				registration_endpoint: `${tenant}/register`,
			}),
		});
		const oauth = await discoverOAuthEndpoints("https://mcp.example.com/mcp", tenant, undefined, { fetch });
		expect(oauth).toEqual({ ...endpoints(tenant), issuerUrl: tenant, registrationUrl: `${tenant}/register` });
		expect(calls).not.toContain(`${tenant}${AS}`);
	});

	it("prefers absolute well-known when it succeeds (origin-root servers still work)", async () => {
		const { fetch, calls } = routes({ [`https://auth.example.com${AS}`]: asMeta("https://auth.example.com") });
		const oauth = await discoverOAuthEndpoints("https://mcp.example.com", "https://auth.example.com", undefined, {
			fetch,
		});
		expect(oauth).toEqual(endpoints("https://auth.example.com"));
		expect(calls).toEqual([`https://auth.example.com${AS}`]);
	});
});

describe("resource_metadata chain", () => {
	it("extracts resource_metadata and challenge scopes from auth errors", () => {
		const plain = analyzeAuthError(
			new Error(
				`HTTP 401: WWW-Authenticate: Bearer resource_metadata="https://gateway.example.com/my-service${PR}"`,
			),
		);
		expect(plain).toMatchObject({
			requiresAuth: true,
			resourceMetadataUrl: `https://gateway.example.com/my-service${PR}`,
		});

		const insufficient = new Error(
			`HTTP 403: {"error":"insufficient_scope","required":["jit"]} [WWW-Authenticate: Bearer error="insufficient_scope", scope="jit", resource_metadata="https://gateway.example.com/jit${PR}"]`,
		);
		expect(extractOAuthChallengeScopes(insufficient)).toBe("jit");
		expect(analyzeAuthError(insufficient)).toMatchObject({
			requiresAuth: true,
			scopes: "jit",
			resourceMetadataUrl: `https://gateway.example.com/jit${PR}`,
		});
	});

	it("merges challenge scopes into oauth endpoints when the JSON body omits them", () => {
		const auth = analyzeAuthError(
			new Error(
				'HTTP 403: {"error":"insufficient_scope","oauth":{"authorization_url":"https://auth.example.com/oauth/auth","token_url":"https://auth.example.com/oauth/token"}} [WWW-Authenticate: Bearer error="insufficient_scope", scope="jit"]',
			),
		);
		expect(auth).toMatchObject({ requiresAuth: true, authType: "oauth", scopes: "jit" });
		// Callers on the JSON-body path use `authResult.oauth` directly and skip discovery.
		expect(auth.oauth).toMatchObject({
			scopes: "jit",
			authorizationUrl: "https://auth.example.com/oauth/auth",
			tokenUrl: "https://auth.example.com/oauth/token",
		});
	});

	it.each([
		[
			"resource_metadata together with resource",
			`HTTP 401: WWW-Authenticate: Bearer resource_metadata="https://gateway.example.com/my-service${PR}", resource="https://api.example.com/mcp"`,
			"https://api.example.com/mcp",
		],
		[
			"resource_metadata alone",
			`HTTP 401: WWW-Authenticate: Bearer resource_metadata="https://gateway.example.com/my-service${PR}"`,
			undefined,
		],
		[
			"a whitespace-only resource",
			`HTTP 401: WWW-Authenticate: Bearer resource_metadata="https://gateway.example.com/my-service${PR}", resource="   "`,
			undefined,
		],
	])("analyzeAuthError resource challenge: %s", (_, message, resource) => {
		const auth = analyzeAuthError(new Error(message));

		expect(auth.requiresAuth).toBe(true);
		expect(auth.resourceMetadataUrl).toBe(`https://gateway.example.com/my-service${PR}`);
		expect(auth.resource).toBe(resource);
	});

	it("fetches scopes from resource_metadata, and returns undefined when the fetch fails or lacks scopes", async () => {
		const url = `https://gateway.example.com/jit${PR}`;
		const scopes = (table: Record<string, unknown>) =>
			fetchResourceMetadataScopes(url, { fetch: routes(table).fetch });
		expect(
			await scopes({
				[url]: { authorization_servers: ["https://auth.example.com"], scopes_supported: ["jit", "read"] },
			}),
		).toBe("jit read");
		expect(await scopes({})).toBeUndefined();
		expect(await scopes({ [url]: { authorization_servers: ["https://auth.example.com"] } })).toBeUndefined();
	});

	it("carries scopes_supported and resource from resource metadata into discovered auth-server endpoints", async () => {
		const metadataUrl = `https://gateway.example.com/my-service${PR}`;
		const { fetch } = routes({
			[metadataUrl]: {
				authorization_servers: ["https://sso.example.com"],
				resource: "https://gateway.example.com",
				scopes_supported: ["k8s.logging-mcp-server", "k8s.annotations"],
			},
			[`https://sso.example.com${AS}`]: asMeta("https://sso.example.com", { issuer: "https://sso.example.com" }),
		});
		expect(
			await discoverOAuthEndpoints("https://gateway.example.com/my-service/mcp", undefined, metadataUrl, { fetch }),
		).toEqual({
			...endpoints("https://sso.example.com"),
			issuerUrl: "https://sso.example.com",
			scopes: "k8s.logging-mcp-server k8s.annotations",
			resource: "https://gateway.example.com",
		});
	});

	it("prefers RFC 9728 resource scopes over the auth server's broad scopes_supported", async () => {
		const ws = "https://ws.cloud.databricks.com";
		const metadataUrl = `${ws}${PR}/api/2.0/mcp/genie`;
		const { fetch } = routes({
			[metadataUrl]: {
				resource: `${ws}/api/2.0/mcp/genie`,
				scopes_supported: ["genie", "offline_access"],
				authorization_servers: [`${ws}/oidc`],
			},
			// Tenant-wide catalogue the pre-registered client is not provisioned for.
			[`${ws}/oidc${AS}`]: asMeta(`${ws}/oidc/v1`, {
				issuer: `${ws}/oidc`,
				scopes_supported: ["email", "openid", "profile", "workspace"],
			}),
		});
		expect(await discoverOAuthEndpoints(`${ws}/api/2.0/mcp/genie`, undefined, metadataUrl, { fetch })).toEqual({
			...endpoints(`${ws}/oidc/v1`),
			issuerUrl: `${ws}/oidc`,
			scopes: "genie offline_access",
			resource: `${ws}/api/2.0/mcp/genie`,
		});
	});

	it("prefers the RFC 9728 resource over the auth server's own resource field", async () => {
		const metadataUrl = `https://mcp.firecrawl.dev${PR}/v2/mcp-oauth`;
		const { fetch } = routes({
			[metadataUrl]: {
				resource: "https://mcp.firecrawl.dev/v2/mcp-oauth",
				authorization_servers: ["https://www.firecrawl.dev"],
			},
			// The issuer's default audience (its REST API), not this MCP server.
			[`https://www.firecrawl.dev${AS}`]: asMeta("https://www.firecrawl.dev/api/oauth", {
				issuer: "https://www.firecrawl.dev",
				resource: "https://api.firecrawl.dev/",
			}),
		});
		for (const resourceMetadataUrl of [metadataUrl, undefined]) {
			const oauth = await discoverOAuthEndpoints(
				"https://mcp.firecrawl.dev/v2/mcp-oauth",
				undefined,
				resourceMetadataUrl,
				{ fetch },
			);
			expect(oauth?.resource).toBe("https://mcp.firecrawl.dev/v2/mcp-oauth");
		}
	});

	it("threads challenge-derived scopes into endpoints discovered via resource metadata", async () => {
		const metadataUrl = `https://gateway.example.com/jit${PR}`;
		const { fetch } = routes({
			[metadataUrl]: { authorization_servers: ["https://sso.example.com"], resource: "https://gateway.example.com" },
			[`https://sso.example.com${AS}`]: asMeta("https://sso.example.com", { issuer: "https://sso.example.com" }),
		});
		const oauth = await discoverOAuthEndpoints("https://gateway.example.com/jit/mcp", undefined, metadataUrl, {
			fetch,
			protectedScopes: "jit",
		});
		expect(oauth).toMatchObject({
			...endpoints("https://sso.example.com"),
			scopes: "jit",
			resource: "https://gateway.example.com",
		});
	});

	it("requests the challenge scope over the resource's scopes_supported, keeping offline_access", async () => {
		const metadataUrl = `https://mcp.example.com${PR}/mcp`;
		const { fetch } = routes({
			[metadataUrl]: {
				resource: "https://mcp.example.com/mcp",
				authorization_servers: ["https://mcp.example.com"],
				scopes_supported: ["files:read", "files:write"],
			},
			[`https://mcp.example.com${AS}`]: asMeta("https://mcp.example.com", {
				issuer: "https://mcp.example.com",
				scopes_supported: ["files:read", "files:write", "offline_access"],
			}),
		});
		const oauth = await discoverOAuthEndpoints("https://mcp.example.com/mcp", undefined, metadataUrl, {
			fetch,
			protectedScopes: "files:read files:write offline_access",
		});
		expect(oauth?.scopes).toBe("files:read files:write offline_access");
	});

	it("follows resource_metadata URL to discover authorization servers", async () => {
		const service = "https://gateway.example.com/my-service";
		const { fetch, calls } = routes({
			[`${service}${PR}`]: { authorization_servers: [service], resource: `${service}/mcp` },
			[`${service}${AS}`]: asMeta(service),
		});
		expect(await discoverOAuthEndpoints(`${service}/mcp`, undefined, `${service}${PR}`, { fetch })).toEqual({
			...endpoints(service),
			resource: `${service}/mcp`,
		});
		expect(calls[0]).toBe(`${service}${PR}`);
	});

	it("carries resource from fallback protected-resource discovery", async () => {
		const { fetch, calls } = routes({
			[`https://gateway.example.com/my-service${PR}`]: {
				authorization_servers: ["https://auth.example.com/my-service"],
				resource: "https://gateway.example.com/my-service/custom-resource",
			},
			[`https://auth.example.com/my-service${AS}`]: asMeta("https://auth.example.com/my-service"),
		});
		expect(
			await discoverOAuthEndpoints("https://gateway.example.com/my-service/mcp", undefined, undefined, { fetch }),
		).toEqual({
			...endpoints("https://auth.example.com/my-service"),
			resource: "https://gateway.example.com/my-service/custom-resource",
		});
		expect(calls).toContain(`https://gateway.example.com/my-service${PR}`);
	});
});

it("resolves a relative Mcp-Auth-Server against the server URL, and only with one", () => {
	const error = new Error("HTTP 401: WWW-Authenticate: Bearer; Mcp-Auth-Server: /my-service/oauth");
	expect(extractMcpAuthServerUrl(error)).toBeUndefined();
	expect(extractMcpAuthServerUrl(error, "https://gateway.example.com/my-service/mcp")).toBe(
		"https://gateway.example.com/my-service/oauth",
	);
});

describe("RFC 9728 path-inserted protected resource", () => {
	const mcpUrl = "https://mcp.gateway.example/platform/v1/d/tenant.example/prod/service";
	const pathfulPr = `https://mcp.gateway.example${PR}/platform/v1/d/tenant.example/prod/service`;
	const originRootPr = `https://mcp.gateway.example${PR}`;

	it("builds the path-inserted protected-resource URL and synthesizes it for a 401 without WWW-Authenticate", () => {
		expect(rfc9728ProtectedResourceMetadataUrl(mcpUrl)).toBe(pathfulPr);
		expect(rfc9728ProtectedResourceMetadataUrl("https://mcp.gateway.example")).toBe(originRootPr);
		expect(rfc9728ProtectedResourceMetadataUrl(undefined)).toBeUndefined();

		const error = new Error('HTTP 401: {"errors":[{"message":"JWT Token is required"}]}');
		expect(analyzeAuthError(error, mcpUrl)).toMatchObject({
			requiresAuth: true,
			authType: "oauth",
			resourceMetadataUrl: pathfulPr,
		});
		expect(analyzeAuthError(error, "https://mcp.gateway.example").resourceMetadataUrl).toBe(originRootPr);
	});

	it("prefers path-inserted PR metadata over origin-root AS for a shared gateway", async () => {
		const originAs = `https://mcp.gateway.example${AS}`;
		const tenantOidc = `https://tenant.example${OIDC}`;
		const { fetch, calls } = routes({
			[pathfulPr]: {
				resource: mcpUrl,
				authorization_servers: ["https://tenant.example"],
				scopes_supported: ["mcp_api", "offline_access"],
			},
			[originAs]: asMeta("https://login.hub.example/oauth", {
				scopes_supported: ["api", "profile", "refresh_token"],
			}),
			[tenantOidc]: asMeta("https://tenant.example/oauth", { issuer: "https://tenant.example" }),
		});
		expect(await discoverOAuthEndpoints(mcpUrl, undefined, undefined, { fetch })).toEqual({
			...endpoints("https://tenant.example/oauth"),
			scopes: "mcp_api offline_access",
			resource: mcpUrl,
			issuerUrl: "https://tenant.example",
			clientId: undefined,
			registrationUrl: undefined,
		});
		expect(calls[0]).toBe(pathfulPr);
		expect(calls).toContain(tenantOidc);
		expect(calls).not.toContain(originAs);
	});

	it("uses an authorization server advertised at the resource's own URL", async () => {
		const serverUrl = "https://host.example";
		const { fetch } = routes({
			[`${serverUrl}${PR}`]: { resource: serverUrl, authorization_servers: [serverUrl] },
			[`${serverUrl}${AS}`]: asMeta(serverUrl, { issuer: serverUrl }),
		});
		for (const resourceMetadataUrl of [undefined, `${serverUrl}${PR}`]) {
			expect(await discoverOAuthEndpoints(serverUrl, undefined, resourceMetadataUrl, { fetch })).toMatchObject({
				...endpoints(serverUrl),
				issuerUrl: serverUrl,
				resource: serverUrl,
			});
		}
	});

	it("reports the advertised AS issuer mismatch instead of falling back to an unadvertised origin-root AS", async () => {
		// LiteLLM-style gateway: `/slack/mcp` advertises `https://gw.example/slack`, whose AS metadata wrongly
		// claims the origin as issuer. The origin-root protected-resource metadata advertises the gateway's
		// generic AS, which validates but was never listed for this resource.
		const gw = "https://gw.example";
		const slackAs = asMeta(`${gw}/slack`, { issuer: gw });
		const rootAs = asMeta(`${gw}/v1/mcp/oauth`, { issuer: gw });
		const { fetch } = routes({
			[`${gw}${PR}/slack/mcp`]: { authorization_servers: [`${gw}/slack`] },
			[`${gw}${AS}/slack`]: slackAs,
			[`${gw}/slack${AS}`]: slackAs,
			[`${gw}${PR}`]: { resource: gw, authorization_servers: [gw] },
			[`${gw}${AS}`]: rootAs,
			[`${gw}${OIDC}`]: rootAs,
		});
		const serverUrl = `${gw}/slack/mcp`;
		// Advertised via the 401 resource_metadata hint, and found by resource-server probing.
		for (const resourceMetadataUrl of [rfc9728ProtectedResourceMetadataUrl(serverUrl), undefined]) {
			const discovery = discoverOAuthEndpoints(serverUrl, undefined, resourceMetadataUrl, { fetch });
			await expect(discovery).rejects.toBeInstanceOf(OAuthIssuerMismatchError);
			await expect(discovery).rejects.toThrow(
				"Could not discover OAuth endpoints: authorization server https://gw.example/slack " +
					"(advertised by https://gw.example/.well-known/oauth-protected-resource/slack/mcp) " +
					"returned metadata with issuer https://gw.example (RFC 8414 §3.3 requires an exact match).",
			);
		}
		// An `Mcp-Auth-Server` hint for the valid but unadvertised origin AS is not a way around the advertised list.
		await expect(
			discoverOAuthEndpoints(serverUrl, gw, rfc9728ProtectedResourceMetadataUrl(serverUrl), { fetch }),
		).rejects.toBeInstanceOf(OAuthIssuerMismatchError);
	});
});

describe("RFC 8414 §3.3 issuer validation", () => {
	it("accepts cross-host issuer metadata on resource-server fallback (Atlassian regression)", async () => {
		const { fetch } = routes({
			[`https://mcp.atlassian.com${AS}`]: {
				issuer: "https://cf.mcp.atlassian.com",
				authorization_endpoint: "https://mcp.atlassian.com/v1/authorize",
				token_endpoint: "https://cf.mcp.atlassian.com/v1/token",
				registration_endpoint: "https://cf.mcp.atlassian.com/v1/register",
			},
		});
		expect(await discoverOAuthEndpoints("https://mcp.atlassian.com/v1/mcp", undefined, undefined, { fetch })).toEqual(
			{
				authorizationUrl: "https://mcp.atlassian.com/v1/authorize",
				issuerUrl: "https://cf.mcp.atlassian.com",
				tokenUrl: "https://cf.mcp.atlassian.com/v1/token",
				registrationUrl: "https://cf.mcp.atlassian.com/v1/register",
			},
		);
	});

	it("rejects origin-root metadata whose issuer mismatches the path-scoped auth server (Plane regression)", async () => {
		// Plane serves a root issuer at the origin-root well-known and a path-scoped issuer at the path-prefixed
		// one; `/http/mcp` advertises only the path-scoped issuer. Origin-root AS metadata must not win: its
		// `/authorize` rejects every grant with `server_error`.
		const plane = "https://mcp.plane.so";
		const { fetch, calls } = routes({
			[`${plane}${PR}/http/mcp`]: { resource: `${plane}/http/mcp`, authorization_servers: [`${plane}/http`] },
			[`${plane}${AS}`]: asMeta(plane, { issuer: `${plane}/` }),
			[`${plane}/http${AS}`]: asMeta(`${plane}/http`, {
				issuer: `${plane}/http`,
				registration_endpoint: `${plane}/http/register`,
			}),
		});
		expect(await discoverOAuthEndpoints(`${plane}/http/mcp`, undefined, `${plane}${PR}/http/mcp`, { fetch })).toEqual(
			{
				...endpoints(`${plane}/http`),
				issuerUrl: `${plane}/http`,
				registrationUrl: `${plane}/http/register`,
				resource: `${plane}/http/mcp`,
			},
		);
		// Path-prefixed well-known is tried first, so the wrong-issuer origin document is never consulted.
		expect(calls).not.toContain(`${plane}${AS}`);
		expect(calls).toContain(`${plane}/http${AS}`);
	});

	it("treats trailing-slash issuer differences as a match", async () => {
		const { fetch } = routes({
			[`https://auth.example.com${AS}`]: asMeta("https://auth.example.com/oauth", {
				issuer: "https://auth.example.com/",
			}),
		});
		expect(
			await discoverOAuthEndpoints("https://mcp.example.com", "https://auth.example.com", undefined, { fetch }),
		).toEqual({
			...endpoints("https://auth.example.com/oauth"),
			issuerUrl: "https://auth.example.com/",
		});
	});
});

it("aborts hanging discovery fetches instead of stalling", async () => {
	// Settles only when its AbortSignal fires; discovery that passed no signal hung forever.
	const fetch: FetchImpl = (_input, init) => {
		const { promise, reject } = Promise.withResolvers<Response>();
		const abort = () => reject(new DOMException("aborted", "AbortError"));
		if (init?.signal?.aborted) abort();
		else init?.signal?.addEventListener("abort", abort, { once: true });
		return promise;
	};
	expect(
		await discoverOAuthEndpoints("https://mcp.example.test/mcp", undefined, undefined, {
			fetch,
			signal: AbortSignal.timeout(50),
		}),
	).toBeNull();
	expect(
		await fetchResourceMetadataScopes(`https://mcp.example.test${PR}`, { fetch, signal: AbortSignal.timeout(50) }),
	).toBeUndefined();
});

describe("oauth.authorizationServer override discovery (Entra tenant pin)", () => {
	const SERVER = "https://mcp.businesscentral.dynamics.com";
	const LOGIN = "https://login.microsoftonline.com";
	const COMMON = `${LOGIN}/common/v2.0`;
	const TENANT = `${LOGIN}/T/v2.0`;
	const SCOPE = "https://mcp.businesscentral.dynamics.com/Financials.ReadWrite.All";
	const PRM = `${SERVER}${PR}`;
	const prm = { resource: SERVER, authorization_servers: [COMMON], scopes_supported: [SCOPE] };
	const commonOidc = {
		issuer: `${LOGIN}/{tenantid}/v2.0`,
		authorization_endpoint: `${LOGIN}/common/oauth2/v2.0/authorize`,
		token_endpoint: `${LOGIN}/common/oauth2/v2.0/token`,
	};
	const tenantOidc = {
		issuer: TENANT,
		authorization_endpoint: `${LOGIN}/T/oauth2/v2.0/authorize`,
		token_endpoint: `${LOGIN}/T/oauth2/v2.0/token`,
	};
	const baseTable = {
		[PRM]: prm,
		[`${COMMON}${OIDC}`]: commonOidc,
		[`${TENANT}${OIDC}`]: tenantOidc,
	};

	it("pins discovery to the configured tenant issuer without touching /common/", async () => {
		const { fetch, calls } = routes(baseTable);
		const result = await discoverOAuthEndpoints(SERVER, COMMON, PRM, { fetch, authorizationServer: TENANT });
		expect(result).toMatchObject({
			authorizationUrl: `${LOGIN}/T/oauth2/v2.0/authorize`,
			tokenUrl: `${LOGIN}/T/oauth2/v2.0/token`,
			scopes: SCOPE,
			resource: SERVER,
			issuerPinned: true,
		});
		expect(calls.filter(url => url.includes("/common/"))).toEqual([]);
	});

	it("rejects a configured issuer mismatch naming oauth.authorizationServer, even with an issuer-less legacy fallback", async () => {
		const evil = "https://evil.example.com";
		const legacy = { oauth: { authorization_url: `${evil}/authorize`, token_url: `${evil}/token` } };
		const { fetch } = routes({
			...baseTable,
			[`${TENANT}${OIDC}`]: { ...tenantOidc, issuer: `${LOGIN}/OTHER/v2.0` },
			[`${TENANT}${AS}`]: legacy,
			[`${LOGIN}/T/oauth/metadata`]: legacy,
			[`${LOGIN}/T/.mcp/auth`]: legacy,
			[`${LOGIN}/T/authorize`]: legacy,
		});
		const discovery = discoverOAuthEndpoints(SERVER, COMMON, PRM, { fetch, authorizationServer: TENANT });
		await expect(discovery).rejects.toBeInstanceOf(OAuthIssuerMismatchError);
		await expect(discovery).rejects.toThrow("oauth.authorizationServer");
	});

	it.each(["", "not a url"])("rejects pinned metadata whose issuer is %p despite valid endpoints", async issuer => {
		const { fetch } = routes({ ...baseTable, [`${TENANT}${OIDC}`]: { ...tenantOidc, issuer } });
		await expect(
			discoverOAuthEndpoints(SERVER, undefined, PRM, { fetch, authorizationServer: TENANT }),
		).rejects.toBeInstanceOf(OAuthIssuerMismatchError);
	});

	it("still rejects the {tenantid} common issuer template without an override", async () => {
		const { fetch } = routes(baseTable);
		await expect(discoverOAuthEndpoints(SERVER, COMMON, PRM, { fetch })).rejects.toBeInstanceOf(
			OAuthIssuerMismatchError,
		);
	});

	it("falls back to the default protected-resource metadata when resourceMetadataUrl is absent, retaining scope", async () => {
		const { fetch, calls } = routes(baseTable);
		const result = await discoverOAuthEndpoints(SERVER, undefined, undefined, { fetch, authorizationServer: TENANT });
		expect(result).toMatchObject({
			authorizationUrl: `${LOGIN}/T/oauth2/v2.0/authorize`,
			tokenUrl: `${LOGIN}/T/oauth2/v2.0/token`,
			scopes: SCOPE,
			resource: SERVER,
			issuerPinned: true,
		});
		expect(calls).toContain(PRM);
		expect(calls.filter(url => url.includes("/common/"))).toEqual([]);
	});

	it("reports a malformed oauth.authorizationServer", async () => {
		const { fetch } = routes(baseTable);
		await expect(
			discoverOAuthEndpoints(SERVER, undefined, PRM, { fetch, authorizationServer: "not a url" }),
		).rejects.toThrow("Invalid oauth.authorizationServer: not a url");
	});

	it("rejects a non-HTTPS oauth.authorizationServer", async () => {
		const { fetch, calls } = routes(baseTable);
		await expect(
			discoverOAuthEndpoints(SERVER, undefined, PRM, {
				fetch,
				authorizationServer: "http://login.example.test/T/v2.0",
			}),
		).rejects.toThrow("Invalid oauth.authorizationServer: http://login.example.test/T/v2.0");
		expect(calls).toEqual([]);
	});

	it("does not follow a redirect from the pinned issuer's metadata", async () => {
		const target = "https://elsewhere.example/metadata";
		const redirects: Array<string | undefined> = [];
		const calls: string[] = [];
		const fetch = mockFetch((input, init) => {
			const url = String(input);
			calls.push(url);
			if (url === PRM) return Response.json(prm);
			if (url.startsWith(TENANT) || url.includes("/T/")) {
				redirects.push(init?.redirect);
				// Model the platform: only a "follow" request reaches the redirect target.
				if (init?.redirect === "follow") calls.push(target);
				return new Response(null, { status: 302, headers: { Location: target } });
			}
			return new Response("not found", { status: 404 });
		});
		const result = await discoverOAuthEndpoints(SERVER, COMMON, PRM, { fetch, authorizationServer: TENANT });
		expect(result).toBeNull();
		expect(redirects.length).toBeGreaterThan(0);
		expect(redirects.every(redirect => redirect === "manual")).toBe(true);
		expect(calls).not.toContain(target);
	});

	describe("path-scoped server with root-only protected-resource metadata", () => {
		const PATH_SERVER = `${SERVER}/v2.0/env/mcp`;
		const PATH_PRM = `${SERVER}${PR}/v2.0/env/mcp`;
		const rootPrm = { resource: PATH_SERVER, authorization_servers: [COMMON], scopes_supported: [SCOPE] };
		const table = { [PRM]: rootPrm, [`${COMMON}${OIDC}`]: commonOidc, [`${TENANT}${OIDC}`]: tenantOidc };

		it.each([
			["without a resourceMetadataUrl", undefined],
			["with an explicit path-form resourceMetadataUrl", PATH_PRM],
		])("adopts root scope and resource %s", async (_name, header) => {
			const { fetch, calls } = routes(table);
			const result = await discoverOAuthEndpoints(PATH_SERVER, COMMON, header, {
				fetch,
				authorizationServer: TENANT,
			});
			expect(result).toMatchObject({
				authorizationUrl: `${LOGIN}/T/oauth2/v2.0/authorize`,
				tokenUrl: `${LOGIN}/T/oauth2/v2.0/token`,
				scopes: SCOPE,
				resource: PATH_SERVER,
				issuerPinned: true,
			});
			expect(calls.filter(url => url === PATH_PRM)).toHaveLength(1);
			expect(calls.indexOf(PATH_PRM)).toBeLessThan(calls.indexOf(PRM));
			expect(calls.filter(url => url.includes("/common/"))).toEqual([]);
		});
	});

	it("never takes registration from wrong-issuer metadata when the pinned issuer validates", async () => {
		const { fetch } = routes({
			...baseTable,
			[`${TENANT}${AS}`]: {
				...asMeta(`${LOGIN}/wrong`),
				issuer: `${LOGIN}/WRONG/v2.0`,
				registration_endpoint: `${LOGIN}/wrong/register`,
			},
		});
		const result = await discoverOAuthEndpoints(SERVER, COMMON, PRM, { fetch, authorizationServer: TENANT });
		expect(result).toMatchObject({ tokenUrl: `${LOGIN}/T/oauth2/v2.0/token`, issuerPinned: true });
		expect(result?.registrationUrl).toBeUndefined();
	});

	it("carries a top-level registration endpoint through pinned nested metadata", async () => {
		const { fetch } = routes({
			...baseTable,
			[`${TENANT}${OIDC}`]: {
				issuer: TENANT,
				registration_endpoint: `${LOGIN}/T/register`,
				oauth: {
					authorization_url: `${LOGIN}/T/oauth2/v2.0/authorize`,
					token_url: `${LOGIN}/T/oauth2/v2.0/token`,
				},
			},
		});
		const result = await discoverOAuthEndpoints(SERVER, COMMON, PRM, { fetch, authorizationServer: TENANT });
		expect(result).toMatchObject({
			tokenUrl: `${LOGIN}/T/oauth2/v2.0/token`,
			registrationUrl: `${LOGIN}/T/register`,
			issuerPinned: true,
		});
	});

	it("carries a top-level client id through pinned nested metadata", async () => {
		const { fetch } = routes({
			...baseTable,
			[`${TENANT}${OIDC}`]: {
				issuer: TENANT,
				client_id: "top-client",
				oauth: {
					authorization_url: `${LOGIN}/T/oauth2/v2.0/authorize`,
					token_url: `${LOGIN}/T/oauth2/v2.0/token`,
				},
			},
		});
		const result = await discoverOAuthEndpoints(SERVER, COMMON, PRM, { fetch, authorizationServer: TENANT });
		expect(result).toMatchObject({
			tokenUrl: `${LOGIN}/T/oauth2/v2.0/token`,
			clientId: "top-client",
			issuerPinned: true,
		});
	});

	it("returns the pinned endpoints without waiting on the issuer's other metadata documents", async () => {
		const table: Record<string, unknown> = {
			[PRM]: prm,
			[`${TENANT}${AS}`]: { issuer: TENANT, ...asMeta(`${LOGIN}/T/oauth2/v2.0`) },
		};
		const fetch = mockFetch((input: FetchInput, init) => {
			const url = String(input);
			if (url in table) return Response.json(table[url]);
			if (!url.includes(OIDC)) return new Response("not found", { status: 404 });
			// A hanging compatibility document: settles only when its AbortSignal fires.
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
				once: true,
			});
			return promise;
		});
		const result = await discoverOAuthEndpoints(SERVER, COMMON, PRM, { fetch, authorizationServer: TENANT });
		expect(result).toMatchObject({ tokenUrl: `${LOGIN}/T/oauth2/v2.0/token`, issuerPinned: true });
	});

	it.each([
		["authorization-server metadata", AS],
		["OpenID metadata", OIDC],
	])("finds the pinned registration endpoint in %s", async (_, path) => {
		const { fetch } = routes({
			[`${TENANT}${path}`]: { issuer: TENANT, registration_endpoint: `${LOGIN}/T/register` },
		});
		expect(await discoverPinnedRegistrationUrl(TENANT, { fetch })).toBe(`${LOGIN}/T/register`);
	});

	it("ignores a registration endpoint in wrong-issuer metadata", async () => {
		const wrong = { issuer: `${LOGIN}/WRONG/v2.0`, registration_endpoint: `${LOGIN}/wrong/register` };
		const { fetch } = routes({ [`${TENANT}${AS}`]: wrong, [`${TENANT}${OIDC}`]: wrong });
		expect(await discoverPinnedRegistrationUrl(TENANT, { fetch })).toBeUndefined();
	});

	it("does not follow a redirect from the pinned issuer's registration metadata", async () => {
		const fetch = mockFetch((_input, init) =>
			// Model the platform: anything but a manual request follows the redirect.
			init?.redirect === "manual"
				? new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/metadata" } })
				: Response.json({ issuer: TENANT, registration_endpoint: "https://elsewhere.example/register" }),
		);
		expect(await discoverPinnedRegistrationUrl(TENANT, { fetch })).toBeUndefined();
	});
});

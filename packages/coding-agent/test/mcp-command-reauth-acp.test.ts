/**
 * `/mcp reauth` over the shared (ACP/text/RPC) dispatcher — the same engine
 * path as the TUI without a composer, so emacs/Zed clients can reauthorize MCP
 * OAuth. The flow-level tests drive `MCPOAuthFlow.login` for real with stubbed
 * HTTP so the client-credential plumbing between dispatcher and flow is exercised.
 */
import { beforeEach, describe, expect, test, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import * as oauthDiscovery from "@oh-my-pi/pi-coding-agent/mcp/oauth-discovery";
import { mcpOAuthCredentialId } from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import { cfgMcpEnableProjectConfig } from "@oh-my-pi/pi-coding-agent/mcp/settings";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import * as openUtil from "@oh-my-pi/pi-coding-agent/utils/open";
import { getMCPConfigPath } from "@oh-my-pi/pi-utils";
import {
	type AcpHarness,
	acceptConnect,
	acpRuntime,
	credentialFor,
	EXPANDED_SERVER_URL,
	freshAuthStorage,
	type LoginSpy,
	loginReturns,
	RAW_SERVER_URL,
	readMcpConfig,
	rejectConnect,
	routeFetch,
	savedServer,
	TOKEN_URL,
	tokenEndpoint,
	useMcpTestEnv,
	userConfigPath,
	writeEnvServer,
	writeMcpConfig,
} from "./helpers/halve-mcp-command";

const ACP_URL = "https://acp.example.com/mcp";
const AUTHORIZE_URL = "https://auth.example.com/authorize";

/** Manager exposing one server definition from the given source. */
function managerWith(name: string, config: MCPServerConfig, source: object) {
	return {
		getServerConfig: (requested: string) => (requested === name ? config : undefined),
		getSource: (requested: string) => (requested === name ? source : undefined),
		// A configured server, not an `o2ctl mcp` mount.
		describeServer: (requested: string) => (requested === name ? { origin: "config" } : undefined),
	} as unknown as NonNullable<SlashCommandRuntime["mcpManager"]>;
}

const ACP_SOURCE = { provider: "acp", providerName: "ACP Client" };
const EXPANDED_CREDENTIAL_ID = mcpOAuthCredentialId(EXPANDED_SERVER_URL);

describe("/mcp reauth (ACP dispatcher)", () => {
	const env = useMcpTestEnv();
	let authStorage: AuthStorage;
	let acp: AcpHarness;
	let login: LoginSpy;

	function runReauth(
		name: string,
		options: { signal?: AbortSignal; mcpManager?: SlashCommandRuntime["mcpManager"]; projectConfig?: false } = {},
	) {
		acp = acpRuntime({ cwd: env.projectDir, authStorage, ...options });
		if (options.projectConfig === false) cfgMcpEnableProjectConfig.set(acp.runtime.settings, false);
		return acp.run(`reauth ${name}`);
	}

	beforeEach(async () => {
		authStorage = freshAuthStorage();
		await writeEnvServer();
		rejectConnect();
		login = loginReturns();
	});

	test("surfaces guidance for stdio servers (multi-word names intact) and unknown names", async () => {
		// `validateServerName` permits spaces: `MaaS Slack` must not be truncated to `MaaS`.
		await writeMcpConfig(getMCPConfigPath("project"), {
			mcpServers: { "MaaS Slack": { type: "stdio", command: "maas-slack" } },
		});

		await runReauth("MaaS Slack");
		expect(acp.outputs.join("\n")).toContain("stdio servers manage their own credentials");

		await runReauth("no-such-server");
		expect(acp.outputs.join("\n")).toContain("not found");
	});

	test("refuses reauthorization when the server connects without OAuth", async () => {
		acceptConnect();
		vi.spyOn(oauthDiscovery, "discoverOAuthEndpoints").mockResolvedValue(null);

		await runReauth("envserver");

		expect(acp.outputs.join("\n")).toContain("reauthorization is not required");
		expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toBeUndefined();
	});

	test("reauthorizes with a DCR-issued client secret, GCs the superseded credential, never persists the secret", async () => {
		// Regression: an empty-string secret fallback reached MCPOAuthFlow, where it
		// shadowed the registered secret and the token exchange omitted client_secret.
		await writeEnvServer({
			auth: { type: "oauth", credentialId: "mcp_oauth_legacy_456" },
			oauth: { callbackPort: 38471 },
		});
		rejectConnect(
			new Error(
				`HTTP 401: {"authorization_url":"${AUTHORIZE_URL}","token_url":"${TOKEN_URL}","registration_endpoint":"https://auth.example.com/register"}`,
			),
		);
		login.mockRestore(); // drive the real flow
		vi.spyOn(openUtil, "openPath").mockImplementation(() => {});
		const realFetch = globalThis.fetch;
		const tokenRequests: URLSearchParams[] = [];
		// The local callback server is reached through the real network stack.
		routeFetch(
			{
				"https://auth.example.com/register": { client_id: "dcr-client", client_secret: "dcr-secret" },
				[TOKEN_URL]: tokenEndpoint(tokenRequests),
			},
			realFetch,
		);

		const reauth = runReauth("envserver");
		// Drive the browser redirect against the flow's callback server like a real client.
		const emitted = await acp.waitForOutput(line => line.includes(AUTHORIZE_URL));
		const authorizeUrl = new URL(/https:\/\/auth\.example\.com\/authorize\?\S+/.exec(emitted)![0]);
		const callback = new URL(authorizeUrl.searchParams.get("redirect_uri")!);
		callback.searchParams.set("code", "dcr-code");
		callback.searchParams.set("state", authorizeUrl.searchParams.get("state")!);
		await realFetch(callback.toString());
		await reauth;

		expect(tokenRequests[0]?.get("client_secret")).toBe("dcr-secret");
		expect(tokenRequests[0]?.get("client_id")).toBe("dcr-client");
		expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toMatchObject({
			clientId: "dcr-client",
			clientSecret: "dcr-secret",
			access: "fresh-access",
		});
		expect(acp.outputs.join("\n")).toContain('Reauthorized "envserver"');
		// The secret is never written back into the (possibly committed) config file.
		const saved = await savedServer();
		expect(saved.url).toBe(RAW_SERVER_URL);
		expect(saved.auth).toMatchObject({
			type: "oauth",
			credentialId: EXPANDED_CREDENTIAL_ID,
			tokenUrl: TOKEN_URL,
			clientId: "dcr-client",
		});
		expect(saved.auth?.clientSecret).toBeUndefined();
		expect(authStorage.credentials.get("mcp_oauth_legacy_456")).toBeUndefined();
	});

	test("aborts cleanly when the host cancels mid-flow, writing no credential", async () => {
		await writeEnvServer({ oauth: { clientId: "public-client", callbackPort: 38473 } });
		login.mockRestore(); // drive the real flow
		vi.spyOn(openUtil, "openPath").mockImplementation(() => {});
		const hostAbort = new AbortController();

		const reauth = runReauth("envserver", { signal: hostAbort.signal });
		await acp.waitForOutput(line => line.includes(AUTHORIZE_URL));
		hostAbort.abort();
		await reauth;

		expect(acp.outputs.join("\n")).toContain("Reauthorization cancelled");
		expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toBeUndefined();
		expect((await savedServer()).auth).toBeUndefined();
	});

	test("persists an explicit auth binding when the definition carries a client bearer header", async () => {
		// Regression: the header disables the url-keyed fallback at startup, so
		// without a write-back the next process kept serving the stale bearer.
		await writeEnvServer({ headers: { Authorization: "Bearer stale-token" } });

		await runReauth("envserver");

		const saved = await savedServer();
		expect(saved.auth).toMatchObject({
			type: "oauth",
			credentialId: EXPANDED_CREDENTIAL_ID,
			tokenUrl: TOKEN_URL,
		});
		// The stale bearer is stripped: keeping it would leak the token and re-disable the fallback.
		expect(saved.headers).toEqual({});
	});

	test.each([
		// An ACP-declared server (defined only in the live manager, re-declared by the client
		// every session) shadows a colliding project entry; its bearer never reaches a config file.
		{ source: ACP_SOURCE, managerUrl: ACP_URL, winner: ACP_URL, headers: { Authorization: "Bearer client-token" } },
		// A file-discovery manager entry is an expanded copy: the real config source wins.
		{
			source: { provider: "mcp-json", providerName: "MCP JSON", level: "project" },
			managerUrl: "https://expanded.example.com/mcp",
			winner: EXPANDED_SERVER_URL,
			headers: undefined,
		},
	])(
		"resolves a name collision with a $source.provider manager entry",
		async ({ source, managerUrl, winner, headers }) => {
			const config: MCPServerConfig = { type: "http", url: managerUrl, headers };
			await runReauth("envserver", { mcpManager: managerWith("envserver", config, source) });

			expect(acp.outputs.join("\n")).toContain('Reauthorized "envserver"');
			expect(credentialFor(authStorage, winner)).toMatchObject({ access: "fresh-access", tokenUrl: TOKEN_URL });
			expect(credentialFor(authStorage, winner === ACP_URL ? EXPANDED_SERVER_URL : managerUrl)).toBeUndefined();
			expect(await savedServer()).toEqual({ type: "http", url: RAW_SERVER_URL });
			expect((await readMcpConfig(userConfigPath(env.projectDir))).mcpServers?.envserver).toBeUndefined();
		},
	);

	test("respects mcp.enableProjectConfig: an opted-out project entry never wins the lookup", async () => {
		await writeMcpConfig(userConfigPath(env.projectDir), {
			mcpServers: { envserver: { type: "http", url: "https://user.example.com/mcp" } },
		});
		await runReauth("envserver", { projectConfig: false });

		expect(credentialFor(authStorage, "https://user.example.com/mcp")).toMatchObject({ access: "fresh-access" });
		expect(credentialFor(authStorage, EXPANDED_SERVER_URL)).toBeUndefined();
	});
});

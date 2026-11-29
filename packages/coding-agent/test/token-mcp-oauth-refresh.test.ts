import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { refreshStoredManagedMcpOAuthCredential } from "@oh-my-pi/pi-coding-agent/mcp/oauth-credentials";
import type { MCPStoredOAuthCredential } from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import { TempDir } from "@oh-my-pi/pi-utils";

const resource = "https://remote.example.test/mcp";
const originalScope = "https://hub.example.test/mcp/access_as_user offline_access";
const narrowedScope = "https://hub.example.test/mcp/access_as_user";

function expiredGrant(tokenUrl: URL, fields: Partial<MCPStoredOAuthCredential> = {}): MCPStoredOAuthCredential {
	return {
		type: "oauth",
		access: "access-0",
		refresh: "refresh-0",
		expires: Date.now() - 60_000,
		tokenUrl: new URL("/token", tokenUrl).href,
		...fields,
	};
}

function tokenEndpoint(scope?: string) {
	const requests: URLSearchParams[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			requests.push(new URLSearchParams(await request.text()));
			return Response.json({
				access_token: "access-1",
				refresh_token: "refresh-1",
				expires_in: 3600,
				scope: requests.length === 1 ? scope : undefined,
			});
		},
	});
	return { server, requests };
}

async function refreshProbe(
	provider: string,
	fields: Partial<MCPStoredOAuthCredential>,
	repeats: number,
	recover = false,
	scope?: string,
) {
	const { server, requests } = tokenEndpoint(scope);
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	try {
		await storage.credentials.reload();
		await storage.credentials.set(provider, expiredGrant(server.url, fields));
		for (let i = 0; i < repeats; i++) {
			const result = await refreshStoredManagedMcpOAuthCredential(storage, provider, {
				forceRefresh: true,
				recoverServerUrlFromCredentialId: recover,
			});
			expect(result.credential?.access).toBe("access-1");
		}
		return { requests, stored: storage.credentials.get(provider) as MCPStoredOAuthCredential };
	} finally {
		storage.close();
		server.stop(true);
	}
}

test.each([false, true])("refreshes the token (recover resource from credential ID=%s)", async recover => {
	const { requests } = await refreshProbe(`mcp_oauth:profile:default:${resource}`, {}, 1, recover);
	expect(requests.map(body => body.get("resource"))).toEqual([recover ? resource : null]);
});

// Entra v2 rejects a scope-less refresh grant when the client is also the resource.
test.each([
	["explicit resource", resource, undefined, originalScope],
	["no resource", undefined, undefined, originalScope],
	["narrowed grant", undefined, narrowedScope, narrowedScope],
] as const)("preserves the granted scope: %s", async (_name, resource, grant, expected) => {
	const { requests, stored } = await refreshProbe(
		"mcp_oauth_scope_test",
		{ resource, scope: originalScope },
		2,
		false,
		grant,
	);
	expect(requests.map(body => body.get("scope"))).toEqual([originalScope, expected]);
	expect(stored.scope).toBe(expected);
});

const cliEntry = path.join(import.meta.dir, "..", "src", "cli.ts");

test("token refreshes and persists a rotating local MCP OAuth grant", async () => {
	using tempDir = TempDir.createSync("@omp-token-mcp-oauth-");
	const provider = "mcp_oauth:profile:default:https://mcp.example.test/MCP";
	const dbPath = tempDir.join("agent.db");
	const { server: tokenServer, requests } = tokenEndpoint();

	try {
		const store = await SqliteAuthCredentialStore.open(dbPath);
		const authStorage = new AuthStorage(store);
		await authStorage.credentials.reload();
		await authStorage.credentials.set(provider, expiredGrant(tokenServer.url));
		authStorage.close();

		const proc = Bun.spawn([process.execPath, cliEntry, "token", provider, "--force-refresh"], {
			cwd: path.resolve(import.meta.dir, "../../.."),
			env: {
				...process.env,
				NO_COLOR: "1",
				OMP_AUTH_BROKER_TOKEN: undefined,
				OMP_AUTH_BROKER_URL: undefined,
				PI_CODING_AGENT_DIR: tempDir.path(),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);

		expect(exitCode, stderr).toBe(0);
		expect(stdout).toBe("access-1\n");
		expect(requests.map(body => body.get("refresh_token"))).toEqual(["refresh-0"]);

		const persistedStore = await SqliteAuthCredentialStore.open(dbPath);
		const persistedStorage = new AuthStorage(persistedStore);
		await persistedStorage.credentials.reload();
		const persisted = persistedStorage.credentials.get(provider);
		expect(persisted?.type).toBe("oauth");
		if (persisted?.type === "oauth") {
			expect(persisted.access).toBe("access-1");
			expect(persisted.refresh).toBe("refresh-1");
		}
		persistedStorage.close();

		const db = new Database(dbPath, { readonly: true });
		const blockCount = db.query<{ count: number }, []>("SELECT count(*) AS count FROM auth_credential_blocks").get();
		db.close();
		expect(blockCount?.count).toBe(0);
	} finally {
		tokenServer.stop(true);
	}
}, 30_000);

test("token refuses a managed MCP id scoped to another profile", async () => {
	using tempDir = TempDir.createSync("@omp-token-mcp-oauth-xprofile-");
	// A non-expired row that the fall-through resolver WOULD hand back verbatim.
	const foreignProvider = "mcp_oauth:profile:work:https://mcp.example.test/mcp";
	const dbPath = tempDir.join("agent.db");
	const store = await SqliteAuthCredentialStore.open(dbPath);
	const authStorage = new AuthStorage(store);
	await authStorage.credentials.reload();
	await authStorage.credentials.set(foreignProvider, {
		type: "oauth",
		access: "work-access",
		refresh: "work-refresh",
		expires: Date.now() + 3_600_000,
	});
	authStorage.close();

	const proc = Bun.spawn([process.execPath, cliEntry, "token", foreignProvider], {
		cwd: path.resolve(import.meta.dir, "../../.."),
		env: {
			...process.env,
			NO_COLOR: "1",
			OMP_AUTH_BROKER_TOKEN: undefined,
			OMP_AUTH_BROKER_URL: undefined,
			OMP_PROFILE: undefined,
			PI_PROFILE: undefined,
			PI_CODING_AGENT_DIR: tempDir.path(),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);

	expect(exitCode).toBe(1);
	expect(stdout).not.toContain("work-access");
	expect(stderr).toContain('profile "work"');
}, 30_000);

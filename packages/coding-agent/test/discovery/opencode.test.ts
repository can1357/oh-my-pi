import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type MCPServer, mcpCapability } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { writeFile } from "../helpers/tcodingagen30-discovery-builtin";

const OAUTH = {
	clientId: "configured-client",
	clientSecret: "configured-secret",
	scope: "mcp:read mcp:write",
	callbackPort: 53192,
	redirectUri: "http://127.0.0.1:53192/callback",
};

describe("OpenCode MCP discovery", () => {
	let tempDir = "";
	let project = "";

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-opencode-mcp-"));
		project = path.join(tempDir, "project");
		vi.spyOn(os, "homedir").mockReturnValue(tempDir);
		// User-level OpenCode config is never loaded: every test asserts the exact project servers.
		writeFile(
			path.join(tempDir, ".config", "opencode", "opencode.jsonc"),
			JSON.stringify({ mcp: { "user-jsonc": { type: "local", command: ["user-server"] } } }),
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(tempDir);
	});

	/** Writes `config` (JSONC text, or an object to serialize) to `project/<file>`. */
	function writeConfig(file: string, config: string | object): void {
		writeFile(path.join(project, file), typeof config === "string" ? config : JSON.stringify(config));
	}

	async function loadServers(): Promise<MCPServer[]> {
		return (await loadCapability<MCPServer>(mcpCapability.id, { cwd: project, providers: ["opencode"] })).items;
	}

	test.each<[string, string, string | object, Partial<MCPServer>]>([
		[
			"OpenCode v2 servers rather than the mcp.servers container",
			"opencode.jsonc",
			{ mcp: { timeout: 10_000, servers: { demo: { type: "local", command: ["node", "demo.js"] } } } },
			{ name: "demo", command: "node", args: ["demo.js"], transport: "stdio" },
		],
		[
			"a legacy flat server named servers",
			"opencode.json",
			{ mcp: { servers: { type: "local", command: ["node", "legacy.js"] } } },
			{ name: "servers", command: "node", args: ["legacy.js"] },
		],
		[
			"comments in opencode.json",
			"opencode.json",
			`{
				// OpenCode parses either extension as JSONC.
				"mcp": { "commented-json": { "type": "local", "command": ["commented-server"] } }
			}`,
			{ name: "commented-json", command: "commented-server" },
		],
		[
			"OAuth settings from remote servers",
			"opencode.json",
			{ mcp: { service: { type: "remote", url: "https://mcp.example.com/mcp", oauth: OAUTH } } },
			{ name: "service", oauth: OAUTH },
		],
	])("loads %s", async (_, file, config, expected) => {
		writeConfig(file, config);
		expect(await loadServers()).toEqual([expect.objectContaining(expected)]);
	});

	test("resolves same-named servers by precedence: opencode.json < opencode.jsonc < .opencode/opencode.jsonc", async () => {
		writeConfig("opencode.json", {
			model: "root-model",
			mcp: { shared: { type: "local", command: ["root-json-server"], enabled: true } },
		});
		writeConfig("opencode.jsonc", {
			mcp: { shared: { type: "local", command: ["root-jsonc-server"], enabled: false } },
		});
		writeConfig(
			".opencode/opencode.jsonc",
			`{
				// Project .opencode config has the highest precedence.
				"model": "dotdir-model",
				"mcp": { "shared": { "type": "local", "command": ["dotdir-server"], "enabled": false } }
			}`,
		);

		expect(await loadServers()).toEqual([
			expect.objectContaining({ name: "shared", command: "dotdir-server", transport: "stdio", enabled: false }),
		]);
	});

	// A partial .opencode override, flat or inside the v2 servers container, keeps the root command and merges env.
	test.each([
		["a legacy flat", { mcp: { demo: { timeout: 5000, environment: { REGION: "eu" } } } }, { timeout: 5000 }],
		["a v2", { mcp: { timeout: 10_000, servers: { demo: { environment: { REGION: "eu" } } } } }, {}],
	])("inherits lower-precedence fields on %s partial override", async (_, override, extra) => {
		writeConfig("opencode.json", {
			mcp: { demo: { type: "local", command: ["node", "demo.js"], environment: { TOKEN: "root" } } },
		});
		writeConfig(".opencode/opencode.jsonc", override);

		expect(await loadServers()).toEqual([
			expect.objectContaining({
				name: "demo",
				command: "node",
				args: ["demo.js"],
				transport: "stdio",
				env: { TOKEN: "root", REGION: "eu" },
				...extra,
			}),
		]);
	});

	test("normalizes array and scalar commands and OpenCode environment fields", async () => {
		writeConfig("opencode.json", {
			mcp: {
				github: {
					type: "local",
					command: ["npx", "-y", "@modelcontextprotocol/server-github"],
					environment: { GITHUB_PERSONAL_ACCESS_TOKEN: "token" },
					enabled: true,
				},
				firecrawl: { type: "local", command: ["firecrawl-mcp"], env: { FIRECRAWL_API_KEY: "legacy-token" } },
				plain: { type: "local", command: "server-bin" },
			},
		});

		const byName = Object.fromEntries((await loadServers()).map(server => [server.name, server]));
		expect(byName.github).toMatchObject({
			command: "npx",
			args: ["-y", "@modelcontextprotocol/server-github"],
			env: { GITHUB_PERSONAL_ACCESS_TOKEN: "token" },
			transport: "stdio",
		});
		expect(byName.firecrawl).toMatchObject({
			command: "firecrawl-mcp",
			env: { FIRECRAWL_API_KEY: "legacy-token" },
			transport: "stdio",
		});
		// Single-element and scalar commands carry no empty args.
		expect(byName.firecrawl?.args).toBeUndefined();
		expect(byName.plain).toMatchObject({ command: "server-bin" });
		expect(byName.plain?.args).toBeUndefined();
	});

	test("expands OpenCode {env:VAR} and {file:path} substitutions", async () => {
		writeFile(path.join(project, "mcp-key.txt"), "file-token\n");
		const remote = (url: string, auth: string) => ({ type: "remote", url, headers: { Authorization: auth } });
		writeConfig("opencode.json", {
			mcp: {
				"env-server": remote("https://mcp.example.xyz/{env:OMP_TEST_MCP_PATH}", "Bearer {env:OMP_TEST_MCP_KEY}"),
				"file-server": remote("https://mcp.example.xyz/mcp", "Bearer {file:./mcp-key.txt}"),
				"missing-server": remote("https://mcp.example.xyz/mcp", "Bearer {env:OMP_TEST_MCP_ABSENT}"),
			},
		});

		delete Bun.env.OMP_TEST_MCP_ABSENT;
		Bun.env.OMP_TEST_MCP_KEY = "secret-token";
		Bun.env.OMP_TEST_MCP_PATH = "mcp/server";
		try {
			const byName = Object.fromEntries((await loadServers()).map(server => [server.name, server]));
			expect(byName["env-server"]).toMatchObject({
				url: "https://mcp.example.xyz/mcp/server",
				headers: { Authorization: "Bearer secret-token" },
			});
			expect(byName["file-server"]?.headers).toEqual({ Authorization: "Bearer file-token" });
			// Unset env expands to empty string, matching OpenCode — never the literal token.
			expect(byName["missing-server"]?.headers).toEqual({ Authorization: "Bearer " });
		} finally {
			delete Bun.env.OMP_TEST_MCP_KEY;
			delete Bun.env.OMP_TEST_MCP_PATH;
		}
	});

	test("keeps {file:~name} literal and config-relative while expanding {file:~/}", async () => {
		await fs.writeFile(path.join(tempDir, "~literal-key.txt"), "literal-token\n");
		await fs.writeFile(path.join(tempDir, "home-key.txt"), "home-token\n");
		await fs.writeFile(
			path.join(tempDir, "opencode.json"),
			JSON.stringify({
				mcp: {
					"tilde-literal-server": {
						type: "remote",
						url: "https://mcp.example.xyz/mcp",
						headers: { Authorization: "Bearer {file:~literal-key.txt}" },
					},
					"tilde-home-server": {
						type: "remote",
						url: "https://mcp.example.xyz/mcp",
						headers: { Authorization: "Bearer {file:~/home-key.txt}" },
					},
				},
			}),
		);

		const servers = await loadOpenCodeMcpConfig(tempDir);
		const byName = Object.fromEntries(servers.map(server => [server.name, server]));

		// A bare ~name is a literal filename resolved against the config dir;
		// only ~/ consults the home directory.
		expect(byName["tilde-literal-server"]?.headers).toEqual({ Authorization: "Bearer literal-token" });
		expect(byName["tilde-home-server"]?.headers).toEqual({ Authorization: "Bearer home-token" });
	});
});

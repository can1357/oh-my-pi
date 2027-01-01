/**
 * `requestIdFormat` and `instructions` must survive both OMP-native config loaders
 * (`.omp/mcp.json`, standalone `.mcp.json`) into the transport config, and
 * connection-equivalence dedup must compare `requestIdFormat` (it changes wire bytes)
 * but not `instructions` (a prompt-inclusion setting).
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { validateJsonSchemaValue } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { isSameMCPConnection } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import { buildServerSpec } from "@oh-my-pi/pi-coding-agent/mcp/client";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { mcpIdentity } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { logger } from "@oh-my-pi/pi-utils";
import mcpSchema from "../../src/config/mcp-schema.json" with { type: "json" };
import { useMcpTestEnv } from "../helpers/halve-mcp-command";

const env = useMcpTestEnv();
let originalHome: string | undefined;
beforeEach(() => {
	// User-level configs under HOME must not leak into discovery.
	originalHome = process.env.HOME;
	process.env.HOME = env.agentDir;
	vi.spyOn(os, "homedir").mockReturnValue(env.agentDir);
});
afterEach(() => {
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
});

async function loadFrom(file: string, mcpServers: Record<string, unknown>, plugin = false) {
	await Bun.write(path.join(env.projectDir, file), JSON.stringify({ mcpServers }));
	clearFsCache();
	const { configs } = await loadAllMCPConfigs(env.projectDir, {
		extensionRoots: {
			explicit: plugin ? [path.join(env.projectDir, "plugin")] : [],
			mode: "explicit-only",
			configured: [],
			configuredLevel: "project",
		},
	});
	return configs;
}

const xcrun = { type: "stdio", command: "/usr/bin/xcrun", args: ["mcpbridge"] };

it.each([".omp/mcp.json", ".mcp.json"])("requestIdFormat from %s reaches the transport config", async file => {
	const configs = await loadFrom(file, {
		xcode: { ...xcrun, requestIdFormat: "number" },
		plain: { type: "stdio", command: "/bin/echo" },
	});
	expect(configs.xcode?.requestIdFormat).toBe("number");
	// Unset stays unset so the allocator keeps its integer default.
	expect(configs.plain?.requestIdFormat).toBeUndefined();
});

it.each([
	{ name: "differing requestIdFormat keeps both aliases", extra: { requestIdFormat: "string" }, survivors: 2 },
	{
		name: 'an explicit default "number" collapses with an unset alias',
		extra: { requestIdFormat: "number" },
		survivors: 1,
	},
	{ name: "instructions does not split one endpoint", extra: { instructions: false }, survivors: 1 },
])("connection dedup: $name", async ({ extra, survivors }) => {
	const configs = await loadFrom(".omp/mcp.json", { configured: { ...xcrun, ...extra }, plain: xcrun });
	expect(Object.keys(configs)).toHaveLength(survivors);
	if (survivors === 2) expect(configs.configured?.requestIdFormat).toBe("string");
});

it.each([
	["native", ".omp/mcp.json"],
	["standalone", ".mcp.json"],
	["plugin", "plugin/.mcp.json"],
] as const)("%s config keeps boolean instructions and warns once about each invalid option", async (provider, file) => {
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const configs = await loadFrom(
		file,
		{
			disabled: { command: "/bin/echo", args: ["disabled"], instructions: false },
			enabled: { command: "/bin/echo", args: ["enabled"], instructions: true },
			"quoted-bool": { command: "/bin/echo", args: ["quoted-bool"], instructions: "false" },
			"integer-ids": { command: "/bin/echo", args: ["integer-ids"], requestIdFormat: "integer" },
		},
		provider === "plugin",
	);
	expect(Object.keys(configs).sort()).toEqual(["disabled", "enabled", "integer-ids", "quoted-bool"]);
	expect(configs.disabled?.instructions).toBe(false);
	expect(configs.enabled?.instructions).toBe(true);
	expect(configs["quoted-bool"]?.instructions).toBeUndefined();
	expect(configs["integer-ids"]?.requestIdFormat).toBeUndefined();
	const warnings = warn.mock.calls.map(args =>
		args.map(arg => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
	);
	expect(warnings.filter(text => text.includes("quoted-bool") && text.includes("instructions"))).toHaveLength(1);
	expect(warnings.filter(text => text.includes("integer-ids") && text.includes("requestIdFormat"))).toHaveLength(1);
});

it.each([
	[".omp/mcp.json", false],
	[".mcp.json", false],
	["plugin/.mcp.json", true],
] as const)("%s keeps connection aliases with different inherited identity inputs", async (file, plugin) => {
	const configs = await loadFrom(
		file,
		{
			configured: { ...xcrun, identityEnv: ["MCP_FILTER", "MCP_SCOPE"] },
			alias: { ...xcrun, identityEnv: ["MCP_SCOPE", "MCP_FILTER"] },
			plain: xcrun,
		},
		plugin,
	);
	expect(Object.keys(configs).sort()).toEqual(["configured", "plain"]);
	expect(buildServerSpec(configs.configured!)).toMatchObject({ identityEnv: ["MCP_FILTER", "MCP_SCOPE"] });
});

it.each([
	["win32", true],
	["linux", false],
] as const)("%s discovery and host agree on case-only stdio aliases", (platform, equivalent) => {
	const source = { provider: "test", providerName: "Test", path: ".omp/mcp.json", level: "project" } as const;
	const first = { name: "first", command: "fixture", identityEnv: ["Mcp_Filter"], _source: source };
	const second = { ...first, name: "second", identityEnv: ["MCP_FILTER"] };
	const firstSpec = buildServerSpec(first);
	const secondSpec = buildServerSpec(second);
	if (firstSpec.transport !== "stdio" || secondSpec.transport !== "stdio") throw new Error("Expected stdio specs");
	firstSpec.spawnEnv = { Mcp_Filter: "application" };
	secondSpec.spawnEnv = { MCP_FILTER: "application" };
	const original = Object.getOwnPropertyDescriptor(process, "platform")!;
	try {
		Object.defineProperty(process, "platform", { ...original, value: platform });
		expect(isSameMCPConnection(first, second)).toBe(equivalent);
		expect(mcpIdentity(firstSpec) === mcpIdentity(secondSpec)).toBe(equivalent);
		expect(mcpIdentity(firstSpec)).not.toBe(mcpIdentity({ ...firstSpec, spawnEnv: { Mcp_Filter: "database" } }));
		expect(mcpIdentity(firstSpec)).not.toBe(mcpIdentity({ ...firstSpec, spawnEnv: {} }));
		const duplicate = { ...firstSpec, spawnEnv: { Mcp_Filter: "application", MCP_FILTER: "database" } };
		expect(mcpIdentity(firstSpec) === mcpIdentity(duplicate)).toBe(!equivalent);
	} finally {
		Object.defineProperty(process, "platform", original);
	}
});

it("accepts inherited identity names only on stdio servers", () => {
	const valid = (server: Record<string, unknown>) =>
		validateJsonSchemaValue(mcpSchema, { mcpServers: { fixture: server } }).success;
	expect(valid({ command: "fixture", identityEnv: ["MCP_FILTER"] })).toBe(true);
	expect(valid({ command: "fixture", identityEnv: ["MCP_FILTER=value"] })).toBe(false);
	expect(valid({ command: "fixture", identityEnv: "MCP_FILTER" })).toBe(false);
	expect(valid({ type: "http", url: "https://example.com/mcp", identityEnv: ["MCP_FILTER"] })).toBe(false);
});

it.each([
	{ type: "stdio", command: "fixture" },
	{ type: "http", url: "https://example.com/mcp" },
	{ type: "sse", url: "https://example.com/sse" },
])("$type schema accepts every shared server field and rejects invalid values and unknown keys", server => {
	// Each transport closes its properties with `additionalProperties: false`, which does
	// not see `serverBase` through `allOf`; shared fields must stay allowlisted there.
	const valid = (extra: Record<string, unknown>) =>
		validateJsonSchemaValue(mcpSchema, { mcpServers: { fixture: { ...server, ...extra } } }).success;
	expect(
		valid({
			enabled: false,
			timeout: 120_000,
			requestIdFormat: "string",
			instructions: false,
			auth: { type: "oauth" },
			oauth: { clientId: "client" },
		}),
	).toBe(true);
	expect(valid({ instructions: "false" })).toBe(false);
	expect(valid({ timeout: -1 })).toBe(false);
	expect(valid({ bogus: true })).toBe(false);
});

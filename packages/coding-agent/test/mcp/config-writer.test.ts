import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { validateJsonSchemaValue } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { TempDir } from "@oh-my-pi/pi-utils";
import mcpSchema from "../../src/config/mcp-schema.json" with { type: "json" };
import {
	addMCPServer,
	readDisabledServers,
	readMCPConfigFile,
	setServerDisabled,
	validateServerName,
} from "../../src/mcp/config-writer";

it.each([
	["normal_name-1.2", true],
	["cloudflare:cloudflare-api", true],
	["MaaS Slack", true],
	["team:demo East Coast", true],
	["a".repeat(100), true],
	["a".repeat(101), false],
	["", false],
	[" ", false],
	[" MaaS Slack", false],
	["MaaS Slack ", false],
	["MaaS  Slack", false],
	["MaaS\tSlack", false],
	["MaaS\n", false],
	["MaaS\u00a0Slack", false],
	["bad/name", false],
] as const)("the MCP config schema and writer agree on server name %j", (name, accepted) => {
	expect(validateServerName(name) === undefined).toBe(accepted);
	const config = { mcpServers: { [name]: { type: "stdio", command: "fixture" } } };
	expect(validateJsonSchemaValue(mcpSchema, config).success).toBe(accepted);
});

describe("config-writer mutations", () => {
	let dir: TempDir;
	let filePath: string;
	beforeEach(() => {
		dir = TempDir.createSync("omp-mcp-config-");
		filePath = path.join(dir.path(), "mcp.json");
	});
	afterEach(() => dir.remove());

	const serverNames = async (file: string) => Object.keys((await readMCPConfigFile(file)).mcpServers ?? {}).sort();

	it("preserves both servers when two adds race, including names with spaces (#11731)", async () => {
		await Promise.all([
			addMCPServer(filePath, "alpha", { type: "stdio", command: "a" }),
			addMCPServer(filePath, "MaaS Slack", { type: "stdio", command: "s" }),
		]);
		expect(await serverNames(filePath)).toEqual(["MaaS Slack", "alpha"]);
	});

	it("preserves both denylist edits when disable calls race", async () => {
		await Promise.all([setServerDisabled(filePath, "alpha", true), setServerDisabled(filePath, "bravo", true)]);
		expect((await readDisabledServers(filePath)).sort()).toEqual(["alpha", "bravo"]);
	});

	it("writes into a directory that does not exist yet", async () => {
		const nestedPath = path.join(dir.path(), "nested", "deep", "mcp.json");
		await addMCPServer(nestedPath, "alpha", { type: "stdio", command: "a" });
		expect(await serverNames(nestedPath)).toEqual(["alpha"]);
	});
});

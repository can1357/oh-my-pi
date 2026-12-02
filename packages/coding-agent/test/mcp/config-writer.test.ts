import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	addMCPServer,
	readDisabledServers,
	readMCPConfigFile,
	setServerDisabled,
	validateServerName,
} from "../../src/mcp/config-writer";

it("validateServerName accepts display labels with spaces (#11731) and colon names, rejecting the rest", () => {
	for (const ok of ["MaaS Slack", "cloudflare:cloudflare-api"]) expect(validateServerName(ok)).toBeUndefined();
	for (const bad of ["bad/name", "", " ", " MaaS Slack", "MaaS Slack ", "MaaS  Slack"]) {
		expect(validateServerName(bad)).toBeDefined();
	}
});

describe("config-writer mutations", () => {
	let dir: TempDir;
	let filePath: string;
	beforeEach(() => {
		dir = TempDir.createSync("@omp-mcp-config-");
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

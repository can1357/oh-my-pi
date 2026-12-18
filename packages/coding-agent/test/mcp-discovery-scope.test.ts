import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { useMcpConfigFixture } from "./helpers/Ucodingagen29";

const OTHER_PLATFORM: NodeJS.Platform = process.platform === "win32" ? "linux" : "win32";

describe("MCP discovery scope", () => {
	const dirs = useMcpConfigFixture();

	async function writeJson(file: string, value: unknown): Promise<void> {
		clearFsCache();
		await Bun.write(file, JSON.stringify(value, null, 2));
	}

	async function load(activate?: string, allowedServers?: readonly string[]) {
		const result = await loadAllMCPConfigs(dirs.project, {
			filterExa: false,
			includeLightpanda: false,
			activate,
			allowedServers,
		});
		return { connected: Object.keys(result.configs).sort(), result };
	}

	test("platforms: a server listed only for another OS is skipped and reported", async () => {
		await writeJson(path.join(dirs.agent, "mcp.json"), {
			mcpServers: {
				here: { command: "here-mcp", platforms: [process.platform] },
				elsewhere: { command: "elsewhere-mcp", platforms: [OTHER_PLATFORM], enabled: true },
				anywhere: { command: "anywhere-mcp" },
				typo: { command: "typo-mcp", platforms: ["windows"] },
			},
		});

		const { connected, result } = await load();

		expect(connected).toEqual(["anywhere", "here", "typo"]);
		expect(result.dropped?.elsewhere).toMatchObject({
			kind: "platform",
			source: { path: path.join(dirs.agent, "mcp.json") },
		});
	});

	test("platforms: an enable by name outranks the skip", async () => {
		await writeJson(path.join(dirs.agent, "mcp.json"), {
			mcpServers: {
				forced: { command: "forced-mcp", platforms: [OTHER_PLATFORM] },
				activated: { command: "activated-mcp", platforms: [OTHER_PLATFORM] },
			},
			enabledServers: ["forced"],
		});

		const { connected, result } = await load("activated");

		expect(connected).toEqual(["activated", "forced"]);
		expect(result.dropped).toBeUndefined();
	});

	test("allowedServers loads only the named servers from every source", async () => {
		const allowed = ["alpha", "project"];
		await writeJson(path.join(dirs.agent, "mcp.json"), {
			mcpServers: { alpha: { command: "alpha-mcp" }, beta: { command: "beta-mcp" } },
		});
		await writeJson(path.join(dirs.project, ".mcp.json"), {
			mcpServers: { project: { command: "project-mcp" }, other: { command: "other-mcp" } },
		});

		expect((await load(undefined, allowed)).connected).toEqual(["alpha", "project"]);
		// An explicit activation by name still reaches a server outside the list.
		expect((await load("beta", allowed)).connected).toEqual(["alpha", "beta", "project"]);

		expect((await load(undefined, [])).connected).toEqual(["alpha", "beta", "other", "project"]);
		expect((await load()).connected).toEqual(["alpha", "beta", "other", "project"]);
	});
});

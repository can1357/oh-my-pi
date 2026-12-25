import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SourceMeta } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { findMcpServerForAuth } from "@oh-my-pi/pi-coding-agent/mcp/oauth-reauth";
import { collectMcpServerNames } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import {
	getConfigRootDir,
	getMCPConfigPath,
	getProjectDir,
	removeWithRetries,
	setAgentDir,
	setProjectDir,
} from "@oh-my-pi/pi-utils";

const originalProjectDir = getProjectDir();
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

function restoreAgentDir(): void {
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
		process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		Bun.env.PI_CODING_AGENT_DIR = originalAgentDir;
		return;
	}
	setAgentDir(fallbackAgentDir);
	delete process.env.PI_CODING_AGENT_DIR;
	delete Bun.env.PI_CODING_AGENT_DIR;
}

/** Fake ctx carrying only the mcpManager surface `collectMcpServerNames` reads. */
function createFakeCtx(
	discoveredNames: readonly string[],
	droppedNames: readonly string[] = [],
): InteractiveModeContext {
	const mcpManager = {
		getAllServerNames: vi.fn((): string[] => [...discoveredNames]),
		getBuiltinDrops: vi.fn(() => new Map(droppedNames.map(name => [name, { reason: "replaced" }]))),
		getSource: vi.fn((): SourceMeta | undefined => undefined),
		getConnectionStatus: vi.fn(() => "connected" as const),
	};
	return { mcpManager, settings: Settings.isolated() } as never as InteractiveModeContext;
}

function mcpCommand(discoveredNames: readonly string[] = [], droppedNames: readonly string[] = []) {
	const mcp = buildTuiBuiltinSlashCommands({ ctx: createFakeCtx(discoveredNames, droppedNames) }).find(
		c => c.name === "mcp",
	);
	const complete = mcp?.getArgumentCompletions;
	if (!complete) throw new Error("expected /mcp command with getArgumentCompletions");
	return {
		complete,
		labels: async (input: string) => (await complete(input))?.map(item => item.label) ?? null,
	};
}

describe("MCP server-name autocomplete", () => {
	let projectDir = "";
	let agentDir = "";

	const writeRaw = (scope: "user" | "project", value: unknown) =>
		Bun.write(getMCPConfigPath(scope, projectDir), `${JSON.stringify(value, null, 2)}\n`);
	const writeConfig = (scope: "user" | "project", mcpServers: Record<string, MCPServerConfig>) =>
		writeRaw(scope, { mcpServers });

	beforeEach(async () => {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-autocomplete-project-"));
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-autocomplete-agent-"));
		setProjectDir(projectDir);
		setAgentDir(agentDir);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setProjectDir(originalProjectDir);
		restoreAgentDir();
		await removeWithRetries(projectDir);
		await removeWithRetries(agentDir);
	});

	test("collectMcpServerNames unions config and discovered names, including disabled ones, unless configs are preloaded", async () => {
		await writeConfig("user", {
			"user-enabled": { type: "stdio", command: "user-one" },
			"user-disabled": { type: "stdio", command: "user-two", enabled: false },
		});
		await writeConfig("project", { "project-server": { type: "stdio", command: "project-one" } });
		const ctx = createFakeCtx(["project-server", "runtime-discovered"]);

		expect(await collectMcpServerNames(ctx)).toEqual([
			"project-server",
			"runtime-discovered",
			"user-disabled",
			"user-enabled",
		]);
		// Preloaded configs replace what is on disk.
		expect(
			await collectMcpServerNames(ctx, {
				userConfig: { mcpServers: { "override-server": { type: "stdio", command: "override" } } },
				projectConfig: { mcpServers: {} },
			}),
		).toEqual(["override-server", "project-server", "runtime-discovered"]);
	});

	test("/mcp completes subcommands, then server names filtered by prefix, and nothing for add", async () => {
		await writeConfig("user", {
			"my-server": { type: "stdio", command: "one" },
			"my-other": { type: "stdio", command: "two" },
			"other-server": { type: "stdio", command: "three" },
		});
		const { complete, labels } = mcpCommand();

		expect(await labels("en")).toEqual(["enable"]);
		expect((await labels("enable "))?.sort()).toEqual(["my-other", "my-server", "other-server"]);
		const filtered = await complete("enable my-s");
		expect(filtered?.map(item => item.label)).toEqual(["my-server"]);
		expect(filtered?.[0]?.value).toBe("enable my-server ");
		expect(await complete("add ")).toBeNull();
	});

	test.each([
		{
			// A /mcp disable'd third-party server lives only in disabledServers and is no longer
			// reported by the manager, so subcommands that need it resolvable must not offer it.
			name: "a disabled-only discovered name",
			user: { mcpServers: {}, disabledServers: ["discovered-disabled"] },
			dropped: [],
			offered: [
				["enable", ["discovered-disabled"]],
				["disable", ["discovered-disabled"]],
			],
			absent: ["test", "reconnect", "reauth", "unauth"],
		},
		{
			name: "a server a built-in transform dropped",
			user: { mcpServers: {} },
			dropped: ["codex-repl"],
			offered: [["enable", ["codex-repl"]]],
			absent: ["test", "reconnect"],
		},
		{
			name: "a disabled configured server",
			user: { mcpServers: { disabled: { type: "stdio", command: "disabled", enabled: false } } },
			dropped: [],
			offered: [
				["enable", ["disabled"]],
				["disable", ["disabled"]],
				["unauth", ["disabled"]],
			],
			absent: ["test", "reconnect", "reauth"],
		},
		{
			name: "a configured server the user's disabledServers turns off",
			user: { mcpServers: { denied: { type: "stdio", command: "denied" } }, disabledServers: ["denied"] },
			dropped: [],
			offered: [["enable", ["denied"]]],
			absent: ["test", "reconnect", "reauth"],
		},
	])("/mcp offers $name only to subcommands that can accept it", async ({ user, dropped, offered, absent }) => {
		await writeRaw("user", user);
		await writeConfig("project", {});
		const { complete, labels } = mcpCommand([], dropped);

		for (const [sub, expected] of offered) expect(await labels(`${sub} `)).toEqual([...expected]);
		for (const sub of absent) expect(await complete(`${sub} `)).toBeNull();
	});

	test("/mcp offers a server enabledServers turns on to subcommands that need it enabled", async () => {
		await writeRaw("user", {
			mcpServers: { forced: { type: "stdio", command: "forced", enabled: false } },
			enabledServers: ["forced"],
		});
		const { labels } = mcpCommand();
		for (const sub of ["test", "reconnect", "reauth"]) expect(await labels(`${sub} `)).toEqual(["forced"]);
	});

	test("/mcp test and reauth refuse only the servers the user's lists leave off", async () => {
		await writeRaw("user", {
			mcpServers: {
				forced: { type: "stdio", command: "forced", enabled: false },
				denied: { type: "stdio", command: "denied" },
				off: { type: "stdio", command: "off", enabled: false },
			},
			enabledServers: ["forced"],
			disabledServers: ["denied"],
		});
		const refused = async (name: string) => (await findMcpServerForAuth(name, projectDir))?.disabled;
		expect([await refused("forced"), await refused("denied"), await refused("off")]).toEqual([false, true, true]);
	});

	test("/mcp completions return null instead of throwing when a config file is malformed", async () => {
		await Bun.write(getMCPConfigPath("user", projectDir), "{ not valid json");
		await expect(mcpCommand().complete("enable ")).resolves.toBeNull();
	});

	test("/mcp remove only offers config-file names, tagging user-only ones with --scope user", async () => {
		await writeConfig("user", { "user-only": { type: "stdio", command: "one" } });
		await writeConfig("project", { "project-only": { type: "stdio", command: "two" } });
		const matches = await mcpCommand(["discovered-only"]).complete("remove ");

		expect(matches?.map(item => [item.label, item.value])).toEqual([
			["project-only", "remove project-only "],
			["user-only (user)", "remove user-only --scope user "],
		]);
	});
});

import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	builtinLightpandaMcpServer,
	type LoadMCPConfigsOptions,
	loadAllMCPConfigs,
	type McpServerOverrideLists,
} from "@oh-my-pi/pi-coding-agent/mcp/config";
import "@oh-my-pi/pi-coding-agent/discovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useMcpConfigFixture } from "../helpers/Ucodingagen29";

const EMPTY_LISTS: McpServerOverrideLists = { disabledServers: new Set(), enabledServers: new Set() };
const options = (overrides: Partial<LoadMCPConfigsOptions> = {}): LoadMCPConfigsOptions => overrides;

async function createLightpandaBin(): Promise<{ root: TempDir; executable: string }> {
	const root = TempDir.createSync("lp-mcp-");
	const binDir = root.join("bin");
	await fs.mkdir(binDir);
	const executable = path.join(binDir, "lightpanda");
	await Bun.write(executable, "#!/bin/sh\n");
	await fs.chmod(executable, 0o755);
	return { root, executable };
}

describe("builtinLightpandaMcpServer", () => {
	it("returns null when the executable is not on PATH", () => {
		expect(builtinLightpandaMcpServer(options(), EMPTY_LISTS, "/nonexistent")).toBeNull();
	});

	it("contributes a stdio config with an isolated scrubbed env when installed", async () => {
		const { root, executable } = await createLightpandaBin();
		try {
			const server = builtinLightpandaMcpServer(options(), EMPTY_LISTS, root.join("bin"));
			expect(server).toMatchObject({
				type: "stdio",
				command: executable,
				args: ["mcp", "--tools", "goto,tree,click"],
				inheritEnv: false,
			});
			// The child gets a scrubbed env, never session credentials or proxy settings.
			expect(server?.env?.LIGHTPANDA_DISABLE_TELEMETRY).toBe("true");
			expect(server?.env?.HTTP_PROXY).toBeUndefined();
			expect(server?.env?.OPENAI_API_KEY).toBeUndefined();
			expect(server?.env?.PATH).toBeUndefined();
		} finally {
			root.remove();
		}
	});

	it("respects the user's disabledServers list", async () => {
		const { root } = await createLightpandaBin();
		try {
			const lists: McpServerOverrideLists = {
				disabledServers: new Set(["lightpanda"]),
				enabledServers: new Set(),
			};
			expect(builtinLightpandaMcpServer(options(), lists, root.join("bin"))).toBeNull();
			expect(
				builtinLightpandaMcpServer(options({ activate: "lightpanda" }), lists, root.join("bin")),
			).not.toBeNull();
		} finally {
			root.remove();
		}
	});

	it("honors the session allow-list unless the server is explicitly activated", async () => {
		const { root } = await createLightpandaBin();
		try {
			const pathEnv = root.join("bin");
			expect(builtinLightpandaMcpServer(options({ allowedServers: ["other"] }), EMPTY_LISTS, pathEnv)).toBeNull();
			expect(
				builtinLightpandaMcpServer(
					options({ allowedServers: ["other"], activate: "lightpanda" }),
					EMPTY_LISTS,
					pathEnv,
				),
			).not.toBeNull();
		} finally {
			root.remove();
		}
	});

	it("does not consider the server disabled when lists are empty", async () => {
		const { root } = await createLightpandaBin();
		try {
			expect(builtinLightpandaMcpServer(options(), EMPTY_LISTS, root.join("bin"))).not.toBeNull();
		} finally {
			root.remove();
		}
	});
});

describe("loadAllMCPConfigs built-in Lightpanda", () => {
	const dirs = useMcpConfigFixture();

	async function withPath<T>(pathValue: string, run: () => Promise<T>): Promise<T> {
		const previous = process.env.PATH;
		process.env.PATH = pathValue;
		try {
			return await run();
		} finally {
			if (previous === undefined) delete process.env.PATH;
			else process.env.PATH = previous;
		}
	}

	it("contributes the native built-in when the executable is on PATH", async () => {
		const { root, executable } = await createLightpandaBin();
		try {
			const result = await withPath(root.join("bin"), () => loadAllMCPConfigs(dirs.project, { filterExa: false }));
			expect(result.configs.lightpanda).toMatchObject({
				type: "stdio",
				command: executable,
				args: ["mcp", "--tools", "goto,tree,click"],
				inheritEnv: false,
			});
			expect(result.sources.lightpanda).toMatchObject({
				provider: "native",
				providerName: "OMP",
				path: "<builtin:lightpanda>",
				level: "native",
			});
		} finally {
			root.remove();
		}
	});

	it("omits the built-in when includeLightpanda is false", async () => {
		const { root } = await createLightpandaBin();
		try {
			const result = await withPath(root.join("bin"), () =>
				loadAllMCPConfigs(dirs.project, { filterExa: false, includeLightpanda: false }),
			);
			expect(result.configs.lightpanda).toBeUndefined();
		} finally {
			root.remove();
		}
	});

	it("lets an explicitly configured lightpanda server win over the built-in", async () => {
		const { root } = await createLightpandaBin();
		try {
			await fs.mkdir(path.join(dirs.project, ".omp"), { recursive: true });
			await Bun.write(
				path.join(dirs.project, ".omp", "mcp.json"),
				JSON.stringify({
					mcpServers: {
						lightpanda: { type: "stdio", command: "custom-lightpanda", args: ["--custom"] },
					},
				}),
			);
			const result = await withPath(root.join("bin"), () => loadAllMCPConfigs(dirs.project, { filterExa: false }));
			expect(result.configs.lightpanda).toMatchObject({
				type: "stdio",
				command: "custom-lightpanda",
				args: ["--custom"],
			});
			expect(result.sources.lightpanda?.level).toBe("project");
		} finally {
			root.remove();
		}
	});
});

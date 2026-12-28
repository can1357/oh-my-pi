import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { closeExtensionParseCacheForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import type { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import {
	getAgentDir,
	getMCPConfigPath,
	getProjectDir,
	removeSyncWithRetries,
	setAgentDir,
	setProjectDir,
} from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const mcpFixture = path.join(import.meta.dir, "fixtures", "readiness-mcp.ts");

async function writeProject(root: string, label: string): Promise<void> {
	const omp = path.join(root, ".omp");
	const result = (value: string) => `({ content: [{ type: "text", text: ${value} }] })`;
	await Promise.all([
		Bun.write(
			path.join(omp, "agents", `${label}.md`),
			`---\nname: ${label}-agent\ndescription: ${label} project agent\n---\nHandle the assigned task.\n`,
		),
		Bun.write(
			path.join(omp, "extensions", `${label}.ts`),
			`export default pi => pi.registerTool({
			name: "${label}_ext_tool", label: "Extension", description: "Project extension",
			parameters: pi.typebox.Type.Object({}), execute: async () => ${result('"ok"')},
		});`,
		),
		Bun.write(
			path.join(omp, "tools", `${label}.ts`),
			`export default api => ({
			name: "${label}_custom_tool", description: "Project custom tool bound to " + api.cwd,
			parameters: api.typebox.Type.Object({}), execute: async () => ${result("api.cwd")},
		});`,
		),
		Bun.write(
			getMCPConfigPath("project", root),
			JSON.stringify({
				mcpServers: {
					[label]: { type: "stdio", command: process.execPath, args: [mcpFixture], env: { SRV_NAME: label } },
				},
			}),
		),
	]);
}

describe("/move re-scopes project-discovered capabilities", () => {
	const tempDirs: string[] = [];
	const originalProjectDir = getProjectDir();
	const originalAgentDir = getAgentDir();
	let daemon: IsolatedDaemon | undefined;

	// dispose() waits up to 10 s for the daemon to exit; without --timeout, Bun gives a hook only 5 s.
	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			await daemon?.dispose();
		} finally {
			daemon = undefined;
			setProjectDir(originalProjectDir);
			setAgentDir(originalAgentDir);
			AgentStorage.close();
			// Extensions loaded under the test home opened its parse cache there.
			closeExtensionParseCacheForTests();
			for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		}
	}, 15_000);

	it("swaps agents, extensions, custom tools, and MCP servers to the destination and back", async () => {
		const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-move-project-scope-")));
		tempDirs.push(tempDir);
		const cwdA = path.join(tempDir, "alpha");
		const cwdB = path.join(tempDir, "beta");
		// MCP discovery also reads the machine's own config under the home directory (the plugins
		// installed in ~/.omp/plugins, among others): a test-local home keeps their servers out.
		// Set it before setAgentDir, which reads the home for omp's other paths (its caches, among others).
		const home = path.join(tempDir, "home");
		fs.mkdirSync(home);
		spyOn(os, "homedir").mockReturnValue(home);
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		setAgentDir(agentDir);
		// Shared MCP servers run in an omp daemon: a daemon of the test's own keeps the user's daemon out.
		daemon = await IsolatedDaemon.create();
		await Promise.all([writeProject(cwdA, "alpha"), writeProject(cwdB, "beta")]);
		setProjectDir(cwdA);

		const authStorage = createInMemoryAuthStorage();
		const settings = await Settings.loadIsolated({ cwd: cwdA, agentDir });
		const sessionManager = SessionManager.create(cwdA, SessionManager.getDefaultSessionDir(cwdA, agentDir));
		let session: AgentSession | undefined;
		let mcpManager: MCPManager | undefined;
		try {
			({ session, mcpManager } = await createAgentSession({
				cwd: cwdA,
				agentDir,
				sessionManager,
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
					cacheDbPath: ":memory:",
				}),
				settings,
				model: getBundledModel("openai", "gpt-4o-mini"),
				toolNames: ["read", "task"],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
			}));
			const live = session;
			const manager = mcpManager!;
			const tools = () => live.getAllToolNames();
			const hasMcpProbe = (label: string) => tools().some(name => name.endsWith(`${label}_marker`));
			const taskDescription = () => live.getToolByName("task")?.description ?? "";
			// MCP servers connect in the background, after the startup window and after `/move`'s reload,
			// so the test waits for those connects themselves, with no deadline of its own: its verdict is
			// what connected, not whether a loaded machine started a server within some time.
			const reloads = spyOn(live, "reloadMCPServers");
			// The MCP wait comes back in an object (an async function adopts a returned promise): the checks of
			// what `/move` completes itself run as soon as it returns, and only the MCP checks wait.
			const move = async (target: string, from: string) => {
				const before = reloads.mock.results.length;
				const output: string[] = [];
				await executeAcpBuiltinSlashCommand(`/move ${target}`, {
					session: live,
					sessionManager,
					settings,
					cwd: from,
					output: text => {
						output.push(text);
					},
					refreshCommands: () => {},
					reloadPlugins: async () => {},
				});
				// The MCP reload this move started. A reload that threw fails the test with its own error.
				const reload = reloads.mock.results[before];
				if (reload?.type === "throw") throw reload.value;
				expect(output.join("\n")).toContain("Moved to ");
				// `/move` starts one MCP reload; its servers may still be connecting when `/move` returns.
				expect(reloads).toHaveBeenCalledTimes(before + 1);
				if (reload?.type !== "return") throw new Error("/move returned before its MCP reload did");
				return { mcpSettled: reload.value.then(() => manager.waitForStartup(0)) };
			};

			function expectProject(label: string, previous?: string) {
				const names = [`${label}_ext_tool`, `${label}_custom_tool`];
				expect(tools()).toEqual(expect.arrayContaining(names));
				expect(taskDescription()).toContain(`${label}-agent`);
				if (previous) {
					for (const name of [`${previous}_ext_tool`, `${previous}_custom_tool`])
						expect(tools()).not.toContain(name);
					expect(taskDescription()).not.toContain(`${previous}-agent`);
					expect(live.getEnabledToolNames()).toEqual(expect.arrayContaining(names));
				}
			}

			expectProject("alpha");
			expect((await manager.waitForStartup(0)).failed).toEqual([]);
			expect(hasMcpProbe("alpha")).toBe(true);
			for (const [target, label, from, previous] of [
				[cwdB, "beta", cwdA, "alpha"],
				[cwdA, "alpha", cwdB, "beta"],
			]) {
				const { mcpSettled } = await move(target, from);
				expect(sessionManager.getCwd()).toBe(target);
				expectProject(label, previous);
				const result = await live.getToolByName(`${label}_custom_tool`)!.execute("move-probe", {});
				expect(result.content).toEqual([{ type: "text", text: target }]);
				expect((await mcpSettled).failed).toEqual([]);
				expect(hasMcpProbe(label)).toBe(true);
				expect(hasMcpProbe(previous)).toBe(false);
			}
		} finally {
			await session?.dispose();
			authStorage.close();
		}
	}, 60_000);
});

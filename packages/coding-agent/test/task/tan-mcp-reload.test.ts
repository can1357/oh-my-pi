/**
 * A `/tan` clone follows its parent's MCP servers with MCP itself disabled. While the parent's
 * `/mcp reload` reconnects a server, the clone must not hear that the server's eval namespace is gone.
 */
import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { reconnectMCPServers } from "@oh-my-pi/pi-coding-agent/mcp/reload";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const FIXTURE_PATH = path.join(import.meta.dir, "..", "fixtures", "many-tools-mcp.ts");
const model = getBundledModel("muse-code", "muse-spark-1.3-contributor");

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

it("tells a /tan clone a namespace is gone only once the reloading server is, not while it reconnects", async () => {
	using dir = TempDir.createSync("omp-tan-mcp-reload-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("muse-code", "test-key");
	const sessions: AgentSession[] = [];
	const configsRequested = Promise.withResolvers<void>();
	const configsReleased = Promise.withResolvers<void>();
	const manager = new MCPManager(dir.path(), async () => {
		configsRequested.resolve();
		await configsReleased.promise;
		// Never answers within the test: the server stays `connecting`.
		const args = [FIXTURE_PATH, "--delay", "600000"];
		return { configs: { github: { type: "stdio", command: process.execPath, args } }, sources: {}, exaApiKeys: [] };
	});

	let clone: AgentSession | undefined;
	let reload: Promise<unknown> | undefined;
	/** Whether each of the clone's requests told it that `github` is gone. */
	const toldGone: boolean[] = [];
	const mock = createMockModel({
		provider: model.provider,
		id: model.id,
		handler: async context => {
			const usage = { input: 1, cacheRead: 100 };
			if (!clone) return { content: ["ok"], usage };
			toldGone.push(/No longer available[^\n]*github/.test(JSON.stringify(context.messages)));
			switch (toldGone.length) {
				case 1:
					expect(clone.getEvalPreludes()).toContainEqual(expect.objectContaining({ name: "github" }));
					// The reload dropped the server and is still reading which servers to connect.
					reload = reconnectMCPServers(
						manager,
						{ setMCPPromptCommands: () => {}, refreshMCPTools: async () => {} },
						{ startupTimeoutMs: 1 },
					);
					await configsRequested.promise;
					await clone.runToolRegistryMutation(async () => undefined);
					expect(clone.getEvalPreludes()).not.toContainEqual(expect.objectContaining({ name: "github" }));
					break;
				case 2:
					configsReleased.resolve();
					await reload;
					expect(manager.getConnectionStatus("github")).toBe("connecting");
					break;
				case 3:
					await manager.disconnectServer("github");
					break;
				default:
					return { content: ["Done."], usage };
			}
			return { content: [{ type: "toolCall", name: "missing_tool", arguments: {} }], usage };
		},
	});
	const realStreamFactory = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
		realStreamFactory(settings, mock.stream, slow),
	);
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		// An open assignment todo would add reminder turns to the clone's run.
		"todo.enabled": false,
	});
	try {
		await manager.connectServers(
			{ github: { type: "stdio", command: process.execPath, args: [FIXTURE_PATH] } },
			{},
			undefined,
			0,
		);
		const { session: parent } = await sdk.createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage: auth,
			model,
			settings,
			hasUI: true,
			sessionManager: SessionManager.create(dir.path(), dir.join("parent")),
			disableExtensionDiscovery: true,
			skipPythonPreflight: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			rules: [],
			mcpManager: manager,
			mcpTools: manager.getTools(),
			enableLsp: false,
		});
		sessions.push(parent);
		await parent.prompt("Look around.");

		const realCreate = sdk.createAgentSession;
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			const created = await realCreate(options);
			sessions.push(created.session);
			clone = created.session;
			return created;
		});
		const jobs = parent.asyncJobManager;
		if (!jobs) throw new Error("Missing async job manager");
		let runJob: (() => Promise<unknown>) | undefined;
		vi.spyOn(jobs, "register").mockImplementation((_type, _label, run) => {
			runJob = () =>
				run({
					jobId: "tan-test",
					signal: new AbortController().signal,
					reportProgress: async () => {},
					markRunning: () => {},
				});
			return "tan-test";
		});
		const context = {
			session: parent,
			sessionManager: parent.sessionManager,
			mcpManager: manager,
			showHookConfirm: async () => true,
			rebuildChatFromMessages: () => {},
			settings,
			showError: (message: string) => {
				throw new Error(message);
			},
			showWarning: () => {},
			dispatchTangent: () => ({ start: () => {}, [Symbol.dispose]: () => {} }),
			showStatus: () => {},
		} as unknown as InteractiveModeContext;
		await new TanCommandController(context).start("Check the deploy host");
		if (!runJob) throw new Error("Tan did not register its job");
		await runJob();

		expect(toldGone).toEqual([false, false, false, true]);
	} finally {
		configsReleased.resolve();
		await Promise.all(sessions.map(session => session.dispose()));
		await manager.disconnectAll();
		auth.close();
	}
}, 30_000);

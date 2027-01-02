/**
 * A `/tan` clone runs the parent's extensions in its own runtime. That runtime must be started before the
 * clone's request: until then every `pi.*` action throws, and one thrown from an un-awaited handler ends omp.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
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
import { LEAN_STARTUP } from "../helpers/sdk-lean-session";

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

it("starts the clone's extensions, and finishes what they start, before the clone's request", async () => {
	using dir = TempDir.createSync("omp-tan-extension-runtime-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("openai", "test-key");
	const sessions: AgentSession[] = [];
	const requests: Array<{ tools: string[]; messages: string }> = [];
	const mock = createMockModel({ handler: { content: [{ type: "text", text: "Done." }] } });
	const realStreamFactory = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
		realStreamFactory(
			settings,
			(model, context, options) => {
				requests.push({
					tools: (context.tools ?? []).map(tool => tool.name),
					messages: JSON.stringify(context.messages),
				});
				return mock.stream(model, context, options);
			},
			slow,
		),
	);

	const toolsSeen: Array<string[] | Error> = [];
	const extension: ExtensionFactory = pi => {
		pi.on("session_start", async (_event, ctx) => {
			if (ctx.agent?.kind !== "sub") return;
			await pi.setActiveTools(pi.getActiveTools().filter(name => name !== "bash"));
			pi.sendMessage(
				{ customType: "clone-setup", content: "extension setup turn", display: false },
				{ triggerTurn: true },
			);
		});
		pi.on("agent_start", (_event, ctx) => {
			if (ctx.agent?.kind !== "sub") return;
			try {
				toolsSeen.push(pi.getActiveTools());
			} catch (error) {
				toolsSeen.push(error as Error);
			}
		});
	};

	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
	});
	try {
		const { session: parent } = await sdk.createAgentSession({
			...LEAN_STARTUP,
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage: auth,
			model: getBundledModel("openai", "gpt-4o-mini"),
			settings,
			toolNames: ["read", "bash"],
			extensions: [extension],
			sessionManager: SessionManager.create(dir.path(), dir.join("parent")),
		});
		sessions.push(parent);
		// The clone's name comes from a model call whose retries would only slow the test down.
		vi.spyOn(parent, "generateTitle").mockResolvedValue(null);
		const realCreate = sdk.createAgentSession;
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			const created = await realCreate(options);
			sessions.push(created.session);
			return created;
		});
		const manager = parent.asyncJobManager;
		if (!manager) throw new Error("Missing async job manager");
		let runJob: (() => Promise<unknown>) | undefined;
		vi.spyOn(manager, "register").mockImplementation((_type, _label, run) => {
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
			settings,
			showError: (message: string) => {
				throw new Error(message);
			},
			showStatus: () => {},
		} as unknown as InteractiveModeContext;
		await new TanCommandController(context).start("Check the deploy host");
		if (!runJob) throw new Error("Tan did not register its job");
		const requestsBeforeClone = requests.length;
		await runJob();

		const [setup, request] = requests.slice(requestsBeforeClone);
		// One `agent_start` for the extension's own turn, one for the clone's request.
		expect(toolsSeen).toEqual([expect.arrayContaining(["read"]), expect.arrayContaining(["read"])]);
		expect(setup?.messages).toContain("extension setup turn");
		expect(setup?.messages).not.toContain("Check the deploy host");
		expect(request?.messages).toContain("Check the deploy host");
		expect(request?.tools).toContain("read");
		expect(request?.tools).not.toContain("bash");
	} finally {
		await Promise.all(sessions.map(session => session.dispose()));
		auth.close();
	}
}, 30_000);

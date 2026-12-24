/**
 * Persistent bash shells live in a process-global map keyed by the agent
 * session. Disposing a session (a subagent parking) must drop its shells:
 * otherwise every subagent ever spawned keeps a native shell for the life of
 * the process, and a revived subagent silently inherits the old shell state.
 */
import { expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "ParkedShell";
const MOCK_API_SOURCE = "test/parked-subagent-shell-release";
const CHECK_PROMPT = "check the shell";

const workspace = useMockWorkspace("omp-parked-shell-", MOCK_API_SOURCE);

it("releases a parked subagent's persistent shell so a revive starts a fresh one", async () => {
	const cwd = workspace.join("home", "work");
	const artifactsDir = workspace.join("artifacts");

	let checked: string | undefined;
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
	// First prompt: export a marker into the persistent shell, then yield. After the revive,
	// CHECK_PROMPT: echo the marker back, record what the shell answered, then yield.
	const mock = createMockModel({
		handler: context => {
			if (!(context.tools ?? []).some(tool => tool.name === "yield")) return { content: ["label"] };
			const checkIndex = context.messages.findLastIndex(
				message => message.role === "user" && JSON.stringify(message.content).includes(CHECK_PROMPT),
			);
			const bashResults = context.messages
				.slice(Math.max(checkIndex, 0))
				.filter(message => message.role === "toolResult" && message.toolName === "bash");
			if (bashResults.length === 0) {
				const command = checkIndex >= 0 ? "printenv PARK_MARK || echo mark-unset" : "export PARK_MARK=kept";
				return { content: [{ type: "toolCall", name: "bash", arguments: { command } }] };
			}
			if (checkIndex >= 0) checked = JSON.stringify(bashResults[0].content);
			return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] };
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);

	try {
		const result = await runSubprocess({
			outputSchema: {},
			cwd,
			artifactsDir,
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read", "bash"], source: "bundled" },
			task: "report done",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				"todo.enabled": false,
				modelRoles: { default: "mock/mock-model" },
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode).toBe(0);

		await AgentLifecycleManager.global().park(AGENT_ID);
		const revived = await AgentLifecycleManager.global().ensureLive(AGENT_ID);
		await revived.prompt(CHECK_PROMPT);
		expect(checked).toContain("mark-unset");
		expect(checked).not.toContain("kept");
	} finally {
		mock.reset();
		authStorage.close();
	}
}, 20_000);

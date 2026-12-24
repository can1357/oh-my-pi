import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveAgentModelSelection } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { taskAgent } from "../helpers/ucodingagen9";

const source = "test/subagent-disabled-role";
const TEST_KEY = "test-only-key";

// A task whose agent names the role `review`, every model of which is on a disabled provider, runs on its parent's
// model, as before: the role's own fallback chain serves only an explicit `--model review` or an SDK caller's role.
// That holds for the bare name `review`, which the spawn passes on unexpanded, as for `@review`.
test.each(["@review", "review"])(
	"a task naming %s, whose model is on a disabled provider, runs on its parent's model",
	async selector => {
		await using dir = await TempDir.create("subagent-disabled-role-");
		const oldHome = process.env.HOME;
		const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
		const home = dir.join("home");
		const cwd = dir.join("home", "work");
		await fs.mkdir(cwd, { recursive: true });
		process.env.HOME = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(dir.join("home", ".omp", "agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registerMockApi(source);
		const authStorage = createInMemoryAuthStorage();
		try {
			const parentSelector = "parent/parent-model";
			const settings = Settings.isolated({
				modelRoles: { default: parentSelector, review: "litprov/lit-router" },
				disabledProviders: ["litprov"],
				"retry.fallbackChains": { review: ["fallback/fallback-model"] },
				"retry.fallbackRevertPolicy": "never",
				"retry.usageAwareFallback": false,
				"task.agentIdleTtlMs": 0,
				"compaction.enabled": false,
				"todo.enabled": false,
				"advisor.enabled": false,
			});
			const handler = () => ({ content: ["child answer"] });
			const parent = createMockModel({ provider: "parent", id: "parent-model", handler });
			const fallback = createMockModel({ provider: "fallback", id: "fallback-model", handler });
			const disabled = createMockModel({ provider: "litprov", id: "lit-router", handler });
			for (const model of [parent, fallback, disabled]) authStorage.keys.setRuntime(model.provider, TEST_KEY);
			const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
			vi.spyOn(modelRegistry, "getAll").mockReturnValue([parent, fallback, disabled]);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([parent, fallback]);
			vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
				[parent, fallback].find(model => model.provider === provider && model.id === id),
			);
			const agent = { ...taskAgent, name: "review-worker", model: [selector], tools: ["read"] };
			const selection = resolveAgentModelSelection({ agentModel: agent.model, settings });
			const result = await runSubprocess({
				cwd,
				agent,
				task: "Say child answer.",
				index: 0,
				id: selector.startsWith("@") ? "PrefixedRoleTask" : "BareRoleTask",
				modelOverride: selection.patterns,
				modelRole: selection.role,
				parentActiveModelPattern: parentSelector,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			expect({
				model: result.resolvedModel,
				exitCode: result.exitCode,
				parentCalls: parent.calls.length > 0,
				fallbackCalls: fallback.calls.length,
				disabledCalls: disabled.calls.length,
			}).toEqual({ model: parentSelector, exitCode: 0, parentCalls: true, fallbackCalls: 0, disabledCalls: 0 });
		} finally {
			await AgentLifecycleManager.global().dispose();
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			unregisterCustomApis(source);
			vi.restoreAllMocks();
			if (oldHome === undefined) delete process.env.HOME;
			else process.env.HOME = oldHome;
			if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
			__resetDirsFromEnvForTests();
			AgentStorage.close();
			closeModelCache();
			authStorage.close();
		}
	},
	35_000,
);

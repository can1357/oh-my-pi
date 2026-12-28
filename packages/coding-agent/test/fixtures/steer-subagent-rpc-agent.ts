import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// Real RPC mode over a main session with one running subagent, "Worker", whose transcript is on disk.
// Every model call answers "ok".
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const open = (sessionManager: SessionManager) =>
	new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			streamFn: createMockModel({ handler: { content: ["ok"] } }).stream,
		}),
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
	});

const workerManager = SessionManager.create(cwd, cwd);
const sessionFile = workerManager.getSessionFile();
if (!sessionFile) throw new Error("the worker needs a session file");
AgentRegistry.global().register({
	id: "Worker",
	displayName: "Worker",
	kind: "sub",
	session: open(workerManager),
	sessionFile,
	status: "running",
});
const subagentEventBus = new EventBus();
const running = runRpcMode(open(SessionManager.inMemory(cwd)), { subagentEventBus });
subagentEventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
	id: "Worker",
	index: 0,
	agent: "task",
	agentSource: "bundled",
	status: "started",
	sessionFile,
});
await running;

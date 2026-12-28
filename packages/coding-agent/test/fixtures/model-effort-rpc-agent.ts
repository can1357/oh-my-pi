import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real RPC mode over a session on claude-opus-5-6 whose `smol` role is gpt-5.6 at `low` and whose `slow` role
// asks for more than claude-sonnet-4-6 supports. Every turn answers at once.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
authStorage.keys.setRuntime("openai", "test-key");
await runRpcMode(
	new AgentSession({
		agent: new Agent({
			initialState: { model: getBundledModel("anthropic", "claude-opus-5-6")!, systemPrompt: ["Test"], tools: [] },
			streamFn: createMockModel({ handler: { content: ["done"] } }).stream,
		}),
		sessionManager: SessionManager.inMemory(cwd),
		settings: Settings.isolated({
			"compaction.enabled": false,
			modelRoles: { smol: "openai/gpt-5.6:low", slow: "anthropic/claude-sonnet-4-6:max" },
		}),
		modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
	}),
);

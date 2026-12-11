import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// A real session with `advisor.syncEnd: on` behind RPC dispatch; only the models are scripted.
// The primary replies "HELD_TEXT"; the advisor's review takes SYNC_END_REVIEW_MS and adds no note,
// so the reply shows once the review ends. "SYNC_END_REVIEWING" on stderr marks the review's start.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
await Settings.init({ inMemory: true, cwd });
const settings = Settings.isolated({ "advisor.syncBacklog": "off", "advisor.syncEnd": "on" });
settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
const session = new AgentSession({
	agent: new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["sync end"], tools: [] },
		convertToLlm,
		streamFn: createMockModel({ responses: [{ content: ["HELD_TEXT"] }] }).stream,
	}),
	sessionManager: SessionManager.inMemory(cwd),
	settings,
	modelRegistry,
	advisorStreamFn: createMockModel({
		responses: [{ content: [], delayMs: Number(Bun.env.SYNC_END_REVIEW_MS ?? 1500) }],
		handler: { content: [] },
	}).stream,
});
if (!session.setAdvisorEnabled(true)) throw new Error("advisor did not enable");
session.onSyncEnd(update => {
	if (update.phase === "reviewing") process.stderr.write("SYNC_END_REVIEWING\n");
});
await runRpcMode(session);

import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { RpcDictationController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-dictation";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SttCallbacks, SttState, SttTarget } from "@oh-my-pi/pi-coding-agent/stt";

// Real RPC dispatch with a session persisted under `./sessions` and a scripted model, for the RPC session-change race
// in `session-explicit-id-rpc-race.test.ts`. A side question streams "Thinking" and runs until it is cancelled
// (scripted at `runEphemeralTurn`, as in `btw-rpc-agent.ts`). A dictation capture records "hello" until it is stopped,
// which commits "hello world" (a scripted controller, as in `live-rpc-agent.ts`).
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const mock = createMockModel({ provider: model.provider, id: model.id, handler: () => ({ content: ["Done"] }) });
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions")),
	settings: Settings.isolated({ "compaction.enabled": false, "stt.enabled": true }),
	modelRegistry,
});
session.runEphemeralTurn = async args => {
	args.onTextDelta?.("Thinking");
	const { promise, reject } = Promise.withResolvers<never>();
	args.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
	return promise;
};

class RecordingDictationController implements RpcDictationController {
	state: SttState = "idle";
	#callbacks: SttCallbacks | undefined;
	#target: SttTarget | undefined;

	async start(target: SttTarget, callbacks: SttCallbacks): Promise<void> {
		this.#target = target;
		this.#callbacks = callbacks;
		this.state = "recording";
		callbacks.onStateChange("recording");
		target.setVolatileText("hello");
	}

	async stop(): Promise<void> {
		if (this.state !== "recording") return;
		this.state = "transcribing";
		this.#callbacks?.onStateChange("transcribing");
		this.#target?.commitVolatileText("hello world");
		this.state = "idle";
		this.#callbacks?.onStateChange("idle");
	}

	dispose(): void {
		this.state = "idle";
	}
}

await runRpcMode(session, { createDictationController: () => new RecordingDictationController() });

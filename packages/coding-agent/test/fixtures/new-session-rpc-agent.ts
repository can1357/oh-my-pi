import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import {
	cfgMnemopiAutoRecall,
	cfgMnemopiAutoRetain,
	cfgMnemopiLlmMode,
	cfgMnemopiNoEmbeddings,
} from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgAsyncEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";

// Real SDK session with a file-backed transcript and the local Mnemopi memory backend (no embeddings, no LLM), so a
// new session resets the memory context and rebuilds the system prompt; only the model is scripted (text replies).
// /newsessiontest-fail-next-prompt makes the first system prompt rebuild after the session file changes fail, as a
// host's prompt callback or a rule discovery that cannot complete would.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = await Settings.init({ inMemory: true, cwd });
cfgAsyncEnabled.set(settings, false);
cfgMemoryBackend.set(settings, "mnemopi");
cfgMnemopiNoEmbeddings.set(settings, true);
cfgMnemopiLlmMode.set(settings, "none");
cfgMnemopiAutoRecall.set(settings, false);
cfgMnemopiAutoRetain.set(settings, false);
const sessionManager = SessionManager.create(cwd);
let failPromptAwayFrom: string | undefined;
let failNextScheduledReload = false;
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager,
	authStorage,
	modelRegistry,
	settings,
	model: getBundledModel("anthropic", "claude-sonnet-4-5"),
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
	// The host's system prompt callback keeps the default prompt, except for the one rebuild armed to fail.
	systemPrompt: defaultPrompt => {
		if (failPromptAwayFrom !== undefined && sessionManager.getSessionFile() !== failPromptAwayFrom) {
			failPromptAwayFrom = undefined;
			throw new Error("newsessiontest: the system prompt rebuild failed");
		}
		return defaultPrompt;
	},
	extensions: [
		pi => {
			pi.registerCommand("newsessiontest-fail-next-prompt", {
				description: "make the first system prompt rebuild after the session file changes fail",
				handler: async () => {
					failPromptAwayFrom = sessionManager.getSessionFile();
				},
			});
			pi.registerCommand("newsessiontest-fail-scheduled-reload", {
				description: "make the next scheduled prompts reload during newSession fail",
				handler: async () => {
					failNextScheduledReload = true;
				},
			});
		},
	],
});
session.scheduledPrompts.subscribe(() => {
	if (!failNextScheduledReload) return;
	failNextScheduledReload = false;
	throw new Error("newsessiontest: scheduled prompts reload failed");
});
const mock = createMockModel({ handler: async () => ({ content: ["Done."] }) });
session.agent.streamFn = mock.stream;
// The backend starts in the background; the host's first command must find it installed.
for (let tries = 0; !getMnemopiSessionState(session); tries++) {
	if (tries === 500) throw new Error("newsessiontest: the Mnemopi backend did not start");
	await Bun.sleep(10);
}
await runRpcMode(session);

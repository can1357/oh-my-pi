import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgModelPresets } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real SDK session and RPC dispatch; the model script answers without a network call.
// The test's cwd carries a project config with preset `team`; `alpha` and `bravo` are global presets.
const cwd = process.cwd();
const SELECTOR = "anthropic/claude-sonnet-4-5";
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("bundled test model missing");

const agentDir = path.join(cwd, "agent");
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = await Settings.loadIsolated({ cwd, agentDir, inMemory: true });
for (const name of ["alpha", "bravo"]) {
	cfgModelPresets.setEntry(settings, name, {
		modelRoles: { default: SELECTOR },
		defaultThinkingLevel: Effort.High,
	});
}

const { session } = await createAgentSession({
	cwd,
	agentDir,
	sessionManager: SessionManager.inMemory(cwd),
	authStorage,
	modelRegistry,
	settings,
	model,
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
});
const mock = createMockModel();
session.agent.streamFn = (streamModel, context, options) => {
	mock.push({ content: ["ok"] });
	return mock.stream(streamModel, context, options);
};

await runRpcMode(session);

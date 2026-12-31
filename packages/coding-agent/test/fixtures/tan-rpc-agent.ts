import * as path from "node:path";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// Real SDK session, RPC dispatch and `/tan` dispatch; only the model and the tan's name are scripted.
// The last user message picks the reply: "fail" errors, "slow" streams until aborted, anything else
// answers, saying whether it carried an image. A name request containing "held name" never resolves
// until `/tantest-release-name`.
// TAN_RPC_IN_MEMORY="1": the session is not persisted.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = await Settings.init({
	inMemory: true,
	cwd,
	overrides: { "todo.enabled": false, "title.refreshOnReplan": false },
});
registerMockApi();
const model = createMockModel({
	handler: context => {
		const request = context.messages.findLast(message => message.role === "user");
		const content = JSON.stringify(request?.content ?? "");
		if (content.includes("fail")) return { throw: "provider exploded" };
		// The delay only bounds a leaked process.
		if (content.includes("slow")) return { content: ["Late."], delayMs: 600_000 };
		return { content: [content.includes('"image"') ? "Report with image." : "Report."] };
	},
});
// Without image input, omp drops the images before the request.
Object.assign(model, { input: ["text", "image"] });
// `get_state` serializes the model, and its recorded calls hold the whole context.
Object.defineProperty(model, "calls", { enumerable: false });
authStorage.keys.setRuntime(model.provider, "test-key");
const eventBus = new EventBus();
const subagentEventBus = new EventBus();
const releaseName = Promise.withResolvers<void>();
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager:
		Bun.env.TAN_RPC_IN_MEMORY === "1"
			? SessionManager.inMemory(cwd)
			: SessionManager.create(cwd, path.join(cwd, "sessions")),
	authStorage,
	modelRegistry,
	settings,
	model,
	eventBus,
	subagentEventBus,
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
	extensions: [
		pi => {
			pi.registerCommand("tantest-release-name", {
				description: "let a held tan name resolve",
				handler: async () => releaseName.resolve(),
			});
		},
	],
});
session.generateTitle = async context => {
	if (context.includes("held name")) await releaseName.promise;
	return null;
};
await runRpcMode(session, { eventBus, subagentEventBus });

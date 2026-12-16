import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AsyncJobDetails, AsyncJobRunContext } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real SDK session and RPC dispatch around a job manager that holds one job of each kind: a settled bash job, a
// running bash job, a running task `Parser` with a bash job of its own, and a running extension job. `Inline` has no
// task row, while `Remote` has one per turn; both still contribute their registry lineage. A running job settles once
// the test creates `release-<id>` in the working directory. The model only acknowledges the async results those
// settlements deliver.
const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!MODEL) throw new Error("bundled test model missing");

const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager: SessionManager.inMemory(cwd),
	authStorage,
	modelRegistry,
	settings: Settings.isolated({ "compaction.enabled": false }),
	model: MODEL,
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
});
const mock = createMockModel({ handler: () => ({ content: ["noted"] }) });
session.agent.streamFn = (model, context, options) => mock.stream(model, context, options);

const manager = session.asyncJobManager;
if (!manager) throw new Error("the session has no job manager");
for (const id of ["Inline", "Remote"]) {
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", parentId: "Main", session: null });
}

/**
 * A job body that runs until the test creates its release file, or the session shuts the job down. The test
 * reaches this process only through RPC, which has no command that settles a job, so the file is polled.
 */
function untilReleased(id: string, progress?: AsyncJobDetails) {
	return async (ctx: AsyncJobRunContext): Promise<string> => {
		if (progress) await ctx.reportProgress("working", progress);
		const release = Bun.file(path.join(cwd, `release-${id}`));
		while (!ctx.signal.aborted && !(await release.exists())) await Bun.sleep(10);
		return "released";
	};
}

manager.register("bash", "bun run lint", async () => "clean", {
	id: "lint",
	ownerId: "Main",
	startTime: Date.now() - 5_000,
});
manager.register("bash", "bun run build", untilReleased("build"), {
	id: "build",
	ownerId: "Main",
	intent: "Build the package",
	process: { command: "bun run build --watch", cwd, pids: () => [] },
});
manager.register(
	"task",
	"Parser",
	untilReleased("Parser", {
		progress: [{ id: "Parser", status: "running", stage: "writing the parser", completionPercent: 42 }],
	}),
	{ id: "Parser", ownerId: "Main", agentId: "Parser", intent: "Write the parser" },
);
manager.register("bash", "bun test", untilReleased("parser-test"), { id: "parser-test", ownerId: "Parser" });
manager.register("extension", "deploy preview", untilReleased("deploy-preview"), {
	id: "deploy-preview",
	ownerId: "Main",
});
manager.register("bash", "bun run inline", untilReleased("inline-test"), { id: "inline-test", ownerId: "Inline" });
manager.register("task", "Remote turn 1", async () => "done", { id: "Remote-1", ownerId: "Main", agentId: "Remote" });
manager.register("task", "Remote turn 2", untilReleased("Remote-2"), {
	id: "Remote-2",
	ownerId: "Main",
	agentId: "Remote",
});
manager.register("bash", "bun run remote", untilReleased("remote-test"), { id: "remote-test", ownerId: "Remote" });

await runRpcMode(session);

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { applyMoveControl } from "@oh-my-pi/pi-coding-agent/session/live-project-move";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real SDK session and RPC dispatch; only the model is scripted.
// "work" announces its model call with a notice, waits for `/pausetest-answer`, then calls `read`
// on note.txt; every other request answers "Done.".
// `/pausetest-hold` and `/pausetest-release`: a host hold, as a project move takes.
// `/pausetest-shutdown`: an extension asks omp to exit.
// `/pausetest-move`: a project move freezes the session, and a second later moves its files to `moved/`.
const cwd = process.cwd();
await Bun.write(path.join(cwd, "note.txt"), "note");
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = await Settings.init({
	inMemory: true,
	cwd,
	overrides: { "todo.enabled": false, "title.refreshOnReplan": false },
});
registerMockApi();
const answer = Promise.withResolvers<void>();
const model = createMockModel({
	handler: async context => {
		const last = context.messages.at(-1);
		if (last?.role !== "user" || !JSON.stringify(last.content).includes("work")) return { content: ["Done."] };
		session.emitNotice("info", "model call running", "pausetest");
		await answer.promise;
		return { content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "note.txt" } }] };
	},
});
// `get_state` serializes the model, and its recorded calls hold the whole context.
Object.defineProperty(model, "calls", { enumerable: false });
authStorage.keys.setRuntime(model.provider, "test-key");
let releaseHold: (() => void) | undefined;
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions")),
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
	extensions: [
		pi => {
			pi.registerCommand("pausetest-answer", {
				description: "let the held model call answer",
				handler: async () => answer.resolve(),
			});
			pi.registerCommand("pausetest-hold", {
				description: "take a host hold",
				handler: async () => {
					releaseHold = agentPauseGate.hold();
				},
			});
			pi.registerCommand("pausetest-shutdown", {
				description: "ask omp to exit",
				handler: async (_args, ctx) => ctx.shutdown(),
			});
			pi.registerCommand("pausetest-move", {
				description: "move the session files as a project move does",
				handler: async () => {
					// After this command: a move waits until no command runs.
					setTimeout(async () => {
						const token = "pausetest";
						const [from, to] = [path.join(cwd, "sessions"), path.join(cwd, "moved")];
						await applyMoveControl({ phase: "freeze", token, ids: [session.sessionId] });
						session.emitNotice("info", "session frozen", "pausetest");
						await Bun.sleep(1_000);
						await fs.rename(from, to);
						await applyMoveControl({ phase: "moved", token, paths: [{ from, to }] });
						await applyMoveControl({ phase: "thaw", token });
					}, 0);
				},
			});
			pi.registerCommand("pausetest-release", {
				description: "release the host hold",
				handler: async () => releaseHold?.(),
			});
		},
	],
});
await runRpcMode(session);

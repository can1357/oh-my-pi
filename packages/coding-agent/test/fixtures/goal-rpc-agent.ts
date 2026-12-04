import * as path from "node:path";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgGoalContinuationModes } from "@oh-my-pi/pi-coding-agent/goals/settings";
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

// Real SDK session (goal tool registered as in production), RPC dispatch and goal
// runtime; only the model is scripted.
// GOAL_RPC_CONTINUATION="1" opts into `goal.continuationModes: ["rpc"]`.
// GOAL_RPC_SCRIPT="complete" (default): the first goal turn does some work and ends; only
// the next (continuation) turn completes the goal with the goal tool.
// GOAL_RPC_SCRIPT="idle": every turn replies with text only (no progress).
// GOAL_RPC_SCRIPT="slow": the first model call stalls until the host aborts it or runs /goaltest-release.
// GOAL_RPC_SCRIPT="slow-idle": as "slow", but the released call replies with text only (no progress).
// The stall holds the first model call of the process, whichever turn makes it; /goaltest-await-stall answers once
// that call is stalled.
// GOAL_RPC_PLAN="1": the session starts in plan mode.
// GOAL_RPC_RESTRICT="1": a `--no-tools --tools read` session (restricted to `read`).
// GOAL_RPC_MEMORY="mnemopi": the local Mnemopi memory backend (no embeddings, no LLM), so switching to another
// session rebuilds the system prompt after it has cancelled the session's background jobs.
// While the open session file is named `goaltest-prompt-fails*.jsonl`, the system prompt rebuild throws.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = await Settings.init({ inMemory: true, cwd });
cfgAsyncEnabled.set(settings, false);
cfgGoalContinuationModes.set(settings, Bun.env.GOAL_RPC_CONTINUATION === "1" ? ["rpc"] : ["interactive"]);
if (Bun.env.GOAL_RPC_MEMORY === "mnemopi") {
	cfgMemoryBackend.set(settings, "mnemopi");
	cfgMnemopiNoEmbeddings.set(settings, true);
	cfgMnemopiLlmMode.set(settings, "none");
	cfgMnemopiAutoRecall.set(settings, false);
	cfgMnemopiAutoRetain.set(settings, false);
}
const slowTurnRelease = Promise.withResolvers<void>();
const slowTurnStalled = Promise.withResolvers<void>();
// GOAL_RPC_PERSIST=1: a file-backed session, so /goaltest-reload really reopens it.
const sessionManager = Bun.env.GOAL_RPC_PERSIST === "1" ? SessionManager.create(cwd) : SessionManager.inMemory(cwd);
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
	...(Bun.env.GOAL_RPC_RESTRICT === "1" ? { restrictToolNames: true, toolNames: ["read"] } : {}),
	// The host's system prompt callback: it keeps the default prompt, and fails while a `goaltest-prompt-fails` file
	// is open, as a prompt rebuild that cannot complete would.
	systemPrompt: defaultPrompt => {
		if (path.basename(sessionManager.getSessionFile() ?? "").startsWith("goaltest-prompt-fails")) {
			throw new Error("goaltest: the system prompt rebuild failed");
		}
		return defaultPrompt;
	},
	// Extension commands that change the session (/goaltest-new-session), navigate within it (/goaltest-navigate-here),
	// end the "slow" script's stalled turn (/goaltest-release) or wait for it (/goaltest-await-stall), enter vibe mode,
	// in which a new session is refused before anything is torn down (/goaltest-vibe), or start a turn nobody prompted
	// (/goaltest-wake).
	extensions: [
		pi => {
			pi.registerCommand("goaltest-vibe", {
				description: "enter vibe mode",
				handler: async () => {
					session.setVibeModeState({ enabled: true });
				},
			});
			pi.registerCommand("goaltest-await-stall", {
				description: "answer once the slow script's first model call is stalled",
				handler: async () => {
					await slowTurnStalled.promise;
				},
			});
			pi.registerCommand("goaltest-wake", {
				description: "start a turn nobody prompted, as a delivery or job wake does",
				handler: async () => {
					const wake = { customType: "goaltest-wake", content: "Wake up.", display: false };
					pi.sendMessage(wake, { triggerTurn: true });
				},
			});
			pi.registerCommand("goaltest-new-session", {
				description: "start a new session from an extension; any argument text is then sent as a prompt",
				handler: async (args, ctx) => {
					await ctx.newSession();
					if (args.trim()) pi.sendUserMessage(args.trim());
				},
			});
			pi.registerCommand("goaltest-reload", {
				description: "reload the session from disk",
				handler: async (_args, ctx) => {
					await ctx.reload();
				},
			});
			pi.registerCommand("goaltest-release", {
				description: "let the stalled first turn of the slow script finish",
				handler: async () => {
					slowTurnRelease.resolve();
				},
			});
			pi.registerCommand("goaltest-navigate-here", {
				description: "navigate to the current leaf (no session change)",
				handler: async (_args, ctx) => {
					const leaf = ctx.sessionManager.getLeafId();
					if (leaf) await ctx.navigateTree(leaf);
				},
			});
		},
	],
});
const turns: MockResponse[] =
	Bun.env.GOAL_RPC_SCRIPT === "complete" || Bun.env.GOAL_RPC_SCRIPT === undefined
		? [
				{ content: [{ type: "toolCall", id: "t1", name: "goal", arguments: { op: "get" } }] },
				{ content: ["Step one done."] },
				{ content: [{ type: "toolCall", id: "t2", name: "goal", arguments: { op: "complete" } }] },
				{ content: ["Goal complete."] },
			]
		: [];
let slowTurnPending = Bun.env.GOAL_RPC_SCRIPT === "slow" || Bun.env.GOAL_RPC_SCRIPT === "slow-idle";
const mock = createMockModel({
	handler: async (_context, options) => {
		if (!slowTurnPending) return turns.shift() ?? { content: ["Nothing left to do."] };
		slowTurnPending = false;
		const signal = options?.signal;
		const stalled = Promise.withResolvers<void>();
		slowTurnStalled.resolve();
		void slowTurnRelease.promise.then(stalled.resolve);
		if (signal?.aborted) stalled.resolve();
		else signal?.addEventListener("abort", () => stalled.resolve(), { once: true });
		await stalled.promise;
		// An aborted stall ends through the mock's delay path, which reports a delay under an aborted signal as an aborted request.
		return {
			content:
				Bun.env.GOAL_RPC_SCRIPT === "slow-idle"
					? ["Still working."]
					: [{ type: "toolCall", id: "s1", name: "goal", arguments: { op: "get" } }],
			...(signal?.aborted ? { delayMs: 1 } : {}),
		};
	},
});
session.agent.streamFn = mock.stream;
if (Bun.env.GOAL_RPC_MEMORY === "mnemopi") {
	// The backend starts in the background; the host's first command must find it installed.
	for (let tries = 0; !getMnemopiSessionState(session); tries++) {
		if (tries === 500) throw new Error("goaltest: the Mnemopi backend did not start");
		await Bun.sleep(10);
	}
}
if (Bun.env.GOAL_RPC_PLAN === "1") {
	session.setPlanModeState({ enabled: true, planFilePath: path.join(cwd, "plan.md") });
}
await runRpcMode(session);

import * as fs from "node:fs/promises";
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
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { PROJECT_MOVE_EXIT_LIMIT_MS } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { applyMoveControl } from "@oh-my-pi/pi-coding-agent/session/live-project-move";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real SDK session (goal tool registered as in production), RPC dispatch and goal
// runtime; only the model is scripted.
// GOAL_RPC_CONTINUATION="1" opts into `goal.continuationModes: ["rpc"]`.
// GOAL_RPC_SCRIPT="complete" (default): the first goal turn does some work and ends; only
// the next (continuation) turn completes the goal with the goal tool.
// GOAL_RPC_SCRIPT="job-wake": as "complete", but the first goal turn also answers the result of a job it waited on
// (/goaltest-hold-job) with text only.
// GOAL_RPC_SCRIPT="idle": every turn replies with text only (no progress).
// GOAL_RPC_SCRIPT="slow": the first model call stalls until the host aborts it or runs /goaltest-release.
// GOAL_RPC_SCRIPT="slow-idle": as "slow", but the released call replies with text only (no progress).
// The stall holds the first model call of the process, whichever turn makes it; /goaltest-await-stall answers once
// that call is stalled.
// GOAL_RPC_PLAN="1": the session starts in plan mode.
// GOAL_RPC_RESTRICT="1": a `--no-tools --tools read` session (restricted to `read`).
// /goaltest-hold-job: a background job of the session runs until /goaltest-release-job, so a run whose model loop ends
// meanwhile stays open, paused on that job, without streaming.
// GOAL_RPC_MEMORY="mnemopi": the local Mnemopi memory backend (no embeddings, no LLM), so switching to another
// session rebuilds the system prompt after it has cancelled the session's background jobs.
// While the open session file is named `goaltest-prompt-fails*.jsonl`, the system prompt rebuild throws.
// /skill:goaltest: a skill whose prompt is "goaltest skill body".
// /goaltest-drop-key, /goaltest-restore-key: remove and restore the anthropic key, so prompts fail their preflight.
// /goaltest-hook-turn: the next session_switch hook starts a turn with a triggerTurn message; that turn's model call
// stalls until /goaltest-release-hook.
// /goaltest-shutdown: an extension asks omp to exit; with "later", half a second after the command, outside any command.
// /goaltest-move: a project move freezes the persisted session, and a second later moves its files to `moved/`; with
// "stuck" it never goes on, and omp's 60 second limit for that lasts one second.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const settings = await Settings.init({ inMemory: true, cwd });
cfgGoalContinuationModes.set(settings, Bun.env.GOAL_RPC_CONTINUATION === "1" ? ["rpc"] : ["interactive"]);
if (Bun.env.GOAL_RPC_MEMORY === "mnemopi") {
	cfgMemoryBackend.set(settings, "mnemopi");
	cfgMnemopiNoEmbeddings.set(settings, true);
	cfgMnemopiLlmMode.set(settings, "none");
	cfgMnemopiAutoRecall.set(settings, false);
	cfgMnemopiAutoRetain.set(settings, false);
}
const slowTurnRelease = Promise.withResolvers<void>();
const heldJob = Promise.withResolvers<string>();
const slowTurnStalled = Promise.withResolvers<void>();
let hookTurnArmed = false;
let hookStallPending = false;
const hookRelease = Promise.withResolvers<void>();
const skillPath = path.join(cwd, "goaltest-skill", "SKILL.md");
await Bun.write(skillPath, "---\nname: goaltest\ndescription: goaltest skill\n---\n\ngoaltest skill body\n");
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
	skills: [
		{
			name: "goaltest",
			description: "goaltest skill",
			filePath: skillPath,
			baseDir: path.dirname(skillPath),
			source: "project",
		},
	],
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
	// end the "slow" script's stalled turn (/goaltest-release) or wait for it (/goaltest-await-stall), hold a run open
	// on a background job (/goaltest-hold-job, /goaltest-release-job), enter vibe mode, in which a new session is
	// refused before anything is torn down (/goaltest-vibe), start a turn nobody prompted (/goaltest-wake), or have the
	// next session_switch hook start one (/goaltest-hook-turn, /goaltest-release-hook).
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
					try {
						await ctx.newSession();
					} catch (error) {
						// Tell the test what refused the change, then fail the command as before.
						const message = error instanceof Error ? error.message : String(error);
						await Bun.write(path.join(cwd, "goaltest-new-session-error.txt"), message);
						throw error;
					}
					if (args.trim()) pi.sendUserMessage(args.trim());
				},
			});
			pi.registerCommand("goaltest-reload", {
				description: "reload the session from disk",
				handler: async (_args, ctx) => {
					await ctx.reload();
				},
			});
			pi.registerCommand("goaltest-move", {
				description: "move the session files as a project move does",
				handler: async args => {
					// After this command: a move waits until no command runs.
					setTimeout(async () => {
						const token = "goaltest";
						const [from, to] = [sessionManager.getSessionDir(), path.join(cwd, "moved")];
						await applyMoveControl({ phase: "freeze", token, ids: [session.sessionId] });
						if (args.trim() === "stuck") {
							const { setTimeout } = globalThis;
							const shortened = (run: () => void, ms?: number) =>
								setTimeout(run, ms === PROJECT_MOVE_EXIT_LIMIT_MS ? 1_000 : ms);
							globalThis.setTimeout = Object.assign(shortened, setTimeout) as typeof setTimeout;
						}
						session.emitNotice("info", "session frozen", "goaltest");
						if (args.trim() === "stuck") return;
						await Bun.sleep(1_000);
						await fs.rename(from, to);
						await applyMoveControl({ phase: "moved", token, paths: [{ from, to }] });
						await applyMoveControl({ phase: "thaw", token });
					}, 0);
				},
			});
			pi.registerCommand("goaltest-shutdown", {
				description: "ask omp to exit",
				handler: async (args, ctx) => {
					if (args.trim() === "later") setTimeout(() => ctx.shutdown(), 500);
					else ctx.shutdown();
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
			pi.registerCommand("goaltest-hold-job", {
				description: "start a background job of the session that runs until /goaltest-release-job",
				handler: async () => {
					const jobs = session.asyncJobManager;
					if (!jobs) throw new Error("goaltest: the session has no background job manager");
					jobs.register("bash", "goaltest held job", () => heldJob.promise, { ownerId: MAIN_AGENT_ID });
				},
			});
			pi.registerCommand("goaltest-release-job", {
				description: "let the held background job finish",
				handler: async () => {
					heldJob.resolve("goaltest held job done");
				},
			});
			pi.registerCommand("goaltest-drop-key", {
				description: "remove the anthropic key, so prompts fail their preflight",
				handler: async () => {
					authStorage.keys.removeRuntime("anthropic");
				},
			});
			pi.registerCommand("goaltest-restore-key", {
				description: "restore the anthropic key",
				handler: async () => {
					authStorage.keys.setRuntime("anthropic", "test-key");
				},
			});
			pi.registerCommand("goaltest-hook-turn", {
				description: "make the next session_switch hook start a turn whose model call stalls",
				handler: async () => {
					hookTurnArmed = true;
				},
			});
			pi.registerCommand("goaltest-release-hook", {
				description: "let the hook-started turn's stalled model call finish",
				handler: async () => {
					hookRelease.resolve();
				},
			});
			pi.on("session_switch", async () => {
				if (!hookTurnArmed) return;
				hookTurnArmed = false;
				hookStallPending = true;
				const hookMessage = { customType: "goaltest-hook", content: "goaltest hook turn", display: false };
				pi.sendMessage(hookMessage, { triggerTurn: true });
			});
		},
	],
});
const script = Bun.env.GOAL_RPC_SCRIPT ?? "complete";
const turns: MockResponse[] =
	script === "complete" || script === "job-wake"
		? [
				{ content: [{ type: "toolCall", id: "t1", name: "goal", arguments: { op: "get" } }] },
				{ content: ["Step one done."] },
				...(script === "job-wake" ? [{ content: ["The job finished, as expected."] }] : []),
				{ content: [{ type: "toolCall", id: "t2", name: "goal", arguments: { op: "complete" } }] },
				{ content: ["Goal complete."] },
			]
		: [];
let slowTurnPending = Bun.env.GOAL_RPC_SCRIPT === "slow" || Bun.env.GOAL_RPC_SCRIPT === "slow-idle";
const mock = createMockModel({
	handler: async (context, options) => {
		if (hookStallPending && JSON.stringify(context.messages.at(-1) ?? null).includes("goaltest hook turn")) {
			hookStallPending = false;
			const held = Promise.withResolvers<void>();
			void hookRelease.promise.then(held.resolve);
			if (options?.signal?.aborted) held.resolve();
			else options?.signal?.addEventListener("abort", () => held.resolve(), { once: true });
			await held.promise;
			return { content: ["Hook turn done."], ...(options?.signal?.aborted ? { delayMs: 1 } : {}) };
		}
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
// GOAL_RPC_HEADLESS="1": the host runs with `--no-ui`.
await runRpcMode(session, { headless: Bun.env.GOAL_RPC_HEADLESS === "1" });

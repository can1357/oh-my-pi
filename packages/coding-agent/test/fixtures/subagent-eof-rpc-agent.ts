/**
 * RPC runtime for the stdin-EOF test of subagent commands: `runRpcMode` over a
 * real SDK session, with two subagents in the roster. `Worker` is idle between
 * its turns: its session double queues next-run steers and never runs a turn;
 * it appends `queued <text>`, `taken back <text>` and `prompt` lines to
 * `<cwd>/subagent-queue.log`. `Busy` is mid-turn: its session double queues a
 * steer into the running turn. An extension holds `new_session` (a serial
 * command) on a confirm dialog only the client's disconnect ends, cancelling
 * the switch when the dialog fails.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { PromptOptions, QueuedMessageTarget } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

const cwd = process.cwd();
const queueLog = path.join(cwd, "subagent-queue.log");
const note = (line: string) => fs.appendFileSync(queueLog, `${line}\n`);

const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager: SessionManager.inMemory(cwd),
	authStorage,
	modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
	settings: await Settings.init({ inMemory: true, cwd }),
	model: getBundledModel("anthropic", "claude-sonnet-4-5"),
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
			pi.on("session_before_switch", async (_event, ctx) => {
				const confirmed = await ctx.ui.confirm("Switch?", "Held until the client goes away").catch(() => false);
				return confirmed ? undefined : { cancel: true };
			});
		},
	],
});

const id = "Worker";
const sessionFile = path.join(cwd, `${id}.jsonl`);
/** Held next-run steers: each one's text and the name its sender gave it. */
const queued: Array<{ text: string; queueId: string }> = [];
const worker = {
	subscribe: () => () => {},
	removeQueuedMessage: (target: QueuedMessageTarget) => {
		const index = queued.findIndex(steer =>
			typeof target === "string" ? steer.text === target : steer.queueId === target.queueId,
		);
		if (index < 0) return false;
		const [steer] = queued.splice(index, 1);
		note(`taken back ${steer.text}`);
		return true;
	},
	prompt: async (text: string, options?: PromptOptions) => {
		// As AgentSession: a steer that finds no turn in flight (this double never runs one) is held for the next run.
		if (options?.streamingBehavior === "steer" && options.idleSteer) {
			const { queueId, onHeld } = options.idleSteer;
			queued.push({ text, queueId });
			note(`queued ${text}`);
			onHeld();
			return true;
		}
		note("prompt");
		return true;
	},
	abort: async () => {},
	dispose: async () => {},
};
AgentRegistry.global().register({
	id,
	displayName: id,
	kind: "sub",
	sessionFile,
	status: "idle",
	session: worker as never,
});

const busyId = "Busy";
const busySessionFile = path.join(cwd, `${busyId}.jsonl`);
const busy = {
	subscribe: () => () => {},
	// As AgentSession mid-turn: the steer is queued into the running turn, and nothing is held.
	prompt: async () => true,
	abort: async () => {},
	dispose: async () => {},
};
AgentRegistry.global().register({
	id: busyId,
	displayName: busyId,
	kind: "sub",
	sessionFile: busySessionFile,
	status: "running",
	session: busy as never,
});

const subagentEventBus = new EventBus();
// runRpcMode builds its roster before its first await, so the started frames below reach it.
const running = runRpcMode(session, { subagentEventBus });
for (const [index, started] of [
	{ id, sessionFile },
	{ id: busyId, sessionFile: busySessionFile },
].entries()) {
	subagentEventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		...started,
		index,
		agent: "task",
		agentSource: "bundled",
		status: "started",
	} satisfies SubagentLifecyclePayload);
}
await running;

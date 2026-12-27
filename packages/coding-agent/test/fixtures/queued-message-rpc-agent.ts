import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/owner-state";

// Real RPC dispatch and session queues; only the external model response is scripted.
const authStorage = await AuthStorage.create(path.join(process.cwd(), "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(process.cwd(), "models.yml"));
const started: MockResponse = { content: ["Started"] };
// Streams until the test aborts the turn; the delay only bounds a leaked process.
const held: MockResponse = { content: ["Started"], delayMs: 600_000 };
const asideQueued = async (signal: AbortSignal | undefined): Promise<void> => {
	while (!(await agent.hasQueuedAsides?.())) await delay(10, undefined, { signal });
};
const followUpQueued = async (signal: AbortSignal | undefined): Promise<void> => {
	while (agent.peekFollowUpQueue().length === 0) await delay(10, undefined, { signal });
};
const followUpAndAsideQueued: MockHandler = async (_context, options) => {
	await followUpQueued(options?.signal);
	await asideQueued(options?.signal);
	return started;
};
// QUEUED_RPC_SCRIPT varies the first model call, which otherwise answers at once:
// - "hold": streams until aborted.
// - "slow-revoke": streams until aborted; a computer-use controller acknowledges each abort only after
//   the settle check had time to run.
// - "hold-then-fail": streams until aborted; the second call streams until a follow-up is queued, then
//   fails, so that run ends without reading it.
// - "until-steer": streams until a steer is queued (e.g. a follow-up promoted mid-turn), then
//   answers without taking it, so the steer runs as the next turn.
// - "internal-steer": queues a non-user (agent-attributed) steer as the call starts, then holds.
// - "live-steer": the provider claims the first user steer into the streaming response,
//   as a live-steering provider (Codex `response.steer`) does, then holds.
// - "until-aside": streams until an aside is queued, then answers, so the run reads the aside at its
//   stop boundary.
// - "fail-on-aside": streams until an aside is queued, then fails, so the run ends without reading it.
// - "agent-run": the agent starts a run on its own (no client prompt) at startup; its call
//   answers once a submission is admitted while it streams.
// - "hold-delivery": streams until a follow-up is queued, then answers; the request carrying that follow-up is
//   held at its API key lookup, announced by a notice, until a steer is queued or the follow-up is taken back.
// - "hold-prepare": streams until a follow-up and an aside are queued, then answers; the preparation of that
//   follow-up at the run's stop boundary, announced by a notice, is held until aborted.
// - "fail-prepare", "fail-prepare-twice": as "hold-prepare", but that preparation fails, once or twice.
// The "setup-" scripts hold the first prompt in turn setup, before its run starts:
// - "setup-hold": until aborted.
// - "setup-no-key": until an aside is queued; that prompt then fails for want of an API key, later ones run.
// - "setup-until-aside": until an aside is queued; the prompt then runs.
// - "no-key-after-aside": holds the first prompt's API key lookup, after its setup took pending asides along,
//   until an aside is queued; that prompt then fails for want of a key.
const firstCall: Record<string, MockHandler> = {
	"hold-prepare": followUpAndAsideQueued,
	"fail-prepare": followUpAndAsideQueued,
	"fail-prepare-twice": followUpAndAsideQueued,
	hold: held,
	"slow-revoke": held,
	"hold-then-fail": held,
	"until-steer": async (_context, options) => {
		const live = options?.liveSteering;
		const signal = options?.signal;
		if (!live || !signal) throw new Error("queued-message-rpc-agent: the mock call has no live steering channel");
		await live.wait(signal);
		return started;
	},
	"hold-delivery": async (_context, options) => {
		await followUpQueued(options?.signal);
		return started;
	},
	"internal-steer": () => {
		void session.sendCustomMessage(
			{ customType: "test-internal-steer", content: "internal steer", display: true, attribution: "agent" },
			{ deliverAs: "steer" },
		);
		return held;
	},
	"live-steer": async (_context, options) => {
		const live = options?.liveSteering;
		const signal = options?.signal;
		if (live && signal) {
			await live.wait(signal);
			(await live.claim(signal))?.accept();
		}
		return held;
	},
	"until-aside": async (_context, options) => {
		await asideQueued(options?.signal);
		return started;
	},
	"fail-on-aside": async (_context, options) => {
		await asideQueued(options?.signal);
		return { stopReason: "error", errorMessage: "invalid request" };
	},
	"agent-run": async (_context, options) => {
		while (!session.hasAdmittedSubmission) await delay(10, undefined, { signal: options?.signal });
		return started;
	},
};
const failOnFollowUp: MockHandler = async (_context, options) => {
	await followUpQueued(options?.signal);
	return { stopReason: "error", errorMessage: "invalid request" };
};
const script = Bun.env.QUEUED_RPC_SCRIPT ?? "";
const heldSetup = script.startsWith("setup-");
if (heldSetup) {
	// The usage preflight is a real await of turn setup, and an abort cancels it.
	let first = true;
	authStorage.health.model = async (_provider, { signal }) => {
		if (first) {
			first = false;
			if (script === "setup-hold") await delay(600_000, undefined, { signal });
			else await asideQueued(signal);
		}
		return { state: "unknown", accounts: [] };
	};
}
if (script === "setup-no-key") {
	const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
	let failed = false;
	modelRegistry.getApiKey = async (...args) => {
		if (failed) return getApiKey(...args);
		failed = true;
		return undefined;
	};
}
if (script === "no-key-after-aside") {
	modelRegistry.getApiKey = async () => {
		await asideQueued(undefined);
		return undefined;
	};
}
const mock = createMockModel({
	responses: [firstCall[script] ?? started, ...(script === "hold-then-fail" ? [failOnFollowUp] : [])],
	handler: { content: ["Handled queued request"] },
});
const agent = new Agent({
	getApiKey: async () => {
		if (script === "hold-delivery" && agent.peekDeliveringMessages("followUp").length > 0) {
			session.emitNotice("info", "delivery held");
			while (agent.peekSteeringQueue().length === 0 && agent.peekDeliveringMessages("followUp").length > 0) {
				await delay(10);
			}
		}
		return "test-key";
	},
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
// The reviewer skill backs the queued `/skill:` row.
const skillPath = path.join(process.cwd(), "skills", "reviewer", "SKILL.md");
await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n");
// A model turn with a pending owned job yields without ending the run.
const jobs = Bun.env.QUEUED_RPC_SCRIPT === "paused-job" ? new AsyncJobManager({}) : undefined;
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.inMemory(process.cwd()),
	settings: Settings.isolated({ "compaction.enabled": false, "retry.usageAwareFallback": heldSetup }),
	modelRegistry,
	...(jobs ? { agentId: "Main", ownedAsyncJobManager: jobs } : {}),
	skills: [
		{
			name: "reviewer",
			description: "Review code",
			filePath: skillPath,
			baseDir: path.dirname(skillPath),
			source: "project",
		},
	],
	skillsSettings: { enableSkillCommands: true },
});
const failedPreparations: Record<string, number> = { "fail-prepare": 1, "fail-prepare-twice": 2 };
if (script === "hold-prepare" || script in failedPreparations) {
	const prepare = agent.prepareQueuedMessages;
	let failures = failedPreparations[script] ?? 0;
	agent.prepareQueuedMessages = async (messages, signal, queue) => {
		if (script === "hold-prepare") {
			session.emitNotice("info", "preparation held");
			await delay(600_000, undefined, { signal });
		}
		if (failures-- > 0) throw new Error("preparation failed");
		return prepare?.(messages, signal, queue);
	};
}
jobs?.register("bash", "wake the run", ({ signal }) => delay(600_000, "job finished", { signal }), { ownerId: "Main" });
if (script === "slow-revoke") {
	registerComputerController(session.getEvalKernelOwnerId(), {
		run: () => Promise.reject(new Error("queued-message-rpc-agent: no computer run is scripted")),
		revokeControl: () => delay(200),
		capabilities: async () => undefined,
		reset: async () => {},
		close: async () => {},
	});
}
if (Bun.env.QUEUED_RPC_SCRIPT === "agent-run") void agent.prompt("agent-started turn");
await runRpcMode(session);

import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// Real RPC mode and AgentSession with a scripted model and extension hooks:
// - a prompt starting with "hold-start:" pauses inside before_agent_start (after
//   admission, before agent_start), notifies the client, and releases right after
//   session.abort() returns so the admitted prompt drops before any run starts;
// - a prompt containing "hold-resume" arms a one-shot hold in the usage preflight
//   (retry.usageAwareFallback is on) right after the next session.abort() returns:
//   the next authStorage.health.model call notifies the client and settles only when
//   its signal aborts, so a resumed continuation waits there, before agent_start,
//   until the next abort; every other call reports unknown usage health at once;
// - a prompt containing "agent-followup" queues an agent-attributed follow-up on
//   turn_start and notifies the client once it is queued;
// - a model call whose last user message contains "long turn" stays open until the
//   abort; every other call replies at once;
// - a goal_updated notification for a goal whose objective starts with "hold-goal:" (as when a
//   switch adopts a saved session's goal) holds for four macrotasks, longer than a settle
//   check's two hops, so a check already due when it began writes first; it then notifies the
//   client and waits until the client sends abort_branch_summary, which overtakes the
//   serialized commands.
// Optional env knobs:
// - SETTLE_HOLD_PERSIST=1: persist the session under cwd instead of in-memory;
// - SETTLE_HOLD_PAUSED_JOB=1: register a long-lived owned background job so a finished turn yields paused;
// - SETTLE_HOLD_PROVIDER_SESSION_ID=<id>: pin AgentSession's providerSessionId;
// - SETTLE_HOLD_SLOW_LOAD_MS=<ms>: delay every session-file load (a switch's target load) by that long.
// - SETTLE_HOLD_LOAD_CWD=<cwd>: replace the target header's cwd after the slow-load delay, before loading.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const sessionManager =
	Bun.env.SETTLE_HOLD_PERSIST === "1" ? SessionManager.create(cwd, cwd) : SessionManager.inMemory(cwd);
const runtime = new ExtensionRuntime();
const slowLoadMs = Number(Bun.env.SETTLE_HOLD_SLOW_LOAD_MS ?? 0);
if (slowLoadMs > 0) {
	const setSessionFile = sessionManager.setSessionFile.bind(sessionManager);
	sessionManager.setSessionFile = async sessionFile => {
		await Bun.sleep(slowLoadMs);
		if (Bun.env.SETTLE_HOLD_LOAD_CWD) {
			const lines = (await Bun.file(sessionFile).text()).split("\n");
			const headerIndex = lines.findIndex(line => line && JSON.parse(line).type === "session");
			const header = JSON.parse(lines[headerIndex]);
			header.cwd = Bun.env.SETTLE_HOLD_LOAD_CWD;
			lines[headerIndex] = JSON.stringify(header);
			await Bun.write(sessionFile, lines.join("\n"));
		}
		await setSessionFile(sessionFile);
	};
}

let holdRelease: PromiseWithResolvers<void> | undefined;
let goalHookRelease: PromiseWithResolvers<void> | undefined;
let resumeHoldRequested = false;
let preflightHoldArmed = false;
let agentFollowUpRequested = false;
const extension = await loadExtensionFromFactory(
	pi => {
		pi.on("before_agent_start", async event => {
			if (!event.prompt.startsWith("hold-start:")) return undefined;
			const gate = Promise.withResolvers<void>();
			holdRelease = gate;
			session.emitNotice("info", "start held");
			await gate.promise;
			return undefined;
		});
		pi.on("input", event => {
			if (event.text.includes("hold-resume")) resumeHoldRequested = true;
			if (event.text.includes("agent-followup")) agentFollowUpRequested = true;
			return undefined;
		});
		pi.on("turn_start", () => {
			if (!agentFollowUpRequested) return;
			agentFollowUpRequested = false;
			const unsubscribe = agent.onQueueChange(() => {
				if (session.queuedMessageCount === 0) return;
				unsubscribe();
				session.emitNotice("info", "agent followup queued");
			});
			pi.sendMessage(
				{ customType: "test-agent-followup", content: "agent follow-up", display: true, attribution: "agent" },
				{ deliverAs: "followUp" },
			);
		});
		pi.on("goal_updated", async event => {
			if (!event.goal?.objective.startsWith("hold-goal:")) return;
			const gate = Promise.withResolvers<void>();
			goalHookRelease = gate;
			for (let hop = 0; hop < 4; hop++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
			session.emitNotice("info", "goal hook held");
			await gate.promise;
		});
	},
	cwd,
	new EventBus(),
	runtime,
	"settle-hold",
);
const extensionRunner = new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry);
const held: MockResponse = { content: ["Held"], delayMs: 600_000 };
const reply: MockResponse = { content: ["Done"] };
const mock = createMockModel({
	handler: context => {
		const content = context.messages.findLast(message => message.role === "user")?.content;
		const text =
			typeof content === "string" ? content : content?.map(part => (part.type === "text" ? part.text : "")).join("");
		return text?.includes("long turn") ? held : reply;
	},
});
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const jobs = Bun.env.SETTLE_HOLD_PAUSED_JOB === "1" ? new AsyncJobManager({}) : undefined;
const providerSessionId = Bun.env.SETTLE_HOLD_PROVIDER_SESSION_ID || undefined;
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"retry.usageAwareFallback": true,
	}),
	modelRegistry,
	extensionRunner,
	...(providerSessionId ? { providerSessionId } : {}),
	...(jobs ? { agentId: "Main", ownedAsyncJobManager: jobs } : {}),
});
jobs?.register("bash", "wake the run", ({ signal }) => delay(600_000, "job finished", { signal }), { ownerId: "Main" });
authStorage.health.model = (_provider, { signal }) => {
	if (!preflightHoldArmed) return Promise.resolve({ state: "unknown" as const, accounts: [] });
	preflightHoldArmed = false;
	const aborted = Promise.withResolvers<never>();
	const release = () => aborted.reject(signal?.reason);
	if (signal?.aborted) release();
	else signal?.addEventListener("abort", release, { once: true });
	session.emitNotice("info", "preflight held");
	return aborted.promise;
};
const originalAbort = session.abort.bind(session);
session.abort = async (...args) => {
	try {
		await originalAbort(...args);
	} finally {
		const gate = holdRelease;
		holdRelease = undefined;
		gate?.resolve();
		if (resumeHoldRequested) {
			resumeHoldRequested = false;
			preflightHoldArmed = true;
		}
	}
};
const originalAbortBranchSummary = session.abortBranchSummary.bind(session);
session.abortBranchSummary = () => {
	const gate = goalHookRelease;
	goalHookRelease = undefined;
	gate?.resolve();
	originalAbortBranchSummary();
};
await runRpcMode(session);

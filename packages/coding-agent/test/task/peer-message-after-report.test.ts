/**
 * An IRC message that reaches a message-result subagent from anyone but its
 * parent (or as a broadcast) during or right after its final report turn is
 * answered in its own wake turn: the report stays the run's result, and a
 * direct sender still gets the reply. A process-watch notice pending then does
 * not replace the report either.
 */
import { afterEach, beforeEach, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type Context, tokenUsage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { PROCESS_WATCH_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";

setDefaultTimeout(20_000);

const AGENT_ID = "Reporter";
const PARENT_ID = "Main";
const PEER_ID = "Peer";
const CHILD_ID = "Reporter.Child";
const REPORT = "FULL_REPORT: findings one, two, three.";
const PEER_BODY = "Quick question?";
const PARENT_BODY = "Parent asks: anything else?";
const WAKE_BODY = "Parent wake: recheck one thing.";
const MOCK_API_SOURCE = "test/peer-message-after-report";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const AGENT: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	tools: ["read"],
	source: "bundled",
};

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let manager: AsyncJobManager;
/** Teardown registered by runs and gates, run before the globals reset. */
const cleanups: Array<() => void> = [];

function restoreEnvValue(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-peer-after-report-"));
	const home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
	manager = new AsyncJobManager({ maxRunningJobs: 4 });
	AsyncJobManager.setInstance(manager);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	AsyncJobManager.setInstance(undefined);
	await manager.dispose({ timeoutMs: 1_000 });
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

/** Text of the newest non-assistant message the model sees. */
function latestInput(context: Context): string {
	const message = context.messages.findLast(candidate => candidate.role !== "assistant");
	const content = message?.content as unknown;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("");
}

/** Answers whatever the newest input asks: a peer question, a parent request, a parent wake, else the report. */
function answer(context: Context): MockResponse {
	const input = latestInput(context);
	if (input.includes(PEER_BODY)) return { content: ["PEER_REPLY"] };
	if (input.includes(PARENT_BODY)) return { content: ["PARENT_ANSWER"] };
	if (input.includes(WAKE_BODY)) return { content: ["WAKE_ANSWER"] };
	return { content: [REPORT] };
}

const send = (from: string, body: string, broadcast?: boolean) =>
	IrcBus.global().send({ from, to: AGENT_ID, body, ...(broadcast ? { broadcast } : {}) });

/** Starts a plain (message-result) subagent run; `beforeResponse` gates request `n` so a test can deliver mid-turn. */
async function startRun(options: {
	beforeResponse?: (request: number) => Promise<void> | void;
	respond?: (request: number, context: Context) => MockResponse;
	idleTtlMs?: number;
	deferIrcWakeRelease?: (release: () => void) => void;
	structured?: boolean;
	skills?: Skill[];
	extension?: ExtensionFactory;
	settings?: Record<string, unknown>;
}) {
	const cwd = path.join(root, "home", "work");
	const artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(artifactsDir, { recursive: true });
	await Bun.write(path.join(cwd, "notes.txt"), "notes\n");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	let request = 0;
	const mock = createMockModel({
		handler: async context => {
			const n = ++request;
			await options.beforeResponse?.(n);
			return options.respond?.(n, context) ?? answer(context);
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	const deliveries: string[] = [];
	const unregisterSink = manager.registerDeliverySink(PARENT_ID, (_jobId, text) => {
		deliveries.push(text);
	});
	cleanups.push(unregisterSink, () => authStorage.close());
	// The peer has no session: what the subagent sends it lands on this bus waiter.
	AgentRegistry.global().register({ id: PEER_ID, displayName: "peer", kind: "sub", session: null });
	const peerInbox = IrcBus.global().wait(PEER_ID, { from: AGENT_ID }, 10_000);
	const run = runSubprocess({
		cwd,
		artifactsDir,
		agent: AGENT,
		task: "report",
		index: 0,
		id: AGENT_ID,
		parentAgentId: PARENT_ID,
		asyncJobManager: manager,
		outputSchema: options.structured ? {} : undefined,
		modelOverride: "mock/mock-model",
		authStorage,
		modelRegistry,
		settings: Settings.isolated({
			"task.agentIdleTtlMs": options.idleTtlMs ?? 0,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: { default: "mock/mock-model" },
			...options.settings,
		}),
		backgroundLifecycle: "interactive",
		enableLsp: false,
		enableMCP: false,
		enableIrc: true,
		deferIrcWakeRelease: options.deferIrcWakeRelease,
		skills: options.skills,
		preloadedPreparedExtensions: options.extension
			? [{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: options.extension, error: null }]
			: undefined,
	});
	return {
		run,
		output: async () => (await run).output,
		artifactText: () => Bun.file(path.join(artifactsDir, `${AGENT_ID}.md`)).text(),
		artifactsDir,
		delivered: () => deliveries.join("\n"),
		deliveries,
		peerReply: async () => (await peerInbox)?.body,
		mock,
		/** Whether any request showed the model the peer's message. */
		sawPeer: () => mock.calls.some(call => latestInput(call.context).includes(PEER_BODY)),
		followUp: (outputSchema?: object) =>
			runSubagentFollowUpTurn({ id: AGENT_ID, agent: AGENT, message: "report again", artifactsDir, outputSchema }),
	};
}

/** Lets the subagent's current turn, its relays and the parent's deliveries settle. */
async function settle(): Promise<void> {
	const handle = AgentRegistry.global().get(AGENT_ID)?.session;
	if (handle) {
		const session = localSession(handle);
		await session.waitForIdle();
		await session.waitForIrcReplies();
	}
	await manager.waitForOwnerJobs(PARENT_ID);
	await manager.drainDeliveries({ filter: { ownerId: PARENT_ID } });
}

/** Gate for request `n`: `started` resolves when the request begins, which then waits for `release`. */
function gate(n: number) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	cleanups.push(() => release.resolve());
	return {
		started: started.promise,
		release: () => release.resolve(),
		beforeResponse: async (request: number) => {
			if (request !== n) return;
			started.resolve();
			await release.promise;
		},
	};
}

/**
 * Sends `body` from `from` once the report's loop (request 1) has stopped, before the run settles:
 * at its pause when background work keeps the run open, else at the run's end.
 */
function afterReport(from: string, body: string) {
	const sent = Promise.withResolvers<{ outcome: string }>();
	return {
		sent: sent.promise,
		beforeResponse: (request: number) => {
			if (request !== 1) return;
			const session = AgentRegistry.global().get(AGENT_ID)?.session;
			const unsubscribe = session?.subscribe(event => {
				if (event.type !== "agent_end" && event.type !== "agent_pause") return;
				unsubscribe?.();
				sent.resolve(send(from, body));
			});
		},
	};
}

/** On request 1, start an owned background job that holds the run open until `job` resolves. */
function holdRunOpen(request: number, job: PromiseWithResolvers<void>): void {
	if (request !== 1) return;
	cleanups.push(() => job.resolve());
	manager.register(
		"bash",
		"background work",
		async () => {
			await job.promise;
			return "done";
		},
		{ ownerId: AGENT_ID, agentId: AGENT_ID },
	);
}

/** Yields `data(request, input)` on every request except `proseRequest`, which ends in prose. */
function structuredResponder(proseRequest: number, data: (request: number, input: string) => string) {
	return (request: number, context: Context): MockResponse => {
		if (context.messages.at(-1)?.role === "toolResult") return { content: ["ok"] };
		if (request === proseRequest) return { content: ["Working on it."] };
		const args = { type: "result", data: data(request, latestInput(context)) };
		return { content: [{ type: "toolCall", id: `yield-${request}`, name: "yield", arguments: args }] };
	};
}

it("keeps the report when a peer message arrives during the final report turn, and relays the reply to the peer", async () => {
	const report = gate(1);
	const child = await startRun({ beforeResponse: report.beforeResponse });
	await report.started;
	expect((await send(PEER_ID, PEER_BODY)).outcome).toBe("injected");
	report.release();

	expect(await child.output()).toBe(REPORT);
	expect(await child.peerReply()).toBe("PEER_REPLY");
	await settle();
	expect(await child.artifactText()).toBe(REPORT);
	expect(child.delivered()).not.toContain("PEER_REPLY");
});

it("returns the report without waiting for the turn that answers a peer", async () => {
	const report = gate(1);
	const peerTurn = gate(2);
	const child = await startRun({
		beforeResponse: async request => {
			await report.beforeResponse(request);
			await peerTurn.beforeResponse(request);
		},
	});
	await report.started;
	await send(PEER_ID, PEER_BODY);
	report.release();

	// The peer's turn stays gated until the run returns: a run that waited on it never would.
	expect(await child.output()).toBe(REPORT);
	peerTurn.release();
	expect(await child.peerReply()).toBe("PEER_REPLY");
});

it("keeps the report when answering the peer takes tool calls", async () => {
	const report = gate(1);
	const lookup = { type: "toolCall" as const, id: "call-peer", name: "read", arguments: { path: "notes.txt" } };
	const child = await startRun({
		beforeResponse: report.beforeResponse,
		// Report, then answer the peer after looking something up.
		respond: request => ({ content: [request === 1 ? REPORT : request === 2 ? lookup : "PEER_REPLY"] }),
	});
	await report.started;
	await send(PEER_ID, PEER_BODY);
	report.release();

	expect(await child.output()).toBe(REPORT);
	expect(await child.peerReply()).toBe("PEER_REPLY");
	await settle();
	expect(await child.artifactText()).toBe(REPORT);
});

it("keeps the report when a peer message arrives right after the final report turn", async () => {
	const peer = afterReport(PEER_ID, PEER_BODY);
	const child = await startRun({ beforeResponse: peer.beforeResponse });

	expect(await child.output()).toBe(REPORT);
	expect((await peer.sent).outcome).not.toBe("failed");
	expect(await child.peerReply()).toBe("PEER_REPLY");
	await settle();
	expect(await child.artifactText()).toBe(REPORT);
	expect(child.delivered()).not.toContain("PEER_REPLY");
});

it("answers a peer message that arrives while the run waits on background work in a turn of its own", async () => {
	const job = Promise.withResolvers<void>();
	const peer = afterReport(PEER_ID, PEER_BODY);
	const child = await startRun({
		beforeResponse: request => {
			holdRunOpen(request, job);
			peer.beforeResponse(request);
		},
	});

	expect((await peer.sent).outcome).not.toBe("failed");
	job.resolve();
	expect(await child.output()).toBe(REPORT);
	expect(await child.peerReply()).toBe("PEER_REPLY");
});

it("lets the agent answer its own child's question while its run waits on that child's work", async () => {
	const job = Promise.withResolvers<void>();
	const childAsked = afterReport(CHILD_ID, PEER_BODY);
	const answering = Promise.withResolvers<void>();
	AgentRegistry.global().register({
		id: CHILD_ID,
		displayName: "child",
		kind: "sub",
		parentId: AGENT_ID,
		session: null,
	});
	const child = await startRun({
		beforeResponse: request => {
			holdRunOpen(request, job);
			// The question is answered before the work it may be blocking finishes.
			if (request === 2) answering.resolve();
			childAsked.beforeResponse(request);
		},
	});

	expect((await childAsked.sent).outcome).toBe("woken");
	await answering.promise;
	job.resolve();
	expect(await child.output()).toBe(REPORT);
});

it.each([false, true])(
	"does not park an agent while it holds a peer's message for its own turn (pooled yield contract: %p)",
	async pooled => {
		const peer = afterReport(PEER_ID, PEER_BODY);
		const held = Promise.withResolvers<() => void>();
		const child = await startRun({
			beforeResponse: peer.beforeResponse,
			idleTtlMs: 1,
			deferIrcWakeRelease: release => held.resolve(release),
		});
		expect(await child.output()).toBe(REPORT);
		const release = await held.promise;
		const session = AgentRegistry.global().get(AGENT_ID)?.session;
		if (!session) throw new Error("kept-alive subagent has no live session");
		// A pooled worker's yield contract outlives the hold, so the released message stays queued.
		if (pooled) {
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			release();
		}
		// Each firing of the idle timer asks whether messages are pending and re-arms if so: a second ask means the
		// first firing ran to its end without parking the agent.
		const pendingAsked = vi.spyOn(session, "ircWakesPending", "get");
		const status = () => AgentRegistry.global().get(AGENT_ID)?.status;
		while (pendingAsked.mock.calls.length < 2 && status() !== "parked") await Bun.sleep(1);
		expect(status()).not.toBe("parked");
		if (pooled) await session.setWorkPoolYieldItems([]);
		else release();
		expect(await child.peerReply()).toBe("PEER_REPLY");
	},
);

it("keeps a follow-up turn's report when a peer message arrives right after it", async () => {
	const peer = afterReport(PEER_ID, PEER_BODY);
	const child = await startRun({
		// Request 2 is the follow-up's report turn.
		beforeResponse: request => peer.beforeResponse(request - 1),
		respond: (request, context) => (request === 2 ? { content: ["FOLLOW_UP_REPORT"] } : answer(context)),
	});
	expect(await child.output()).toBe(REPORT);

	expect((await child.followUp()).output).toBe("FOLLOW_UP_REPORT");
	expect(await child.peerReply()).toBe("PEER_REPLY");
	await settle();
	expect(await child.artifactText()).toBe("FOLLOW_UP_REPORT");
});

it("keeps a structured run's yield when a peer message arrives as a turn of it ends without yielding", async () => {
	const child = await startRun({
		structured: true,
		// Request 1 ends in prose while a peer message arrives; the driver then reminds the agent to yield.
		beforeResponse: request => {
			if (request === 1) void send(PEER_ID, PEER_BODY);
		},
		respond: structuredResponder(1, (_request, input) => (input.includes(PEER_BODY) ? "PEER_PAYLOAD" : "INITIAL")),
	});

	const output = await child.output();
	expect(output).toContain("INITIAL");
	expect(output).not.toContain("PEER_PAYLOAD");
	await settle();
	expect(child.sawPeer()).toBe(true);
});

it("keeps a structured follow-up's yield when a peer message arrives as a turn of it ends without yielding", async () => {
	let peerSent: Promise<{ outcome: string }> | undefined;
	const child = await startRun({
		structured: true,
		// Request 1 yields the first run. Request 2, the follow-up's first turn, ends in prose
		// while a peer message arrives; the driver then reminds the agent to yield.
		beforeResponse: request => {
			if (request === 2) peerSent = send(PEER_ID, PEER_BODY);
		},
		respond: structuredResponder(2, (request, input) =>
			input.includes(PEER_BODY) ? "PEER_PAYLOAD" : request === 1 ? "INITIAL" : "FOLLOW_UP",
		),
	});
	expect(await child.output()).toContain("INITIAL");

	const followUp = await child.followUp({});
	expect((await peerSent)?.outcome).not.toBe("failed");
	expect(followUp.output).toContain("FOLLOW_UP");
	expect(followUp.output).not.toContain("PEER_PAYLOAD");
	await settle();
	// The peer's message was answered in a turn of its own.
	expect(child.sawPeer()).toBe(true);
});

it("still answers the parent's own message that arrives right after the final report turn as the run's result", async () => {
	const parent = afterReport(PARENT_ID, PARENT_BODY);
	const child = await startRun({ beforeResponse: parent.beforeResponse });

	expect(await child.output()).toBe("PARENT_ANSWER");
	expect((await parent.sent).outcome).not.toBe("failed");
	await settle();
	// The run's own result carries the answer; no separate wake result follows it.
	expect(child.deliveries).toEqual([]);
});

it.each([PEER_ID, PARENT_ID])(
	"keeps the report when a broadcast from %s arrives during the final report turn, without replying to it",
	async from => {
		const report = gate(1);
		const broadcastTurn = gate(2);
		const child = await startRun({
			beforeResponse: async request => {
				await report.beforeResponse(request);
				await broadcastTurn.beforeResponse(request);
			},
		});
		await report.started;
		expect((await send(from, PEER_BODY, true)).outcome).toBe("injected");
		report.release();
		expect(await child.output()).toBe(REPORT);

		// The broadcast still gets its own turn; nothing is sent back for it.
		broadcastTurn.release();
		await broadcastTurn.started;
		await settle();
		expect(await child.artifactText()).toBe(REPORT);
		expect(IrcBus.global().sentSince(AGENT_ID, from, 0)).toBe(false);
		expect(child.delivered()).not.toContain("PEER_REPLY");
	},
);

it("delivers a parent wake turn's answer, not its reply to a peer message that arrived during it", async () => {
	const wake = gate(2);
	const child = await startRun({ beforeResponse: wake.beforeResponse });
	expect(await child.output()).toBe(REPORT);

	expect((await send(PARENT_ID, WAKE_BODY)).outcome).toBe("woken");
	await wake.started;
	expect((await send(PEER_ID, PEER_BODY)).outcome).toBe("injected");
	wake.release();

	expect(await child.peerReply()).toBe("PEER_REPLY");
	await settle();
	expect(child.delivered()).toContain("WAKE_ANSWER");
	expect(child.delivered()).not.toContain("PEER_REPLY");
	expect(await child.artifactText()).toBe("WAKE_ANSWER");
});

it("keeps the committed skill listing on the first request after a warm IRC wake", async () => {
	const skills = ["hidden-on-refresh", "hidden-later"].map(name => {
		const baseDir = path.join(root, name);
		return {
			name,
			description: `Test skill ${name}`,
			baseDir,
			filePath: path.join(baseDir, "SKILL.md"),
			source: "test",
		};
	});
	const child = await startRun({
		skills,
		extension: pi => {
			pi.on("before_agent_start", () => {
				pi.registerTool({
					name: "late_tool",
					loadMode: "essential",
					label: "late_tool",
					description: "Tool registered at the first turn and on revival",
					parameters: type({}),
					async execute() {
						return { content: [{ type: "text", text: "late_tool ok" }] };
					},
				});
			});
		},
	});
	expect(await child.output()).toBe(REPORT);
	await settle();
	const requestPrompt = (index: number) => child.mock.calls[index]!.context.systemPrompt!.join("\n");
	expect(requestPrompt(0)).toContain("- hidden-on-refresh:");
	expect(requestPrompt(0)).toContain("- hidden-later:");
	expect(child.mock.calls[0]!.context.tools?.map(tool => tool.name)).toContain("late_tool");

	const session = localSession(AgentRegistry.global().get(AGENT_ID)!.session!);
	await session.setSkillHidden("hidden-on-refresh", true);
	await session.foldHead();
	expect((await send(PARENT_ID, WAKE_BODY)).outcome).toBe("woken");
	await settle();
	const lastPrompt = requestPrompt(child.mock.calls.length - 1);
	expect(lastPrompt).not.toContain("- hidden-on-refresh:");
	expect(lastPrompt).toContain("- hidden-later:");

	// The mock keeps no prompt cache, so this hide folds into the committed listing at once.
	await session.setSkillHidden("hidden-later", true);
	expect(session.headChangeHeld).toBe(false);
	// Each revival sends the committed listing it was parked with; a second park checks the
	// revived head committed the listing it rendered.
	for (let wake = 0; wake < 2; wake++) {
		await AgentLifecycleManager.global().park(AGENT_ID);
		const warmCall = child.mock.calls.length;
		expect((await send(PARENT_ID, WAKE_BODY)).outcome).toBe("revived");
		await settle();
		expect(child.mock.calls[warmCall]!.context.tools?.map(tool => tool.name)).toContain("late_tool");
		expect(requestPrompt(warmCall)).not.toContain("- hidden-on-refresh:");
		expect(requestPrompt(warmCall)).not.toContain("- hidden-later:");
	}

	const revived = localSession(AgentRegistry.global().get(AGENT_ID)!.session!);
	await revived.foldHead();
	const refreshedCall = child.mock.calls.length;
	expect((await send(PARENT_ID, WAKE_BODY)).outcome).toBe("woken");
	await settle();
	expect(requestPrompt(refreshedCall)).not.toContain("- hidden-on-refresh:");
	expect(requestPrompt(refreshedCall)).not.toContain("- hidden-later:");
});

it("still answers the parent's own request that arrives during the final report turn", async () => {
	const report = gate(1);
	const child = await startRun({ beforeResponse: report.beforeResponse });
	await report.started;
	expect((await send(PARENT_ID, PARENT_BODY)).outcome).toBe("injected");
	report.release();

	expect(await child.output()).toBe("PARENT_ANSWER");
	await settle();
	expect(await child.artifactText()).toBe("PARENT_ANSWER");
});

it("still shows a peer message to the agent within the run when it arrives while the agent works", async () => {
	const work = gate(1);
	const read = { type: "toolCall" as const, id: "call-1", name: "read", arguments: { path: "notes.txt" } };
	const child = await startRun({
		beforeResponse: work.beforeResponse,
		respond: request => ({ content: [request === 1 ? read : REPORT] }),
	});
	await work.started;
	expect((await send(PEER_ID, PEER_BODY)).outcome).toBe("injected");
	work.release();

	expect(await child.output()).toBe(REPORT);
	// The run's second request already carried the peer's message.
	expect(JSON.stringify(child.mock.calls[1]?.context.messages)).toContain(PEER_BODY);
	expect(child.mock.calls).toHaveLength(2);
});

it("keeps the report of a run and of its follow-up when a process-watch notice is pending as each ends", async () => {
	vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(async request => {
		const answer = { type: "choice", choice: "ready", probabilities: { ready: 1 }, confidence: 1 };
		const answers = Object.fromEntries(Object.keys(request.questions).map(id => [id, answer])) as never;
		return { api: "fake", provider: "fake", model: "judge", answers, usage: tokenUsage(0, 0) };
	});
	const server = Promise.withResolvers<string>();
	cleanups.push(() => server.resolve("stopped"));
	const { run, followUp, mock } = await startRun({
		idleTtlMs: 60_000,
		settings: { "async.processWatch.enabled": true, "async.processWatch.schedule": [0.01] },
		beforeResponse: async n => {
			if (n > 2) return;
			const { yieldQueue } = localSession(AgentRegistry.global().get(AGENT_ID)!.session!);
			manager.register("bash", "bun run dev", () => server.promise, {
				id: `server-${n}`,
				ownerId: AGENT_ID,
				holdsRun: false,
			});
			for (let i = 0; i < 1000 && !yieldQueue.hasDeliverable(PROCESS_WATCH_MESSAGE_TYPE); i++) await Bun.sleep(5);
			expect(yieldQueue.hasDeliverable(PROCESS_WATCH_MESSAGE_TYPE)).toBe(true);
		},
		respond: n => ({ content: [n <= 2 ? `${REPORT} ${n}` : "The dev server is still up."] }),
	});

	const first = await run;
	expect(first.output).toContain(`${REPORT} 1`);
	expect(first.handedOffJobs?.map(job => job.id)).toEqual(["server-1"]);
	expect((await followUp()).output).toContain(`${REPORT} 2`);
	expect(mock.calls).toHaveLength(2);
});

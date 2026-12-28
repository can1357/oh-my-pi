/** Where a session takes a process-watch notice: never after a turn whose text someone else reads as the result. */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { tokenUsage } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async";
import { cfgAsyncProcessWatchEnabled, cfgAsyncProcessWatchSchedule } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	PROCESS_WATCH_MESSAGE_TYPE,
	type ProcessWatchNotice,
} from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const MOCK_API_SOURCE = "test/process-watch-boundary";
const REPORT = "FULL_REPORT";

let kit: LeanSessionKit;
let release: PromiseWithResolvers<string>;

beforeEach(() => {
	registerMockApi(MOCK_API_SOURCE);
	kit = new LeanSessionKit("pi-process-watch-boundary-", { keys: ["mock"] });
	release = Promise.withResolvers();
	vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(async request => {
		const answer = { type: "choice", choice: "ready", probabilities: { ready: 1 }, confidence: 1 };
		const answers = Object.fromEntries(Object.keys(request.questions).map(id => [id, answer])) as never;
		return { api: "fake", provider: "fake", model: "judge", answers, usage: tokenUsage(0, 0) };
	});
});

afterEach(async () => {
	release.resolve("done");
	await kit[Symbol.asyncDispose]();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
});

const pending = (session: AgentSession) => session.yieldQueue.hasDeliverable(PROCESS_WATCH_MESSAGE_TYPE);

async function noticeQueued(session: AgentSession): Promise<void> {
	for (let i = 0; i < 1000 && !pending(session); i++) await Bun.sleep(5);
	expect(pending(session)).toBe(true);
}

/** A session whose model answers as `respond` says for request `n` (from 1). */
async function start(
	respond: (n: number) => Promise<MockResponse> | MockResponse,
	options: Partial<CreateAgentSessionOptions> = {},
	overrides: Record<string, unknown> = {},
) {
	let requests = 0;
	const model = createMockModel({ handler: () => respond(++requests) });
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"todo.enabled": false,
		"async.processWatch.enabled": true,
		"async.processWatch.schedule": [0.01],
		"async.processWatch.everySeconds": 3600,
		...overrides,
	});
	const session = await kit.start({ model, settings, toolNames: ["read"], ...options });
	/** For each request so far, whether a notice the session took was in it. */
	const sawNotice = () => {
		const notices = session.messages.flatMap(message =>
			message.role === "custom" && message.customType === PROCESS_WATCH_MESSAGE_TYPE
				? [JSON.stringify(message.content).slice(1, -1)]
				: [],
		);
		return model.calls.map(call => {
			const sent = JSON.stringify(call.context.messages);
			return notices.some(notice => sent.includes(notice));
		});
	};
	return { session, settings, sawNotice };
}

/** Leaves a command running, as `cmd &` does under a host that does not wait for it. */
function leaveRunning(manager: AsyncJobManagerApi | undefined, ownerId: string): void {
	manager!.register("bash", "bun run dev", () => release.promise, { id: "bg1", ownerId, holdsRun: false });
}

const readCall = (): MockResponse => ({
	content: [{ type: "toolCall", name: "read", arguments: { path: path.join(kit.dir.path(), "notes.txt") } }],
});

it.each<[string, Partial<CreateAgentSessionOptions>, boolean]>([
	["the main agent of an interactive session", { backgroundLifecycle: "interactive" }, true],
	["a run an external host drives", { backgroundLifecycle: "externalHost" }, false],
	[
		"a subagent, /tan or vibe worker of an interactive session",
		{ backgroundLifecycle: "interactive", parentTaskPrefix: "Worker", agentId: "Worker" },
		false,
	],
])("a notice pending as a turn ends: %s", async (_who, options, extendsRun) => {
	await Bun.write(kit.dir.join("notes.txt"), "notes\n");
	const host = options.parentTaskPrefix ? await start(() => ({ content: ["unused"] })) : undefined;
	const { session, sawNotice } = await start(
		async n => {
			if (n === 1) {
				leaveRunning(session.asyncJobManager, session.getAgentId()!);
				await noticeQueued(session);
				return { content: [REPORT] };
			}
			return !extendsRun && n === 2 ? readCall() : { content: ["later"] };
		},
		{ ...options, ...(host && { asyncJobManager: host.session.asyncJobManager }) },
	);

	await session.prompt("report");
	await session.waitForIdle();

	expect(sawNotice()).toEqual(extendsRun ? [false, true] : [false]);
	if (extendsRun) return;
	// Held, not lost: the next run reads it after its first tool batch.
	await session.prompt("go on");
	await session.waitForIdle();
	expect(sawNotice()).toEqual([false, false, true]);
});

it("drops a pending notice about a job handed to the parent, whose own watch judges it", async () => {
	await Bun.write(kit.dir.join("notes.txt"), "notes\n");
	const main = await start(() => ({ content: ["unused"] }), { backgroundLifecycle: "interactive" });
	const manager = main.session.asyncJobManager;
	const helper = await start(
		async n => {
			if (n === 2) return readCall();
			if (n > 2) return { content: ["later"] };
			leaveRunning(manager, "Helper");
			await noticeQueued(helper.session);
			return { content: [REPORT] };
		},
		{
			backgroundLifecycle: "interactive",
			parentTaskPrefix: "Helper",
			agentId: "Helper",
			asyncJobManager: manager,
		},
	);
	await helper.session.prompt("report");
	await helper.session.waitForIdle();

	expect(helper.session.handOffBashJobs(main.session.getAgentId()!).map(job => job.id)).toEqual(["bg1"]);

	await noticeQueued(main.session);
	expect(pending(helper.session)).toBe(false);
	await helper.session.prompt("go on");
	await helper.session.waitForIdle();
	expect(helper.sawNotice()).not.toContain(true);
});

it("tells the agent about its own job only, not about the user's /tan or a tangent's later turn", async () => {
	const { session } = await start(() => ({ content: ["unused"] }), { backgroundLifecycle: "interactive" });
	const manager = session.asyncJobManager!;
	const ownerId = session.getAgentId()!;
	manager.register("task", "/tan check the docs", async () => "Checked.", {
		ownerId,
		agentId: "Docs",
		request: "check the docs",
	});
	await manager.waitForOwnerJobs(ownerId);
	await manager.drainDeliveries({ filter: { ownerId } });

	// The user messaged the finished tangent: that turn's job carries no request.
	manager.register("task", "Docs", () => release.promise, { id: "Docs", ownerId, agentId: "Docs" });
	manager.register("task", "/tan refactor the uploader", () => release.promise, {
		id: "tan-uploader",
		ownerId,
		agentId: "Uploader",
		request: "refactor the uploader",
	});
	leaveRunning(manager, ownerId);
	await noticeQueued(session);

	const told = session.yieldQueue.drainLazy().flatMap(entry => {
		const message = entry();
		if (message?.role !== "custom" || message.customType !== PROCESS_WATCH_MESSAGE_TYPE) return [];
		return (message.details as ProcessWatchNotice).jobs.map(job => job.jobId);
	});
	expect(told).toEqual(["bg1"]);
});

it("leaves out a tangent's later turn whose finished job row is evicted while the agent's run goes on", async () => {
	const told: string[] = [];
	const { session } = await start(
		async n => {
			if (n > 1) return { content: ["later"] };
			const manager = session.asyncJobManager!;
			const ownerId = session.getAgentId()!;
			manager.register("task", "/tan check the docs", async () => "Checked.", {
				ownerId,
				agentId: "Docs",
				request: "check the docs",
			});
			await manager.waitForOwnerJobs(ownerId);
			await manager.drainDeliveries({ filter: { ownerId } });
			expect(manager.evictCompletedJobs({ ownerId })).toBe(1);

			manager.register("task", "Docs", () => release.promise, { id: "Docs", ownerId, agentId: "Docs" });
			leaveRunning(manager, ownerId);
			await noticeQueued(session);
			for (const entry of session.yieldQueue.drainLazy()) {
				const message = entry();
				if (message?.role !== "custom" || message.customType !== PROCESS_WATCH_MESSAGE_TYPE) continue;
				told.push(...(message.details as ProcessWatchNotice).jobs.map(job => job.jobId));
			}
			release.resolve("done");
			return { content: [REPORT] };
		},
		{ backgroundLifecycle: "interactive" },
	);

	await session.prompt("report");
	await session.waitForIdle();
	expect(told).toEqual(["bg1"]);
});

it("drops a pending notice for good when the setting is turned off", async () => {
	const { session, settings } = await start(() => ({ content: ["unused"] }));
	leaveRunning(session.asyncJobManager, session.getAgentId()!);
	await noticeQueued(session);

	cfgAsyncProcessWatchEnabled.override(settings, false);
	expect(pending(session)).toBe(false);

	// The job still runs and its next look is an hour away: only the old notice could be pending.
	// A settings listener runs in the microtask after the change.
	await Promise.resolve();
	cfgAsyncProcessWatchEnabled.override(settings, true);
	expect(pending(session)).toBe(false);
});

it.each<[string, Record<string, unknown>, (settings: Settings) => void]>([
	[
		"the watch is turned on",
		{ "async.processWatch.enabled": false },
		settings => cfgAsyncProcessWatchEnabled.override(settings, true),
	],
	[
		"its schedule is shortened",
		{ "async.processWatch.schedule": [3600] },
		settings => cfgAsyncProcessWatchSchedule.override(settings, [0.01]),
	],
])("a wait with no window ends on a flagged job once %s during it", async (_what, before, change) => {
	const { session, settings, sawNotice } = await start(
		n => {
			if (n > 1) return { content: ["done"] };
			leaveRunning(session.asyncJobManager, session.getAgentId()!);
			return { content: [{ type: "toolCall", name: "wait", arguments: {} }] };
		},
		{ backgroundLifecycle: "interactive", toolNames: ["wait"] },
		{ "wait.idleTimeout": "none", ...before },
	);
	const waiting = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "tool_execution_start" && event.toolName === "wait") waiting.resolve();
	});

	const run = session.prompt("watch the dev server");
	await waiting.promise;
	change(settings);
	await run;
	await session.waitForIdle();

	expect(sawNotice()).toEqual([false, true]);
});

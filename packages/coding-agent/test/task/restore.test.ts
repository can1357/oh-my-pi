import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { snapshotJobs } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { buildAsyncResultBatchMessage } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { recordSessionActivation, SESSION_EXIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { taskResult } from "../helpers/Ucodingagen10";

function assistant(fields: Partial<AssistantMessage>): AssistantMessage {
	return { ...createAssistantMessage("all done"), model: "claude-sonnet-4-5", ...fields };
}

/** A turn the process died in, mid tool call (no result, no exit record). */
const cutOff: Message[] = [
	{ role: "user", content: "work", timestamp: Date.now() },
	assistant({
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
		stopReason: "toolUse",
	}),
];
/** A turn that ended on the model's own answer. */
const finished: Message[] = [{ role: "user", content: "work", timestamp: Date.now() }, assistant({})];

/** Writes subagent `id`'s transcript under the main session `mainFile`, with its spawn contract. */
async function writeSubagent(
	mainFile: string,
	cwd: string,
	id: string,
	messages: Message[],
	agent?: string,
	parentToolCallId?: string,
): Promise<string> {
	const file = path.join(mainFile.slice(0, -6), `${id}.jsonl`);
	const manager = await SessionManager.open(file, undefined, undefined, {
		initialCwd: cwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	manager.appendSessionInit({
		systemPrompt: ["sub prompt"],
		task: `${id} task`,
		tools: ["read", "yield"],
		agent,
		parentToolCallId,
	});
	for (const message of messages) manager.appendMessage(message);
	await manager.close();
	return file;
}

describe("restoreSession (omp --restore)", () => {
	const ids = ["Cut", "Done", "Killed", "Fresh", "Kid", "Finished"];
	let root: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		await root?.dispose();
		root = undefined;
		authStorage?.close();
		authStorage = undefined;
		for (const id of ids) AgentRegistry.global().unregister(id);
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function createRoot(sessionManager: SessionManager): Promise<AgentSession> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected a bundled test model");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		manager = new AsyncJobManager({});
		root = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: createMockModel({ handler: () => ({ content: ["done"] }) }).stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			ownedAsyncJobManager: manager,
		});
		return root;
	}

	async function recoverSubagents(): Promise<string[]> {
		if (!root) throw new Error("Expected a root agent session");
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue({
			index: 0,
			id: "Fresh",
			agent: "Fresh",
			agentSource: "user",
			task: "Fresh task",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		});
		const outcome = await restoreSession(root);
		const job = manager?.getJob("Fresh");
		if (!job) throw new Error("Expected restored subagent job");
		await job.promise;
		return outcome.subagents;
	}

	it("goes on with each subagent cut off mid-turn as a job its parent receives, not with finished or killed ones", async () => {
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-subagents-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		setSystemTime();
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await writeSubagent(mainFile, cwd, "Cut", cutOff, "scout");
		await writeSubagent(mainFile, cwd, "Done", finished);
		const killed = await writeSubagent(mainFile, cwd, "Killed", cutOff);
		await Bun.write(getAgentTombstonePath(killed), "");
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);

		manager = new AsyncJobManager({});
		const delivered: string[] = [];
		manager.registerDeliverySink(MAIN_AGENT_ID, jobId => {
			delivered.push(jobId);
		});
		const result = taskResult("Cut", "Cut", {
			agentSource: "user",
			task: "Cut task",
			output: "finished after the restart",
		});
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(result);
		const restoreTurn = vi.fn(async () => true);
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: restoreTurn,
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);

		expect(outcome).toEqual({ turn: true, subagents: ["Cut"] });
		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp.mock.calls[0]![0]).toMatchObject({
			id: "Cut",
			agent: { name: "Cut" },
			restore: true,
			message: "Cut task",
			softRequestBudget: 100,
		});
		await manager.getJob("Cut")!.promise;
		await manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID } });
		expect(delivered).toEqual(["Cut"]);
		await active.close();
	});

	it("does not restart an abandoned subagent after the parent ran a replacement in a later process", async () => {
		setSystemTime(new Date("2026-10-10T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-stale-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		recordSessionActivation(main);
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		setSystemTime(new Date("2026-10-11T00:00:00Z"));
		recordSessionActivation(main);
		await writeSubagent(mainFile, cwd, "Done", finished);
		setSystemTime(new Date("2026-10-11T00:01:00Z"));
		await writeSubagent(mainFile, cwd, "Fresh", cutOff);
		setSystemTime(new Date("2026-10-22T00:00:00Z"));
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue({
			index: 0,
			id: "Fresh",
			agent: "Fresh",
			agentSource: "user",
			task: "Fresh task",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		});
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);
		expect(outcome.subagents).toEqual(["Fresh"]);
		expect(followUp).toHaveBeenCalledTimes(1);
		await active.close();
	});

	it("tells each parent which of its spawning calls continue as restored children, so it does not spawn them again", async () => {
		setSystemTime(new Date("2026-10-12T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-continuing-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		recordSessionActivation(main);
		setSystemTime(new Date("2026-10-12T00:01:00Z"));
		const cut = await writeSubagent(mainFile, cwd, "Cut", cutOff, undefined, "call_cut");
		await writeSubagent(cut, cwd, "Kid", cutOff, undefined, "call_kid");
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementation(async ({ id }) => taskResult(id, id, { agentSource: "user", task: `${id} task` }));
		const restoreTurn = vi.fn(async () => true);
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: restoreTurn,
		} as unknown as AgentSession;

		expect((await restoreSession(session)).subagents).toEqual(["Cut", "Kid"]);
		expect(restoreTurn).toHaveBeenCalledWith({ call_cut: ["Cut"] });
		await Promise.all([manager.getJob("Cut")!.promise, manager.getJob("Kid")!.promise]);
		const continuing = Object.fromEntries(followUp.mock.calls.map(([options]) => [options.id, options.continuing]));
		expect(continuing).toEqual({ Cut: { call_kid: ["Kid"] }, Kid: {} });
		await active.close();
	});

	it("recovers a revived subagent when another process exits before its turn is written", async () => {
		tempDir = TempDir.createSync("pi-restore-revival-crash-");
		const cwd = tempDir.path();
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		const original = SessionManager.create(cwd, path.join(cwd, "sessions"));
		original.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		recordSessionActivation(original);
		await original.ensureOnDisk();
		const mainFile = original.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		setSystemTime(new Date("2026-10-09T00:01:00Z"));
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		await original.close();

		setSystemTime(new Date("2026-10-22T00:00:00Z"));
		const first = await SessionManager.open(mainFile);
		recordSessionActivation(first);
		const result = taskResult("Cut", "Cut", { agentSource: "user", task: "Cut task", output: "done" });
		const pending = Promise.withResolvers<typeof result>();
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementationOnce(() => pending.promise)
			.mockResolvedValue(result);
		manager = new AsyncJobManager({});
		const firstRun = {
			sessionManager: first,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession;
		try {
			expect((await restoreSession(firstRun)).subagents).toEqual(["Cut"]);
			expect(followUp).toHaveBeenCalledTimes(1);
			await manager.dispose({ timeoutMs: 0 });
			await first.close();

			setSystemTime(new Date("2026-10-23T00:00:00Z"));
			const second = await SessionManager.open(mainFile);
			try {
				recordSessionActivation(second);
				manager = new AsyncJobManager({});
				const secondRun = {
					sessionManager: second,
					asyncJobManager: manager,
					settings: Settings.isolated(),
					restoreInterruptedTurn: async () => false,
				} as unknown as AgentSession;
				expect((await restoreSession(secondRun)).subagents).toEqual(["Cut"]);
				const job = manager.getJob("Cut");
				if (!job) throw new Error("Expected restored subagent job");
				await job.promise;
				expect(followUp).toHaveBeenCalledTimes(2);
			} finally {
				await second.close();
			}
		} finally {
			pending.resolve(result);
			await first.close();
		}
	});

	it("restores a cut-off subagent from a session created with /new in this process", async () => {
		tempDir = TempDir.createSync("pi-restore-new-session-");
		const cwd = tempDir.path();
		const current = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(current);
		const active = await createRoot(current);
		expect(await active.newSession()).toBe(true);
		const newFile = current.getSessionFile();
		if (!newFile) throw new Error("Expected a persisted new session");

		setSystemTime(new Date(Date.now() + 60_000));
		await writeSubagent(newFile, cwd, "Fresh", cutOff);
		setSystemTime(new Date(Date.now() + 60_000));
		recordSessionActivation(current);

		expect(await recoverSubagents()).toEqual(["Fresh"]);
	});

	it("restores only work started after switching back to a previously abandoned session", async () => {
		tempDir = TempDir.createSync("pi-restore-switch-session-");
		const cwd = tempDir.path();
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		const target = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(target);
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("Expected a persisted target session");
		setSystemTime(new Date("2026-10-10T00:00:00Z"));
		await writeSubagent(targetFile, cwd, "Cut", cutOff);
		await target.close();

		const current = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(current);
		const active = await createRoot(current);
		setSystemTime(new Date("2026-10-11T00:00:00Z"));
		expect(await active.switchSession(targetFile)).toBe(true);
		setSystemTime(new Date("2026-10-11T00:01:00Z"));
		await writeSubagent(targetFile, cwd, "Fresh", cutOff);
		setSystemTime(new Date("2026-10-22T00:00:00Z"));
		recordSessionActivation(current);

		expect(await recoverSubagents()).toEqual(["Fresh"]);
	});

	it("does not guess which legacy subagents were running without a recorded process boundary", async () => {
		tempDir = TempDir.createSync("pi-restore-legacy-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		recordSessionActivation(main);
		await main.close();

		manager = new AsyncJobManager({});
		const session = {
			sessionManager: { getSessionFile: () => mainFile, getEntries: () => main.getEntries() },
			asyncJobManager: manager,
			restoreInterruptedTurn: async () => true,
		} as unknown as AgentSession;

		expect(await restoreSession(session)).toEqual({ turn: true, subagents: [] });
	});

	it("leaves a subagent whose run already delivered a terminal result alone", async () => {
		setSystemTime(new Date("2026-10-13T00:00:00Z"));
		tempDir = TempDir.createSync("@pi-restore-finished-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		// Both children stop mid-turn, as the transcript of a process that died without
		// recording an exit does.
		setSystemTime(new Date("2026-10-13T00:01:00Z"));
		await writeSubagent(mainFile, cwd, "Finished", cutOff, "scout");
		await writeSubagent(mainFile, cwd, "Cut", cutOff, "scout");
		// The parent's own journal records that Finished's run ended.
		setSystemTime(new Date("2026-10-13T00:02:00Z"));
		main.appendCustomMessageEntry("async-result", "Background job Finished has completed.", true, {
			jobs: [
				{
					jobId: "Finished",
					type: "task",
					status: "completed",
					agentId: "Finished",
					endTime: Date.parse("2026-10-13T00:01:30Z"),
				},
			],
		});
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockResolvedValue(taskResult("Cut", "Cut", { agentSource: "user", task: "Cut task" }));
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: vi.fn(async () => true),
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);

		expect(outcome.subagents).toEqual(["Cut"]);
		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp.mock.calls[0]![0]).toMatchObject({ id: "Cut" });
		await manager.getJob("Cut")!.promise;
		await active.close();
	});
});
describe("restoreSession with an older journal", () => {
	const ids = ["OldJob", "OldJobIdOnly", "OldJobNoEnd", "OldJobBare"];
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		for (const id of ids) AgentRegistry.global().unregister(id);
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	/**
	 * Older delivery shapes: journals carry `agentId`/`status`/`endTime` as null or omit
	 * them, so they cannot prove a run ended and must not become a cutoff. Every row is
	 * a task job, so only the missing fields stand between it and a cutoff.
	 */
	it.each([
		[
			"a valid agentId and end time but a null status",
			{
				jobId: "OldJob",
				type: "task",
				agentId: "OldJob",
				status: null,
				endTime: Date.parse("2026-10-14T00:01:30Z"),
			},
		],
		["agentId absent, status absent", { jobId: "OldJobBare", type: "task" }],
		[
			"a terminal status and end time but no agentId",
			{ jobId: "OldJobIdOnly", type: "task", status: "completed", endTime: Date.parse("2026-10-14T00:01:30Z") },
		],
		[
			"a terminal status and agentId but no end time",
			{ jobId: "OldJobNoEnd", type: "task", status: "completed", agentId: "OldJobNoEnd" },
		],
	])("still restores a finished child when the delivery has %s", async (_label, job) => {
		setSystemTime(new Date("2026-10-14T00:00:00Z"));
		tempDir = TempDir.createSync("@pi-restore-legacy-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		const id = String((job as { jobId: string }).jobId);
		setSystemTime(new Date("2026-10-14T00:01:00Z"));
		await writeSubagent(mainFile, cwd, id, cutOff, "scout");
		main.appendCustomMessageEntry("async-result", "Background job has completed.", true, { jobs: [job] });
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const result = taskResult(id, id, { agentSource: "user", task: `${id} task`, output: "restored" });
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(result);
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: vi.fn(async () => true),
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);

		expect(outcome.subagents).toEqual([id]);
		expect(followUp).toHaveBeenCalledTimes(1);
		await manager.getJob(id)!.promise;
		await active.close();
	});
});
describe("restoreSession with a nested subagent", () => {
	const ids = ["NestedParent", "NestedChild"];
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		for (const id of ids) AgentRegistry.global().unregister(id);
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	/**
	 * A grandchild's run ends in its own parent subagent's journal, not the main
	 * session's: `<main>/<Parent>/<Child>.jsonl` delivers the terminal result. The
	 * cutoff must be read from that journal, or a finished grandchild relaunches.
	 */
	it("restores a grandchild whose delivery sits on a branch its parent subagent rewound away from", async () => {
		setSystemTime(new Date("2026-10-15T00:00:00Z"));
		tempDir = TempDir.createSync("@pi-restore-nested-rewound-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		setSystemTime(new Date("2026-10-15T00:01:00Z"));
		const parentFile = await writeSubagent(mainFile, cwd, "NestedParent", cutOff, "scout");
		const childFile = await SessionManager.open(
			path.join(parentFile.slice(0, -6), "NestedChild.jsonl"),
			undefined,
			undefined,
			{ initialCwd: cwd, parentSession: parentFile, suppressBreadcrumb: true },
		);
		childFile.appendSessionInit({
			systemPrompt: ["sub prompt"],
			task: "child task",
			tools: ["read"],
			agent: "scout",
		});
		for (const message of cutOff) childFile.appendMessage(message);
		await childFile.close();
		setSystemTime(new Date("2026-10-15T00:02:00Z"));
		const parentJournal = await SessionManager.open(parentFile, undefined, undefined, { throwIfMissing: true });
		const beforeDelivery = parentJournal.getBranch().at(-1)!.id;
		parentJournal.appendCustomMessageEntry("async-result", "Background job NestedChild has completed.", true, {
			jobs: [
				{
					jobId: "NestedChild",
					type: "task",
					status: "completed",
					agentId: "NestedChild",
					endTime: Date.parse("2026-10-15T00:01:30Z"),
				},
			],
		});
		parentJournal.branch(beforeDelivery);
		parentJournal.appendMessage({ role: "user", content: "try another way", timestamp: Date.now() });
		await parentJournal.close();
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementation(async options =>
				taskResult(options.id, options.id, { agentSource: "user", task: `${options.id} task`, output: "restored" }),
			);
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: vi.fn(async () => true),
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);

		expect(outcome.subagents).toEqual(["NestedParent", "NestedChild"]);
		expect(followUp).toHaveBeenCalledTimes(2);
		for (const id of outcome.subagents) await manager.getJob(id)!.promise;
		await active.close();
	});

	it("reads a grandchild's terminal result from its parent subagent's journal", async () => {
		setSystemTime(new Date("2026-10-15T00:00:00Z"));
		tempDir = TempDir.createSync("@pi-restore-nested-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		setSystemTime(new Date("2026-10-15T00:01:00Z"));
		// The parent subagent is cut off too, so it restores and the child is reached
		// through its own journal either way.
		const parentFile = await writeSubagent(mainFile, cwd, "NestedParent", cutOff, "scout");
		const childFile = await SessionManager.open(
			path.join(parentFile.slice(0, -6), "NestedChild.jsonl"),
			undefined,
			undefined,
			{ initialCwd: cwd, parentSession: parentFile, suppressBreadcrumb: true },
		);
		childFile.appendSessionInit({
			systemPrompt: ["sub prompt"],
			task: "child task",
			tools: ["read"],
			agent: "scout",
		});
		for (const message of cutOff) childFile.appendMessage(message);
		await childFile.close();
		// The child's delivery lands in its parent subagent's journal, not the main
		// session's: that is the journal the cutoff must be read from.
		setSystemTime(new Date("2026-10-15T00:02:00Z"));
		const parentJournal = await SessionManager.open(parentFile, undefined, undefined, { throwIfMissing: true });
		parentJournal.appendCustomMessageEntry("async-result", "Background job NestedChild has completed.", true, {
			jobs: [
				{
					jobId: "NestedChild",
					type: "task",
					status: "completed",
					agentId: "NestedChild",
					endTime: Date.parse("2026-10-15T00:01:30Z"),
				},
			],
		});
		await parentJournal.close();
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const result = taskResult("NestedParent", "NestedParent", {
			agentSource: "user",
			task: "NestedParent task",
			output: "restored",
		});
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(result);
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: vi.fn(async () => true),
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);

		expect(outcome.subagents).toEqual(["NestedParent"]);
		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp.mock.calls[0]![0]).toMatchObject({ id: "NestedParent" });
		await manager.getJob("NestedParent")!.promise;
		await active.close();
	});
});

describe("restoreSession with a delivered result", () => {
	const ids = [
		"Woke",
		"Gone",
		"Rewound",
		"ViaMessage",
		"Failed",
		"Exact",
		"Marked",
		"Live",
		"Waited",
		"Probed",
		"WaitedLate",
		"RealSnap",
		"UrlId",
		"Cancelled",
		"BashTwin",
		"EmptyUrl",
		"ProcOne",
	];
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		for (const id of ids) AgentRegistry.global().unregister(id);
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	const ENDED_AT = "2026-10-16T00:01:30Z";

	/** `delivered` `async-result` details for a task job `id` that settled at `ENDED_AT`. */
	function taskDetails(id: string, status = "completed") {
		return { jobs: [{ jobId: id, type: "task", status, agentId: id, endTime: Date.parse(ENDED_AT) }] };
	}

	/**
	 * Restores a main session holding a cut-off child `id` written at `childAt`, then
	 * runs `deliver` against the main journal. Returns the ids restore relaunched.
	 */
	async function restoreChild(
		id: string,
		childAt: string,
		deliver: (main: SessionManager, beforeDelivery: string) => void | Promise<void>,
		exitAt?: string,
	): Promise<string[]> {
		setSystemTime(new Date("2026-10-16T00:00:00Z"));
		tempDir = TempDir.createSync("@pi-restore-delivered-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		const beforeDelivery = main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		setSystemTime(new Date(childAt));
		const childFile = await writeSubagent(mainFile, cwd, id, cutOff, "scout");
		if (exitAt) {
			setSystemTime(new Date(exitAt));
			const child = await SessionManager.open(childFile);
			child.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
				reason: "SIGTERM",
				kind: "signal",
				recordedAt: exitAt,
			});
			await child.close();
		}
		// The parent builds the delivery long after the job settled.
		setSystemTime(new Date("2026-10-16T00:04:00Z"));
		await deliver(main, beforeDelivery);
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(
			taskResult(id, id, { agentSource: "user", task: `${id} task`, output: "restored" }),
		);
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: vi.fn(async () => true),
		} as unknown as AgentSession;
		const outcome = await restoreSession(session);
		for (const restored of outcome.subagents) await manager.getJob(restored)!.promise;
		await active.close();
		return outcome.subagents;
	}

	it("restores a child that woke after its job settled but before the delivery was written", async () => {
		// The job settled at 00:01:30. The parent then messaged the child, which wrote entries
		// at 00:03:00 and was cut off, and only afterwards flushed the delivery at 00:04:00.
		const restored = await restoreChild("Woke", "2026-10-16T00:03:00Z", main => {
			main.appendCustomMessageEntry("async-result", "Background job Woke has completed.", true, taskDetails("Woke"));
		});
		expect(restored).toEqual(["Woke"]);
	});

	it("skips a child whose last message predates the job's end, however late the delivery was written", async () => {
		const restored = await restoreChild("Gone", "2026-10-16T00:01:00Z", main => {
			main.appendCustomMessageEntry("async-result", "Background job Gone has completed.", true, taskDetails("Gone"));
		});
		expect(restored).toEqual([]);
	});

	it("skips a child whose only entry after the job's end is a later shutdown marker", async () => {
		const restored = await restoreChild(
			"Marked",
			"2026-10-16T00:01:00Z",
			main => {
				main.appendCustomMessageEntry(
					"async-result",
					"Background job Marked has completed.",
					true,
					taskDetails("Marked"),
				);
			},
			"2026-10-16T00:03:00Z",
		);
		expect(restored).toEqual([]);
	});

	it("skips a child whose last message is exactly the job's end time", async () => {
		const restored = await restoreChild("Exact", ENDED_AT, main => {
			main.appendCustomMessageEntry(
				"async-result",
				"Background job Exact has completed.",
				true,
				taskDetails("Exact"),
			);
		});
		expect(restored).toEqual([]);
	});

	it("skips a cut-off child whose job settled and delivered through a real job manager", async () => {
		const restored = await restoreChild("Live", "2026-10-16T00:01:00Z", async main => {
			const jobs = new AsyncJobManager({
				onJobComplete: async (jobId, text, job) => {
					const message = buildAsyncResultBatchMessage([{ jobId, result: text, job, durationMs: 1, epoch: 0 }]);
					if (!message) throw new Error("Expected a delivery message");
					main.appendCustomMessageEntry(
						message.customType,
						message.content,
						message.display,
						message.details,
						"agent",
						message.timestamp,
					);
				},
			});
			setSystemTime(new Date(ENDED_AT));
			jobs.register("task", "Live task", async () => "done", { id: "Live", agentId: "Live" });
			await jobs.waitForAll();
			await jobs.drainDeliveries({ timeoutMs: 2_000 });
			await jobs.dispose({ timeoutMs: 1_000 });
		});
		expect(restored).toEqual([]);
	});

	/** A `wait`/`proc` tool result: the parent consumed the job's result, so no `async-result` was written. */
	function snapshotResult(details: unknown, toolName = "wait"): Parameters<SessionManager["appendMessage"]>[0] {
		return {
			role: "toolResult",
			toolCallId: "call_wait",
			toolName,
			content: [{ type: "text", text: "snapshot" }],
			details,
			isError: false,
			timestamp: Date.now(),
		};
	}

	function snapshotJob(id: string, fields: Record<string, unknown> = {}) {
		return { id, type: "task", status: "completed", settledAtMs: Date.parse(ENDED_AT), ...fields };
	}

	it.each([
		["a wait result", "Waited", (id: string) => ({ jobs: [snapshotJob(id)] }), "wait"],
		[
			"a proc result",
			"Probed",
			(id: string) => ({ proc: { jobs: [snapshotJob(id, { status: "failed" })] } }),
			"proc",
		],
		["a proc result for one job", "ProcOne", (id: string) => ({ proc: { job: snapshotJob(id) } }), "proc"],
		[
			"a snapshot naming the agent apart from the job id",
			"UrlId",
			(id: string) => ({ jobs: [snapshotJob(`${id}-2`, { agentUrlId: id })] }),
			"wait",
		],
		[
			"a snapshot with an empty agent url id",
			"EmptyUrl",
			(id: string) => ({ jobs: [snapshotJob(id, { agentUrlId: "" })] }),
			"wait",
		],
	])("skips a child whose result the parent consumed through %s", async (_label, id, details, toolName) => {
		const restored = await restoreChild(id, "2026-10-16T00:01:00Z", main => {
			main.appendMessage(snapshotResult(details(id), toolName));
		});
		expect(restored).toEqual([]);
	});

	it("skips a child whose result a real wait snapshot handed over", async () => {
		const restored = await restoreChild("RealSnap", "2026-10-16T00:01:00Z", async main => {
			const jobs = new AsyncJobManager({});
			try {
				setSystemTime(new Date(ENDED_AT));
				// A collided job id is suffixed while its agent id stays unsuffixed.
				jobs.register("task", "RealSnap task", async () => "done", { id: "RealSnap-2", agentId: "RealSnap" });
				await jobs.waitForAll();
				const settled = jobs.getJob("RealSnap-2");
				if (!settled) throw new Error("Expected the settled job");
				const snapshot = snapshotJobs({ asyncJobManager: jobs } as unknown as ToolSession, [settled]);
				main.appendMessage(snapshotResult({ jobs: snapshot }));
			} finally {
				await jobs.dispose({ timeoutMs: 1_000 });
			}
		});
		expect(restored).toEqual([]);
	});

	it.each([
		["a cancelled task job", "Cancelled", { status: "cancelled" }],
		["a bash job that shares the child's id", "BashTwin", { type: "bash" }],
	])("restores a child when the snapshot shows %s", async (_label, id, fields) => {
		const restored = await restoreChild(id, "2026-10-16T00:01:00Z", main => {
			main.appendMessage(snapshotResult({ jobs: [snapshotJob(id, fields)] }));
		});
		expect(restored).toEqual([id]);
	});

	it("restores a child that woke after the wait snapshot that consumed its earlier result", async () => {
		const restored = await restoreChild("WaitedLate", "2026-10-16T00:03:00Z", main => {
			main.appendMessage(snapshotResult({ jobs: [snapshotJob("WaitedLate")] }));
		});
		expect(restored).toEqual(["WaitedLate"]);
	});

	it("restores a child a wait snapshot still shows running", async () => {
		const restored = await restoreChild("Waited", "2026-10-16T00:01:00Z", main => {
			main.appendMessage(
				snapshotResult({ jobs: [snapshotJob("Waited", { status: "running", settledAtMs: undefined })] }),
			);
		});
		expect(restored).toEqual(["Waited"]);
	});

	it("skips a child whose delivery was persisted as a custom message entry", async () => {
		const restored = await restoreChild("ViaMessage", "2026-10-16T00:01:00Z", main => {
			main.appendMessage({
				role: "custom",
				customType: "async-result",
				content: "Background job ViaMessage has completed.",
				display: true,
				attribution: "agent",
				details: taskDetails("ViaMessage"),
				timestamp: Date.now(),
			});
		});
		expect(restored).toEqual([]);
	});

	it("restores a child whose delivery sits on a branch the parent rewound away from", async () => {
		const restored = await restoreChild("Rewound", "2026-10-16T00:01:00Z", (main, beforeDelivery) => {
			main.appendCustomMessageEntry(
				"async-result",
				"Background job Rewound has completed.",
				true,
				taskDetails("Rewound"),
			);
			main.branch(beforeDelivery);
			main.appendMessage({ role: "user", content: "try another way", timestamp: Date.now() });
		});
		expect(restored).toEqual(["Rewound"]);
	});

	it("treats a delivered failure as final and does not retry the child", async () => {
		const restored = await restoreChild("Failed", "2026-10-16T00:01:00Z", main => {
			main.appendCustomMessageEntry(
				"async-result",
				"Background job Failed has failed.",
				true,
				taskDetails("Failed", "failed"),
			);
		});
		expect(restored).toEqual([]);
	});
});

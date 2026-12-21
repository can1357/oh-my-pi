/**
 * `omp --restore` end to end for a subagent: a transcript a crash cut off mid tool
 * call is revived from disk, its cut-off call runs again, the agent answers, and the
 * parent receives the answer as the subagent's job.
 */
import { expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { buildWorkPoolOutputSchema } from "@oh-my-pi/pi-coding-agent/task/workpool-yield";
import { workerResultSchema } from "@oh-my-pi/pi-coding-agent/worker-result";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "Restored";
const MOCK_API_SOURCE = "test/restore-revive";
const workspace = useMockWorkspace("omp-restore-revive-", MOCK_API_SOURCE, { jobs: true });

const SPAWN_MODEL = "mock-model";
const BACKGROUND_RESULT = "background job finished";
const OPERATOR_PROMPT = "operator asks for a status";
const HANDOFF_MODEL = "mock-handoff";

/** The mock carries no effort ladder; without one every configured effort clamps away. */
const thinking = { mode: "effort", efforts: [Effort.Medium, Effort.High] } as const;

/**
 * Writes a main session whose subagent died inside its `read` call (no tool result, no
 * exit record), restores the session, and returns the answer the parent received with
 * the `read` results and efforts each model saw when the cut-off call ran again, and
 * the id of every job the parent received once all settled.
 * `handoff` records a prewalk handoff to `high` effort before the cut-off call;
 * `fallback` follows that handoff with a retry fallback hop back to the spawn model.
 * `yields` gives the subagent the `yield` tool, which it answers with.
 * `pause` makes the revived subagent start a background job and end its turn, pausing
 * its run until the job's result arrives: `async-result` lets the result wake it,
 * `user-prompt` first has the operator prompt it and get a `yield` in that pause.
 * The job is an eval cell, which holds the run; `backgroundKind: "bash"` starts a bash
 * job, which passes to the parent (`task.pendingJobs: handoff`) instead.
 * `workPoolBatch` makes the subagent a workpool worker cut off in its second batch: its
 * spawn recorded the first batch's keyed schema, its last model call the second batch's
 * item, which it answers with a keyed `yield`.
 */
async function restoreInterruptedChild(
	options: {
		transcript?: "handoff" | "fallback";
		yields?: boolean;
		pause?: "async-result" | "user-prompt";
		backgroundKind?: "eval" | "bash";
		workPoolBatch?: boolean;
		workerResult?: boolean;
	} = {},
) {
	const background = Promise.withResolvers<string>();
	const paused = Promise.withResolvers<void>();
	const cwd = workspace.join("home", "work");
	const notes = path.join(cwd, "notes.txt");
	await Bun.write(notes, "the answer is 42\n");

	// The process that spawned the subagent recorded its activation before the crash.
	setSystemTime(new Date("2026-10-09T00:00:00Z"));
	const main = SessionManager.create(cwd, workspace.join("sessions"));
	recordSessionActivation(main);
	setSystemTime();
	main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
	const mainFile = main.getSessionFile();
	if (!mainFile) throw new Error("Expected a persisted session file");
	const child = await SessionManager.open(
		path.join(mainFile.slice(0, -6), `${AGENT_ID}.jsonl`),
		undefined,
		undefined,
		{
			initialCwd: cwd,
			parentSession: mainFile,
			suppressBreadcrumb: true,
		},
	);
	const workPoolItem = { id: "pool#3", index: 1 };
	child.appendSessionInit({
		systemPrompt: ["test"],
		task: "report what notes.txt says",
		tools: options.yields || options.workPoolBatch || options.workerResult ? ["read", "yield"] : ["read"],
		agent: "task",
		resolvedModel: `mock/${SPAWN_MODEL}`,
		...(options.workPoolBatch
			? {
					outputSchema: buildWorkPoolOutputSchema([{ id: "pool#1", index: 1 }]),
					outputSchemaMode: "strict" as const,
					workPoolYieldItems: [workPoolItem],
				}
			: {}),
		...(options.workerResult
			? {
					outputSchema: workerResultSchema({ mode: "status" }),
					outputSchemaMode: "strict" as const,
					workerResult: "status" as const,
				}
			: {}),
	});
	child.appendMessage({ role: "user", content: "report what notes.txt says", timestamp: Date.now() });
	if (options.transcript) {
		child.appendModelChange(`mock/${HANDOFF_MODEL}`, "prewalk");
		child.appendThinkingLevelChange(Effort.High, Effort.High);
	}
	if (options.transcript === "fallback") child.appendModelChange(`mock/${SPAWN_MODEL}`, "fallback");
	const servingModel = options.transcript === "handoff" ? HANDOFF_MODEL : SPAWN_MODEL;
	child.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: notes } }],
		api: "mock",
		provider: "mock",
		model: servingModel,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	await child.close();
	recordSessionActivation(main);
	await main.ensureOnDisk();
	await main.close();
	const active = await SessionManager.open(mainFile);

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const readResults: Record<string, string[]> = { [SPAWN_MODEL]: [], [HANDOFF_MODEL]: [] };
	const readEfforts: Record<string, (string | undefined)[]> = { [SPAWN_MODEL]: [], [HANDOFF_MODEL]: [] };
	const mocks = [SPAWN_MODEL, HANDOFF_MODEL].map(id =>
		Object.assign(
			createMockModel({
				id,
				reasoning: true,
				handler: (context, streamOptions) => {
					const last = context.messages.at(-1);
					if (last?.role === "toolResult" && last.toolName === "yield") return { content: ["done"] };
					if (options.pause) {
						const seen = JSON.stringify(last);
						for (const [cue, data] of [
							[BACKGROUND_RESULT, "final answer"],
							[OPERATOR_PROMPT, "status for the operator"],
						]) {
							if (seen.includes(cue))
								return { content: [{ type: "toolCall", name: "yield", arguments: { data } }] };
						}
						if (last?.role === "toolResult" && last.toolName === "read") {
							workspace.manager.register(
								options.backgroundKind ?? "eval",
								"background",
								() => background.promise,
								{
									id: "background",
									ownerId: AGENT_ID,
								},
							);
							queueMicrotask(paused.resolve);
							return { content: ["waiting on a background job"] };
						}
					}
					if (last?.role !== "toolResult" || last.toolName !== "read") return { content: ["label"] };
					readResults[id]!.push(JSON.stringify(last.content));
					readEfforts[id]!.push(streamOptions?.reasoning);
					const answer = `restored: 42 (${id})`;
					if (options.workPoolBatch) {
						return { content: [{ type: "toolCall", name: "yield", arguments: { key: 1, data: answer } }] };
					}
					if (options.workerResult) {
						const report = { status: "blocked", summary: answer, evidence: [], requestedActions: [] };
						return { content: [{ type: "toolCall", name: "yield", arguments: { data: report } }] };
					}
					if (options.yields) {
						return { content: [{ type: "toolCall", name: "yield", arguments: { data: answer } }] };
					}
					return { content: [answer] };
				},
			}),
			{ thinking },
		),
	);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...catalogAvailable(kind)]);
	const settings = quietWorkerSettings({
		"todo.enabled": false,
		modelRoles: { default: `mock/${SPAWN_MODEL}` },
		defaultThinkingLevel: Effort.Medium,
	});
	const session = {
		sessionManager: active,
		asyncJobManager: workspace.manager,
		settings,
		effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
		preparedExtensions: undefined,
		restoreInterruptedTurn: async () => false,
	} as unknown as AgentSession;
	AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
		createPersistedSubagentReviverFactory({ session, authStorage, modelRegistry, settings, enableLsp: false }),
		() => 0,
	);
	const delivered = Promise.withResolvers<string>();
	const deliveredIds: string[] = [];
	workspace.manager.registerDeliverySink(MAIN_AGENT_ID, (jobId, text) => {
		deliveredIds.push(jobId);
		delivered.resolve(text);
	});

	try {
		const outcome = await restoreSession(session);
		expect(outcome.subagents).toEqual([AGENT_ID]);
		if (options.pause) {
			await paused.promise;
			const child = AgentRegistry.global().get(AGENT_ID)?.session;
			if (!child || !isLocalAgentSession(child)) throw new Error("Expected the revived subagent to be live here");
			await child.waitForIdle();
			if (options.pause === "user-prompt") {
				await child.prompt(OPERATOR_PROMPT);
				await child.waitForIdle();
			}
			// A bash job passes to the parent: the answer arrives while it still runs.
			if (options.backgroundKind !== "bash") background.resolve(BACKGROUND_RESULT);
		}
		const text = await delivered.promise;
		background.resolve(BACKGROUND_RESULT);
		await workspace.manager.waitForAll();
		await workspace.manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID }, timeoutMs: 5_000 });
		return { delivered: text, deliveredIds, readResults, readEfforts };
	} finally {
		await active.close();
		authStorage.close();
	}
}

it("revives a subagent a crash cut off mid tool call, runs the call again, and delivers its answer to the parent", async () => {
	const { delivered, readResults } = await restoreInterruptedChild();

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(readResults[SPAWN_MODEL]![0]).toContain("the answer is 42");
}, 20_000);

it("revives a subagent on the model and effort a prewalk handoff switched it to, not its spawn model", async () => {
	const { delivered, readResults, readEfforts } = await restoreInterruptedChild({ transcript: "handoff" });

	expect(delivered).toContain(`restored: 42 (${HANDOFF_MODEL})`);
	expect(readResults[HANDOFF_MODEL]).toHaveLength(1);
	expect(readResults[SPAWN_MODEL]).toEqual([]);
	expect(readEfforts[HANDOFF_MODEL]).toEqual([Effort.High]);
}, 20_000);

it("revives a subagent whose handoff target failed over on the spawn model, not the failed target", async () => {
	const { delivered, readResults } = await restoreInterruptedChild({ transcript: "fallback" });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(readResults[HANDOFF_MODEL]).toEqual([]);
}, 20_000);

it("delivers a revived subagent's yielded answer to the parent once, as its restore job", async () => {
	const { delivered, deliveredIds, readResults } = await restoreInterruptedChild({ yields: true });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(deliveredIds).toEqual([AGENT_ID]);
	expect(workspace.manager.getAllJobs().map(job => job.id)).toEqual([AGENT_ID]);
}, 20_000);

it("holds a cold-revived worker to its report and delivers the validated report to the parent", async () => {
	const { delivered, deliveredIds } = await restoreInterruptedChild({ workerResult: true });

	expect(deliveredIds).toEqual([AGENT_ID]);
	expect(workspace.manager.getJob(AGENT_ID)?.status).toBe("completed");
	expect(delivered).toContain('<worker-result mode="status" status="blocked">');
	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
}, 20_000);

it("hands a revived subagent's still-running bash job to the parent and delivers its answer at once", async () => {
	const { delivered, deliveredIds } = await restoreInterruptedChild({
		yields: true,
		pause: "async-result",
		backgroundKind: "bash",
	});

	expect(deliveredIds).toEqual([AGENT_ID, "background"]);
	expect(delivered).toMatch(/<handed-off-jobs>[\s\S]*`background`[\s\S]*<\/handed-off-jobs>/);
	expect(workspace.manager.getJob("background")?.ownerId).toBe(MAIN_AGENT_ID);
}, 20_000);

it("completes a revived workpool worker's later batch against that batch's items, not its first batch's", async () => {
	const { delivered, deliveredIds } = await restoreInterruptedChild({ workPoolBatch: true });

	expect(deliveredIds).toEqual([AGENT_ID]);
	expect(workspace.manager.getJob(AGENT_ID)?.status).toBe("completed");
	expect(delivered).not.toContain("schema_violation");
	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
}, 20_000);

// While the run waits on its background job the session is idle; a turn started then belongs to the same run.
it.each(["async-result", "user-prompt"] as const)(
	"delivers a revived subagent's answer once when a %s turn yields while its run is paused",
	async pause => {
		const { deliveredIds } = await restoreInterruptedChild({ yields: true, pause });

		expect(deliveredIds).toEqual([AGENT_ID]);
		expect(workspace.manager.getAllJobs().map(job => job.id)).not.toContain(`${AGENT_ID}-2`);
	},
	20_000,
);

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	type AgentOperationOwner,
	type AgentTool,
	type AgentToolCall,
	type SpeculativeLaunchAuthorizer,
	type ToolSpeculationStreamSession,
} from "@oh-my-pi/pi-agent-core";
import { SpeculativeOperationCoordinator } from "@oh-my-pi/pi-agent-core/speculative-execution";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSpeculativeToolExecutionConfig } from "@oh-my-pi/pi-coding-agent/speculation/host";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { SpawnRun } from "@oh-my-pi/pi-coding-agent/task/spawn-run";
import { BatchArgsScanner, TaskLaunchSession } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createDispatchRefusalRecord } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { refusalRows } from "../../../ai/test/helpers/refusing-admission";
import {
	assistantStop,
	mockDiscovery,
	taskResult,
	taskSession,
	testAgent,
	useJobManagers,
} from "../helpers/Ucodingagen10";
import { fakeSession, mockCreateAgentSession } from "../helpers/ucodingagen9";

const authorizer: SpeculativeLaunchAuthorizer = {
	authorizeLaunch: async () => ({ allowed: true }),
};

/** Observable lifecycle of one mocked subagent run, keyed by agent id. */
interface SpawnEvents {
	started: PromiseWithResolvers<void>;
	aborted: PromiseWithResolvers<void>;
	release: PromiseWithResolvers<void>;
}

const args = {
	context: "ctx",
	tasks: [
		{ name: "Alpha", agent: "task", task: "Do A." },
		{ name: "Beta", agent: "task", task: "Do B." },
	],
};
const json = JSON.stringify(args);
/** Streamed through Alpha's closing brace, mid-way into Beta. */
const alphaClosed = json.slice(0, json.indexOf('{"name":"Beta"') + 10);
const toolCall: AgentToolCall = { type: "toolCall", id: "tc-spec", name: "task", arguments: {} };

describe("BatchArgsScanner", () => {
	it("surfaces items only once their object closes, ignoring braces inside strings", () => {
		const raw =
			'{"context":"shared }\\" ctx","tasks":[{"name":"A","task":"use {x} and \\"}\\""},{"name":"B","task":"b"}]}';
		const scanner = new BatchArgsScanner();
		const seen: number[] = [];
		for (let end = 1; end <= raw.length; end++) {
			scanner.feed(raw.slice(0, end));
			seen.push(scanner.items.length);
		}

		expect(scanner.context).toBe('shared }" ctx');
		expect(scanner.items).toEqual([
			{ name: "A", task: 'use {x} and "}"' },
			{ name: "B", task: "b" },
		]);
		// Each item appears exactly at the byte that closes it.
		expect(seen.indexOf(1)).toBe(raw.indexOf('"},{"name":"B"') + 1);
		expect(seen.indexOf(2)).toBe(raw.length - 3);
	});

	it("scans appended deltas exactly like the growing buffer they add up to", () => {
		const raw =
			'{"context":"shared }\\" ctx","tasks":[{"name":"A","task":"use {x} and \\"}\\""},{"name":"B","task":"b"}]}';
		for (const size of [1, 3, 7]) {
			const fed = new BatchArgsScanner();
			const appended = new BatchArgsScanner();
			for (let start = 0; start < raw.length; start += size) {
				fed.feed(raw.slice(0, start + size));
				appended.append(raw.slice(start, start + size));
				expect([appended.context, appended.items, appended.itemsOpened]).toEqual([
					fed.context,
					fed.items,
					fed.itemsOpened,
				]);
			}
		}
	});
});

describe("task speculative launch", () => {
	const spawns = new Map<string, SpawnEvents>();
	const startedIds = new Set<string>();
	const spawn = (id: string): SpawnEvents => {
		let events = spawns.get(id);
		if (!events) {
			events = {
				started: Promise.withResolvers<void>(),
				aborted: Promise.withResolvers<void>(),
				release: Promise.withResolvers<void>(),
			};
			spawns.set(id, events);
		}
		return events;
	};

	async function openSession(): Promise<{ tool: TaskTool; manager: AsyncJobManager; session: TaskLaunchSession }> {
		const manager = createManager();
		const tool = await TaskTool.create(
			taskSession(
				{ "task.batch": true },
				{
					asyncJobManager: manager,
					getAgentId: () => null,
				},
			),
		);
		const session = await tool.speculation.stream.open({ coordinator: authorizer, parentToolCallId: toolCall.id });
		if (!session) throw new Error("expected a task launch session");
		return { tool, manager, session: session as TaskLaunchSession };
	}

	beforeEach(() => {
		mockDiscovery([testAgent()]);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			const events = spawn(id);
			startedIds.add(id);
			options.signal?.addEventListener(
				"abort",
				() => {
					events.aborted.resolve();
					events.release.resolve();
				},
				{ once: true },
			);
			events.started.resolve();
			await events.release.promise;
			return taskResult(id);
		});
	});

	afterEach(() => {
		for (const events of spawns.values()) events.release.resolve();
		spawns.clear();
		startedIds.clear();
	});

	const createManager = useJobManagers();

	it("starts each item as it closes and dispatch adopts the running agents", async () => {
		const { tool, manager, session } = await openSession();

		session.update(toolCall, alphaClosed);
		await spawn("Alpha").started.promise;
		expect(startedIds.has("Beta")).toBe(false);

		session.finalize({ toolCall, args });
		await spawn("Beta").started.promise;

		const result = await tool.execute(toolCall.id, args);

		expect(executorModule.runSubprocess).toHaveBeenCalledTimes(2);
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha", "Beta"]);
		spawn("Alpha").release.resolve();
		spawn("Beta").release.resolve();
		await manager.getJob("Alpha")!.promise;
		await manager.getJob("Beta")!.promise;
		expect(manager.getJob("Alpha")!.status).toBe("completed");
		expect(manager.getJob("Beta")!.status).toBe("completed");
	});

	it("adopts an empty model placeholder without changing the submitted arguments", async () => {
		const { tool, manager, session } = await openSession();
		const submitted = {
			context: "ctx",
			tasks: [{ name: "Alpha", agent: "task", task: "Do A.", model: [] as string[] }],
		};
		const original = structuredClone(submitted);
		session.update(toolCall, JSON.stringify(submitted));
		await spawn("Alpha").started.promise;
		session.finalize({ toolCall, args: submitted });
		const result = await tool.execute(toolCall.id, submitted);
		expect(executorModule.runSubprocess).toHaveBeenCalledTimes(1);
		expect(submitted).toEqual(original);
		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha"]);
		spawn("Alpha").release.resolve();
		await manager.getJob("Alpha")!.promise;
		expect(manager.getJob("Alpha")!.status).toBe("completed");
	});

	it.each([
		{
			label: "contains duplicate names",
			tasks: [
				{ name: "Alpha", task: "Do A." },
				{ name: "alpha", task: "dup" },
			],
		},
		{ label: "changes after launch", tasks: [{ ...args.tasks[0], task: "Do something else." }, args.tasks[1]] },
	])("aborts started agents when the final call $label", async ({ label, tasks }) => {
		const { session } = await openSession();
		session.update(toolCall, alphaClosed);
		await spawn("Alpha").started.promise;
		const finalArgs = { ...args, tasks };
		if (label === "changes after launch") expect(session.matchesFinalArgs(finalArgs)).toBe(false);
		session.finalize({ toolCall, args: finalArgs });

		await spawn("Alpha").aborted.promise;
		expect([...startedIds]).toEqual(["Alpha"]);
	});
	const refusalValues = refusalRows(new RangeError("request owner refused"), ["Error", "string", "undefined"]);
	for (const order of [
		"refuse before authorization",
		"launch before refusal",
		"refuse queued second launch",
	] as const) {
		it.each(refusalValues)(`${order} with %s preserves the request's launch ownership`, async (_, refusal) => {
			const authorizationEntered = Promise.withResolvers<void>();
			const authorize = Promise.withResolvers<void>();
			const startEntered = Promise.withResolvers<void>();
			const finishFirstLaunch = Promise.withResolvers<void>();
			const finishUpdate = Promise.withResolvers<void>();
			const starts: string[] = [];
			const launched: SpawnRun[] = [];
			const discarded: string[] = [];
			let refuse: ((error: unknown) => void) | undefined;
			const tool: AgentTool = {
				name: "task",
				label: "Task",
				description: "Starts streamed task launches",
				parameters: type({ context: "string", tasks: "unknown[]" }),
				async execute() {
					throw new Error("a refused streamed call must never dispatch");
				},
				speculation: {
					stream: {
						open(context) {
							const inner = new TaskLaunchSession({
								authorizer: context.coordinator,
								tool: { name: "task" },
								onClose() {},
								launcher: {
									spawns(input) {
										const batch = input as typeof args;
										return batch.tasks.map(task => ({ ...task, context: batch.context }));
									},
									async start(_callId, spawn, index, signal) {
										starts.push(spawn.name!);
										startEntered.resolve();
										const run = new SpawnRun(
											{ acquire: async () => {}, release() {} },
											async ({ signal: runSignal }) => {
												const stopped = Promise.withResolvers<void>();
												if (runSignal.aborted) stopped.resolve();
												else runSignal.addEventListener("abort", () => stopped.resolve(), { once: true });
												await stopped.promise;
												discarded.push(spawn.name!);
												return { content: [{ type: "text", text: "discarded" }] };
											},
											{ agentId: spawn.name, detached: false },
										);
										run.attach({ signal });
										launched.push(run);
										if (order === "refuse queued second launch" && index === 0) {
											await finishFirstLaunch.promise;
										}
										return run;
									},
								},
							});
							// Keep update in flight while the real task launch session authorizes and queues work.
							// Joining its queue, rather than waiting for a launch, also completes when no launch is allowed.
							const wrapper: ToolSpeculationStreamSession = {
								async update(call, partialJson) {
									inner.update(call, partialJson);
									await finishUpdate.promise;
									await inner.adopt([]);
								},
								finalize: context => inner.finalize(context),
								matchesFinalArgs: args => inner.matchesFinalArgs(args),
								commit: () => inner.commit(),
								discard: reason => inner.discard(reason),
							};
							return wrapper;
						},
					},
				},
			};
			const submitted = order === "refuse queued second launch" ? args : { ...args, tasks: args.tasks.slice(0, 1) };
			const mock = createMockModel({ handler: { content: ["answered"] } });
			const agent = new Agent({
				initialState: { model: mock.model, tools: [tool] },
				convertToLlm: messages =>
					messages.filter(
						message => message.role === "user" || message.role === "assistant" || message.role === "toolResult",
					),
				speculativeToolExecution: {
					enabled: true,
					host: {
						async authorizeLaunch() {
							if (order === "refuse before authorization") {
								authorizationEntered.resolve();
								await authorize.promise;
							}
							return { allowed: true };
						},
					},
				},
				streamFn: (_model, _context, options) => {
					refuse = options?.onDispatchRefusal;
					const streaming: AgentToolCall = { ...toolCall, arguments: {} };
					setStreamingPartialJson(streaming, JSON.stringify(submitted));
					const partial: AssistantMessage = { ...assistantStop(""), content: [streaming], stopReason: "toolUse" };
					const finalCall: AgentToolCall = { ...toolCall, arguments: submitted };
					const final: AssistantMessage = { ...partial, content: [finalCall] };
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						stream.push({ type: "start", partial });
						stream.push({ type: "toolcall_start", contentIndex: 0, partial });
						stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(submitted), partial });
						stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: finalCall, partial: final });
						stream.push({ type: "done", reason: "toolUse", message: final });
					});
					return stream;
				},
			});
			const running = agent.prompt("launch tasks");
			try {
				if (order === "refuse before authorization") await authorizationEntered.promise;
				else await startEntered.promise;
				if (!refuse) throw new Error("the request did not expose its refusal recorder");
				refuse(refusal);
				authorize.resolve();
				finishFirstLaunch.resolve();
				finishUpdate.resolve();
				await running;

				await Promise.all(launched.map(run => run.result));
				expect(starts).toEqual(order === "refuse before authorization" ? [] : ["Alpha"]);
				expect(discarded).toEqual(order === "refuse before authorization" ? [] : ["Alpha"]);
				expect(agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorDispatchRefused: true,
					errorMessage: refusal instanceof Error ? refusal.message : String(refusal),
				});
			} finally {
				authorize.resolve();
				finishFirstLaunch.resolve();
				finishUpdate.resolve();
				agent.abort();
				await running;
			}
		});
	}

	for (const order of ["refusal while open waits", "open before refusal"] as const) {
		it.each(refusalValues)(
			`${order} with %s discards the streamed task session without new work`,
			async (_, refusal) => {
				const opening = Promise.withResolvers<void>();
				const allowOpen = Promise.withResolvers<void>();
				const updated = Promise.withResolvers<void>();
				const authorizing = Promise.withResolvers<void>();
				const allowAuthorization = Promise.withResolvers<void>();
				const closed = Promise.withResolvers<void>();
				const registrations: string[] = [];
				const effects: string[] = [];
				let starts = 0;
				let authorizations = 0;
				let closes = 0;
				let refuse: ((error: unknown) => void) | undefined;
				let opened: TaskLaunchSession | undefined;
				let coordinator: SpeculativeOperationCoordinator | undefined;
				const provider = new AssistantMessageEventStream();
				const submitted = { ...args, tasks: args.tasks.slice(0, 1) };
				const streaming: AgentToolCall = { ...toolCall, arguments: {} };
				setStreamingPartialJson(streaming, JSON.stringify(submitted));
				const partial: AssistantMessage = { ...assistantStop(""), content: [streaming], stopReason: "toolUse" };
				const finalCall: AgentToolCall = { ...toolCall, arguments: submitted };
				const final: AssistantMessage = { ...partial, content: [finalCall] };
				const remaining: AssistantMessageEvent[] = [
					{ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(submitted), partial },
					{ type: "toolcall_end", contentIndex: 0, toolCall: finalCall, partial: final },
					{ type: "done", reason: "toolUse", message: final },
				];
				const tool: AgentTool = {
					name: "task",
					label: "Task",
					description: "Opens a gated streamed task session",
					parameters: type({ context: "string", tasks: "unknown[]" }),
					async execute() {
						effects.push("execute");
						return { content: [{ type: "text", text: "unexpected dispatch" }] };
					},
					speculation: {
						stream: {
							async open(context) {
								if (!(context.coordinator instanceof SpeculativeOperationCoordinator)) {
									throw new Error("the agent loop must supply its real stream coordinator");
								}
								coordinator = context.coordinator;
								const register = coordinator.registerStreamSession.bind(coordinator);
								vi.spyOn(coordinator, "registerStreamSession").mockImplementation((id, session) => {
									const accepted = register(id, session);
									if (accepted) registrations.push(id);
									return accepted;
								});
								opening.resolve();
								await allowOpen.promise;
								const inner = new TaskLaunchSession({
									authorizer: context.coordinator,
									tool: { name: "task" },
									onClose() {
										closes++;
										closed.resolve();
									},
									launcher: {
										spawns(input) {
											const batch = input as typeof args;
											return batch.tasks.map(task => ({ ...task, context: batch.context }));
										},
										async start() {
											starts++;
											return undefined;
										},
									},
								});
								opened = inner;
								return {
									update(call, partialJson) {
										effects.push("update");
										inner.update(call, partialJson);
										updated.resolve();
									},
									finalize(context) {
										effects.push("finalize");
										inner.finalize(context);
									},
									commit() {
										effects.push("commit");
										inner.commit();
									},
									discard(reason) {
										effects.push("discard");
										inner.discard(reason);
									},
								};
							},
						},
					},
				};
				const mock = createMockModel({ handler: { content: ["answered"] } });
				const agent = new Agent({
					initialState: { model: mock.model, tools: [tool] },
					convertToLlm: messages =>
						messages.filter(
							message =>
								message.role === "user" || message.role === "assistant" || message.role === "toolResult",
						),
					speculativeToolExecution: {
						enabled: true,
						host: {
							async authorizeLaunch() {
								authorizations++;
								authorizing.resolve();
								await allowAuthorization.promise;
								return { allowed: true };
							},
						},
					},
					streamFn: (_model, _context, options) => {
						refuse = options?.onDispatchRefusal;
						provider.push({ type: "start", partial });
						provider.push({ type: "toolcall_start", contentIndex: 0, partial });
						return provider;
					},
				});
				const running = agent.prompt("open streamed tasks");
				try {
					await opening.promise;
					if (order === "open before refusal") {
						allowOpen.resolve();
						provider.push(remaining[0]);
						await updated.promise;
						await authorizing.promise;
					}
					if (!refuse) throw new Error("the request did not expose its refusal recorder");
					refuse(refusal);
					allowOpen.resolve();
					for (const event of remaining.slice(order === "open before refusal" ? 1 : 0)) provider.push(event);
					await closed.promise;
					allowAuthorization.resolve();
					await running;
					expect(await adoptedAfterRefusal(opened, refusal)).toEqual([]);

					expect(effects).toEqual(order === "refusal while open waits" ? ["discard"] : ["update", "discard"]);
					expect(closes).toBe(1);
					expect(starts).toBe(0);
					expect(authorizations).toBe(order === "refusal while open waits" ? 0 : 1);
					expect(coordinator?.streamSession(toolCall.id)).toBeUndefined();
					expect(agent.state.messages.at(-1)).toMatchObject({
						role: "assistant",
						stopReason: "error",
						errorDispatchRefused: true,
						errorMessage: refusal instanceof Error ? refusal.message : String(refusal),
					});
					expect(registrations).toEqual(order === "refusal while open waits" ? [] : [toolCall.id]);
				} finally {
					allowOpen.resolve();
					allowAuthorization.resolve();
					agent.abort();
					provider.end(final);
					await running;
					await adoptedAfterRefusal(opened, refusal);
				}
			},
		);
	}

	/**
	 * Joins `session`'s launch queue through adoption and returns the run indices dispatch would receive. A session whose
	 * request ended with `refusal` rejects adoption with that refusal and hands dispatch nothing; any other rejection
	 * fails the test.
	 */
	async function adoptedAfterRefusal(session: TaskLaunchSession | undefined, refusal: unknown): Promise<number[]> {
		if (!session) return [];
		try {
			return [...(await session.adopt([])).keys()];
		} catch (error) {
			if (error !== refusal) throw error;
			return [];
		}
	}

	/** Settles `running` as a value, so a test asserts dispatch's effects before its outcome. */
	function settle<T>(running: Promise<T>): Promise<{ rejected: boolean; value: unknown }> {
		return running.then(
			value => ({ rejected: false, value }),
			(value: unknown) => ({ rejected: true, value }),
		);
	}

	/**
	 * A real TaskTool whose streamed launch session belongs to a request authority shaped like the agent loop's: a
	 * refusal is accepted only before cancellation, and either one, or the request's ordinary end, stops new work. The
	 * host authorizes launches only once `allowLaunch` runs, so dispatch's adoption can wait on the session's launch
	 * queue.
	 */
	async function ownedLaunch(veto?: string) {
		const cancellation = new AbortController();
		const refused = new AbortController();
		const record = createDispatchRefusalRecord(error => refused.abort(error));
		const signal = AbortSignal.any([cancellation.signal, refused.signal]);
		let active = true;
		const owner: AgentOperationOwner = {
			signal,
			canStart: () => active && !record.refusal && !signal.aborted,
			complete: record.throwIfRefused,
		};
		const authorizing = Promise.withResolvers<void>();
		const allowLaunch = Promise.withResolvers<void>();
		const adopting = Promise.withResolvers<void>();
		const manager = createManager();
		const tool = await TaskTool.create(
			taskSession({ "task.batch": true }, { asyncJobManager: manager, getAgentId: () => null }),
		);
		const session = await tool.speculation.stream.open({
			coordinator: {
				owner,
				async authorizeLaunch() {
					authorizing.resolve();
					await allowLaunch.promise;
					return veto === undefined ? { allowed: true } : { allowed: false, reason: veto };
				},
			},
			parentToolCallId: toolCall.id,
		});
		if (!(session instanceof TaskLaunchSession)) throw new Error("expected a task launch session");
		const adopt = session.adopt.bind(session);
		vi.spyOn(session, "adopt").mockImplementation(spawns => {
			adopting.resolve();
			return adopt(spawns);
		});
		return {
			tool,
			manager,
			session,
			owner,
			cancellation: cancellation.signal,
			authorizing: authorizing.promise,
			adopting: adopting.promise,
			allowLaunch: () => allowLaunch.resolve(),
			refuse(error: unknown) {
				if (!cancellation.signal.aborted) record.refuse(error);
			},
			cancel: (reason: unknown) => cancellation.abort(reason),
			refusal: () => record.refusal,
			end() {
				active = false;
			},
		};
	}

	// Failure mode: the request is refused while dispatch's adoption waits for its launch queue; adoption hands back no
	// runs, and dispatch reads that as "nothing launched early" and starts every task as an ordinary background job.
	it.each(refusalValues)(
		"starts no ordinary task when the request refuses with %s while dispatch adoption waits",
		async (_, refusal) => {
			const launch = await ownedLaunch();
			launch.session.update(toolCall, json);
			await launch.authorizing;
			const outcome = settle(launch.tool.execute(toolCall.id, args, launch.cancellation));
			await launch.adopting;
			launch.refuse(refusal);
			launch.allowLaunch();
			const settled = await outcome;

			expect(launch.manager.getJob("Alpha")).toBeUndefined();
			expect(launch.manager.getJob("Beta")).toBeUndefined();
			expect(executorModule.runSubprocess).not.toHaveBeenCalled();
			expect(settled.rejected).toBe(true);
			expect(settled.value).toBe(refusal);
		},
	);

	it("ends adoption with the cancellation that came first, not a later refusal, and starts no ordinary task", async () => {
		const launch = await ownedLaunch();
		launch.session.update(toolCall, json);
		await launch.authorizing;
		const outcome = settle(launch.tool.execute(toolCall.id, args, launch.cancellation));
		await launch.adopting;
		const interrupt = new Error("interrupted by user");
		launch.cancel(interrupt);
		launch.refuse(new RangeError("refused after the cancellation"));
		launch.allowLaunch();
		const settled = await outcome;

		expect(launch.manager.getJob("Alpha")).toBeUndefined();
		expect(launch.manager.getJob("Beta")).toBeUndefined();
		expect(executorModule.runSubprocess).not.toHaveBeenCalled();
		expect(settled.rejected).toBe(true);
		expect(settled.value).toBe(interrupt);
	});

	// Failure mode: the request ends without a refusal or a cancellation while dispatch's adoption waits; the owner stops
	// new work, yet adoption hands back no runs and dispatch starts every task as an ordinary background job.
	it("starts no ordinary task when the request ends without refusal or cancellation while dispatch adoption waits", async () => {
		const launch = await ownedLaunch();
		launch.session.update(toolCall, json);
		await launch.authorizing;
		const outcome = settle(launch.tool.execute(toolCall.id, args, launch.cancellation));
		await launch.adopting;
		launch.end();
		launch.allowLaunch();
		const settled = await outcome;

		expect(launch.owner.canStart()).toBe(false);
		expect(launch.refusal()).toBeUndefined();
		expect(launch.owner.signal.aborted).toBe(false);
		expect(launch.manager.getJob("Alpha")).toBeUndefined();
		expect(launch.manager.getJob("Beta")).toBeUndefined();
		expect(executorModule.runSubprocess).not.toHaveBeenCalled();
		expect(settled.rejected).toBe(true);
		expect(settled.value).toMatchObject({ name: "AbortError" });
	});

	it("starts ordinary tasks for a live request whose host vetoed every early launch", async () => {
		const launch = await ownedLaunch("approval required");
		launch.session.update(toolCall, json);
		await launch.authorizing;
		const running = launch.tool.execute(toolCall.id, args, launch.cancellation);
		await launch.adopting;
		launch.allowLaunch();
		const result = await running;

		expect(result.details?.progress?.map(progress => progress.id)).toEqual(["Alpha", "Beta"]);
		expect(launch.manager.getJob("Alpha")).toBeDefined();
		expect(launch.manager.getJob("Beta")).toBeDefined();
	});

	it("replaces an early launch whose arguments changed before dispatch of a live request", async () => {
		const launch = await ownedLaunch();
		launch.session.update(toolCall, alphaClosed);
		launch.allowLaunch();
		await spawn("Alpha").started.promise;
		const changed = { ...args, tasks: [{ ...args.tasks[0], task: "Do something else." }, args.tasks[1]] };
		const result = await launch.tool.execute(toolCall.id, changed, launch.cancellation);

		await spawn("Alpha").aborted.promise;
		const ids = result.details?.progress?.map(progress => progress.id) ?? [];
		expect(ids).toHaveLength(2);
		for (const id of ids) expect(launch.manager.getJob(id)).toBeDefined();
	});
});

describe("discarded speculative launch", () => {
	const createManager = useJobManagers();
	beforeEach(() => mockDiscovery([testAgent()]));

	// #22001: an agent aborted mid-turn because its call changed after launch
	// has no job and no call result, so nothing ever reports it. It must end
	// killed, not idle → parked as a resumable child that never reported back.
	it("kills the agent it started instead of leaving it resumable", async () => {
		const manager = createManager();
		const tool = await TaskTool.create(
			taskSession(
				{ "task.batch": true },
				{
					asyncJobManager: manager,
					getAgentId: () => "Main",
					agentRegistry: AgentRegistry.global(),
					agentLifecycle: () => AgentLifecycleManager.global(),
				},
			),
		);
		const session = (await tool.speculation.stream.open({
			coordinator: authorizer,
			parentToolCallId: toolCall.id,
		})) as TaskLaunchSession;

		const reading = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const fake = fakeSession({
			onPrompt: async child => {
				child.say({
					role: "assistant",
					content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src" } }],
					stopReason: "toolUse",
				});
				reading.resolve();
				await aborted.promise;
			},
			onAbort: () => aborted.resolve(),
			extra: { model: { api: "anthropic-messages" } },
		});
		mockCreateAgentSession(() => {
			AgentRegistry.global().register({
				id: "Alpha",
				displayName: "Alpha",
				kind: "sub",
				parentId: "Main",
				session: fake.session,
				status: "running",
			});
			return fake.session;
		});
		const killed = Promise.withResolvers<void>();
		AgentRegistry.global().onChange(event => {
			if (event.ref.id === "Alpha" && event.ref.status === "aborted") killed.resolve();
		});

		session.update(toolCall, alphaClosed);
		await reading.promise;
		session.finalize({
			toolCall,
			args: { ...args, tasks: [{ ...args.tasks[0], task: "Do something else." }, args.tasks[1]] },
		});
		await killed.promise;

		expect(AgentRegistry.global().get("Alpha")?.session).toBeFalsy();
		expect(AgentLifecycleManager.global().has("Alpha")).toBe(false);
		expect(fake.disposes).toBe(1);
	});
});

describe("speculative launch authorization", () => {
	it("allows launches only under auto-allow approval without lifecycle handlers", async () => {
		const launch = { tool: { name: "task", approval: "exec" as const }, toolCall, args: { context: "ctx" } };
		const authorize = (approvalMode: string, handlers: boolean) => {
			const settings = Settings.isolated({ "tools.approvalMode": approvalMode });
			const session = {
				cwd: "/tmp",
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings,
			};
			return createSpeculativeToolExecutionConfig(settings, session, {
				hasHandlers: event => handlers && event === "tool_call",
			}).host?.authorizeLaunch(launch);
		};

		expect(await authorize("yolo", false)).toMatchObject({ allowed: true });
		expect(await authorize("yolo", true)).toMatchObject({ allowed: false });
		expect(await authorize("always-ask", false)).toMatchObject({ allowed: false });
	});
});

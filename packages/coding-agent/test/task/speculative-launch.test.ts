import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolCall, SpeculativeLaunchAuthorizer } from "@oh-my-pi/pi-agent-core";
import { appendStreamingArguments, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { decodeGlyphText } from "@oh-my-pi/pi-ai/utils/glyph-codec";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSpeculativeToolExecutionConfig } from "@oh-my-pi/pi-coding-agent/speculation/host";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { BatchArgsScanner, type TaskLaunchSession } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { mockDiscovery, taskResult, taskSession, testAgent, useJobManagers } from "../helpers/Ucodingagen10";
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

	it("catches up once when queued events share a snapshot several appends ahead", () => {
		const scanner = new BatchArgsScanner();
		const block = { ...toolCall };
		scanner.feed(appendStreamingArguments(block, '{"context":"ctx","tasks":['), block);
		appendStreamingArguments(block, JSON.stringify(args.tasks[0]));
		const ahead = appendStreamingArguments(block, ",");
		scanner.feed(ahead, block);
		expect(scanner.items).toEqual([args.tasks[0]]);
		scanner.feed(ahead, block);
		scanner.feed(appendStreamingArguments(block, JSON.stringify(args.tasks[1])), block);
		expect(scanner.items).toEqual(args.tasks);
		expect(scanner.itemsOpened).toBe(2);
	});

	it("rescans an equal-length replacement even when the appended suffix fits", () => {
		const scanner = new BatchArgsScanner();
		const block = { ...toolCall };
		const prefix = '{"context":"Alpha","tasks":[';
		scanner.feed(appendStreamingArguments(block, prefix), block);
		const changed = appendStreamingArguments(block, '{"task":"Do A."}', prefix.replace("Alpha", "Bravo"));
		scanner.feed(changed, block);
		expect(scanner.context).toBe("Bravo");
		expect(scanner.items).toEqual([{ task: "Do A." }]);
	});

	it("uses the decoded context when a split glyph token rewrites a snapshot", () => {
		const scanner = new BatchArgsScanner();
		const block = { ...toolCall };
		scanner.feed(appendStreamingArguments(block, '{"context":"before⟦UE0'), block);
		const wire = appendStreamingArguments(block, '00⟧","tasks":[{"task":"Do A."}');
		scanner.feed(decodeGlyphText(wire), block);
		expect(scanner.context).toBe("before\uE000");
		expect(scanner.items).toEqual([{ task: "Do A." }]);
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

	it("launches before toolcall_end when toolcall_start already supplied the context", async () => {
		const { session } = await openSession();
		const block = { ...toolCall };
		const split = alphaClosed.indexOf("[") + 1;
		setStreamingPartialJson(block, alphaClosed.slice(0, split));
		session.update(block, appendStreamingArguments(block, alphaClosed.slice(split)));
		await spawn("Alpha").started.promise;
		expect([...startedIds]).toEqual(["Alpha"]);
		expect(session.matchesFinalArgs(args)).toBe(true);
		session.discard("test complete");
	});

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
		const block = { ...toolCall };
		const close = alphaClosed.indexOf("}");
		session.update(block, appendStreamingArguments(block, alphaClosed.slice(0, close)));
		session.update(block, appendStreamingArguments(block, alphaClosed.slice(close)));
		await spawn("Alpha").started.promise;
		const finalArgs = { ...args, tasks };
		if (label === "changes after launch") expect(session.matchesFinalArgs(finalArgs)).toBe(false);
		session.finalize({ toolCall: block, args: finalArgs });

		await spawn("Alpha").aborted.promise;
		expect([...startedIds]).toEqual(["Alpha"]);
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

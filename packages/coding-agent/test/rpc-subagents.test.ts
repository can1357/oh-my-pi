import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	handleRpcSessionChange,
	type RpcSessionChangeCommand,
	type RpcSessionChangeResult,
	type RpcSessionChangeSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry, readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame, RpcSubagentSubscriptionLevel } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { startFakeRpcServer } from "./helpers/ucodingagen23";

const SESSION_FILE = "/tmp/subagent.jsonl";
const tempPaths: string[] = [];
const registries: RpcSubagentRegistry[] = [];

afterEach(() => {
	for (const registry of registries.splice(0)) registry.dispose();
	for (const tempPath of tempPaths.splice(0)) removeSyncWithRetries(tempPath);
});

function tracked(level?: RpcSubagentSubscriptionLevel) {
	const frames: RpcSubagentFrame[] = [];
	const bus = new EventBus();
	const registry = new RpcSubagentRegistry(bus, frame => frames.push(frame));
	registries.push(registry);
	if (level) registry.setSubscriptionLevel(level);
	const lifecycle = (overrides: Partial<SubagentLifecyclePayload> = {}) =>
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "SubagentA",
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status: "started",
			sessionFile: SESSION_FILE,
			...overrides,
		} satisfies SubagentLifecyclePayload);
	const progress = () =>
		bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			index: 0,
			agent: "task",
			agentSource: "bundled",
			task: "Do work",
			assignment: "Implement work",
			parentToolCallId: "toolu_parent",
			sessionFile: SESSION_FILE,
			progress: {
				index: 0,
				id: "SubagentA",
				agent: "task",
				agentSource: "bundled",
				status: "running",
				task: "Do work",
				assignment: "Implement work",
				description: "Worker",
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				requests: 0,
				tokens: 0,
				cost: 0,
				durationMs: 0,
			},
		} satisfies SubagentProgressPayload);
	const event = (id = "SubagentA") =>
		bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, { id, event: { type: "agent_start" } } satisfies SubagentEventPayload);
	return { frames, bus, registry, lifecycle, progress, event };
}

describe("RPC subagent registry", () => {
	test("defaults subagent frame emission to off while tracking snapshots", () => {
		const { frames, registry, lifecycle, progress, event } = tracked();
		expect(registry.getSubscriptionLevel()).toBe("off");
		lifecycle({ parentToolCallId: "toolu_parent" });
		progress();
		event();
		expect(frames).toHaveLength(0);
		expect(registry.getSubagents()).toMatchObject([
			{ id: "SubagentA", status: "running", sessionFile: SESSION_FILE },
		]);
	});

	test("emits progress frames after explicit progress subscription and snapshots tracked subagents", () => {
		const { frames, registry, lifecycle, progress } = tracked("progress");
		lifecycle({ parentToolCallId: "toolu_parent" });
		progress();
		expect(frames.map(frame => frame.type)).toEqual(["subagent_lifecycle", "subagent_progress"]);
		expect(registry.getSubagents()).toMatchObject([
			{
				id: "SubagentA",
				status: "running",
				task: "Do work",
				assignment: "Implement work",
				sessionFile: SESSION_FILE,
				parentToolCallId: "toolu_parent",
			},
		]);
	});

	test.each<{ command: RpcSessionChangeCommand; session: Partial<RpcSessionChangeSession>; data: object }>([
		{
			command: { type: "new_session", parentSession: "/tmp/parent.jsonl" },
			session: { newSession: async () => true },
			data: { cancelled: false },
		},
		{
			command: { type: "switch_session", sessionPath: "/tmp/next.jsonl" },
			session: { switchSession: async () => true },
			data: { cancelled: false },
		},
		{
			command: { type: "branch", entryId: "entry-1" },
			session: { branch: async () => ({ selectedText: "Branch text", selectedImages: [], cancelled: false }) },
			data: { text: "Branch text", cancelled: false },
		},
		{
			command: { type: "fork", entryId: "entry-1" },
			session: { fork: async () => true },
			data: { cancelled: false },
		},
		{
			command: { type: "new_session", parentSession: "/tmp/parent.jsonl" },
			session: { newSession: async () => false },
			data: { cancelled: true },
		},
		{
			command: { type: "switch_session", sessionPath: "/tmp/next.jsonl" },
			session: { switchSession: async () => false },
			data: { cancelled: true },
		},
		{
			command: { type: "branch", entryId: "entry-1" },
			session: { branch: async () => ({ selectedText: "", selectedImages: [], cancelled: true }) },
			data: { text: "", cancelled: true },
		},
		{ command: { type: "fork" }, session: { fork: async () => false }, data: { cancelled: true } },
	])("a $command.type with $data clears stale snapshots only when it succeeds", async ({ command, session, data }) => {
		const { registry, lifecycle } = tracked();
		lifecycle();
		const result = await handleRpcSessionChange(session as RpcSessionChangeSession, command, registry);
		expect(result).toEqual({ type: command.type, data } as RpcSessionChangeResult);
		if ("cancelled" in data && data.cancelled) {
			expect(registry.getSubagents()).toMatchObject([{ id: "SubagentA" }]);
			expect(registry.resolveSessionFile({ subagentId: "SubagentA" })).toBe(SESSION_FILE);
		} else {
			expect(registry.getSubagents()).toHaveLength(0);
			expect(() => registry.resolveSessionFile({ subagentId: "SubagentA" })).toThrow(
				/Unknown subagent or session file unavailable/,
			);
		}
	});

	test("prunes terminal lifecycle snapshots while retaining transcript selectors", () => {
		const { registry, lifecycle } = tracked();
		lifecycle();
		expect(registry.getSubagents()).toHaveLength(1);
		lifecycle({ status: "completed" });
		expect(registry.getSubagents()).toHaveLength(0);
		expect(registry.resolveSessionFile({ subagentId: "SubagentA" })).toBe(SESSION_FILE);
		expect(registry.resolveSessionFile({ sessionFile: SESSION_FILE })).toBe(SESSION_FILE);
	});

	test("gates raw subagent events behind the events subscription level, and stops after dispose", () => {
		const { frames, registry, event } = tracked();
		const counts: number[] = [];
		for (const level of ["off", "events", "progress", "events"] as const) {
			registry.setSubscriptionLevel(level);
			event();
			counts.push(frames.length);
		}
		expect(counts).toEqual([0, 1, 1, 2]);
		expect(frames[0]).toEqual({
			type: "subagent_event",
			payload: { id: "SubagentA", event: { type: "agent_start" } },
		});
		registry.dispose();
		registry.setSubscriptionLevel("events");
		event();
		expect(frames).toHaveLength(2);
	});

	test("forwards nested subagent frames published on the shared observability bus", () => {
		const { frames, lifecycle, event } = tracked("events");
		lifecycle({ id: "Kid", index: 1, parentToolCallId: "call-1", sessionFile: undefined });
		lifecycle({ id: "Kid.Grandkid", index: 2, parentToolCallId: "call-2", sessionFile: undefined });
		event("Kid.Grandkid");
		expect(frames.map(frame => [frame.type, "id" in frame.payload ? frame.payload.id : undefined])).toEqual([
			["subagent_lifecycle", "Kid"],
			["subagent_lifecycle", "Kid.Grandkid"],
			["subagent_event", "Kid.Grandkid"],
		]);
	});

	test("scopes observability to each root session — another tree's bus stays invisible", () => {
		const a = tracked("events");
		const b = tracked("events");
		b.lifecycle({ id: "Kid", index: 1 });
		expect(a.frames).toEqual([]);
		expect(b.frames).toHaveLength(1);
	});
});

describe("readRpcSubagentTranscript", () => {
	const tempDir = () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-subagent-transcript-"));
		tempPaths.push(dir);
		return dir;
	};

	test("returns complete JSONL entries and byte cursor", async () => {
		const dir = tempDir();
		const sessionFile = path.join(dir, "session.jsonl");
		const timestamp = "2026-06-09T00:00:00.000Z";
		const complete = [
			{ type: "session", id: "s1", timestamp, cwd: dir },
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "hello" }] },
			},
		]
			.map(entry => `${JSON.stringify(entry)}\n`)
			.join("");
		await Bun.write(sessionFile, `${complete}{"type":"message"`);

		const result = await readRpcSubagentTranscript(sessionFile);
		expect(result.entries).toHaveLength(2);
		expect(result.messages).toHaveLength(1);
		expect(result.nextByte).toBe(Buffer.byteLength(complete, "utf8"));
		expect(result.reset).toBe(false);
	});

	test("returns empty cursor result for missing transcript files", async () => {
		const sessionFile = path.join(tempDir(), "missing.jsonl");
		expect(await readRpcSubagentTranscript(sessionFile, 42)).toEqual({
			sessionFile,
			fromByte: 42,
			nextByte: 42,
			reset: false,
			entries: [],
			messages: [],
		});
	});
});

describe("RpcClient subagent frames", () => {
	test("dispatches subagent frames and session-specific events", async () => {
		const subagent = { id: "SubagentA", index: 0, agent: "task", agentSource: "bundled" };
		const progress = {
			...subagent,
			status: "running",
			task: "Do work",
			assignment: "Implement work",
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			tokens: 0,
			cost: 0,
			durationMs: 0,
		};
		const { client, stop } = await startFakeRpcServer(
			() => `
	const subagent = ${JSON.stringify(subagent)};
	if (frame.type === "set_subagent_subscription") respond(frame, { level: frame.level });
	if (frame.type === "get_subagents") respond(frame, { subagents: [{ ...subagent, status: "running", lastUpdate: 1 }] });
	if (frame.type === "get_subagent_messages") {
		respond(frame, { sessionFile: frame.sessionFile || ${JSON.stringify(SESSION_FILE)}, fromByte: frame.fromByte || 0, nextByte: 0, reset: false, entries: [], messages: [] });
	}
	if (frame.type === "prompt") {
		respond(frame);
		write({ type: "notice", level: "info", message: "subagent test" });
		write({ type: "subagent_lifecycle", payload: { ...subagent, status: "started", sessionFile: ${JSON.stringify(SESSION_FILE)} } });
		write({ type: "subagent_progress", payload: { index: 0, agent: "task", agentSource: "bundled", task: "Do work", assignment: "Implement work", sessionFile: ${JSON.stringify(SESSION_FILE)}, progress: ${JSON.stringify(progress)} } });
		write({ type: "subagent_event", payload: { id: "SubagentA", event: { type: "agent_start" } } });
		write({ type: "agent_end", messages: [] });
		write({ type: "prompt_result", id: frame.id, agentInvoked: true, status: "completed" });
	}`,
		);
		try {
			const lifecycleIds: string[] = [];
			const progressTasks: string[] = [];
			const rawEventTypes: string[] = [];
			const sessionEventTypes: string[] = [];
			client.onSubagentLifecycle(payload => lifecycleIds.push(payload.id));
			client.onSubagentProgress(payload => progressTasks.push(payload.task));
			client.onSubagentEvent(payload => rawEventTypes.push(payload.event.type));
			client.onSessionEvent(event => sessionEventTypes.push(event.type));

			// Plain await, not `.resolves`: on Windows Bun's in-place promise wait never services the child pipe.
			expect(await client.setSubagentSubscription("events")).toBe("events");
			await client.promptAndWait("Trigger subagent frames");
			expect(await client.getSubagents()).toHaveLength(1);
			expect(await client.getSubagentMessages({ sessionFile: SESSION_FILE })).toMatchObject({
				sessionFile: SESSION_FILE,
			});
			expect(lifecycleIds).toEqual(["SubagentA"]);
			expect(progressTasks).toEqual(["Do work"]);
			expect(rawEventTypes).toEqual(["agent_start"]);
			expect(sessionEventTypes).toContain("notice");
		} finally {
			await stop();
		}
	});
});

describe("subagent session linkage", () => {
	test("snapshot carries the child's sessionId and model through progress", () => {
		const { registry, lifecycle, progress } = tracked();
		lifecycle({ sessionId: "child-session", model: "anthropic/claude-sonnet-5-5" });
		progress();
		expect(registry.getSubagents()[0]).toMatchObject({
			sessionId: "child-session",
			model: "anthropic/claude-sonnet-5-5",
		});
	});

	test("two parents reusing a child agent id keep separate snapshots", () => {
		const parentA = new EventBus();
		const parentB = new EventBus();
		const registryA = new RpcSubagentRegistry(parentA, () => {});
		const registryB = new RpcSubagentRegistry(parentB, () => {});
		for (const [bus, sessionId] of [
			[parentA, "child-of-a"],
			[parentB, "child-of-b"],
		] as const) {
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "SubagentA",
				index: 0,
				agent: "task",
				agentSource: "bundled",
				status: "started",
				sessionId,
			} satisfies SubagentLifecyclePayload);
		}
		expect(registryA.getSubagents()[0]?.sessionId).toBe("child-of-a");
		expect(registryB.getSubagents()[0]?.sessionId).toBe("child-of-b");
	});
});

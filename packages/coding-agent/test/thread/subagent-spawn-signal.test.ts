import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { SubagentSpawnSignal } from "../../src/thread/subagent-spawn-signal";
import {
	prewarmSubagentWorker,
	SubagentWorkerPool,
	setSubagentWorkerPoolForTests,
} from "../../src/thread/subagent-worker";
import { createInMemoryAuthStorage, stubTool } from "../helpers/agent-session-setup";

function message(calls: Array<{ name: string }>): AssistantMessage {
	return {
		role: "assistant",
		content: calls.map((call, index) => ({
			type: "toolCall",
			id: `call_${index}`,
			name: call.name,
			arguments: {},
		})),
		api: "openai-completions",
		provider: "test",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 0,
	};
}

/** The event stream of one assistant message whose tool calls stream their arguments in `deltas`. */
function stream(calls: Array<{ name: string; deltas: string[] }>): AssistantMessageEvent[] {
	const partial = message(calls);
	const events: AssistantMessageEvent[] = [{ type: "start", partial }];
	calls.forEach((call, contentIndex) => {
		events.push({ type: "toolcall_start", contentIndex, partial });
		for (const delta of call.deltas) events.push({ type: "toolcall_delta", contentIndex, delta, partial });
	});
	return events;
}

/** `[event index, expected spawns]` for every event the signal reported a grown count on. */
function fired(signal: SubagentSpawnSignal, events: AssistantMessageEvent[]): Array<[number, number]> {
	return events.flatMap((event, index): Array<[number, number]> => {
		const expected = signal.observe(event);
		return expected ? [[index, expected]] : [];
	});
}

const ITEM = '{"agent":"task","task":"x"}';

describe("SubagentSpawnSignal", () => {
	it("counts each streaming task as soon as it opens and resets on a new message", () => {
		const signal = new SubagentSpawnSignal();
		const events = stream([
			{ name: "read", deltas: ['{"path":'] },
			{ name: "task", deltas: ['{"tasks":[', ITEM, `,${ITEM}`, `,${ITEM.slice(0, 9)}`, `${ITEM.slice(9)}]}`] },
			{ name: "task", deltas: [] },
		]);
		expect(fired(signal, events)).toEqual([
			[3, 1],
			[6, 2],
			[7, 3],
			[9, 4],
		]);
		expect(fired(signal, stream([{ name: "task", deltas: [ITEM] }]))).toEqual([[1, 1]]);
	});

	it("fires for an eval call only once its code calls agent() or workpool(), across delta boundaries", () => {
		const signal = new SubagentSpawnSignal();
		expect(fired(signal, stream([{ name: "eval", deltas: ['{"code":"x = 1', '\\nprint(x)"}'] }]))).toEqual([]);
		expect(
			fired(signal, stream([{ name: "eval", deltas: ['{"code":"r = await ag', "ent(", '{prompt: 1})"}'] }])),
		).toEqual([[3, 1]]);
		expect(fired(signal, stream([{ name: "eval", deltas: ['{"code":"await workpool (items)', "agent("] }]))).toEqual([
			[2, 1],
		]);
	});
});

describe("prewarmSubagentWorker", () => {
	afterEach(() => setSubagentWorkerPoolForTests(undefined));

	it("starts a worker in the background once the coming spawns reach a worker bracket", async () => {
		const pool = new SubagentWorkerPool({ maxWorkers: () => 4 });
		setSubagentWorkerPoolForTests(pool);
		const nextImmediate = (): Promise<void> => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			return promise;
		};
		try {
			const settings = Settings.isolated();
			const auth = createInMemoryAuthStorage();
			const modelRegistry = new ModelRegistry(auth);
			try {
				prewarmSubagentWorker(settings, modelRegistry, 9);
				expect(pool.workers()).toEqual([]);
				await nextImmediate();
				const [worker] = pool.workers();
				if (!worker) throw new Error("prewarm started no worker");
				await worker.ready;
				expect(worker.runs).toBe(0);
			} finally {
				auth.close();
			}
		} finally {
			pool.dispose();
		}
	});

	it("counts the spawns of each assistant message of a session apart", async () => {
		const pool = new SubagentWorkerPool({ maxWorkers: () => 4 });
		setSubagentWorkerPoolForTests(pool);
		const prewarm = spyOn(pool, "prewarm").mockImplementation(() => {});
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("mock", "test-key");
		const batch = (turn: number, size: number) => ({
			content: [
				{
					type: "toolCall" as const,
					name: "task",
					arguments: { tasks: Array.from({ length: size }, (_, item) => ({ task: `turn ${turn} item ${item}` })) },
				},
			],
		});
		// The last batch streams at the content index an earlier `read` call used.
		const read = {
			content: ["reading", { type: "toolCall" as const, name: "read", arguments: { path: "/x" } }],
		};
		const wide = { content: ["fanning out", ...batch(4, 9).content] };
		const model = createMockModel({
			responses: [batch(1, 4), batch(2, 4), read, wide, { content: ["done"] }],
		});
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [stubTool("task"), stubTool("read")] },
				streamFn: model.stream,
			}),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth),
		});
		try {
			await session.prompt("fan out");
			expect(model.calls).toHaveLength(5);
			expect(prewarm.mock.calls.map(([expected]) => expected)).toEqual([1, 4, 1, 4, 1, 9]);
		} finally {
			prewarm.mockRestore();
			await session.dispose();
			auth.close();
			pool.dispose();
		}
	});
});

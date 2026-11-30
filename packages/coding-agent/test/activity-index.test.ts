import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AgentActivityIndex, activityRowsFromProgress } from "../src/activity";

function messageEntry(id: string, timestamp: number, message: Record<string, unknown>): string {
	return JSON.stringify({ type: "message", id, timestamp, message: { timestamp, ...message } });
}

function transcript(dir: TempDir, ...rows: string[]) {
	const file = dir.join("worker.jsonl");
	return Bun.write(file, rows.join("\n") + "\n").then(() => file);
}

function answer(id: string, at: number, content: string) {
	return messageEntry(id, at, { role: "assistant", content });
}

function remoteTranscript(initial: string) {
	let bytes = Buffer.from(initial);
	const offsets: number[] = [];
	const activity = new AgentActivityIndex({
		remote: {
			readTranscript: async (_agentId, fromByte) => {
				offsets.push(fromByte);
				return { text: bytes.subarray(fromByte).toString("utf-8"), newSize: bytes.byteLength };
			},
		},
	});
	return {
		activity,
		offsets,
		replace: (text: string) => {
			bytes = Buffer.from(text);
		},
	};
}

describe("AgentActivityIndex", () => {
	it("normalizes transcript responses and paired tool calls without duplicating terminal rows", async () => {
		using tempDir = TempDir.createSync("@activity-index-");
		const sessionFile = await transcript(
			tempDir,
			answer("response-1", 1_000, "Reviewed the parser\nand found one issue."),
			messageEntry("tool-call", 2_000, {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/a.ts" } }],
			}),
			messageEntry("tool-result", 3_000, {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: "file contents",
			}),
		);
		const activity = new AgentActivityIndex();
		await activity.sync("Worker", sessionFile);

		const rows = activity.query();
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			agentId: "Worker",
			kind: "response",
			entryId: "response-1",
			summary: "Reviewed the parser and found one issue.",
		});
		expect(rows[1]).toMatchObject({
			agentId: "Worker",
			kind: "tool",
			toolName: "read",
			status: "success",
			entryId: "tool-call",
		});
		expect(activity.query({ kinds: new Set(["tool"]) })).toHaveLength(1);
		expect(activity.query({ search: "SRC/A.TS" })).toHaveLength(1);
	});

	it("tails appended JSONL incrementally and scopes rows by agent subtree", async () => {
		using tempDir = TempDir.createSync("@activity-index-tail-");
		const parentFile = tempDir.join("parent.jsonl");
		const childFile = tempDir.join("child.jsonl");
		await Bun.write(parentFile, `${answer("p1", 1_000, "Parent result")}\n`);
		await Bun.write(childFile, `${answer("c1", 2_000, "Child result")}\n`);
		const activity = new AgentActivityIndex();
		await Promise.all([activity.sync("Parent", parentFile), activity.sync("Child", childFile)]);
		expect(activity.query({ agentIds: new Set(["Parent"]) }).map(row => row.agentId)).toEqual(["Parent"]);

		await fs.appendFile(childFile, `${answer("c2", 3_000, "New child result")}\n`);
		await Promise.all([activity.sync("Parent", parentFile), activity.sync("Child", childFile)]);
		expect(activity.query({ agentIds: new Set(["Parent", "Child"]) }).map(row => row.entryId)).toEqual([
			"p1",
			"c1",
			"c2",
		]);
	});

	it("normalizes live progress into lifecycle, tool, and response rows", () => {
		const rows = activityRowsFromProgress(
			{
				id: "Worker",
				task: "Audit auth",
				status: "running",
				lastUpdate: 4_000,
				currentTool: "read",
				currentToolArgs: "src/auth.ts",
				currentToolStartMs: 3_900,
				recentOutput: ["Found unsafe redirect"],
				recentTools: [{ tool: "grep", args: "redirect", endMs: 3_800 }],
			} as never,
			4_000,
		);
		expect(rows.map(row => row.kind)).toEqual(["tool", "tool", "lifecycle", "response"]);
		expect(rows.at(-1)?.summary).toBe("Found unsafe redirect");
	});

	it("bounds retained rows and drops terminal tool mappings after eviction", async () => {
		using tempDir = TempDir.createSync("@activity-index-bound-");
		const sessionFile = tempDir.join("worker.jsonl");
		const lines: string[] = [];
		for (let index = 0; index < 300; index++) {
			const callId = `call-${index}`;
			lines.push(
				messageEntry(`tool-call-${index}`, index * 2 + 1_000, {
					role: "assistant",
					content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: `src/${index}.ts` } }],
				}),
			);
			lines.push(
				messageEntry(`tool-result-${index}`, index * 2 + 1_001, {
					role: "toolResult",
					toolCallId: callId,
					toolName: "read",
					content: [{ type: "text", text: "ok" }],
				}),
			);
		}
		await Bun.write(sessionFile, `${lines.join("\n")}\n`);
		const activity = new AgentActivityIndex();
		await activity.sync("Worker", sessionFile);
		const rows = activity.query({ agentIds: new Set(["Worker"]), limit: 2_000 });
		expect(rows.length).toBe(256);
		expect(rows[0]?.toolCallId).toBe("call-44");
		expect(rows.at(-1)?.toolCallId).toBe("call-299");
		expect(activity.retainedToolMappings("Worker")).toBe(0);
	});

	it("tails remotely from a bounded offset and clears even after an empty rotation", async () => {
		const initial = `${"x".repeat(300_000)}\n${answer("recent", 2_000, "Recent remote result")}\n`;
		const { activity, offsets, replace } = remoteTranscript(initial);
		await activity.sync("Guest");
		expect(offsets.slice(0, 2)).toEqual([Number.MAX_SAFE_INTEGER, Buffer.byteLength(initial) - 256 * 1024]);
		expect(activity.query().map(row => row.summary)).toEqual(["Recent remote result"]);

		replace(`${answer("rotated", 3_000, "After rotation")}\n`);
		await activity.sync("Guest");
		expect(activity.query().map(row => row.summary)).toEqual(["After rotation"]);
		expect(activity.recent("Guest").map(row => row.summary)).toEqual(["After rotation"]);

		replace("");
		await activity.sync("Guest");
		expect(activity.query()).toEqual([]);
		expect(activity.recent("Guest")).toEqual([]);
	});

	it("swallows rejecting remote transcript reads without throwing", async () => {
		const activity = new AgentActivityIndex({
			remote: {
				readTranscript: async () => {
					throw new Error("host unavailable");
				},
			},
		});
		await expect(activity.sync("Guest")).resolves.toBeUndefined();
		expect(activity.query()).toEqual([]);
	});

	it("retains the newest rows when one sync ingests a large backlog", async () => {
		using tempDir = TempDir.createSync("@activity-index-backlog-");
		const sessionFile = tempDir.join("worker.jsonl");
		const lines = Array.from({ length: 1_000 }, (_, index) =>
			messageEntry(`r${index}`, 1_000 + index, { role: "assistant", content: `answer ${index}` }),
		);
		await Bun.write(sessionFile, `${lines.join("\n")}\n`);
		const activity = new AgentActivityIndex();
		await activity.sync("Worker", sessionFile);
		const rows = activity.query({ agentIds: new Set(["Worker"]), limit: 2_000 });
		expect(rows).toHaveLength(256);
		expect(rows[0]?.summary).toBe("answer 744");
		expect(rows.at(-1)?.summary).toBe("answer 999");
	});

	it.each([false, true])("keeps the first appended answer after a user-only tail (remote=%s)", async remote => {
		using tmp = TempDir.createSync("@omp-activity-tail-");
		const user = messageEntry("u1", 1_000, { role: "user", content: "Do the task" });
		const initial = `${user}\n`;
		const appended = `${answer("a1", 2_000, `${" \n".repeat(5_000)}Visible answer`)}\n`;
		const file = remote ? undefined : await transcript(tmp, user);
		const adapter = remote ? remoteTranscript(initial) : undefined;
		const activity = adapter?.activity ?? new AgentActivityIndex();
		await activity.sync("Worker", file);
		expect(activity.query()).toEqual([]);
		if (adapter) adapter.replace(initial + appended);
		else await fs.appendFile(file!, appended);
		await activity.sync("Worker", file);
		expect(activity.query().map(row => row.summary)).toEqual(["Visible answer"]);
	});
});

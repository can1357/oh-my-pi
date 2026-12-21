import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { TRANSCRIPT_READ_CAP } from "@oh-my-pi/pi-coding-agent/collab/host";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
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

/**
 * A host-backed transcript: like the collab host, a read that names another file than the current one,
 * or a flagged read that no longer starts a record, answers `newSize: 0` and names no file, and a reply
 * holds at most the host's cap of whole records. With `namesFile: false` it answers as a host that knows
 * neither field: it ignores both and names no file.
 */
function remoteTranscript(initial: string, { namesFile = true } = {}) {
	let bytes = Buffer.from(initial);
	let file = 0;
	const offsets: number[] = [];
	const atRecordStart: boolean[] = [];
	let onRead: ((fromByte: number) => void) | undefined;
	let delay: ((fromByte: number) => Promise<void> | undefined) | undefined;
	const activity = new AgentActivityIndex({
		remote: {
			readTranscript: async (_agentId, fromByte, options) => {
				onRead?.(fromByte);
				offsets.push(fromByte);
				atRecordStart.push(options?.atRecordStart === true);
				const moved = namesFile && options?.file !== undefined && options.file.ino !== String(file);
				const unaligned =
					namesFile &&
					options?.atRecordStart &&
					fromByte > 0 &&
					fromByte <= bytes.byteLength &&
					bytes[fromByte - 1] !== 0x0a;
				let slice = bytes.subarray(fromByte, fromByte + TRANSCRIPT_READ_CAP);
				const capped = fromByte + slice.byteLength < bytes.byteLength;
				if (capped) slice = slice.subarray(0, slice.lastIndexOf(0x0a) + 1);
				const reply =
					moved || unaligned
						? { text: "", newSize: 0 }
						: {
								text: slice.toString("utf-8"),
								newSize: capped ? fromByte + slice.byteLength : bytes.byteLength,
								file: namesFile ? { ino: String(file) } : undefined,
							};
				await delay?.(fromByte);
				return reply;
			},
		},
	});
	return {
		activity,
		offsets,
		atRecordStart,
		/** The same file, appended to or changed in place. */
		replace: (text: string) => {
			bytes = Buffer.from(text);
		},
		/** Another file renamed over the transcript, as a full rewrite publishes it. */
		rewrite: (text: string) => {
			bytes = Buffer.from(text);
			file++;
		},
		/** Runs before each read is answered, so a test can rewrite the transcript between two reads. */
		beforeRead: (hook: (fromByte: number) => void) => {
			onRead = hook;
		},
		/** Holds a reply already read until the hook's promise settles, so a test can overlap two syncs. */
		delayReply: (hook: (fromByte: number) => Promise<void> | undefined) => {
			delay = hook;
		},
	};
}

describe("AgentActivityIndex", () => {
	it("runs a sync requested during another after it, so overlapping syncs keep one file's rows", async () => {
		const initial = `${"x".repeat(300_000)}\n${answer("old", 2_000, "Before the rewrite")}\n`;
		const rewritten = `${"y".repeat(400_000)}\n${answer("new", 3_000, "After the rewrite")}\n`;
		// The same size as `rewritten`, with another answer.
		const replaced = `${"y".repeat(400_000)}\n${answer("swp", 3_000, "After the replace")}\n`;
		const tail = Buffer.byteLength(rewritten) - 256 * 1024;
		const { activity, rewrite, delayReply } = remoteTranscript(initial);
		await activity.sync("Guest");

		// Sync A starts over on the rewrite; its good reply to the tail read is held.
		rewrite(rewritten);
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let holding = true;
		delayReply(fromByte => {
			if (!holding || fromByte !== tail) return undefined;
			holding = false;
			held.resolve();
			return release.promise;
		});
		const syncA = activity.sync("Guest");
		await held.promise;
		// Sync B reads the same tail if it runs now; then a file of the same size with another answer replaces it.
		const syncB = activity.sync("Guest");
		// The remote's replies are promise jobs, so one macrotask turn lets B finish if it can run.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		rewrite(replaced);
		release.resolve();
		await Promise.all([syncA, syncB]);
		expect(activity.query().map(row => row.summary)).toEqual(["After the replace"]);
		await activity.sync("Guest");
		expect(activity.query().map(row => row.summary)).toEqual(["After the replace"]);
	});

	it("registers a sync before its first read, so a sync the reader asks for runs after it", async () => {
		const { activity, beforeRead, delayReply } = remoteTranscript(`${answer("a1", 2_000, "first answer")}\n`);
		const settled: Array<[string, number]> = [];
		let reads = 0;
		let asked = false;
		let inner: Promise<unknown> | undefined;
		beforeRead(() => {
			reads++;
			// The first read asks for another sync of the same agent at once, without awaiting it.
			if (asked) return;
			asked = true;
			inner = activity.sync("Guest").then(() => settled.push(["inner", reads]));
		});
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		// A second gate holds the third reply: the inner sync's own read.
		const thirdHeld = Promise.withResolvers<void>();
		const releaseThird = Promise.withResolvers<void>();
		let holding = true;
		delayReply(() => {
			if (reads === 3) {
				thirdHeld.resolve();
				return releaseThird.promise;
			}
			if (!holding) return undefined;
			holding = false;
			held.resolve();
			return release.promise;
		});
		const outer = activity.sync("Guest").then(() => settled.push(["outer", reads]));
		await held.promise;
		expect(reads).toBe(1);

		release.resolve();
		await thirdHeld.promise;
		// The remote's replies are promise jobs, so one macrotask turn lets every caller settle that can.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		// The inner caller waits for its own read to finish.
		expect(settled).toEqual([["outer", 2]]);

		releaseThird.resolve();
		await Promise.all([outer, inner]);
		// The outer sync settles after its probe and tail read, the inner one after a read of its own.
		expect(settled).toEqual([
			["outer", 2],
			["inner", 3],
		]);
		expect(activity.query().map(row => row.summary)).toEqual(["first answer"]);
	});

	it("normalizes transcript responses and paired tool calls without duplicating terminal rows", async () => {
		using tempDir = TempDir.createSync("activity-index-");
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

	it("summarizes the built-in context_notes by operation and a same-named extension tool by its arguments", async () => {
		using tempDir = TempDir.createSync("activity-index-notes-");
		const notesCall = (id: string) =>
			messageEntry(id, 1_000, {
				role: "assistant",
				content: [
					{ type: "toolCall", id: `${id}-call`, name: "context_notes", arguments: { text: "EXTENSION_ARG" } },
				],
			});
		const builtInFile = tempDir.join("builtin.jsonl");
		const extensionFile = tempDir.join("extension.jsonl");
		await Bun.write(builtInFile, `${notesCall("builtin")}\n`);
		await Bun.write(extensionFile, `${notesCall("extension")}\n`);
		const registry = new AgentRegistry();
		// A parked agent has no session to ask: its call is taken for the built-in notebook.
		registry.register({ id: "Parked", displayName: "Parked", kind: "sub", session: null, status: "parked" });
		const extensionSession = {
			activeToolExecutionUpdates: () => [],
			getToolByName: (name: string) => (name === "context_notes" ? { name } : undefined),
			hasBuiltInTool: () => false,
		} as unknown as AgentSession;
		registry.register({ id: "Extended", displayName: "Extended", kind: "sub", session: extensionSession });
		const { activity } = createAgentHubRuntime({ registry });
		await activity.sync("Parked", builtInFile);
		await activity.sync("Extended", extensionFile);

		const [parked] = activity.recent("Parked", 1);
		expect(parked?.summary).toBe("Save notes");
		const [extended] = activity.recent("Extended", 1);
		expect(extended?.summary).toContain("EXTENSION_ARG");
		expect(extended?.summary).not.toBe("Save notes");
	});

	it("tails appended JSONL incrementally and scopes rows by agent subtree", async () => {
		using tempDir = TempDir.createSync("activity-index-tail-");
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
		using tempDir = TempDir.createSync("activity-index-bound-");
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

	it("flags a remote read only when its offset ends a whole record", async () => {
		const initial = `${"x".repeat(300_000)}\n${answer("recent", 2_000, "Recent remote result")}\n`;
		const next = `${answer("next", 3_000, "Next remote result")}\n`;
		const start = Buffer.byteLength(initial);
		const { activity, offsets, atRecordStart, replace } = remoteTranscript(initial);
		await activity.sync("Guest");
		// The size probe and the first tail read, which starts inside a record.
		expect(offsets).toEqual([Number.MAX_SAFE_INTEGER, start - 256 * 1024]);
		expect(atRecordStart).toEqual([false, false]);

		replace(initial + next.slice(0, 10));
		await activity.sync("Guest");
		replace(initial + next);
		await activity.sync("Guest");
		await activity.sync("Guest");
		// At a record end, then inside the record half read, then at its end.
		expect(offsets.slice(2)).toEqual([start, start + 10, start + Buffer.byteLength(next)]);
		expect(atRecordStart.slice(2)).toEqual([true, false, true]);
		expect(activity.query().map(row => row.summary)).toEqual(["Recent remote result", "Next remote result"]);
	});

	it("reads a rewritten remote transcript from a bounded tail, not from its start", async () => {
		const initial = `${"x".repeat(300_000)}\n${answer("old", 2_000, "Before the rewrite")}\n`;
		const { activity, offsets, replace } = remoteTranscript(initial);
		await activity.sync("Guest");
		expect(activity.query().map(row => row.summary)).toEqual(["Before the rewrite"]);

		// Rewritten longer than the offset, with no record ending right before it any more.
		const rewritten = `${"y".repeat(400_000)}\n${answer("new", 3_000, "After the rewrite")}\n`;
		replace(rewritten);
		offsets.length = 0;
		await activity.sync("Guest");
		// The flagged read starts over; a size probe then picks the same 256 KiB tail as a first read.
		expect(offsets).toEqual([
			Buffer.byteLength(initial),
			Number.MAX_SAFE_INTEGER,
			Buffer.byteLength(rewritten) - 256 * 1024,
		]);
		expect(activity.query().map(row => row.summary)).toEqual(["After the rewrite"]);
	});

	it("reads the tail again when a second rewrite ends the transcript before it", async () => {
		const initial = `${"x".repeat(300_000)}\n${answer("old", 2_000, "Before the rewrite")}\n`;
		const rewritten = `${"y".repeat(400_000)}\n${answer("new", 3_000, "After the rewrite")}\n`;
		const shorter = `${answer("short", 4_000, "After the second rewrite")}\n`;
		const appended = `${answer("later", 5_000, "Appended later")}\n`;
		const tail = Buffer.byteLength(rewritten) - 256 * 1024;
		const { activity, offsets, replace, beforeRead } = remoteTranscript(initial);
		await activity.sync("Guest");

		// The size probe finds the first rewrite; a second, shorter one lands before the tail is read.
		replace(rewritten);
		beforeRead(fromByte => {
			if (fromByte === tail) replace(shorter);
		});
		offsets.length = 0;
		await activity.sync("Guest");
		// The tail read found the end before its start, so the tail is picked again from that end.
		expect(activity.query().map(row => row.summary)).toEqual(["After the second rewrite"]);
		expect(offsets).toEqual([Buffer.byteLength(initial), Number.MAX_SAFE_INTEGER, tail, 0]);

		replace(shorter + appended);
		await activity.sync("Guest");
		expect(activity.query().map(row => row.summary)).toEqual(["After the second rewrite", "Appended later"]);
	});

	it("reads the tail again when another file replaces the one whose size picked it", async () => {
		const initial = `${"x".repeat(300_000)}\n${answer("old", 2_000, "Before the rewrite")}\n`;
		const rewritten = `${"y".repeat(600_000)}\n${answer("new", 3_000, "After the rewrite")}\n`;
		// Ends past the first rewrite's tail start, with an answer before that start inside its own last 256 KiB.
		const early = answer("c1", 4_000, "Early in the replacement");
		const late = answer("c2", 5_000, "Late in the replacement");
		const replaced = `${"z".repeat(100_000)}\n${early}\n${"z".repeat(250_000)}\n${late}\n`;
		const tail = Buffer.byteLength(rewritten) - 256 * 1024;
		const { activity, offsets, rewrite, beforeRead } = remoteTranscript(initial);
		await activity.sync("Guest");

		// The size probe finds the first rewrite; another file replaces it before the tail is read.
		rewrite(rewritten);
		let replacing = true;
		beforeRead(fromByte => {
			if (!replacing || fromByte !== tail) return;
			replacing = false;
			rewrite(replaced);
		});
		offsets.length = 0;
		await activity.sync("Guest");
		expect(activity.query().map(row => row.summary)).toEqual(["Early in the replacement", "Late in the replacement"]);
		// The tail read names the probed file, so it starts over and the tail is picked from the new file's end.
		expect(offsets).toEqual([
			Buffer.byteLength(initial),
			Number.MAX_SAFE_INTEGER,
			tail,
			Number.MAX_SAFE_INTEGER,
			Buffer.byteLength(replaced) - 256 * 1024,
		]);
	});

	it("ends a sync while every read finds another file, and reads the latest one on the next", async () => {
		const { activity, rewrite, beforeRead } = remoteTranscript(
			`${"x".repeat(300_000)}\n${answer("old", 2_000, "Before the rewrites")}\n`,
		);
		await activity.sync("Guest");
		let rewrites = 0;
		let rewriting = true;
		beforeRead(() => {
			if (!rewriting) return;
			rewrites++;
			rewrite(`${"y".repeat(400_000)}\n${answer(`r${rewrites}`, 3_000 + rewrites, `Rewrite ${rewrites}`)}\n`);
		});
		await activity.sync("Guest");
		// No file held still from its size probe to its tail read, so none of its rows were taken.
		expect(activity.query()).toEqual([]);

		rewriting = false;
		await activity.sync("Guest");
		expect(activity.query().map(row => row.summary)).toEqual([`Rewrite ${rewrites}`]);
	});

	it("reads a tail left unread on the next sync, when a host that names no file ends the transcript at it", async () => {
		const KiB = 1024;
		/** A transcript of exactly `kib` KiB that ends with one answer. */
		const ofSize = (kib: number) => {
			const last = answer(`e${kib}`, 3_000 + kib, `Ends at ${kib} KiB`);
			return `${"y".repeat(kib * KiB - last.length - 2)}\n${last}\n`;
		};
		const { activity, offsets, replace, beforeRead } = remoteTranscript(ofSize(2048), { namesFile: false });
		await activity.sync("Guest");
		expect(activity.query().map(row => row.summary)).toEqual(["Ends at 2048 KiB"]);

		// Each read of the recovery finds the transcript ending at the tail the index picked, lower each time.
		const ends = [1536, 1280, 1024, 768];
		beforeRead(() => {
			const kib = ends.shift();
			if (kib !== undefined) replace(ofSize(kib));
		});
		await activity.sync("Guest");
		// The start-overs ran out before a read reached past the tail picked last.
		expect(activity.query()).toEqual([]);

		// Stable at 768 KiB: an end at the unread tail is not taken as read, so the tail is picked from that end.
		offsets.length = 0;
		await activity.sync("Guest");
		expect(offsets).toEqual([768 * KiB, 512 * KiB]);
		expect(activity.query().map(row => row.summary)).toEqual(["Ends at 768 KiB"]);
	});

	it("probes again when a file over the reply cap replaces a small one before its read from byte 0", async () => {
		const initial = `${"x".repeat(300_000)}\n${answer("old", 2_000, "Before the rewrites")}\n`;
		const { activity, offsets, rewrite, beforeRead } = remoteTranscript(initial);
		await activity.sync("Guest");
		// A rewrite that leaves less than the tail, so the size probe picks byte 0.
		rewrite(`${answer("small", 3_000, "Small rewrite")}\n`);
		// A valid transcript longer than one reply replaces it before that read.
		const filler = `${JSON.stringify({ type: "custom", data: "z".repeat(1024 * 1024) })}\n`;
		const early = answer("early", 4_000, "Early in the replacement");
		const late = answer("late", 5_000, "Late in the replacement");
		const large = `${early}\n${filler.repeat(5)}${late}\n`;
		expect(Buffer.byteLength(large)).toBeGreaterThan(TRANSCRIPT_READ_CAP);
		let replacing = true;
		beforeRead(fromByte => {
			if (!replacing || fromByte !== 0) return;
			replacing = false;
			rewrite(large);
		});
		offsets.length = 0;
		await activity.sync("Guest");
		expect(activity.query().map(row => row.summary)).toEqual(["Late in the replacement"]);
		// The read from byte 0 names the small file, so it starts over and the tail is picked from the large one's end.
		expect(offsets).toEqual([
			Buffer.byteLength(initial),
			Number.MAX_SAFE_INTEGER,
			0,
			Number.MAX_SAFE_INTEGER,
			Buffer.byteLength(large) - 256 * 1024,
		]);
	});

	it("starts over when another file of the same size is renamed over the transcript", async () => {
		const { activity, atRecordStart, rewrite } = remoteTranscript(`${answer("a1", 2_000, "first answer")}\n`);
		await activity.sync("Guest");
		expect(activity.query().map(row => row.summary)).toEqual(["first answer"]);

		// A record still ends at the index's offset: only the file it names tells the rewrite.
		rewrite(`${answer("a1", 2_000, "other answer")}\n`);
		await activity.sync("Guest");
		expect(atRecordStart.at(2)).toBe(true);
		expect(activity.query().map(row => row.summary)).toEqual(["other answer"]);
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
		using tempDir = TempDir.createSync("activity-index-backlog-");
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
		using tmp = TempDir.createSync("omp-activity-tail-");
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

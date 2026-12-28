import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { EVAL_STATE_CONTEXT_TYPE } from "../../src/eval/state";
import {
	type CompactionSummaryMessage,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	LIVE_DELEGATION_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
	wrapSteeringForModel,
} from "../../src/session/messages";
import {
	buildSessionContext,
	type BuildSessionContextOptions,
	type StrippedToolCallsMarker,
} from "../../src/session/session-context";
import type { SessionEntry } from "../../src/session/session-entries";

const timestamp = "2026-07-09T00:00:00.000Z";

const user = (content: string) => ({ role: "user", content, timestamp: 1 }) as AgentMessage;
const toolCall = (id: string) => ({ type: "toolCall" as const, id, name: "write", arguments: {} });
const assistant = (stopReason: AssistantMessage["stopReason"], content: AssistantMessage["content"]): AgentMessage =>
	({
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 2,
	}) satisfies AssistantMessage;
const syntheticResult = (toolCallId: string) =>
	({
		role: "toolResult",
		toolCallId,
		toolName: "write",
		content: [{ type: "text", text: "Tool call was not executed because the provider stream ended with an error." }],
		details: { __synthetic: true, source: "assistant_stop_error", executed: false },
		isError: true,
		timestamp: 3,
	}) as AgentMessage;
const continuity = {
	entry: {
		type: "custom_message",
		customType: INTERRUPTED_THINKING_MESSAGE_TYPE,
		content: "preserved interrupted thinking",
		display: false,
		attribution: "agent",
	},
};

/** Linear branch e0 → e1 → …; non-message entries are passed as `{ entry }`. */
function chain(...items: Array<AgentMessage | { entry: Record<string, unknown> }>): SessionEntry[] {
	return items.map(
		(item, i) =>
			({
				id: `e${i}`,
				parentId: i ? `e${i - 1}` : null,
				timestamp,
				...("entry" in item ? item.entry : { type: "message", message: item }),
			}) as SessionEntry,
	);
}

/** Compact per-message shape: user text, assistant stop reason, or role. */
function shape(messages: AgentMessage[]): string[] {
	return messages.map(m =>
		m.role === "user" ? `user:${m.content}` : m.role === "assistant" ? `assistant:${m.stopReason}` : m.role,
	);
}

const transcript: BuildSessionContextOptions = { transcript: true };

describe("live compaction history window", () => {
	const compact = (firstKeptEntryId: string, method = "remote") => ({
		entry: { type: "compaction", summary: "summary", tokensBefore: 234, firstKeptEntryId, method },
	});
	const limited = (limit: number): BuildSessionContextOptions => ({ transcript: true, compactionHistoryLimit: limit });
	const run = (entries: SessionEntry[], options: BuildSessionContextOptions) =>
		shape(buildSessionContext(entries, undefined, undefined, options).messages);

	it("shows the requested number of recent boundaries and moves the window on the next compaction", () => {
		const entries = chain(user("a"), compact("e0"), user("b"), compact("e2"), user("c"), compact("e4"), user("d"));
		expect(run(entries.slice(0, 5), limited(2))).toEqual([
			"compactionSummary",
			"user:b",
			"compactionSummary",
			"user:c",
		]);
		expect(run(entries, limited(2))).toEqual(["compactionSummary", "user:c", "compactionSummary", "user:d"]);
		expect(run(entries, limited(0))).toEqual(run(entries, transcript));
		expect(run(entries, limited(8))).toEqual(run(entries, transcript));
	});

	it("leaves model replay, collapsed mode and full export independent of the live limit", () => {
		const entries = chain(user("earlier"), user("kept"), compact("e1"), user("later"));
		expect(run(entries, { compactionHistoryLimit: 1 })).toEqual(run(entries, {}));
		expect(run(entries, { ...limited(1), collapseCompactedHistory: true })).toEqual([
			"user:kept",
			"compactionSummary",
			"user:later",
		]);
		expect(run(entries, limited(1))).toEqual(["compactionSummary", "user:later"]);
		expect(run(entries, transcript)).toEqual(["user:earlier", "user:kept", "compactionSummary", "user:later"]);
		for (const options of [
			{ compactionHistoryLimit: 1 },
			{ ...limited(1), collapseCompactedHistory: true },
			limited(0),
		]) {
			expect(buildSessionContext(entries, undefined, undefined, options).hiddenTranscriptMessages).toBeUndefined();
		}
	});

	it("does not resurrect pre-clear messages when the window is longer than the new session", () => {
		const entries = chain(user("old"), compact("e0"), { entry: { type: "reset_boundary" } }, user("fresh"));
		expect(run(entries, limited(3))).toEqual(["user:fresh"]);
		expect(run(entries, transcript)).toContain("user:old");
	});

	it("counts a snapcompact rescue pair only once", () => {
		const snap = compact("e2", "snapcompact");
		const entries = chain(user("old"), compact("e0"), user("keep"), snap, snap, user("latest"));
		expect(run(entries, limited(2))).toEqual(["compactionSummary", "user:keep", "compactionSummary", "user:latest"]);
	});

	const snapshot = { customType: EVAL_STATE_CONTEXT_TYPE, content: "state", display: false } as const;
	it.each(["message", "custom_message"] as const)("counts a rescue across a hidden eval %s once", type => {
		const gap =
			type === "message" ? { role: "custom" as const, ...snapshot, timestamp: 2 } : { entry: { type, ...snapshot } };
		const snap = compact("e2", "snapcompact");
		const entries = chain(user("old"), compact("e0"), user("keep"), snap, gap, snap, user("latest"));
		expect(run(entries, limited(2))).toEqual([
			"compactionSummary",
			"user:keep",
			"custom",
			"compactionSummary",
			"user:latest",
		]);
		expect(run(entries, limited(0)).filter(role => role === "compactionSummary")).toHaveLength(3);
	});

	it("does not merge separate snapcompacts across a request or a visible eval", () => {
		const snap = compact("e0", "snapcompact");
		const visible = { entry: { type: "custom_message", ...snapshot, display: true } };
		for (const gap of [user("middle"), visible]) {
			const entries = chain(user("old"), snap, gap, snap, user("new"));
			expect(run(entries, limited(2))).toEqual([
				"compactionSummary",
				gap === visible ? "custom" : "user:middle",
				"compactionSummary",
				"user:new",
			]);
		}
	});

	it("keeps the initiating request and matching tool call when a cut falls inside a turn", () => {
		const entries = chain(
			user("old"),
			user("question"),
			assistant("toolUse", [toolCall("t")]),
			compact("e2"),
			syntheticResult("t"),
			assistant("stop", [{ type: "text", text: "done" }]),
		);
		expect(run(entries, limited(1))).toEqual([
			"user:question",
			"assistant:toolUse",
			"compactionSummary",
			"toolResult",
			"assistant:stop",
		]);
	});

	const steer = (content: string) => ({ role: "user", content, timestamp: 2, steering: true }) as const;
	const done = () => assistant("stop", [{ type: "text", text: "done" }]);

	it("pins the last exchange across a terminal rescue without counting anything before clear", () => {
		const snap = compact("e3", "snapcompact");
		const entries = chain(
			user("old"),
			compact("e0", "snapcompact"),
			{ entry: { type: "reset_boundary" } },
			user("latest"),
			done(),
			snap,
			{ entry: { type: "custom_message", ...snapshot } },
			snap,
		);
		const view = buildSessionContext(entries, undefined, undefined, limited(1));
		expect(shape(view.messages)).toEqual(["user:latest", "assistant:stop", "compactionSummary"]);
		expect(view.terminalPinCount).toBe(2);
		expect(view.hiddenTranscriptMessages).toBeUndefined();
		expect(run(entries, limited(2))).toEqual(["user:latest", "assistant:stop", "custom", "compactionSummary"]);
	});

	it("counts only hidden user and assistant messages since clear without loading old tool payloads", () => {
		const call = assistant("toolUse", [toolCall("cold")]);
		const result = syntheticResult("cold");
		let reads = 0;
		for (const message of [call, result]) {
			Object.defineProperty(message, "content", {
				get: () => {
					reads++;
					return [];
				},
			});
		}
		const entries = chain(
			user("before clear"),
			{ entry: { type: "reset_boundary" } },
			user("hidden"),
			call,
			result,
			continuity,
			compact("e2"),
			user("pinned"),
			done(),
			compact("e7"),
		);
		const view = buildSessionContext(entries, undefined, undefined, { ...limited(1), collectReplaySources: true });
		expect(shape(view.messages)).toEqual(["user:pinned", "assistant:stop", "compactionSummary"]);
		expect(view.hiddenTranscriptMessages).toBe(2);
		expect(reads).toBe(0);
	});

	it("keeps the original question when a steer precedes a cut with a pending tool", () => {
		const entries = chain(
			user("old"),
			user("request"),
			assistant("toolUse", [toolCall("read-1")]),
			steer("also Linux"),
			compact("e2"),
			syntheticResult("read-1"),
			done(),
		);
		const { messages } = buildSessionContext(entries, undefined, undefined, limited(1));
		expect(shape(messages)).toEqual([
			"user:request",
			"assistant:toolUse",
			"user:also Linux",
			"compactionSummary",
			"toolResult",
			"assistant:stop",
		]);
		expect(messages[1]).toMatchObject({ content: [{ type: "toolCall", id: "read-1" }] });
		expect(messages[4]).toMatchObject({ toolCallId: "read-1" });
	});

	it("treats a steer just after compaction as a continuation, even before another request arrives", () => {
		const entries = chain(user("old"), user("request"), compact("e1"), steer("clarify"), done(), user("next"));
		expect(run(entries, limited(1))).toEqual([
			"user:request",
			"compactionSummary",
			"user:clarify",
			"assistant:stop",
			"user:next",
		]);
	});

	it("keeps the last exchange when the session ends on a compaction followed only by metadata", () => {
		const entries = chain(user("old"), done(), user("latest"), done(), compact("e3"), {
			entry: { type: "custom", customType: "test" },
		});
		for (const tail of [entries.slice(0, -1), entries]) {
			expect(run(tail, limited(1))).toEqual(["user:latest", "assistant:stop", "compactionSummary"]);
		}
	});

	it("keeps the final text and pending call without reviving a completed call in the same row", () => {
		const answer = { type: "text" as const, text: "Done" };
		const entries = chain(
			user("request"),
			assistant("toolUse", [toolCall("reused")]),
			syntheticResult("reused"),
			assistant("stop", [toolCall("old"), answer, toolCall("reused")]),
			syntheticResult("old"),
			compact("e3"),
		);
		const view = buildSessionContext(entries, undefined, undefined, {
			...limited(1),
			inFlightToolCallIds: new Set(["old", "reused"]),
		});
		expect(view.messages[1]).toMatchObject({ role: "assistant", content: [answer, toolCall("reused")] });
		expect(buildSessionContext(entries, undefined, undefined, transcript).messages[3]).toMatchObject({
			content: [toolCall("old"), answer, toolCall("reused")],
		});
	});

	it("keeps an in-flight call and its request when compacting before any result arrives", () => {
		const entries = chain(user("old"), user("request"), assistant("toolUse", [toolCall("pending")]), compact("e2"));
		const { messages } = buildSessionContext(entries, undefined, undefined, {
			...limited(1),
			inFlightToolCallIds: new Set(["pending"]),
		});
		expect(shape(messages)).toEqual(["user:request", "assistant:toolUse", "compactionSummary"]);
		expect(messages[1]).toMatchObject({ content: [{ id: "pending" }] });
	});

	it("includes a late result's call across a new request without pulling in unrelated older turns", () => {
		const entries = chain(
			user("old"),
			done(),
			user("original"),
			assistant("toolUse", [toolCall("late")]),
			compact("e3"),
			user("new"),
			syntheticResult("late"),
			done(),
		);
		expect(run(entries, limited(1))).toEqual([
			"user:original",
			"assistant:toolUse",
			"compactionSummary",
			"user:new",
			"toolResult",
			"assistant:stop",
		]);
	});

	it("keeps steers after a late call only for the request that made it", () => {
		const entries = chain(
			user("original"),
			assistant("toolUse", [toolCall("late")]),
			steer("clarify"),
			user("unrelated"),
			steer("other detail"),
			done(),
			compact("e1"),
			user("new"),
			syntheticResult("late"),
			done(),
		);
		const view = buildSessionContext(entries, undefined, undefined, limited(1));
		expect(shape(view.messages)).toEqual([
			"user:original",
			"assistant:toolUse",
			"user:clarify",
			"compactionSummary",
			"user:new",
			"toolResult",
			"assistant:stop",
		]);
		expect(view.hiddenTranscriptMessages).toBe(3);
	});

	it("keeps a busy voice delegation together with the typed request it steered", () => {
		const entries = chain(
			user("original"),
			{
				entry: {
					type: "custom_message",
					customType: LIVE_DELEGATION_MESSAGE_TYPE,
					content: "also check Linux",
					display: true,
					attribution: "agent",
					details: { whileBusy: true },
				},
			},
			compact("e0"),
			done(),
		);
		expect(run(entries, limited(1))).toEqual(["user:original", "custom", "compactionSummary", "assistant:stop"]);
	});

	it("does not mistake an agent assignment for an interjection", () => {
		const entries = chain(
			user("old"),
			compact("e0"),
			{ ...steer("assignment"), attribution: "agent" as const },
			done(),
		);
		expect(run(entries, limited(1))).toEqual(["compactionSummary", "user:assignment", "assistant:stop"]);
	});

	it("never crosses a clear to recover a missing call or question", () => {
		const entries = chain(
			user("private"),
			assistant("toolUse", [toolCall("t")]),
			steer("private detail"),
			{ entry: { type: "reset_boundary" } },
			user("fresh"),
			compact("e4"),
			syntheticResult("t"),
		);
		const view = buildSessionContext(entries, undefined, undefined, { ...limited(1), collectReplaySources: true });
		expect(shape(view.messages)).toEqual(["user:fresh", "compactionSummary", "toolResult"]);
		expect(view.hiddenTranscriptMessages).toBeUndefined();
	});

	it("keeps only unresolved run calls and visible result pairs across a long streaming turn", () => {
		const count = 100;
		const runIds = new Set(["pending", ...Array.from({ length: count }, (_, i) => "t" + i)]);
		const entries = chain(
			user("request"),
			steer("clarify"),
			assistant("toolUse", [toolCall("pending")]),
			...Array.from({ length: count }, (_, i) => [
				assistant("toolUse", [toolCall("t" + i)]),
				compact("e0"),
				syntheticResult("t" + i),
			]).flat(),
		);
		const { messages } = buildSessionContext(entries, undefined, undefined, {
			...limited(3),
			inFlightToolCallIds: runIds,
		});
		expect(messages.filter(m => m.role === "compactionSummary")).toHaveLength(3);
		expect(shape(messages).slice(0, 2)).toEqual(["user:request", "user:clarify"]);
		const ids = [count - 3, count - 2, count - 1].map(n => "t" + n);
		expect(messages.flatMap(m => (m.role === "toolResult" ? [m.toolCallId] : []))).toEqual(ids);
		expect(
			messages.flatMap(m =>
				m.role === "assistant" ? m.content.flatMap(b => (b.type === "toolCall" ? [b.id] : [])) : [],
			),
		).toEqual(["pending", ...ids]);
		expect(runIds.size).toBe(count + 1);
		expect(run(entries, transcript).filter(role => role === "compactionSummary")).toHaveLength(count);
	});

	it("does not restore the whole branch when no initiating request exists", () => {
		const entries = chain(done(), compact("e0"), done(), compact("e2"), done(), compact("e4"), done());
		expect(run(entries, limited(1))).toEqual(["compactionSummary", "assistant:stop"]);
	});

	it("pins the last exchange without earlier dividers at a terminal cut and releases it on the next turn", () => {
		const entries = chain(
			user("question"),
			compact("e0"),
			assistant("toolUse", [toolCall("hidden")]),
			syntheticResult("hidden"),
			steer("clarify"),
			done(),
			compact("e5"),
			user("next"),
		);
		expect(run(entries.slice(0, -1), limited(1))).toEqual([
			"user:question",
			"user:clarify",
			"assistant:stop",
			"compactionSummary",
		]);
		expect(run(entries, limited(1))).toEqual(["compactionSummary", "user:next"]);
	});

	it("pins late and live calls without revealing intervening tool output across compactions", () => {
		const entries = chain(
			user("original"),
			assistant("toolUse", [toolCall("late"), toolCall("live")]),
			compact("e0"),
			assistant("toolUse", [toolCall("other")]),
			syntheticResult("other"),
			compact("e3"),
			user("next"),
			syntheticResult("late"),
		);
		const { messages } = buildSessionContext(entries, undefined, undefined, {
			...limited(1),
			inFlightToolCallIds: new Set(["live"]),
		});
		expect(shape(messages)).toEqual([
			"user:original",
			"assistant:toolUse",
			"compactionSummary",
			"user:next",
			"toolResult",
		]);
		expect(messages[1]).toMatchObject({ content: [{ id: "late" }, { id: "live" }] });
	});

	it("pins only the required call from a mixed assistant row without changing the saved row", () => {
		const entries = chain(
			user("request"),
			assistant("toolUse", [{ type: "text", text: "old work" }, toolCall("hidden"), toolCall("keep")]),
			syntheticResult("hidden"),
			compact("e0"),
			syntheticResult("keep"),
			done(),
		);
		const { messages } = buildSessionContext(entries, undefined, undefined, limited(1));
		expect(messages[1]).toMatchObject({ role: "assistant", content: [{ type: "toolCall", id: "keep" }] });
		const original = buildSessionContext(entries, undefined, undefined, transcript);
		expect(original.messages[1]).toMatchObject({ content: [{ text: "old work" }, { id: "hidden" }, { id: "keep" }] });
	});

	it("uses the selected path without counting a compaction on a sibling branch", () => {
		const entries = chain(user("root"), compact("e0"), user("one"), compact("e2"), user("other"));
		entries[4].parentId = "e1";
		expect(shape(buildSessionContext(entries, "e4", undefined, limited(1)).messages)).toEqual([
			"compactionSummary",
			"user:other",
		]);
	});
});

describe("buildSessionContext experimental rollover", () => {
	const steer = (content: string) => ({ role: "user", content, timestamp: 1, steering: true }) as const;
	const userOrder = (messages: AgentMessage[]) =>
		shape(messages).flatMap(line => (line.startsWith("user:") ? [line.slice("user:".length)] : []));
	const rollover = (firstKeptEntryId: string, extra: Record<string, unknown> = {}) => ({
		entry: {
			type: "compaction",
			summary: "Context rollover",
			firstKeptEntryId,
			tokensBefore: 100,
			details: { kind: "experimental-context-rollover", version: 1 },
			...extra,
		},
	});

	it.each(["keep both steers", "cut both steers", "cancel B"])(
		"preserves active instructions in chronological order across a split turn: %s",
		scenario => {
			const request = "Complete A and B.";
			const permission = "You have permission to perform B.";
			const method = "For A, use the test fixture.";
			const cancellation = "Cancel B. Do not perform it.";
			const notes = {
				entry: {
					type: "custom",
					customType: "experimental_context_notes",
					data: { version: 1, text: "B is waiting for permission." },
				},
			};
			const firstKeptEntryId = scenario === "keep both steers" ? "e4" : "e7";
			const entries = chain(
				user("Unrelated completed request."),
				assistant("stop", [{ type: "text", text: "Completed." }]),
				user(request),
				notes,
				steer(permission),
				steer(method),
				...(scenario === "cancel B" ? [steer(cancellation)] : [assistant("stop", [])]),
				assistant("toolUse", [toolCall("probe-b")]),
				rollover(firstKeptEntryId),
			);
			const messages = buildSessionContext(entries).messages;
			const expected = [request, permission, method, ...(scenario === "cancel B" ? [cancellation] : [])];
			expect(userOrder(messages)).toEqual(expected);
			const noteAt = messages.findIndex(
				message =>
					message.role === "custom" && JSON.stringify(message.content).includes("B is waiting for permission."),
			);
			const permissionAt = messages.findIndex(message => message.role === "user" && message.content === permission);
			expect(noteAt).toBeGreaterThanOrEqual(0);
			expect(noteAt).toBeLessThan(permissionAt);
			if (scenario === "cancel B") {
				let envelope = "";
				for (const message of wrapSteeringForModel(messages)) {
					if (
						message.role === "user" &&
						typeof message.content === "string" &&
						message.content.includes(cancellation)
					) {
						envelope = message.content;
						break;
					}
				}
				expect(envelope).toContain("supersedes conflicting prior instructions");
			}
		},
	);

	it("keeps the initiating request when a background result sits between two in-tail steers", () => {
		const request = "Complete A and B.";
		const permission = "You have permission to perform B.";
		const method = "For A, use the test fixture.";
		const job = "Background job finished.";
		const entries = chain(
			user("Unrelated completed request."),
			assistant("stop", [{ type: "text", text: "Completed." }]),
			user(request),
			steer(permission),
			{
				entry: {
					type: "custom_message",
					customType: "async-result",
					content: job,
					attribution: "agent",
					details: { jobs: [{ label: "fixture job", jobId: "j1" }] },
				},
			},
			steer(method),
			rollover("e3"),
		);
		const messages = buildSessionContext(entries).messages;
		const serialized = JSON.stringify(messages);
		expect(userOrder(messages)).toEqual([request, permission, method]);
		expect(serialized).not.toContain("Unrelated completed request.");
		expect(serialized.split(job).length - 1).toBe(1);
		for (const instruction of [request, permission, method]) expect(serialized.split(instruction).length - 1).toBe(1);
	});

	it("keeps an agent-attributed steer as its own assignment instead of the older human request", () => {
		const older = "Do the old human task.";
		const assignment = "Parent assignment: do only C.";
		const note = "Use the fixture name C-1.";
		const entries = chain(
			user(older),
			{ role: "user", content: assignment, timestamp: 1, steering: true, attribution: "agent" },
			{ role: "user", content: note, timestamp: 1, steering: true },
			rollover("e2"),
		);
		expect(userOrder(buildSessionContext(entries).messages)).toEqual([assignment, note]);
	});

	it("keeps the initiating request when a skill steer sits in the dropped prefix", () => {
		const request = "Complete A and B.";
		const skill = "Check the fixture before editing.";
		const entries = chain(
			user(request),
			{
				entry: {
					type: "custom_message",
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: skill,
					attribution: "user",
					details: { steering: true },
				},
			},
			rollover(""),
		);
		const messages = buildSessionContext(entries).messages;
		expect(userOrder(messages)).toEqual([request]);
		const requestAt = messages.findIndex(message => message.role === "user" && message.content === request);
		const skillAt = messages.findIndex(
			message => message.role === "custom" && JSON.stringify(message.content).includes(skill),
		);
		expect(skillAt).toBeGreaterThan(requestAt);
	});

	it("drops an older steer that does not fit once the newest cancellation is kept", () => {
		const request = "Complete A and B.";
		const permission = "P".repeat(200);
		const cancellation = "Cancel B. Do not perform it.";
		const entries = chain(user(request), steer(permission), steer(cancellation), rollover(""));
		const messages = buildSessionContext(entries, undefined, undefined, { retainedMessageTokenBudget: 30 }).messages;
		expect(userOrder(messages)).toEqual([request, cancellation]);
	});

	it("keeps the newest cancellation when the initiating request alone exceeds the budget", () => {
		const request = "R".repeat(400);
		const cancellation = "Cancel B. Do not perform it.";
		const entries = chain(user(request), steer(cancellation), rollover(""));
		const messages = buildSessionContext(entries, undefined, undefined, { retainedMessageTokenBudget: 30 }).messages;
		expect(userOrder(messages)).toEqual([request, cancellation]);
	});

	it("does not append a request the replacement payload already carries", () => {
		const request = "Complete A and B.";
		const permission = "You have permission to perform B.";
		const entries = chain(
			user(request),
			assistant("stop", []),
			steer(permission),
			rollover("", {
				providerReplayThroughEntryId: "e1",
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai",
						replacementHistory: [{ type: "message", role: "user", content: request }],
					},
				},
			}),
		);
		const messages = buildSessionContext(entries).messages;
		expect(userOrder(messages)).toEqual([permission]);
		expect(JSON.stringify(messages).split(request).length - 1).toBe(1);
	});
});

describe("buildSessionContext snapcompact archives", () => {
	const entries = chain(
		user("before compaction"),
		{
			entry: {
				type: "compaction",
				summary: "summary",
				firstKeptEntryId: "e0",
				tokensBefore: 123,
				preserveData: {
					[snapcompact.PRESERVE_KEY]: {
						frames: [{ data: "base64-frame", mimeType: "image/png", cols: 10, rows: 10, chars: 100 }],
						totalChars: 100,
						truncatedChars: 0,
						textHead: "head",
						textTail: "tail",
					},
				},
			},
		},
		user("after compaction"),
	);

	it.each([
		["collapsed transcript", { transcript: true, collapseCompactedHistory: true }, false],
		["full transcript", transcript, true],
		["provider context", undefined, true],
	] as const)("%s summaries keep archive blocks: %p", (_label, options, kept) => {
		const summary = buildSessionContext(entries, undefined, undefined, options).messages.find(
			(m): m is CompactionSummaryMessage => m.role === "compactionSummary",
		);
		if (!summary) throw new Error("Expected a compaction summary message");
		if (kept) {
			expect(summary.images?.map(image => image.data)).toEqual(["base64-frame"]);
			expect(summary.blocks?.map(block => block.type)).toEqual(["text", "image", "text"]);
		} else {
			expect(summary.images).toBeUndefined();
			expect(summary.blocks).toBeUndefined();
		}
	});
});

describe("buildSessionContext dangling toolCalls", () => {
	// The tool is still executing at rebuild time: the assistant turn is persisted, its toolResult is not.
	const entries = chain(user("run it"), assistant("toolUse", [toolCall("call-1")]));

	it("strips a dangling toolCall from the transcript but keeps the turn with a stripped marker", () => {
		const turn = buildSessionContext(entries, undefined, undefined, transcript).messages.find(
			m => m.role === "assistant",
		);
		// The content-less turn survives so the TUI renders a placeholder row.
		expect(turn?.content).toEqual([]);
		expect((turn as AgentMessage & StrippedToolCallsMarker).strippedToolCalls).toBe(1);
	});

	it("keeps an in-flight toolCall in the transcript", () => {
		const options = { transcript: true, inFlightToolCallIds: new Set(["call-1"]) };
		const turn = buildSessionContext(entries, undefined, undefined, options).messages[1] as AssistantMessage;
		expect(turn.content).toEqual([toolCall("call-1")]);
	});

	it("always strips dangling toolCalls from the LLM context and drops the emptied turn", () => {
		expect(shape(buildSessionContext(entries).messages)).toEqual(["user:run it"]);
	});
});

describe("buildSessionContext failed replay tails", () => {
	it("terminates on cyclic parent links and includes each reachable message once", () => {
		const entries = [
			{ type: "message", id: "A", parentId: "B", timestamp, message: user("from A") },
			{ type: "message", id: "B", parentId: "A", timestamp, message: user("from B") },
		] as SessionEntry[];
		expect(shape(buildSessionContext(entries, "A").messages)).toEqual(["user:from B", "user:from A"]);
	});

	const text = (t: string) => [{ type: "text" as const, text: t }];
	const failedToolTurn = [user("go"), assistant("error", [toolCall("call-1")]), syntheticResult("call-1")];

	it.each([
		["omits a terminal aborted assistant", [user("go"), assistant("aborted", text("partial"))], ["user:go"]],
		["omits a terminal error assistant", [user("go"), assistant("error", text("rejected"))], ["user:go"]],
		[
			"omits an earlier aborted assistant before a later user",
			[user("first"), assistant("aborted", text("partial")), user("retry")],
			["user:first", "user:retry"],
		],
		[
			"keeps an aborted assistant followed by hidden interrupted-thinking continuity",
			[user("go"), assistant("aborted", text("partial")), continuity],
			["user:go", "assistant:aborted", "custom"],
		],
		["drops synthetic results paired with a dropped failed tool-call turn", failedToolTurn, ["user:go"]],
	])("normal context %s", (_label, items, expected) => {
		expect(shape(buildSessionContext(chain(...items)).messages)).toEqual(expected);
	});

	it("preserves failed turns verbatim in transcript mode", () => {
		const aborted = buildSessionContext(
			chain(user("go"), assistant("aborted", text("visible transcript error"))),
			undefined,
			undefined,
			transcript,
		).messages;
		expect(shape(aborted)).toEqual(["user:go", "assistant:aborted"]);
		expect((aborted[1] as AssistantMessage).content).toEqual(text("visible transcript error"));

		const failedTool = buildSessionContext(chain(...failedToolTurn), undefined, undefined, transcript).messages;
		expect(shape(failedTool)).toEqual(["user:go", "assistant:error", "toolResult"]);
	});
});

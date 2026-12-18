import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import {
	type CompactionSummaryMessage,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
	wrapSteeringForModel,
} from "../../src/session/messages";
import {
	buildSessionContext,
	type BuildSessionContextOptions,
	type ReplacedDraftMarker,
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

describe("buildSessionContext replaced draft folding", () => {
	const text = (t: string) => [{ type: "text" as const, text: t }];
	const draft = { entry: { type: "replaced_draft", message: assistant("stop", text("DRAFT")) } };
	const note = {
		entry: { type: "custom_message", customType: "advisor", content: "blocker", display: true, attribution: "agent" },
	};

	/** Whether the transcript draws the draft folded; `undefined` when it is missing. */
	function draftFolded(...items: Parameters<typeof chain>): boolean | undefined {
		const messages = buildSessionContext(chain(...items), undefined, undefined, transcript).messages;
		const shown = messages.find(
			m => m.role === "assistant" && m.content[0]?.type === "text" && m.content[0].text === "DRAFT",
		) as (AgentMessage & ReplacedDraftMarker) | undefined;
		return shown && shown.replacedDraft === true;
	}

	it("folds the draft once a complete rewrite follows in the same turn", () => {
		expect(draftFolded(user("go"), draft, note, assistant("stop", text("rewrite")))).toBe(true);
	});

	it("folds the draft when the rewrite completes after tool calls", () => {
		expect(
			draftFolded(
				user("go"),
				draft,
				note,
				assistant("toolUse", [toolCall("call-1")]),
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "write",
					content: text("ok"),
					isError: false,
					timestamp: 3,
				} as AgentMessage,
				assistant("stop", text("rewrite")),
			),
		).toBe(true);
	});

	it("shows the draft unfolded when the branch ends at it", () => {
		expect(draftFolded(user("go"), draft)).toBe(false);
	});

	it.each([
		["errored", "error"],
		["aborted", "aborted"],
	] as const)("shows the draft unfolded after an %s rewrite, even when a later turn completes", (_label, stop) => {
		expect(
			draftFolded(
				user("go"),
				draft,
				note,
				assistant(stop, text("partial rewrite")),
				user("next"),
				assistant("stop", text("unrelated reply")),
			),
		).toBe(false);
	});

	it("shows the draft unfolded after an errored rewrite when a later /skill: request's reply completes", () => {
		const skillPrompt = {
			entry: {
				type: "custom_message",
				customType: "skill-prompt",
				content: "run the skill",
				display: true,
				attribution: "user",
			},
		};
		expect(
			draftFolded(
				user("go"),
				draft,
				note,
				assistant("error", text("partial rewrite")),
				skillPrompt,
				assistant("stop", text("skill reply")),
			),
		).toBe(false);
	});

	it("shows the draft unfolded after an errored rewrite when a later spoken /live request's reply completes", () => {
		// `/live` hands the spoken request to the agent as an agent-attributed custom message.
		const delegation = {
			entry: {
				type: "custom_message",
				customType: "live-delegation",
				content: "spoken request",
				display: true,
				attribution: "agent",
				details: { delegationId: "d1", conversation: [] },
			},
		};
		expect(
			draftFolded(
				user("go"),
				draft,
				note,
				assistant("error", text("partial rewrite")),
				delegation,
				assistant("stop", text("voice reply")),
			),
		).toBe(false);
	});
});

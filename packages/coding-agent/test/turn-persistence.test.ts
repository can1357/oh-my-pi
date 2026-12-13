/**
 * Contracts for the helpers deciding which messages still need persisting at a mid-run compaction
 * boundary (they replaced an O(n²) branch rebuild, issue #3629): keys are logical identity, not
 * structural, and the planner reports the first out-of-order violation in one pass.
 */
import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { planTurnPersistence, sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const TS = 1_700_000_000_000;
const assistant = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
	...createAssistantMessage("hi"),
	timestamp: TS,
	...overrides,
});
const toolResult = (overrides: Partial<ToolResultMessage> = {}): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: "tc-1",
	toolName: "bash",
	content: [{ type: "text", text: "output" }],
	isError: false,
	timestamp: TS,
	...overrides,
});
const key = sessionMessagePersistenceKey;

describe("sessionMessagePersistenceKey", () => {
	test("assistant identity ignores content but covers responseId and stopReason", () => {
		// Streamed/finalized or obfuscated/deobfuscated variants of one turn must never double-persist.
		const base = assistant({ content: [{ type: "text", text: "foo" }], responseId: "resp-1" });
		expect(key(base)).toBeDefined();
		expect(key(assistant({ content: [{ type: "text", text: "foo (deobfuscated)" }], responseId: "resp-1" }))).toBe(
			key(base),
		);
		expect(key({ ...base, responseId: "resp-2" })).not.toBe(key(base));
		expect(key({ ...base, stopReason: "toolUse" })).not.toBe(key(base));
	});

	test("toolResult identity covers toolCallId + toolName at the timestamp, not content", () => {
		const base = toolResult({ content: [{ type: "text", text: "first" }] });
		expect(key(toolResult({ content: [{ type: "text", text: "second" }] }))).toBe(key(base));
		expect(key({ ...base, toolCallId: "tc-100" })).not.toBe(key(base));
		expect(key({ ...base, toolName: "edit" })).not.toBe(key(base));
	});

	test("user identity discriminates on attribution so a hook-injected and a typed user at one instant differ", () => {
		const typed: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "hi" }],
			attribution: "user",
			timestamp: TS,
		};
		expect(key({ ...typed, attribution: "agent" })).not.toBe(key(typed));
		expect(key({ ...typed })).toBe(key(typed));
	});

	test("returns undefined for non-persistent roles", () => {
		expect(key({ role: "hookMessage", timestamp: 1 } as unknown as AgentMessage)).toBeUndefined();
	});
});

describe("planTurnPersistence", () => {
	test("a live-only instruction before a saved reply does not block mid-run compaction", () => {
		const reply = key(assistant())!;
		const reminder: AgentMessage = {
			role: "developer",
			content: "Continue the task",
			timestamp: TS,
			transient: true,
		};
		expect(planTurnPersistence([key(reminder), reply], new Set([reply]))).toEqual({ kind: "ok", toPersist: [] });
	});

	test.each<[string, Array<string | undefined>, string[], ReturnType<typeof planTurnPersistence>]>([
		["persists everything when nothing is on the branch", ["a", "b", "c"], [], { kind: "ok", toPersist: [0, 1, 2] }],
		["skips persisted messages and keeps order", ["a", "tr-1", "tr-2"], ["a"], { kind: "ok", toPersist: [1, 2] }],
		// Inserting the assistant now would land it after its own tool result.
		["bails on the first gap", ["a", "tr-1", "tr-2"], ["tr-1"], { kind: "out-of-order", messageIndex: 0 }],
		[
			"reports a later violation at its own index",
			["a", "tr-1", "tr-2", "tr-3"],
			["a", "tr-1", "tr-3"],
			{ kind: "out-of-order", messageIndex: 2 },
		],
		["skips undefined (non-persistent) keys silently", ["a", undefined, "c"], ["a"], { kind: "ok", toPersist: [2] }],
		["never re-persists a fully persisted turn", ["a", "b"], ["a", "b"], { kind: "ok", toPersist: [] }],
	])("%s", (_label, turnKeys, persisted, expected) => {
		expect(planTurnPersistence(turnKeys, new Set(persisted))).toEqual(expected);
	});
});

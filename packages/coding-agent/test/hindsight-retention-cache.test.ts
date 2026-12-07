import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import type { HindsightMessage } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TempDir } from "@oh-my-pi/pi-utils";
import { hindsightConfig } from "./helpers/ucodingagen25";

const sessionId = "test-session";
const bankId = "test-bank";

function sessionState(temp: TempDir, stored: HindsightMessage[] = []) {
	const client = new HindsightApi({ baseUrl: "http://localhost" });
	spyOn(client, "createBank").mockResolvedValue({});
	const retain = spyOn(client, "retain").mockResolvedValue({});
	const session = {
		sessionId,
		sessionManager: {
			getEntries: () =>
				stored.map(({ role, content }) => ({
					type: "message",
					message: { role, content: role === "assistant" ? [{ type: "text", text: content }] : content },
				})),
			appendCustomEntry: () => {},
		},
	} as unknown as AgentSession;
	const state = new HindsightSessionState({
		agentDir: temp.path(),
		sessionId,
		client,
		bankId,
		session,
		config: hindsightConfig(),
		banksSet: new Set(),
	});
	return { state, retain };
}

const messages = (...parts: string[]): HindsightMessage[] =>
	parts.map((content, index) => ({ role: index % 2 ? "assistant" : "user", content }));
const u = (text: string) => `[role: user]\n${text}\n[user:end]`;
const a = (text: string) => `[role: assistant]\n${text}\n[assistant:end]`;

const first = messages("first question", "first answer");
const firstBlocks = [u("first question"), a("first answer")];

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Hindsight incremental full-session retention cache", () => {
	it.each([
		{
			name: "append",
			before: first,
			after: messages("first question", "first answer", "second question"),
			blocks: [...firstBlocks, u("second question")],
		},
		{
			name: "rewind",
			before: messages("first question", "first answer", "obsolete"),
			after: first,
			blocks: firstBlocks,
		},
		{
			name: "rewritten boundary",
			before: first,
			after: messages("first question", "replacement", "next"),
			blocks: [firstBlocks[0], a("replacement"), u("next")],
		},
		{
			name: "rewritten prefix with the same boundary",
			before: first,
			after: messages("changed", "first answer", "next"),
			blocks: [u("changed"), firstBlocks[1], u("next")],
		},
	])("retains the current branch after $name", async ({ before, after, blocks }) => {
		using temp = TempDir.createSync("@hindsight-cache-");
		const { state, retain } = sessionState(temp);
		await state.retainSession(before);
		expect(retain).toHaveBeenCalledTimes(1);
		await state.retainSession(after);
		expect(retain).toHaveBeenCalledTimes(2);
		expect(retain.mock.calls[1]?.slice(0, 2)).toEqual([bankId, blocks.join("\n\n")]);
		if (after.length < before.length) {
			await state.retainSession([...after, ...messages("new branch")]);
			expect(retain.mock.calls[2]?.[1]).toBe([...blocks, u("new branch")].join("\n\n"));
		}
	});

	it("resends the same transcript on forced retention with no new messages", async () => {
		using temp = TempDir.createSync("@hindsight-cache-");
		const { state, retain } = sessionState(temp, first);
		await state.retainSession(first);
		await state.forceRetainCurrentSession();
		expect(retain.mock.calls.map(([id, transcript]) => [id, transcript])).toEqual([
			[bankId, firstBlocks.join("\n\n")],
			[bankId, firstBlocks.join("\n\n")],
		]);
	});

	it("rebuilds when only the retained prefix timestamp changes", async () => {
		using temp = TempDir.createSync("@hindsight-cache-");
		const { state, retain } = sessionState(temp);
		const original = "2026-08-17T10:00:00.000Z";
		const revised = "2026-08-17T09:00:00.000Z";
		const [question, answer] = first;
		await state.retainSession([{ ...question, timestamp: original }, answer]);
		await state.retainSession([{ ...question, timestamp: revised }, answer, ...messages("next")]);
		expect(retain).toHaveBeenCalledTimes(2);
		expect(retain.mock.calls[0]?.[1]).toContain(`[timestamp: ${original}]`);
		const transcript = retain.mock.calls[1]?.[1];
		expect(transcript).toContain(`[timestamp: ${revised}]`);
		expect(transcript).not.toContain(original);
		expect(transcript).toEndWith(u("next"));
	});
});

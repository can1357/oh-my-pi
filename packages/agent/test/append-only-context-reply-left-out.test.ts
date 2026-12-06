import { describe, expect, it } from "bun:test";
import { AppendOnlyContextManager } from "@oh-my-pi/pi-agent-core/append-only-context";
import type { AgentContext } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { isReplyLeftOut, markReplyLeftOut } from "@oh-my-pi/pi-ai/utils/block-symbols";

const makeContext = (): AgentContext => ({
	systemPrompt: ["You are a helpful assistant.", "Be concise."],
	messages: [],
	tools: [],
});

const OPTS = { intentTracing: false } as const;

/** Partial message literal: syncMessages digests structural fields only. */
const msg = (role: string, content: unknown) => ({ role, content }) as unknown as Message;

const contents = (messages: readonly Message[]) => messages.map(m => m.content);

describe("message sync", () => {
	it("takes a copy of a message marked as followed by a left-out reply in place of the logged unmarked one", () => {
		const mgr = new AppendOnlyContextManager();
		mgr.build(makeContext(), OPTS);
		const notice = msg("developer", "a hidden notice");
		mgr.syncMessages([msg("user", "task"), notice]);
		expect(mgr.log.entries()[1]).toBe(notice);

		// The same bytes on a copy that carries the mark: the mark is part of the message, so the log takes the copy.
		const marked = { ...notice } as Message;
		markReplyLeftOut(marked);
		mgr.syncMessages([mgr.log.entries()[0], marked, msg("user", "next task")]);
		const entries = mgr.log.entries();
		expect(entries[1]).toBe(marked);
		expect(isReplyLeftOut(entries[1])).toBe(true);
		expect(contents(mgr.build(makeContext(), OPTS).messages)).toEqual(["task", "a hidden notice", "next task"]);
	});
});

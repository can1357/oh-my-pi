/**
 * Alt+Up restores one queued message into the current composer. A follow-up
 * returns as `=>` queue shorthand so Enter queues it again instead of steering
 * it into the running turn. A focused view must leave the main session's
 * steering and compaction queues untouched.
 */
import { beforeAll, describe, expect, test, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { splitQueuedMessages } from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/queue-input";
import type { DequeuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { Composer } from "../src/ui/composer/composer";
import { initTheme } from "../src/ui/theme/service";

beforeAll(() => {
	initTheme();
});

const steer = (...texts: string[]): DequeuedMessage[] => texts.map(text => ({ text, queue: "steering" }));
const follow = (...texts: string[]): DequeuedMessage[] => texts.map(text => ({ text, queue: "followUp" }));

function makeCtx(
	opts: {
		queue?: DequeuedMessage[];
		focusedQueue?: DequeuedMessage[];
		compaction?: CompactionQueuedMessage[];
		draft?: string;
	} = {},
) {
	const queue = [...(opts.queue ?? [])];
	const focusedQueue = [...(opts.focusedQueue ?? [])];
	const composer = new Composer({ text: opts.draft ?? "" });
	// clearQueue is spied so the test proves the dequeue path never drains the whole queue.
	const session = {
		popLastQueuedMessage: () => queue.pop(),
		clearQueue: vi.fn(() => ({ steering: [], followUp: queue.splice(0) })),
	};
	const ctx = {
		session,
		viewSession: opts.focusedQueue ? { popLastQueuedMessage: () => focusedQueue.pop() } : session,
		focusedAgentId: opts.focusedQueue ? "worker" : undefined,
		compactionQueuedMessages: [...(opts.compaction ?? [])],
		composer,
		locallySubmittedUserSignatures: new Set<string>(),
		skillCommands: new Map([["skill:review", []]]),
		updatePendingMessagesDisplay: () => {},
		showStatus: vi.fn(),
		showError: () => {},
	} as unknown as InteractiveModeContext;
	const controller = new InputController(ctx);
	const texts = (messages: { text: string }[]) => messages.map(m => m.text);
	return {
		ctx,
		session,
		queue,
		focusedQueue,
		texts,
		dequeue: () => controller.handleDequeue(),
		getText: () => composer.text(),
	};
}

describe("InputController.handleDequeue (Alt+Up)", () => {
	test("pops only the last queued message, merging the next pop ahead of it", () => {
		const t = makeCtx({ queue: steer("first", "second", "third") });
		t.dequeue();
		expect(t.getText()).toBe("third");
		expect(t.texts(t.queue)).toEqual(["first", "second"]);
		t.dequeue();
		expect(t.getText()).toBe("second\n\nthird");
		expect(t.session.clearQueue).not.toHaveBeenCalled();
	});

	test("recalls the focused subagent's last message bare, without touching main", () => {
		const t = makeCtx({ queue: steer("main steering"), focusedQueue: follow("subagent first", "subagent last") });
		t.dequeue();
		// The focused composer steers the subagent without parsing `=>`, so a follow-up returns bare.
		expect(t.getText()).toBe("subagent last");
		expect(t.texts(t.focusedQueue)).toEqual(["subagent first"]);
		expect(t.texts(t.queue)).toEqual(["main steering"]);
	});

	test("reports nothing to restore for an empty queue, and while focused on an empty subagent queue", () => {
		for (const opts of [
			{},
			{
				queue: steer("main steering"),
				focusedQueue: [],
				compaction: [{ text: "main compaction", mode: "steer" as const }],
			},
		]) {
			const t = makeCtx(opts);
			t.dequeue();
			expect(t.getText()).toBe("");
			expect(t.ctx.showStatus).toHaveBeenCalledWith("No queued messages to restore");
			expect(t.texts(t.queue)).toEqual(t.texts(opts.queue ?? []));
			expect(t.ctx.compactionQueuedMessages).toEqual(opts.compaction ?? []);
		}
	});

	test("restores follow-ups as queue shorthand that queues them again in order", () => {
		const t = makeCtx({ queue: follow("first", "second") });
		t.dequeue();
		expect(t.getText()).toBe("=> second");
		t.dequeue();
		expect(t.getText()).toBe("=>\n1. first\n2. second");
		expect(splitQueuedMessages(t.getText().slice(2))).toEqual(["first", "second"]);
	});

	test.each([
		// Prefixing `=>` would queue the user's own draft along with it.
		["queued", "my draft", "queued\n\nmy draft"],
		// The shorthand would deliver `/skill:review` as literal text instead of running the skill.
		["/skill:review the parser", "", "/skill:review the parser"],
	])("restores follow-up %p over draft %p without the shorthand", (queued, draft, expected) => {
		const t = makeCtx({ queue: follow(queued), draft });
		t.dequeue();
		expect(t.getText()).toBe(expected);
	});

	test("falls back to the compaction queue and restores only its last entry with its secret atom", () => {
		const secret = { type: "secret", id: "local-key" } as const;
		const t = makeCtx({
			compaction: [
				{ text: "compaction one", mode: "followUp", images: undefined },
				{ text: "compaction two @s:local-key", richText: ["compaction two ", secret], mode: "followUp" },
			],
		});
		t.dequeue();
		expect(t.ctx.composer.richText()).toEqual(["=> compaction two ", secret]);
		expect(t.texts(t.ctx.compactionQueuedMessages)).toEqual(["compaction one"]);
	});
});

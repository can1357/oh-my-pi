/**
 * Alt+Up restores one queued message into the current composer. A follow-up
 * returns as `=>` queue shorthand so Enter queues it again instead of steering
 * it into the running turn. A focused view must leave the main session's
 * steering and compaction queues untouched.
 */
import { afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import type { MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { splitQueuedMessages } from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/queue-input";
import type { DequeuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { Composer } from "../src/ui/composer/composer";
import { QueuedMessages, QueueModel } from "../src/ui/dock/queue";
import { formatKeyHint } from "../src/ui/keys/hints";
import { initTheme } from "../src/ui/theme/service";
import { renderRows } from "./helpers/mode-terminal";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

beforeAll(() => {
	initTheme();
});

afterEach(disposeTestSessions);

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
	const getQueuedMessages = () => ({ steering: [], followUp: [], liveSteered: 0 });
	// clearQueue is spied so the test proves the dequeue path never drains the whole queue.
	const session = {
		popLastQueuedMessage: () => queue.pop(),
		getQueuedMessages,
		clearQueue: vi.fn(() => ({ steering: [], followUp: queue.splice(0) })),
	};
	const ctx = {
		session,
		viewSession: opts.focusedQueue ? { popLastQueuedMessage: () => focusedQueue.pop(), getQueuedMessages } : session,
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
		interrupt: () => controller.restoreQueuedMessagesToEditor({ abort: true }),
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

	test("hands back what still waits; steering the reply already took comes back only by interrupting", async () => {
		const streaming = Promise.withResolvers<void>();
		const claimed = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		// Takes the first steer into the running reply, as OpenAI's `response.steer` does, then stays open.
		const reply: MockHandler = async (_context, options) => {
			const { liveSteering: live, signal } = options!;
			streaming.resolve();
			await live!.wait(signal!);
			(await live!.claim(signal!))!.accept();
			claimed.resolve();
			signal!.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			return { content: ["partial"] };
		};
		const { session } = createTestSession({ responses: [reply], agent: { convertToLlm } });
		const t = makeCtx();
		const queue = new QueueModel();
		const keybindings = { keysFor: () => ["alt+up"] };
		Object.assign(t.ctx, { session, viewSession: session, hud: { queue }, keybindings });
		const band = () => {
			new UiHelpers(t.ctx).updatePendingMessagesDisplay();
			return renderRows(() => QueuedMessages({ model: queue }));
		};
		const running = session.prompt("start");
		await streaming.promise;
		await session.steer("taken");
		await claimed.promise;
		await session.steer("waiting");
		await session.followUp("later");
		expect(band()).toEqual([
			"",
			" Sent · 1",
			"   1. taken",
			" Steering · 1",
			"   1. waiting",
			" After yield · 1",
			"   1. later",
			`   └ ${formatKeyHint("alt+up")} to edit`,
		]);

		const restored = [0, 1, 2].map(() => {
			t.ctx.composer.setText("");
			t.dequeue();
			return t.getText();
		});
		expect(restored).toEqual(["waiting", "=> later", ""]);
		expect(t.ctx.showStatus).toHaveBeenLastCalledWith(expect.stringContaining("Already sent to the agent"));
		expect(band()).toEqual(["", " Sent · 1", "   1. taken"]);

		expect(t.interrupt()).toBe(1);
		expect(t.getText()).toBe("taken");
		await running;
		await session.waitForIdle();
		// It is in the editor only: neither queued again nor recorded as delivered.
		expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
		expect(JSON.stringify(session.messages)).not.toContain("taken");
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

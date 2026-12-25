import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { flattenRichText } from "@oh-my-pi/pi-wire";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { Composer } from "../src/ui/composer/composer";
import { QueueModel } from "../src/ui/dock/queue";

interface SessionFixture {
	authStorage: AuthStorage;
	session: AgentSession;
}

function createRealSession(): SessionFixture {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
	});
	return { authStorage, session };
}

function queueCustomSteer(session: AgentSession, chip: string): void {
	session.agent.steer({
		role: "custom",
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content: "skill body",
		display: true,
		attribution: "user",
		details: {
			name: "foo",
			path: "/s.md",
			args: "bar",
			lineCount: 1,
			__queueChipText: chip,
		} satisfies SkillPromptDetails,
		timestamp: Date.now(),
	});
}

function contextFor(
	session: AgentSession,
	options?: { focusedAgentId?: string; compactionQueuedMessages?: CompactionQueuedMessage[] },
): { ctx: InteractiveModeContext; queue: QueueModel; dequeued: () => number } {
	const queue = new QueueModel();
	let dequeued = 0;
	const ctx = {
		session,
		viewSession: session,
		focusedAgentId: options?.focusedAgentId,
		compactionQueuedMessages: options?.compactionQueuedMessages ?? [],
		keybindings: { keysFor: () => ["alt+up"] },
		hud: { queue },
		handleDequeue: () => {
			dequeued++;
		},
	} as unknown as InteractiveModeContext;
	return { ctx, queue, dequeued: () => dequeued };
}

describe("UiHelpers.updatePendingMessagesDisplay", () => {
	let fixture: SessionFixture;
	beforeEach(() => {
		fixture = createRealSession();
	});
	afterEach(async () => {
		try {
			await fixture.session.dispose();
		} finally {
			fixture.authStorage.close();
		}
	});

	it("shows a queued skill and its edit shortcut until the queue clears", () => {
		queueCustomSteer(fixture.session, "/skill:test-skill arg1 arg2");
		const { ctx, queue, dequeued } = contextFor(fixture.session);
		const helpers = new UiHelpers(ctx);
		helpers.updatePendingMessagesDisplay();
		expect(queue.groups.peek()).toEqual([
			{ kind: "steering", messages: [["/skill:test-skill arg1 arg2"]], editIndex: 0 },
		]);
		expect(queue.dequeueKey.peek()).toBe("alt+up");
		queue.onEdit?.();
		expect(dequeued()).toBe(1);

		fixture.session.clearQueue();
		helpers.updatePendingMessagesDisplay();
		expect(queue.groups.peek()).toEqual([]);
	});

	it("leaves the main session's compaction queue out of a focused subagent view", () => {
		const compactionQueuedMessages: CompactionQueuedMessage[] = [{ text: "main compaction", mode: "steer" }];
		const focused = contextFor(fixture.session, { focusedAgentId: "Worker", compactionQueuedMessages });
		new UiHelpers(focused.ctx).updatePendingMessagesDisplay();
		expect(focused.queue.groups.peek()).toEqual([]);

		const main = contextFor(fixture.session, { compactionQueuedMessages });
		new UiHelpers(main.ctx).updatePendingMessagesDisplay();
		expect(main.queue.groups.peek()).toEqual([{ kind: "steering", messages: ["main compaction"], editIndex: 0 }]);
	});

	it("groups yield follow-ups under one heading, in order", () => {
		for (const text of ["inspect types", "run tests", "summarize"]) {
			fixture.session.agent.followUp({ role: "user", content: text, attribution: "user", timestamp: Date.now() });
		}
		const { ctx, queue } = contextFor(fixture.session);
		new UiHelpers(ctx).updatePendingMessagesDisplay();
		expect(queue.groups.peek()).toEqual([
			{ kind: "follow-up", messages: [["inspect types"], ["run tests"], ["summarize"]], editIndex: 2 },
		]);
	});

	const compact = { text: "/compact", sessionId: "session-1", leafId: null };
	it.each([
		{
			name: "steering before follow-ups",
			steering: ["s1", "s2"],
			followUp: ["f1", "f2"],
			order: ["s2", "s1", "f2", "f1"],
		},
		{
			name: "the session's queue before messages held by a running compaction",
			steering: ["s1"],
			followUp: ["f1"],
			compaction: [
				{ text: "c1", mode: "steer" },
				{ text: "c2", mode: "followUp" },
				{ text: "c3", mode: "steer" },
			],
			order: ["s1", "f1", "c3", "c2", "c1"],
		},
		{
			name: "a queued /compact and what waits behind it before older follow-ups",
			steering: ["s1"],
			followUp: ["f1"],
			compaction: [{ text: "c1", mode: "followUp" }],
			yieldCompaction: compact,
			order: ["s1", "c1", "/compact", "f1"],
		},
	] satisfies {
		name: string;
		steering: string[];
		followUp: string[];
		compaction?: CompactionQueuedMessage[];
		yieldCompaction?: typeof compact;
		order: string[];
	}[])(
		"puts Edit on the message it takes back: $name",
		({ steering, followUp, compaction, yieldCompaction, order }) => {
			const user = (content: string) =>
				({ role: "user", content, attribution: "user", timestamp: Date.now() }) as const;
			for (const text of steering) fixture.session.agent.steer(user(text));
			for (const text of followUp) fixture.session.agent.followUp(user(text));
			const { ctx, queue } = contextFor(fixture.session, { compactionQueuedMessages: compaction });
			const helpers = new UiHelpers(ctx);
			const composer = new Composer({ text: "" });
			Object.assign(ctx, {
				yieldCompaction,
				composer,
				locallySubmittedUserSignatures: new Set<string>(),
				skillCommands: new Map(),
				updatePendingMessagesDisplay: () => helpers.updatePendingMessagesDisplay(),
				showStatus: () => {},
			});
			const controller = new InputController(ctx);
			ctx.handleDequeue = () => controller.handleDequeue();
			helpers.updatePendingMessagesDisplay();
			for (const expected of order) {
				const marked = queue.groups
					.peek()
					.flatMap(group => group.messages.filter((_, index) => index === group.editIndex))
					.map(message => flattenRichText(message));
				expect(marked).toEqual([[expected]]);
				composer.setText("");
				queue.onEdit?.();
				expect(composer.text().replace(/^=>\s*/, "")).toBe(expected);
			}
			expect(queue.groups.peek()).toEqual([]);
		},
	);
});

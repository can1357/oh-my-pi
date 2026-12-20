/**
 * Skill/custom queued-message display contracts.
 *
 * Custom queued chips ride on the queued AgentMessage itself via
 * details.__queueChipText. The session derives pending display directly from
 * the agent-core queue; there is no separate display mirror to splice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSkillPromptMessage, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	type SkillPromptDetails,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Composer } from "../src/ui/composer/composer";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { createInputContext, pngImage, submitDraft } from "./helpers/tcodingagen16";
import { createModeHarness } from "./helpers/tcodingagen19";
import { refuseFirstPreparation } from "../../agent/test/helpers";
import { hold, recordedUserMessages } from "./helpers/queued-message-fixtures";

type SkillMessage = {
	customType?: string;
	content?: string | (TextContent | ImageContent)[];
	attribution?: string;
	details: SkillPromptDetails;
};

const SKILL_INPUT = "/skill:test-skill arg1 arg2";
let tempDir: TempDir;
let skillCommands: Map<string, Skill>;

beforeEach(async () => {
	tempDir = TempDir.createSync("pi-skill-queue-stub-");
	const filePath = path.join(tempDir.path(), "test-skill.md");
	await Bun.write(filePath, "---\nname: test-skill\n---\nDo the thing.\n");
	skillCommands = new Map([
		["skill:test-skill", { name: "test-skill", description: "", filePath, baseDir: tempDir.path(), source: "test" }],
	]);
});

afterEach(() => {
	tempDir.removeSync();
	vi.restoreAllMocks();
});

function createStub(opts: { isStreaming?: boolean; isCompacting?: boolean; loopModeEnabled?: boolean } = {}) {
	const promptCustomMessage = vi.fn(async (_message: SkillMessage, _options?: unknown) => {});
	const t = createInputContext({
		ctx: {
			skillCommands,
			loopModeEnabled: opts.loopModeEnabled ?? false,
			setLoopPrompt: vi.fn((_prompt: string) => {}),
			armLoopAutoSubmit: vi.fn(),
			handleGoalModeCommand: vi.fn(async (_rest?: string) => {}),
			queueCompactionMessage: vi.fn(),
			optimisticSkillMessagePending: false,
			renderOptimisticSkillMessage: vi.fn(),
			clearOptimisticSkillMessage: vi.fn(),
		},
		session: {
			isStreaming: opts.isStreaming ?? false,
			isCompacting: opts.isCompacting ?? false,
			buildUserSkillPrompt: buildSkillPromptMessage,
			promptCustomMessage,
		},
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	const submit = async (text: string) => {
		t.editor.setText(text);
		await submitDraft(t.editor, text);
	};
	const followUp = async (text: string) => {
		t.editor.setText(text);
		await controller.handleFollowUp();
	};
	return { ...t, controller, promptCustomMessage, submit, followUp };
}

describe("InputController skill queue chip metadata", () => {
	it.each([
		[true, "submit", "steer"],
		[false, "submit", "steer"],
		[true, "followUp", "followUp"],
	] as const)(
		"passes slash-form queueChipText (streaming=%p, %s) and keeps it out of persisted details",
		async (isStreaming, via, streamingBehavior) => {
			const retained = "retained task before controller skill";
			const wake = hold();
			const mock = createMockModel({
				responses: [{ content: ["seeded"] }, ...(isStreaming ? [wake.response] : [])],
				handler: { content: ["answered"] },
			});
			const harness = await createModeHarness({
				agent: { streamFn: mock.stream, convertToLlm },
				setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
				session: () => ({ settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }) }),
			});
			const { session, mode } = harness;
			let running: Promise<boolean> | undefined;
			try {
				for (const [name, skill] of skillCommands) mode.skillCommands.set(name, skill);
				await session.prompt("seed");
				refuseFirstPreparation(session.agent, new RangeError("queued task refused"));
				await session.followUp(retained);
				await session.waitForIdle();
				if (isStreaming) {
					// A host turn runs its own input under the standing refusal, so a run is live when the skill arrives.
					running = session.prompt("background wake", {
						synthetic: true,
						attribution: "agent",
						expandPromptTemplates: false,
						hostTurn: true,
					});
					await wake.reached;
				}
				const before = session.getSessionStatsWithoutAiu().userMessages;
				const update = vi.spyOn(mode, "updatePendingMessagesDisplay");
				const controller = new InputController(mode);
				controller.setupEditorSubmitHandler();
				mode.composer.setText(SKILL_INPUT);
				if (via === "submit") await submitDraft(mode.composer, SKILL_INPUT);
				else await controller.handleFollowUp();
				if (isStreaming) {
					expect(session.getQueuedMessages().steering).toEqual(streamingBehavior === "steer" ? [SKILL_INPUT] : []);
					expect(session.getQueuedMessages().followUp).toEqual(
						streamingBehavior === "followUp" ? [retained, SKILL_INPUT] : [retained],
					);
					if (via === "submit") expect(update).toHaveBeenCalledTimes(1);
				}
				wake.release();
				await running;
				await session.waitForIdle();
				const persisted = session.sessionManager
					.getEntries()
					.flatMap(entry =>
						entry.type === "custom_message" && entry.customType === SKILL_PROMPT_MESSAGE_TYPE ? [entry] : [],
					);
				expect(persisted).toHaveLength(1);
				expect(persisted[0]?.details).not.toHaveProperty("__queueChipText");
				expect(persisted[0]).toMatchObject({ attribution: "user" });
				expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes("Do the thing."))).toBe(true);
				expect(recordedUserMessages(session.messages, retained)).toBe(1);
				expect(session.getSessionStatsWithoutAiu().userMessages).toBe(before + 1);
			} finally {
				wake.release();
				await running;
				await harness.dispose();
			}
		},
	);

	it("queues known skill steers during compaction instead of dispatching immediately", async () => {
		const t = createStub({ isCompacting: true });
		await t.submit(SKILL_INPUT);
		expect(t.ctx.queueCompactionMessage).toHaveBeenCalledWith(SKILL_INPUT, "steer", undefined, {
			richText: [SKILL_INPUT],
		});
		expect(t.promptCustomMessage).not.toHaveBeenCalled();
	});

	it("captures the loop prompt for a /skill: submission, dispatched or queued during compaction (regression: /loop never resubmitted a skill prompt)", async () => {
		const idle = createStub({ loopModeEnabled: true });
		await idle.submit(SKILL_INPUT);
		expect(idle.promptCustomMessage).toHaveBeenCalledTimes(1);
		expect(idle.ctx.armLoopAutoSubmit).toHaveBeenCalledTimes(1);

		const compacting = createStub({ loopModeEnabled: true, isCompacting: true });
		await compacting.submit(SKILL_INPUT);
		expect(compacting.ctx.queueCompactionMessage).toHaveBeenCalledWith(SKILL_INPUT, "steer", undefined, {
			richText: [SKILL_INPUT],
		});
		for (const t of [idle, compacting]) expect(t.ctx.setLoopPrompt).toHaveBeenCalledWith(SKILL_INPUT);
	});

	it("keeps a draft typed while a Ctrl+Enter skill submission was failing", async () => {
		const t = createStub({ isStreaming: true });
		t.promptCustomMessage.mockImplementation(async () => {
			// The user keeps typing while dispatch is in flight.
			t.editor.setText("typed while dispatching");
			throw new Error("dispatch failed");
		});
		await t.followUp("/skill:test-skill go");
		expect(t.ctx.showError).toHaveBeenCalledTimes(1);
		expect(t.editor.expandedText()).toBe("/skill:test-skill go\n\ntyped while dispatching");
	});

	it("streaming follow-up applies builtin slash commands instead of queueing them", async () => {
		const t = createStub({ isStreaming: true });
		await t.followUp("/goal set Ship the release");
		expect(t.fn.handleGoalModeCommand.mock.calls[0]?.[0]).toBe("set Ship the release");
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.editor.expandedText()).toBe("");
	});

	it("routes pending images through immediate skill submit and clears the draft", async () => {
		const image = pngImage("aGVsbG8=");
		const t = createStub();
		t.editor.setRichText(
			["/skill:test-skill inspect this ", { type: "image", n: 1 }],
			[image],
			["file:///tmp/skill-image.png"],
		);
		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();

		const content = t.promptCustomMessage.mock.calls[0]?.[0].content;
		expect(content).toEqual([{ type: "text", text: expect.stringContaining("Do the thing.") }, image]);
		expect(t.editor.expandedText()).toBe("");
		expect(t.editor.pendingImages).toEqual([]);
		expect(t.editor.pendingImageLinks).toEqual([]);
	});
});

describe("InputController optimistic skill row (#8895)", () => {
	it("paints the optimistic row before dispatching the idle skill turn", async () => {
		const t = createStub();
		// A slow preflight lives inside promptCustomMessage; the row must already be painted when it begins.
		const order: string[] = [];
		t.fn.renderOptimisticSkillMessage.mockImplementation(() => order.push("render"));
		t.promptCustomMessage.mockImplementation(async () => void order.push("dispatch"));
		await t.submit("/skill:test-skill go");

		expect(order).toEqual(["render", "dispatch"]);
		expect(t.fn.renderOptimisticSkillMessage.mock.calls[0]?.[0]).toMatchObject({
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			attribution: "user",
			display: true,
			details: { name: "test-skill" },
		});
	});

	it("skips the optimistic row when the skill submission queues while streaming", async () => {
		const t = createStub({ isStreaming: true });
		await t.submit("/skill:test-skill go");
		expect(t.fn.renderOptimisticSkillMessage).not.toHaveBeenCalled();
		expect(t.promptCustomMessage).toHaveBeenCalledTimes(1);
	});

	it("drops the optimistic row and restores the draft when dispatch throws", async () => {
		const t = createStub();
		t.promptCustomMessage.mockRejectedValue(new Error("preflight failed"));
		await t.submit("/skill:test-skill go");
		expect(t.fn.renderOptimisticSkillMessage).toHaveBeenCalledTimes(1);
		expect(t.fn.clearOptimisticSkillMessage).toHaveBeenCalledTimes(1);
		expect(t.ctx.showError).toHaveBeenCalledTimes(1);
		expect(t.editor.expandedText()).toBe("/skill:test-skill go");
	});
});

describe("compaction skill re-invocation", () => {
	function drain(queued: CompactionQueuedMessage[], loopModeEnabled = false) {
		const called = Promise.withResolvers<void>();
		const promptCustomMessage = vi.fn(async (_message: SkillMessage, _options?: unknown) => called.resolve());
		const session = {
			buildUserSkillPrompt: buildSkillPromptMessage,
			promptCustomMessage,
			prompt: vi.fn(),
			steer: vi.fn(),
			followUp: vi.fn(),
			dropQueuedMessages: vi.fn(),
		};
		const ctx = {
			skillCommands,
			compactionQueuedMessages: queued,
			loopModeEnabled,
			armLoopAutoSubmit: vi.fn(),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
			isKnownSlashCommand: () => false,
			recordLocalSubmission: () => () => {},
			withLocalSubmission: async (_text: string, run: () => unknown) => run(),
			session,
		} as unknown as InteractiveModeContext;
		return { ctx, session, promptCustomMessage, called: called.promise };
	}

	it("arms the loop after re-invoking a queued skill (regression: /loop never resubmitted after compaction)", async () => {
		const { ctx, called } = drain([{ text: SKILL_INPUT, mode: "steer" }], true);
		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await called;
		expect(ctx.armLoopAutoSubmit).toHaveBeenCalledTimes(1);
	});

	it("re-invokes a queued skill as a user-attributed skill prompt", async () => {
		const image = pngImage("aGVsbG8=");
		const { ctx, session, promptCustomMessage, called } = drain([
			{ text: SKILL_INPUT, mode: "followUp", images: [image] },
		]);
		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await called;

		const [message] = promptCustomMessage.mock.calls[0]!;
		expect(message.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
		expect(message.attribution).toBe("user");
		const [text, attached] = message.content as [TextContent, ImageContent];
		// A re-invoked user skill exposes its skill directory so relative skill paths resolve after compaction.
		expect(text.text).toContain("Do the thing.");
		expect(text.text).toContain(`[Skill directory: ${tempDir.path()}]`);
		expect(text.text).toContain("arg1 arg2");
		expect(attached).toEqual(image);
		expect(message.details).toMatchObject({ name: "test-skill", args: "arg1 arg2", lineCount: 1 });
		for (const other of [session.prompt, session.steer, session.followUp]) expect(other).not.toHaveBeenCalled();
	});

	it("queues retry-drained skills without appending them to session history", async () => {
		const real = await RealSession.create();
		try {
			const image = pngImage("cmV0cnk=");
			const { ctx } = drain([{ text: "/skill:test-skill retry args", mode: "followUp", images: [image] }]);
			ctx.session = real.session;
			await new UiHelpers(ctx).flushCompactionQueue({ willRetry: true });

			expect(real.session.getQueuedMessages().followUp).toEqual(["/skill:test-skill retry args"]);
			expect(real.session.agent.peekFollowUpQueue()[0]).toMatchObject({
				role: "custom",
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				content: [expect.anything(), image],
			});
			expect(real.session.messages).toEqual([]);
		} finally {
			await real.dispose();
		}
	});
});

/** A real `AgentSession` with helpers that queue steers the way its producers do. */
class RealSession {
	constructor(
		readonly session: AgentSession,
		readonly authStorage: AuthStorage,
		readonly dir: TempDir,
	) {}

	static async create(): Promise<RealSession> {
		const dir = TempDir.createSync("pi-skill-queue-real-");
		const authStorage = await AuthStorage.create(path.join(dir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
		});
		return new RealSession(session, authStorage, dir);
	}

	steer(message: Record<string, unknown>): void {
		this.session.agent.steer({ display: true, timestamp: Date.now(), ...message } as AgentMessage);
	}

	skill(chip: string): void {
		this.steer({
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "skill body",
			attribution: "user",
			details: {
				name: "foo",
				path: "/s.md",
				args: "bar",
				lineCount: 1,
				__queueChipText: chip,
			} satisfies SkillPromptDetails,
		});
	}

	advisor(note: string): void {
		this.steer({
			role: "custom",
			customType: "advisor",
			content: `Advisor:\n- [blocker] ${note}`,
			attribution: "agent",
			details: { notes: [{ note, severity: "blocker" }] },
		});
	}

	/** A hidden magic-keyword companion notice (`display:false`, `attribution:"user"`). */
	companion(customType: string): void {
		this.steer({
			role: "custom",
			customType,
			content: "hidden notice",
			display: false,
			attribution: "user",
			details: {},
		});
	}

	/** A steered user prompt (`AgentSession.#queueUserMessage(..., "steer")`). */
	user(text: string): void {
		this.steer({ role: "user", content: [{ type: "text", text }], steering: true, attribution: "user" });
	}

	queue() {
		return this.session.agent.peekSteeringQueue();
	}

	async dispose(): Promise<void> {
		await this.session.dispose();
		this.authStorage.close();
		this.dir.removeSync();
	}
}

describe("AgentSession derived queued custom display", () => {
	let real: RealSession;
	beforeEach(async () => {
		real = await RealSession.create();
	});
	afterEach(async () => {
		await real.dispose();
	});

	it("derives queued custom chip text directly from the agent steering queue", () => {
		real.skill("/skill:foo bar");
		expect(real.session.getQueuedMessages().steering).toEqual(["/skill:foo bar"]);
		expect(real.session.queuedMessageCount).toBe(1);
	});

	it("excludes display-suppressed custom messages from chips/count and never restores them", () => {
		const { session } = real;
		real.steer({
			role: "custom",
			customType: "internal",
			content: "hidden",
			display: false,
			details: { __queueChipText: "hidden" },
		});
		expect(session.getQueuedMessages().steering).toEqual([]);
		expect(session.queuedMessageCount).toBe(0);
		// Plain Alt+Up dequeue restores nothing AND preserves the hidden steer for the continuing stream.
		expect(session.clearQueue().steering).toEqual([]);
		expect(session.agent.hasQueuedMessages()).toBe(true);
		// Esc+abort drops it so abort()'s stranded-message drain can't auto-resume the interrupted run.
		expect(session.clearQueue({ forInterrupt: true }).steering).toEqual([]);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("never restores a visible agent-authored custom steer; preserves on dequeue, records on interrupt", async () => {
		const { session } = real;
		// An IRC aside / extension notice: visible, but agent-authored — not the user's to edit.
		real.steer({ role: "custom", customType: "irc", content: "peer pinged you", attribution: "agent", details: {} });
		expect(session.getQueuedMessages().steering).toEqual([]);
		expect(session.popLastQueuedMessage()).toBeUndefined();
		expect(session.clearQueue().steering).toEqual([]);
		expect(real.queue()).toHaveLength(1);
		// Esc+abort records it in the transcript instead (no auto-resume leftover, not lost).
		expect(session.clearQueue({ forInterrupt: true }).steering).toEqual([]);
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(session.agent.state.messages).toMatchObject([{ role: "custom", content: "peer pinged you" }]);
	});

	it("counts a queued advisor card as pending work but keeps it out of chips and restore", () => {
		const { session } = real;
		real.advisor("guard the null path");
		// Real pending work (feeds hasPendingMessages/empty-Enter abort), but never editable user input.
		expect(session.queuedMessageCount).toBe(1);
		expect(session.getQueuedMessages().steering).toEqual([]);
		// The card stays queued so the abort/resume path still delivers it.
		expect(session.clearQueue()).toEqual({ steering: [], followUp: [] });
		expect(real.queue()).toHaveLength(1);
		expect(session.popLastQueuedMessage()).toBeUndefined();
	});

	it("clearQueue and popLastQueuedMessage restore user messages but step over a queued advisor card", () => {
		real.skill("/skill:foo bar");
		real.advisor("rename the symbol");
		expect(real.session.clearQueue().steering).toEqual([
			{
				text: "/skill:foo bar",
				richText: [{ type: "skill", name: "foo", path: "/s.md" }, " bar"],
				images: undefined,
			},
		]);
		expect(real.queue()).toMatchObject([{ customType: "advisor" }]);

		real.skill("/skill:foo bar");
		expect(real.session.popLastQueuedMessage()?.text).toBe("/skill:foo bar");
		expect(real.queue()).toMatchObject([{ customType: "advisor" }]);
	});

	it("clearQueue drops a queued magic-keyword companion with its dequeued user prompt", () => {
		// Mirrors prompt("ultrathink do X", { streamingBehavior: "steer" }): the companion queues first.
		real.companion("ultrathink-notice");
		real.user("ultrathink do X");
		expect(real.session.queuedMessageCount).toBe(1);
		expect(real.session.clearQueue().steering).toEqual([
			{ text: "ultrathink do X", richText: ["ultrathink do X"], images: undefined },
		]);
		expect(real.session.agent.hasQueuedMessages()).toBe(false);
	});

	it("popLastQueuedMessage drops only the popped prompt's preceding companion", () => {
		real.companion("ultrathink-notice");
		real.user("first");
		real.companion("orchestrate-notice");
		real.user("second");
		expect(real.session.popLastQueuedMessage()?.text).toBe("second");
		expect(real.queue().map(m => (m.role === "custom" ? m.customType : m.role))).toEqual([
			"ultrathink-notice",
			"user",
		]);
	});

	it("InputController restores the compact slash form into the editor and clears the queue", () => {
		real.skill(SKILL_INPUT);
		const editor = new Composer();
		const ctx = {
			composer: editor,
			session: real.session,
			viewSession: real.session,
			compactionQueuedMessages: [],
			updatePendingMessagesDisplay: vi.fn(),
			locallySubmittedUserSignatures: new Set<string>(),
		} as unknown as InteractiveModeContext;
		expect(new InputController(ctx).restoreQueuedMessagesToEditor()).toBe(1);
		expect(editor.expandedText()).toBe(SKILL_INPUT);
		expect(real.session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [], liveSteered: 0 });
	});
});

describe("EventController custom queued-message refresh", () => {
	function fixture(optimisticSkillMessagePending = false) {
		const ctx = createInteractiveModeContext({ optimisticSkillMessagePending });
		return {
			controller: new EventController(ctx),
			updatePendingMessagesDisplay: vi.spyOn(ctx, "updatePendingMessagesDisplay"),
			addMessageToChat: vi.spyOn(ctx, "addMessageToChat"),
			reconcile: vi.spyOn(ctx, "reconcileOptimisticSkillMessage"),
		};
	}
	const skillStart = (details?: SkillPromptDetails, content = "skill body") => ({
		type: "message_start" as const,
		message: {
			role: "custom" as const,
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content,
			display: true,
			attribution: "user" as const,
			details,
			timestamp: Date.now(),
		},
	});
	const details = { name: "foo", path: "/s.md", args: "bar", lineCount: 1 };

	it("refreshes the pending bar only for custom messages carrying __queueChipText", async () => {
		const f = fixture();
		await f.controller.handleEvent(skillStart({ ...details, __queueChipText: "/skill:foo bar" }));
		expect(f.updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		const unqueued = skillStart(undefined, "second");
		unqueued.message.timestamp += 1;
		await f.controller.handleEvent(unqueued);
		expect(f.updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		expect(f.addMessageToChat).toHaveBeenCalledTimes(2);
	});

	it("reconciles a pending optimistic skill row on the canonical message_start, else renders normally", async () => {
		const pending = fixture(true);
		const event = skillStart(details);
		await pending.controller.handleEvent(event);
		expect(pending.reconcile.mock.calls).toEqual([[event.message]]);
		expect(pending.addMessageToChat).not.toHaveBeenCalled();

		const none = fixture(false);
		await none.controller.handleEvent(skillStart(details));
		expect(none.reconcile).not.toHaveBeenCalled();
		expect(none.addMessageToChat).toHaveBeenCalledTimes(1);
	});
});

describe("compaction skill replay origin release authority", () => {
	it("releases a refused cohort once when compaction flush replays a skill", async () => {
		const retained = "retained before compaction skill replay";
		const replay = hold();
		const mock = createMockModel({
			responses: [{ content: ["seeded"] }, replay.response],
			handler: { content: ["answered"] },
		});
		const harness = await createModeHarness({
			agent: { streamFn: mock.stream, convertToLlm },
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			session: () => ({ settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }) }),
		});
		const { mode, session } = harness;
		try {
			for (const [name, skill] of skillCommands) mode.skillCommands.set(name, skill);
			await session.prompt("seed");
			refuseFirstPreparation(session.agent, new RangeError("queued task refused"));
			await session.followUp(retained);
			await session.waitForIdle();
			expect(recordedUserMessages(session.messages, retained)).toBe(0);

			mode.compactionQueuedMessages = [{ text: SKILL_INPUT, mode: "steer" }];
			await new UiHelpers(mode).flushCompactionQueue({ willRetry: false });
			await replay.reached;
			replay.release();
			await session.waitForIdle();

			expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes("Do the thing."))).toBe(true);
			expect(recordedUserMessages(session.messages, retained)).toBe(1);
			expect(mode.compactionQueuedMessages).toEqual([]);
			await session.followUp("later explicit request");
			await session.waitForIdle();
			expect(recordedUserMessages(session.messages, retained)).toBe(1);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		} finally {
			replay.release();
			await harness.dispose();
		}
	});
});

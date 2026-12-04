/**
 * Skill/custom queued-message display contracts.
 *
 * Custom queued chips ride on the queued AgentMessage itself via
 * details.__queueChipText. The session derives pending display directly from
 * the agent-core queue; there is no separate display mirror to splice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { unlink } from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { buildSkillPromptMessage, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as uiHelpers from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import {
	formatQueuedRichText,
	formatQueueShorthand,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/queue-input";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	type SkillPromptDetails,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import type { RichText } from "@oh-my-pi/pi-wire";
import { Composer } from "../src/ui/composer/composer";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { pressKey, transcriptText } from "./helpers/mode-terminal";
import { createInputContext, gate, pngImage, submitDraft } from "./helpers/tcodingagen16";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

type SkillMessage = {
	customType?: string;
	content?: string | (TextContent | ImageContent)[];
	attribution?: string;
	details: SkillPromptDetails;
};

const SKILL_INPUT = "/skill:test-skill arg1 arg2";
const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
/** Waits for `pending` under a deadline, so a stuck path fails the row with what it waited for instead of hanging. */
const wait = <T>(pending: Promise<T>, what: string) =>
	withTimeout(pending, 10_000, new Error(`Timed out waiting for ${what}`));
let tempDir: TempDir;
let skillCommands: Map<string, Skill>;

beforeEach(async () => {
	tempDir = TempDir.createSync("@pi-skill-queue-stub-");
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

interface BranchRow {
	fixture: ModeHarness;
	mock: MockModel;
	firstEntryId: string;
	/** Start the branch and wait until it stops before it replaces the transcript (its recorder drain). */
	hold(): Promise<void>;
	/** Let the held branch install its new transcript, and wait for it. */
	install(): Promise<void>;
	/** Work the row starts; it settles before the fixture is disposed. */
	pending: Promise<unknown>[];
	/** Holds the row takes; each is let go when the row ends, whatever its outcome. */
	releases: (() => void)[];
}

/** Run `row` on a real TUI and session whose transcript a branch replaces. */
async function withBranch(row: (t: BranchRow) => Promise<void>, extensionFactory?: ExtensionFactory): Promise<void> {
	const runtime = extensionFactory && new ExtensionRuntime();
	let extension: Extension | undefined;
	const mock = createMockModel({ handler: { content: ["Done"] } });
	const fixture = await wait(
		createModeHarness({
			agent: { convertToLlm, streamFn: mock.stream, getApiKey: () => "test-key" },
			setup: async ({ dir, authStorage }) => {
				authStorage.keys.setRuntime("anthropic", "test-key");
				if (extensionFactory && runtime) {
					extension = await loadExtensionFromFactory(extensionFactory, dir, new EventBus(), runtime, "test-input");
				}
			},
			session: ({ dir, sessionManager, modelRegistry }) => ({
				extensionRunner:
					extension && runtime && new ExtensionRunner([extension], runtime, dir, sessionManager, modelRegistry),
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
				}),
			}),
		}),
		"the real terminal mode to start",
	);
	const { mode, session } = fixture;
	const releaseDrain = Promise.withResolvers<void>();
	const pending: Promise<unknown>[] = [];
	const releases: (() => void)[] = [() => releaseDrain.resolve()];
	try {
		const manager = session.sessionManager;
		const firstEntryId = manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
		const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		await wait(manager.ensureOnDisk(), "the transcript to reach disk");
		vi.spyOn(session, "prewarmModelConnection").mockImplementation(() => {});
		await wait(mode.init({ suppressWelcomeIntro: true }), "the TUI to wire up its editor");
		for (const [name, skill] of skillCommands) mode.skillCommands.set(name, skill);
		const oldId = manager.getSessionId();
		let branched: Promise<unknown> | undefined;
		const hold = async () => {
			const draining = Promise.withResolvers<void>();
			const drainRecorders = SessionAdvisors.prototype.drainAndDetachRecorders;
			vi.spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async function (
				this: SessionAdvisors,
			) {
				draining.resolve();
				await wait(releaseDrain.promise, "the branch recorder drain to be released");
				await wait(drainRecorders.call(this), "the real recorder drain to finish");
			});
			branched = session.branch(abandoned).catch((error: unknown) => error);
			pending.push(branched);
			await wait(draining.promise, "the branch to stop before replacing the transcript");
			expect(manager.getSessionId()).toBe(oldId);
		};
		const install = async () => {
			if (!branched) throw new Error("Expected the row to hold a branch first");
			releaseDrain.resolve();
			expect(await wait(branched, "the branch to install")).toMatchObject({ cancelled: false });
			expect(manager.getSessionId()).not.toBe(oldId);
		};
		await row({ fixture, mock, firstEntryId, hold, install, pending, releases });
	} finally {
		for (const release of releases) release();
		await wait(Promise.allSettled(pending), "the branch and compaction flush to settle");
		await wait(fixture.dispose(), "the real terminal mode to dispose");
	}
}

describe("InputController skill queue chip metadata", () => {
	it.each([
		[true, "submit", "steer"],
		[false, "submit", "steer"],
		[true, "followUp", "followUp"],
	] as const)(
		"passes slash-form queueChipText (streaming=%p, %s) and keeps it out of persisted details",
		async (isStreaming, via, streamingBehavior) => {
			const t = createStub({ isStreaming });
			await t[via](SKILL_INPUT);
			expect(t.promptCustomMessage).toHaveBeenCalledTimes(1);
			expect(t.promptCustomMessage.mock.calls[0]?.[1]).toEqual({
				streamingBehavior,
				queueChipText: SKILL_INPUT,
				onPromptDropped: expect.any(Function),
			});
			expect(t.promptCustomMessage.mock.calls[0]?.[0].details.__queueChipText).toBeUndefined();
			if (isStreaming && via === "submit") expect(t.ctx.updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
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

	it.each([
		{ title: "returns a branch-dropped editor skill and its image", followUp: false },
		{ title: "returns a branch-dropped editor skill and its follow-up once in order", followUp: true },
	])(
		"$title",
		async ({ followUp }) =>
			withBranch(async ({ fixture, mock, hold, install, pending }) => {
				const { mode, session } = fixture;
				const manager = session.sessionManager;
				const setup = Promise.withResolvers<boolean>();
				session.setFollowUpMode("one-at-a-time", false);
				const oldId = manager.getSessionId();
				const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
				vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
					this: TurnRecovery,
					...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
				) {
					const result = claim.apply(this, args);
					if (args[0].some(m => m.role === "custom" && m.customType === SKILL_PROMPT_MESSAGE_TYPE)) {
						setup.resolve(session.agent.state.isStreaming);
					}
					return result;
				});
				const literalPrompt = vi.spyOn(session, "prompt");
				const painted = vi.spyOn(mode, "renderOptimisticSkillMessage");
				const handback = vi.spyOn(mode, "restoreDroppedPrompt");
				await hold();

				const submitted = Promise.withResolvers<void>();
				const submit = mode.composer.onSubmit;
				if (!submit) throw new Error("Expected the TUI to wire the editor submit handler");
				mode.composer.onSubmit = (text, richText) => {
					const result = Promise.resolve(submit(text, richText));
					void result.then(submitted.resolve, submitted.reject);
					return result;
				};
				const followUpText = "Check the outcome next";
				const skillText = `${SKILL_INPUT} [Image #1]`;
				const draft = followUp ? formatQueueShorthand([skillText, followUpText]) : skillText;
				const input = followUp ? mode.getUserInput() : undefined;
				const dispatch = (async () => {
					await wait(submitted.promise, "the editor input to be handled");
					if (input) {
						const next = await wait(input, "the queued draft to reach the interactive input loop");
						// A follow-up typed beside an image atom arrives structured, with its rich text.
						const followUpTexts = next.followUps?.map(item => (typeof item === "string" ? item : item.text));
						expect(followUpTexts).toEqual([followUpText]);
						await wait(
							submitInteractiveInput(mode, session, next),
							"the interactive input loop to run the skill",
						);
					}
				})().catch((error: unknown) => error);
				pending.push(dispatch);
				const image = pngImage(PIXEL_PNG);
				mode.composer.setDraft(draft, [image]);
				// The draft as the editor shows it, in the composer's own form: the hand-back must restore exactly this.
				const typed = mode.composer.expandedText();
				expect(typed).toContain(SKILL_INPUT);
				mode.composer.submit();

				expect(await wait(setup.promise, "the editor skill to reach the final claim")).toBe(false);
				expect(painted).toHaveBeenCalledTimes(1);
				expect(mock.calls).toEqual([]);
				expect(mode.optimisticSkillMessagePending).toBe(true);
				expect(transcriptText(mode.shell)).toContain("test-skill");
				expect(manager.getSessionId()).toBe(oldId);
				await install();
				expect(await wait(dispatch, "the TUI to settle the skill submission")).toBeUndefined();
				await wait(session.waitForIdle(), "the branch and skill events to settle");
				expect(literalPrompt).not.toHaveBeenCalled();
				expect(mode.optimisticSkillMessagePending).toBe(false);

				expect(mock.calls).toEqual([]);
				expect(transcriptText(mode.shell)).not.toContain("test-skill");
				expect(mode.composer.expandedText()).toBe(typed);
				expect(mode.composer.pendingImages).toEqual([image]);
				expect(session.getQueuedMessages().followUp).toEqual([]);
				if (followUp) {
					expect(handback).toHaveBeenCalledTimes(1);
					const handedBack = handback.mock.calls[0]?.[0].followUps ?? [];
					expect(handedBack.map(item => (typeof item === "string" ? item : item.text))).toEqual([followUpText]);
				}
			}),
		30_000,
	);

	it.each([
		{ title: "returns a branch-dropped editor skill with its wrapped paste as an attachment", via: "editor" },
		{
			title: "returns a branch-dropped compaction-queued skill with its wrapped paste as an attachment",
			via: "compaction queue",
		},
	] as const)(
		"$title",
		async ({ via }) =>
			withBranch(async ({ fixture, mock, hold, install, pending }) => {
				const { mode, session } = fixture;
				const manager = session.sessionManager;
				const sent = Promise.withResolvers<void>();
				const oldId = manager.getSessionId();
				// The session binds the skill to the transcript it was sent to as it takes the call.
				const promptCustomMessage = session.promptCustomMessage.bind(session);
				vi.spyOn(session, "promptCustomMessage").mockImplementationOnce((...args) => {
					const result = promptCustomMessage(...args);
					sent.resolve();
					return result;
				});
				await hold();

				// A skill typed with a block pasted as a wrapped attachment.
				const pasted = "first pasted line\nsecond pasted line";
				mode.composer.setDraft(`${SKILL_INPUT} `);
				mode.composer.insertTextAttachment(pasted, { wrapped: true });
				const draft = mode.composer.richText();
				const attachment = expect.objectContaining({ type: "paste", wrapped: true, content: pasted });
				expect(draft).toContainEqual(attachment);
				if (via === "editor") {
					mode.composer.submit();
					pending.push(mode.waitForSubmissionDispatches());
				} else {
					// What the editor queues when the skill is submitted during compaction.
					const typed = mode.composer.expandedText().trim();
					mode.queueCompactionMessage(typed, "steer", undefined, { richText: draft });
					pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: true }));
				}
				await wait(sent.promise, "the skill to reach the session before the branch moves");
				expect(manager.getSessionId()).toBe(oldId);
				await install();
				await wait(Promise.all(pending), "the skill delivery to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				// The editor gets the draft back structured: the paste is an attachment again, not literal `<ATT>` text.
				expect(mode.composer.richText()).toEqual(draft);
				expect(mode.composer.chips().map(chip => chip.data)).toEqual([attachment]);
			}),
		30_000,
	);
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

		const [message, options] = promptCustomMessage.mock.calls[0]!;
		expect(message.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
		expect(message.attribution).toBe("user");
		const [text, attached] = message.content as [TextContent, ImageContent];
		// A re-invoked user skill exposes its skill directory so relative skill paths resolve after compaction.
		expect(text.text).toContain("Do the thing.");
		expect(text.text).toContain(`[Skill directory: ${tempDir.path()}]`);
		expect(text.text).toContain("arg1 arg2");
		expect(attached).toEqual(image);
		expect(message.details).toMatchObject({ name: "test-skill", args: "arg1 arg2", lineCount: 1 });
		// The flush passes its own admission and drop callbacks; the skill prompt is sent, not queue-only.
		expect(options).toEqual({
			streamingBehavior: "followUp",
			queueChipText: SKILL_INPUT,
			onPromptQueued: expect.any(Function),
			onPromptAdmitted: expect.any(Function),
			onPromptDropped: expect.any(Function),
		});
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

	it("keeps a compaction-queued skill and its image when a branch drops its enqueue", async () => {
		const real = await wait(RealSession.create(), "the real session to start");
		const normalizing = Promise.withResolvers<void>();
		const releaseImage = Promise.withResolvers<void>();
		const pending: Promise<unknown>[] = [];
		try {
			const { session } = real;
			const manager = session.sessionManager;
			manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
			const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
			session.agent.replaceMessages(manager.buildSessionContext().messages);
			const oldId = manager.getSessionId();
			const normalizeImages = imageLoading.normalizeModelContextImages;
			const normalization = vi
				.spyOn(imageLoading, "normalizeModelContextImages")
				.mockImplementationOnce(async (...args) => {
					normalizing.resolve();
					await wait(releaseImage.promise, "the skill image to be released for normalization");
					return await wait(normalizeImages(...args), "the real image normalization to finish");
				});
			const image = pngImage(PIXEL_PNG);
			const { ctx, editor: composer } = createInputContext({
				ctx: {
					skillCommands,
					compactionQueuedMessages: [{ text: SKILL_INPUT, mode: "followUp", images: [image] }],
				},
			});
			ctx.session = session;
			ctx.restoreDroppedPrompt = ({ text, images }) => {
				composer.setDraft(text, images ?? []);
				return true;
			};
			const prompt = vi.spyOn(session, "prompt");
			const steer = vi.spyOn(session, "steer");
			const followUp = vi.spyOn(session, "followUp");
			const flushed = new UiHelpers(ctx).flushCompactionQueue({ willRetry: true });
			pending.push(flushed);
			await wait(normalizing.promise, "the queue-only skill to prepare its image before enqueue");
			expect(manager.getSessionId()).toBe(oldId);
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			expect(composer.expandedText()).toBe("");
			const branched = session.branch(abandoned).catch((error: unknown) => error);
			pending.push(branched);
			expect(await wait(branched, "the branch to install")).toMatchObject({ cancelled: false });
			expect(manager.getSessionId()).not.toBe(oldId);
			releaseImage.resolve();
			await wait(flushed, "the TUI compaction queue to finish its skill handoff");

			for (const literalDispatch of [prompt, steer, followUp]) expect(literalDispatch).not.toHaveBeenCalled();
			expect(normalization.mock.calls[0]?.[0]).toEqual([image]);
			expect(ctx.compactionQueuedMessages).toEqual([]);
			// The fence dropped the stale enqueue: nothing is queued for the new transcript, and the editor holds the
			// skill with its original attachment.
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
			expect(session.getQueuedMessages().followUp).toEqual([]);
			expect(composer.expandedText()).toBe(SKILL_INPUT);
			expect(composer.pendingImages).toEqual([image]);
		} finally {
			releaseImage.resolve();
			await wait(Promise.allSettled(pending), "the branch and compaction flush to settle");
			await wait(real.dispose(), "the real session to dispose");
		}
	}, 30_000);

	it("does not roll back a compaction-queued skill already returned to the editor", async () => {
		const mock = createMockModel({ handler: { content: ["Done"] } });
		const fixture = await wait(
			createModeHarness({
				agent: { convertToLlm, streamFn: mock.stream, getApiKey: () => "test-key" },
				setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			}),
			"the real terminal mode to start",
		);
		const { mode, session } = fixture;
		const normalizing = Promise.withResolvers<void>();
		const releaseImage = Promise.withResolvers<void>();
		const queuedAtFailure = Promise.withResolvers<readonly string[]>();
		const pending: Promise<unknown>[] = [];
		try {
			const manager = session.sessionManager;
			manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
			const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
			session.agent.replaceMessages(manager.buildSessionContext().messages);
			await wait(manager.ensureOnDisk(), "the transcript to reach disk");
			vi.spyOn(session, "prewarmModelConnection").mockImplementation(() => {});
			await wait(mode.init({ suppressWelcomeIntro: true }), "the TUI to initialize");
			for (const [name, skill] of skillCommands) mode.skillCommands.set(name, skill);

			const failedName = "queued-failure-skill";
			const failedFile = path.join(tempDir.path(), `${failedName}.md`);
			await wait(
				Bun.write(failedFile, `---\nname: ${failedName}\n---\nDo not run.\n`),
				"the later skill to reach disk",
			);
			mode.skillCommands.set(`skill:${failedName}`, {
				name: failedName,
				description: "",
				filePath: failedFile,
				baseDir: tempDir.path(),
				source: "test",
			});
			const buildSkill = session.buildUserSkillPrompt.bind(session);
			vi.spyOn(session, "buildUserSkillPrompt").mockImplementation((skill, input) => {
				if (skill.name === failedName) queuedAtFailure.resolve([...session.getQueuedMessages().followUp]);
				return wait(buildSkill(skill, input), `the ${skill.name} skill to build`);
			});
			const normalize = imageLoading.normalizeModelContextImages;
			vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (...args) => {
				normalizing.resolve();
				await wait(releaseImage.promise, "the first skill's image normalization to resume");
				return wait(normalize(...args), "the real image normalization to finish");
			});
			const image = pngImage(PIXEL_PNG);
			const first = { text: SKILL_INPUT, mode: "followUp", images: [image] } satisfies CompactionQueuedMessage;
			const later = { text: `/skill:${failedName}`, mode: "followUp" } satisfies CompactionQueuedMessage;
			mode.compactionQueuedMessages = [first, later];
			const restore = vi.spyOn(mode, "restoreDroppedPrompt");
			const showError = vi.spyOn(mode, "showError");
			const oldId = manager.getSessionId();
			// Do not let an idle model turn consume the retry batch while the flush can still roll it back.
			const flushed = session.withQueueDrainPaused(() =>
				new UiHelpers(mode).flushCompactionQueue({ willRetry: true }),
			);
			pending.push(flushed);
			await wait(normalizing.promise, "the first skill to prepare its image before enqueue");
			expect(mode.composer.expandedText()).toBe("");
			expect(session.getQueuedMessages().followUp).toEqual([]);
			const branched = session.branch(abandoned).catch((error: unknown) => error);
			pending.push(branched);
			expect(await wait(branched, "the branch to install")).toMatchObject({ cancelled: false });
			expect(manager.getSessionId()).not.toBe(oldId);
			await wait(unlink(failedFile), "the later skill file to be removed before it is loaded");
			releaseImage.resolve();
			await wait(flushed, "the compaction flush to roll back");

			// The branch dropped the first skill, so nothing was queued when the later skill failed to load.
			expect(await wait(queuedAtFailure.promise, "the later skill's load attempt")).toEqual([]);
			expect(showError).toHaveBeenCalledTimes(1);
			expect(showError).toHaveBeenCalledWith(expect.stringContaining(`${failedName}.md`));
			expect(mock.calls).toEqual([]);
			expect(session.getQueuedMessages().followUp).toEqual([]);
			expect(restore).toHaveBeenCalledTimes(1);
			expect(mode.composer.expandedText()).toBe(SKILL_INPUT);
			expect(mode.composer.pendingImages).toEqual([image]);
			expect(mode.compactionQueuedMessages).toEqual([later]);
		} finally {
			releaseImage.resolve();
			await wait(Promise.allSettled(pending), "the branch and compaction flush to settle");
			await wait(fixture.dispose(), "the real terminal mode to dispose");
		}
	}, 30_000);

	it.each([
		{
			title: "removes a skill returned to the editor after the compaction batch rolled back",
			afterRollback: "empty",
		},
		{
			title: "returns a skill still in the restored queue ahead of the draft when a branch drops it",
			afterRollback: "draft",
		},
		{ title: "does not return a rolled-back skill again after Alt+Up and Ctrl+Enter", afterRollback: "resend" },
	])(
		"$title",
		async ({ afterRollback }) => {
			const resendReachedModel = Promise.withResolvers<void>();
			const finishResend = Promise.withResolvers<void>();
			const mock = createMockModel({
				handler: async () => {
					if (afterRollback === "resend") {
						resendReachedModel.resolve();
						await wait(finishResend.promise, "the user's resend to finish");
					}
					return { content: ["Done"] };
				},
			});
			const fixture = await wait(
				createModeHarness({
					agent: { convertToLlm, streamFn: mock.stream, getApiKey: () => "test-key" },
					setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
					session: () => ({
						settings: Settings.isolated({ "retry.modelFallback": false }),
					}),
				}),
				"the real terminal mode to start",
			);
			const { mode, session, modelRegistry } = fixture;
			const checkingKey = Promise.withResolvers<void>();
			const failKey = Promise.withResolvers<void>();
			const normalizing = Promise.withResolvers<void>();
			const releaseImage = Promise.withResolvers<void>();
			const rolledBack = Promise.withResolvers<string>();
			const pending: Promise<unknown>[] = [];
			try {
				const manager = session.sessionManager;
				manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
				const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
				session.agent.replaceMessages(manager.buildSessionContext().messages);
				await wait(manager.ensureOnDisk(), "the transcript to reach disk");
				vi.spyOn(session, "prewarmModelConnection").mockImplementation(() => {});
				await wait(mode.init({ suppressWelcomeIntro: true }), "the TUI to initialize");
				for (const [name, skill] of skillCommands) mode.skillCommands.set(name, skill);

				// The first skill starts directly. A missing key rejects it, with no follow-ups to hand back.
				vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
					checkingKey.resolve();
					await wait(failKey.promise, "the first skill's key lookup to fail");
					return undefined;
				});
				const normalize = imageLoading.normalizeModelContextImages;
				vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (...args) => {
					normalizing.resolve();
					await wait(releaseImage.promise, "the second skill's image normalization to resume");
					return wait(normalize(...args), "the real image normalization to finish");
				});
				const showError = mode.showError.bind(mode);
				vi.spyOn(mode, "showError").mockImplementationOnce(message => {
					showError(message);
					rolledBack.resolve(message);
				});
				const restore = vi.spyOn(mode, "restoreDroppedPrompt");
				const enqueue = vi.spyOn(session.agent, "followUp");
				const image = pngImage(PIXEL_PNG);
				const first = { text: "/skill:test-skill first", mode: "followUp" } satisfies CompactionQueuedMessage;
				const skillText = afterRollback === "empty" ? SKILL_INPUT : `${SKILL_INPUT} [Image #1]`;
				const second = { text: skillText, mode: "followUp", images: [image] } satisfies CompactionQueuedMessage;
				// The entry as the editor shows it once Alt+Up restores it, in the composer's own form.
				mode.composer.setDraft(second.text, second.images);
				const shownSkill = mode.composer.expandedText();
				expect(shownSkill).toContain(SKILL_INPUT);
				mode.composer.setDraft("");
				mode.compactionQueuedMessages = [first, second];
				const oldId = manager.getSessionId();
				const flushed = session.withQueueDrainPaused(() =>
					new UiHelpers(mode).flushCompactionQueue({ willRetry: false }),
				);
				pending.push(flushed);
				await wait(Promise.all([checkingKey.promise, normalizing.promise]), "both skill deliveries to pause");
				expect(mode.compactionQueuedMessages).toEqual([]);
				failKey.resolve();
				expect(await wait(rolledBack.promise, "the first skill's rejection to roll back the batch")).toContain(
					"No API key found",
				);
				expect(mode.compactionQueuedMessages).toEqual([first, second]);
				expect(mode.composer.expandedText()).toBe("");
				expect(restore).not.toHaveBeenCalled();

				const branched = session.branch(abandoned).catch((error: unknown) => error);
				pending.push(branched);
				expect(await wait(branched, "the branch to install")).toMatchObject({ cancelled: false });
				expect(manager.getSessionId()).not.toBe(oldId);
				const draftImage = pngImage(PIXEL_PNG);
				const draftText = "A newer draft I want to keep";
				const draftLink = "file:///tmp/draft-image.png";
				let expectedDraft = "";
				let resend: Promise<void> | undefined;
				if (afterRollback === "draft") {
					mode.composer.setRichText(
						[`${SKILL_INPUT} `, { type: "image", n: 2 }, `\n\n${draftText} `, { type: "image", n: 1 }],
						[draftImage, image],
						[draftLink],
					);
					expectedDraft = mode.composer.expandedText();
					mode.composer.setRichText([`${draftText} `, { type: "image", n: 1 }], [draftImage], [draftLink]);
				} else if (afterRollback === "resend") {
					expect(mock.calls).toEqual([]);
					pressKey(mode.shell, "alt+up");
					expect(mode.composer.expandedText()).toBe(shownSkill);
					expect(mode.composer.pendingImages).toEqual([image]);
					expect(mode.compactionQueuedMessages).toEqual([first]);
					pressKey(mode.shell, "ctrl+enter");
					resend = mode.waitForSubmissionDispatches();
					pending.push(resend);
					await wait(resendReachedModel.promise, "the user's resent skill to reach the model");
					expect(mode.composer.expandedText()).toBe("");
					expect(mode.composer.pendingImages).toEqual([]);
				}
				releaseImage.resolve();
				await wait(flushed, "the late skill delivery to settle after rollback");

				expect(session.getQueuedMessages().followUp).toEqual([]);
				if (resend) {
					// Check while the resend is live, before the model can take any late duplicate.
					const textAfterFlush = mode.composer.expandedText();
					const imagesAfterFlush = [...mode.composer.pendingImages];
					finishResend.resolve();
					await wait(resend, "Ctrl+Enter to settle");
					await wait(session.waitForIdle(), "the resent skill to finish its model turn");
					expect(mock.calls).toHaveLength(1);
					const input = mock.calls[0]?.context.messages.findLast(message => message.role === "user");
					expect(input?.content).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ type: "text", text: expect.stringContaining("arg1 arg2") }),
							expect.objectContaining({ type: "image", data: expect.any(String) }),
						]),
					);
					expect(mode.compactionQueuedMessages).toEqual([first]);
					expect(textAfterFlush).toBe("");
					expect(imagesAfterFlush).toEqual([]);
					expect(restore).not.toHaveBeenCalled();
				} else {
					expect(mock.calls).toEqual([]);
					// The branch drops the late skill before it reaches the follow-up queue.
					expect(enqueue.mock.calls.some(([message]) => message.role === "custom")).toBe(false);
					if (afterRollback === "draft") {
						expect(mode.compactionQueuedMessages).toEqual([first]);
						expect(mode.composer.expandedText()).toBe(expectedDraft);
						expect(mode.composer.pendingImages).toHaveLength(2);
						expect(mode.composer.pendingImages[0]).toBe(draftImage);
						expect(mode.composer.pendingImages[1]).toBe(image);
						expect(mode.composer.pendingImageLinks[0]).toBe(draftLink);
					} else {
						expect(restore).toHaveBeenCalledTimes(1);
						expect(mode.composer.expandedText()).toBe(skillText);
						expect(mode.composer.pendingImages).toEqual([image]);
						expect(mode.compactionQueuedMessages).toEqual([first]);
					}
				}
			} finally {
				failKey.resolve();
				releaseImage.resolve();
				finishResend.resolve();
				await wait(Promise.allSettled(pending), "the branch and compaction flush to settle");
				await wait(fixture.dispose(), "the real terminal mode to dispose");
			}
		},
		30_000,
	);
});

describe("compaction-queued input a branch drops", () => {
	const failedName = "queued-failure-skill";

	/** Queue a `/skill:` and its image as the editor does when they are submitted during a compaction. */
	function queueSkill(mode: ModeHarness["mode"], image: ImageContent): CompactionQueuedMessage {
		mode.composer.setDraft(`${SKILL_INPUT} [Image #1]`, [image]);
		const richText = mode.composer.richText();
		mode.queueCompactionMessage(mode.composer.expandedText(), "steer", [image], { richText });
		const queued = mode.compactionQueuedMessages.at(-1);
		if (!queued) throw new Error("Expected the skill in the compaction queue");
		return queued;
	}

	/** The text the editor shows for `draft` and its images, read through the editor itself, which it leaves empty. */
	function shownText(mode: ModeHarness["mode"], draft: string, images: ImageContent[]): string {
		mode.composer.setDraft(draft, images);
		const text = mode.composer.expandedText();
		mode.composer.setDraft("");
		return text;
	}

	/** The next custom prompt the session takes, once it took it (and its branch stamp), and what it answers. */
	function nextCustomPrompt(session: AgentSession, reportDropTwice = false): Promise<{ sent: Promise<boolean> }> {
		const taken = Promise.withResolvers<{ sent: Promise<boolean> }>();
		const promptCustomMessage = session.promptCustomMessage.bind(session);
		vi.spyOn(session, "promptCustomMessage").mockImplementationOnce((...args) => {
			const dropped = args[1]?.onPromptDropped;
			if (reportDropTwice && dropped) {
				args[1] = {
					...args[1],
					onPromptDropped: () => {
						dropped();
						dropped();
					},
				};
			}
			const sent = promptCustomMessage(...args);
			taken.resolve({ sent });
			return sent;
		});
		return taken.promise;
	}

	/** Resolves once a model turn's claim begins; with `release`, the claim waits for it before it goes on. */
	function watchClaim(release?: Promise<void>): Promise<void> {
		const reached = Promise.withResolvers<void>();
		const claim = TurnRecovery.prototype.promptAgentWithIdleRetry;
		vi.spyOn(TurnRecovery.prototype, "promptAgentWithIdleRetry").mockImplementation(function (
			this: TurnRecovery,
			...args: Parameters<TurnRecovery["promptAgentWithIdleRetry"]>
		) {
			reached.resolve();
			if (!release) return claim.apply(this, args);
			return wait(release, "the first prompt's claim to be released").then(() => claim.apply(this, args));
		});
		return reached.promise;
	}

	/** Holds the first image normalization that has images until `release`; resolves once it began. */
	function holdImages(release: Promise<void>): Promise<void> {
		const reached = Promise.withResolvers<void>();
		const normalize = imageLoading.normalizeModelContextImages;
		let held = false;
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (...args) => {
			if (!held && args[0]?.length) {
				held = true;
				reached.resolve();
				await wait(release, "the skill image's normalization to be released");
			}
			return normalize(...args);
		});
		return reached.promise;
	}

	/** A registered skill whose load fails: once `failLoad` settles when given, at once otherwise. */
	function failingSkill(fixture: ModeHarness, failLoad?: Promise<void>): CompactionQueuedMessage {
		const { mode, session } = fixture;
		mode.skillCommands.set(`skill:${failedName}`, {
			name: failedName,
			description: "",
			filePath: path.join(tempDir.path(), `${failedName}.md`),
			baseDir: tempDir.path(),
			source: "test",
		});
		const buildSkill = session.buildUserSkillPrompt.bind(session);
		vi.spyOn(session, "buildUserSkillPrompt").mockImplementation(async (skill, input) => {
			if (skill.name !== failedName) return buildSkill(skill, input);
			if (failLoad) await wait(failLoad, "the later skill's load to fail");
			throw new Error(`Cannot load ${failedName}`);
		});
		return { text: `/skill:${failedName}`, mode: "steer" };
	}

	it.each([
		{
			title: "returns the first skill of a flush that does not roll back, with its image, when a branch drops it",
			reportDropTwice: false,
		},
		{ title: "returns that first skill once when the branch reports its drop twice", reportDropTwice: true },
	])(
		"$title",
		async ({ reportDropTwice }) =>
			withBranch(async ({ fixture, mock, hold, install, pending }) => {
				const { mode, session } = fixture;
				await hold();
				const image = pngImage(PIXEL_PNG);
				const skill = queueSkill(mode, image);
				const handback = vi.spyOn(mode, "restoreDroppedPrompt");
				const first = nextCustomPrompt(session, reportDropTwice);
				pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: false }));
				const { sent } = await wait(first, "the first skill to reach the session before the branch moves");
				await install();
				expect(await wait(sent, "the branch to drop the first skill")).toBe(false);
				await wait(Promise.all(pending), "the compaction flush to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				// queueSkill queues the editor's rich text, so the queued entry carries it.
				expect(mode.composer.richText()).toEqual(skill.richText!);
				expect(mode.composer.pendingImages).toEqual([image]);
				expect(mode.compactionQueuedMessages).toEqual([]);
				expect(handback).toHaveBeenCalledTimes(1);
			}),
		30_000,
	);

	it(
		"returns a dropped compaction-queued skill ahead of a draft typed meanwhile, with both images",
		async () =>
			withBranch(async ({ fixture, mock, hold, install, pending }) => {
				const { mode, session } = fixture;
				await hold();
				const image = pngImage(PIXEL_PNG);
				const draftImage = pngImage(PIXEL_PNG);
				const draftText = "A newer draft I want to keep";
				const draftLink = "file:///tmp/draft-image.png";
				// The skill first, its image now the second one; then the draft, whose image keeps its number and link.
				mode.composer.setRichText(
					[`${SKILL_INPUT} `, { type: "image", n: 2 }, `\n\n${draftText} `, { type: "image", n: 1 }],
					[draftImage, image],
					[draftLink],
				);
				const expected = mode.composer.expandedText();
				queueSkill(mode, image);
				mode.composer.setRichText([`${draftText} `, { type: "image", n: 1 }], [draftImage], [draftLink]);
				const skill = nextCustomPrompt(session);
				pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: true }));
				const { sent } = await wait(skill, "the skill to reach the session before the branch moves");
				await install();
				expect(await wait(sent, "the branch to drop the skill")).toBe(false);
				await wait(Promise.all(pending), "the compaction flush to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.composer.expandedText()).toBe(expected);
				expect(mode.composer.pendingImages).toHaveLength(2);
				expect(mode.composer.pendingImages[0]).toBe(draftImage);
				expect(mode.composer.pendingImages[1]).toBe(image);
				expect(mode.composer.pendingImageLinks[0]).toBe(draftLink);
				expect(mode.compactionQueuedMessages).toEqual([]);
			}),
		30_000,
	);

	it.each([
		{
			title: "returns a plain first prompt and a skill a branch drops from one compaction flush in batch order",
			skillDroppedFirst: false,
		},
		{
			title: "keeps that batch order when the branch drops the skill before the first prompt",
			skillDroppedFirst: true,
		},
	])(
		"$title",
		async ({ skillDroppedFirst }) =>
			withBranch(async ({ fixture, mock, hold, install, pending, releases }) => {
				const { mode, session } = fixture;
				await hold();
				const image = pngImage(PIXEL_PNG);
				const expected = shownText(mode, `Typed first\n\n${SKILL_INPUT} [Image #1]`, [image]);
				mode.queueCompactionMessage("Typed first", "steer");
				queueSkill(mode, image);
				const restore = mode.restoreDroppedPrompt.bind(mode);
				const firstBack = Promise.withResolvers<void>();
				const bothBack = Promise.withResolvers<void>();
				const handedBack = new Set<string>();
				vi.spyOn(mode, "restoreDroppedPrompt").mockImplementation(prompt => {
					const taken = restore(prompt);
					handedBack.add(prompt.text);
					if (prompt.text === "Typed first") firstBack.resolve();
					if (handedBack.size === 2) bothBack.resolve();
					return taken;
				});
				// One of the two waits until the branch dropped the other.
				const release = Promise.withResolvers<void>();
				releases.push(() => release.resolve());
				const held = skillDroppedFirst ? watchClaim(release.promise) : holdImages(release.promise);
				const skill = nextCustomPrompt(session);
				pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: false }));
				const { sent } = await wait(skill, "the skill to reach the session before the branch moves");
				await wait(held, skillDroppedFirst ? "the first prompt's claim" : "the skill's image normalization");
				await install();
				if (skillDroppedFirst) {
					expect(await wait(sent, "the branch to drop the skill")).toBe(false);
					release.resolve();
				} else {
					await wait(firstBack.promise, "the session to hand the dropped first prompt back");
					release.resolve();
					expect(await wait(sent, "the branch to drop the skill")).toBe(false);
				}
				await wait(bothBack.promise, "both dropped entries to be handed back");
				await wait(Promise.all(pending), "the compaction flush to settle");
				await wait(session.waitForIdle(), "the branch and prompt events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.composer.expandedText()).toBe(expected);
				expect(mode.composer.pendingImages).toEqual([image]);
				expect(mode.compactionQueuedMessages).toEqual([]);
			}),
		30_000,
	);

	it(
		"returns the first skill to the editor when a branch drops it after a rollback left it out",
		async () =>
			withBranch(async ({ fixture, mock, hold, install, pending, releases }) => {
				const { mode, session } = fixture;
				await hold();
				const failLoad = Promise.withResolvers<void>();
				releases.push(() => failLoad.resolve());
				const later = failingSkill(fixture, failLoad.promise);
				const image = pngImage(PIXEL_PNG);
				const draftImage = pngImage(PIXEL_PNG);
				mode.composer.setRichText(
					[`${SKILL_INPUT} `, { type: "image", n: 2 }, `\n\n${DRAFT_TEXT} `, { type: "image", n: 1 }],
					[draftImage, image],
					[DRAFT_LINK],
				);
				const expected = mode.composer.expandedText();
				const first = queueSkill(mode, image);
				mode.compactionQueuedMessages = [first, later];
				const restore = vi.spyOn(mode, "restoreDroppedPrompt");
				const showError = mode.showError.bind(mode);
				const rolledBack = Promise.withResolvers<void>();
				vi.spyOn(mode, "showError").mockImplementationOnce(message => {
					showError(message);
					rolledBack.resolve();
				});
				const claimed = watchClaim();
				const firstSkill = nextCustomPrompt(session, true);
				pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: false }));
				const { sent } = await wait(firstSkill, "the first skill to reach the session before the branch moves");
				await wait(claimed, "the admitted first skill to wait at its claim");
				failLoad.resolve();
				await wait(rolledBack.promise, "the later skill's failure to roll the batch back");
				// The session owns the admitted first skill: the rollback leaves it out of the batch.
				expect(mode.compactionQueuedMessages).toEqual([later]);
				typeDraft(mode, draftImage);
				await install();
				expect(await wait(sent, "the branch to drop the first skill")).toBe(false);
				await wait(Promise.all(pending), "the compaction flush to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.compactionQueuedMessages).toEqual([later]);
				expect(mode.composer.expandedText()).toBe(expected);
				expect(mode.composer.pendingImages).toHaveLength(2);
				expect(mode.composer.pendingImages[0]).toBe(draftImage);
				expect(mode.composer.pendingImages[1]).toBe(image);
				expect(mode.composer.pendingImageLinks[0]).toBe(DRAFT_LINK);
				expect(restore).toHaveBeenCalledTimes(1);
			}),
		30_000,
	);

	it(
		"adds no copy of a rolled-back first skill that Alt+Up took when a branch drops it later",
		async () =>
			withBranch(async ({ fixture, mock, hold, install, pending, releases }) => {
				const { mode, session } = fixture;
				const image = pngImage(PIXEL_PNG);
				const releaseImage = Promise.withResolvers<void>();
				releases.push(() => releaseImage.resolve());
				const normalizing = holdImages(releaseImage.promise);
				const later = failingSkill(fixture);
				const first = queueSkill(mode, image);
				mode.compactionQueuedMessages = [first, later];
				const showError = mode.showError.bind(mode);
				const rolledBack = Promise.withResolvers<void>();
				vi.spyOn(mode, "showError").mockImplementationOnce(message => {
					showError(message);
					rolledBack.resolve();
				});
				const claimed = watchClaim();
				const firstSkill = nextCustomPrompt(session);
				pending.push(new UiHelpers(mode).flushCompactionQueue({ willRetry: false }));
				const { sent } = await wait(firstSkill, "the first skill to reach the session");
				await wait(normalizing, "the first skill to prepare its image before it is admitted");
				await wait(rolledBack.promise, "the later skill's failure to roll the batch back");
				// Not admitted yet: the rollback keeps the first skill in the batch.
				expect(mode.compactionQueuedMessages).toEqual([first, later]);
				await hold();
				pressKey(mode.shell, "alt+up");
				pressKey(mode.shell, "alt+up");
				expect(mode.compactionQueuedMessages).toEqual([]);
				const taken = mode.composer.expandedText();
				expect(taken).toContain(SKILL_INPUT);
				expect(mode.composer.pendingImages).toEqual([image]);
				releaseImage.resolve();
				await wait(claimed, "the first skill to be admitted and wait at its claim");
				await install();
				expect(await wait(sent, "the branch to drop the first skill")).toBe(false);
				await wait(Promise.all(pending), "the compaction flush to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.compactionQueuedMessages).toEqual([]);
				expect(mode.composer.expandedText()).toBe(taken);
				expect(mode.composer.pendingImages).toEqual([image]);
			}),
		30_000,
	);

	const EDITOR_PROMPT = "Typed and sent from the editor";
	const DRAFT_TEXT = "A newer draft I want to keep";
	const DRAFT_LINK = "file:///tmp/draft-image.png";

	/** Send {@link EDITOR_PROMPT} from the editor as Enter does, with `image` after its text when given. */
	function sendFromEditor(mode: ModeHarness["mode"], pending: Promise<unknown>[], image?: ImageContent): void {
		mode.composer.setDraft(image ? `${EDITOR_PROMPT} [Image #1]` : EDITOR_PROMPT, image ? [image] : []);
		mode.composer.submit();
		pending.push(mode.waitForSubmissionDispatches());
	}

	/** Type a draft with `image`, whose chip opens {@link DRAFT_LINK}, as the user does while a prompt is in flight. */
	function typeDraft(mode: ModeHarness["mode"], image: ImageContent): void {
		mode.composer.setRichText([`${DRAFT_TEXT} `, { type: "image", n: 1 }], [image], [DRAFT_LINK]);
	}

	/** Holds the next turn setup at its first step until `release`; resolves once it is held there. */
	function holdTurnSetup(release: Promise<void>): Promise<void> {
		const reached = Promise.withResolvers<void>();
		const restorePrimary = TurnRecovery.prototype.maybeRestoreRetryFallbackPrimary;
		vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementationOnce(async function (
			this: TurnRecovery,
		) {
			reached.resolve();
			await wait(release, "the turn setup to be released");
			return restorePrimary.call(this);
		});
		return reached.promise;
	}

	it(
		"returns an editor prompt a branch drops ahead of a draft typed meanwhile, with the draft's image",
		async () =>
			withBranch(async ({ fixture, mock, hold, install, pending }) => {
				const { mode, session } = fixture;
				await hold();
				const draftImage = pngImage(PIXEL_PNG);
				// The prompt first, then the draft, whose image keeps its number and link.
				mode.composer.setRichText(
					[`${EDITOR_PROMPT}\n\n${DRAFT_TEXT} `, { type: "image", n: 1 }],
					[draftImage],
					[DRAFT_LINK],
				);
				const expected = mode.composer.expandedText();
				const claimed = watchClaim();
				sendFromEditor(mode, pending);
				await wait(claimed, "the editor prompt to wait at its claim while the branch is held");
				typeDraft(mode, draftImage);
				await install();
				await wait(Promise.all(pending), "the editor submission to settle");
				await wait(session.waitForIdle(), "the branch and prompt events to settle");

				expect(mock.calls).toEqual([]);
				expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
				expect(mode.composer.expandedText()).toBe(expected);
				expect(mode.composer.pendingImages).toHaveLength(1);
				expect(mode.composer.pendingImages[0]).toBe(draftImage);
				expect(mode.composer.pendingImageLinks).toEqual([DRAFT_LINK]);
			}),
		30_000,
	);

	it.each([
		{
			title: "returns a branch-dropped prompt and its image after a skill submission clears the editor",
			text: SKILL_INPUT,
			sentText: "Do the thing.",
		},
		{
			title: "keeps a branch-dropped prompt and its image during a plain Enter submission (guard)",
			text: DRAFT_TEXT,
			sentText: DRAFT_TEXT,
		},
	])(
		"$title",
		async ({ text, sentText }) => {
			const input = gate();
			await withBranch(
				async ({ fixture, mock, hold, install, pending, releases }) => {
					const { mode, session } = fixture;
					const { composer } = mode;
					releases.push(input.release);
					const image = pngImage(PIXEL_PNG);
					const expected = shownText(mode, `${EDITOR_PROMPT} [Image #1]`, [image]);
					const reported = Promise.withResolvers<void>();
					const restore = mode.restoreDroppedPrompt.bind(mode);
					const handBack = vi.spyOn(mode, "restoreDroppedPrompt").mockImplementationOnce(prompt => {
						const accepted = restore(prompt);
						reported.resolve();
						return accepted;
					});

					await hold();
					const claimed = watchClaim();
					sendFromEditor(mode, pending, image);
					await wait(claimed, "the older prompt to wait at its claim while the branch is held");
					composer.setDraft(text);
					pressKey(mode.shell, "enter");
					pending.push(mode.waitForSubmissionDispatches());
					await wait(input.entered, "the newer submission to reach its input handler");
					await install();
					await wait(reported.promise, "the older prompt's drop to be reported");
					expect(handBack.mock.calls[0]?.[0].branchDropped).toBe(true);
					expect(mock.calls).toEqual([]);

					input.release();
					await wait(Promise.all(pending), "both editor submissions to settle");
					await wait(session.waitForIdle(), "the newer submission's turn to finish");
					expect(mock.calls).toHaveLength(1);
					const messages = mock.calls[0]?.context.messages;
					expect(JSON.stringify(messages)).toContain(sentText);
					expect(JSON.stringify(messages)).not.toContain(EDITOR_PROMPT);
					expect(handBack).toHaveBeenCalledTimes(1);
					expect(composer.expandedText()).toBe(expected);
					expect(composer.pendingImages).toEqual([image]);
				},
				pi =>
					pi.on("input", async event => {
						if (event.text === text) await input.hold();
					}),
			);
		},
		30_000,
	);

	it.each([
		{
			title: "sends the newer draft with its image before returning a branch-dropped prompt",
			oldText: EDITOR_PROMPT,
		},
		{ title: "sends the newer draft with its image before returning a branch-dropped skill", oldText: SKILL_INPUT },
	])(
		"$title",
		async ({ oldText }) =>
			withBranch(async ({ fixture, mock, hold, install, pending, releases }) => {
				const { mode, session } = fixture;
				const { composer } = mode;
				await hold();
				const claimed = watchClaim();
				composer.setDraft(oldText);
				composer.submit();
				pending.push(mode.waitForSubmissionDispatches());
				await wait(claimed, "the old input to wait at its claim while the branch is held");

				composer.setDraft(`${DRAFT_TEXT} `);
				const load = composer.beginAttachment("image");
				releases.push(load.fail);
				pressKey(mode.shell, "enter");
				expect(composer.waitingForAttachments()).toBe(true);
				const draft = composer.expandedText();

				await install();
				await wait(Promise.all(pending), "the old input's dispatch to settle");
				await wait(session.waitForIdle(), "the branch and drop events to settle");
				const beforeLoad = composer.expandedText();
				expect(mock.calls).toEqual([]);

				load.land(pngImage(PIXEL_PNG), undefined, undefined);
				const sent = mode.waitForSubmissionDispatches();
				pending.push(sent);
				await wait(sent, "the newer submission's dispatch to settle");
				await wait(session.waitForIdle(), "the newer submission's turn to finish");

				expect(mock.calls).toHaveLength(1);
				const messages = mock.calls[0]?.context.messages;
				// The provider can resize and re-encode the image before it reaches the stream.
				expect(messages?.findLast(message => message.role === "user")?.content).toEqual([
					expect.objectContaining({ type: "text", text: expect.stringContaining(DRAFT_TEXT) }),
					expect.objectContaining({
						type: "image",
						data: expect.stringMatching(/.+/),
						mimeType: expect.stringMatching(/^image\//),
					}),
				]);
				expect(JSON.stringify(messages)).not.toContain(oldText);
				expect(beforeLoad).toBe(draft);
				expect(composer.expandedText()).toBe(oldText);
				expect(composer.pendingImages).toEqual([]);
			}),
		30_000,
	);

	it.each([
		{
			title: "sends the newer draft with two pasted images before returning a branch-dropped prompt",
			oldText: EDITOR_PROMPT,
		},
		{
			title: "sends the newer draft with two pasted images before returning a branch-dropped skill",
			oldText: SKILL_INPUT,
		},
	])(
		"$title",
		async ({ oldText }) =>
			withBranch(async ({ fixture, mock, hold, install, pending, releases }) => {
				const { mode, session, term } = fixture;
				const { composer } = mode;
				const paths = ["first shot.png", "second shot.png"].map(name => path.join(tempDir.path(), name));
				await Promise.all(paths.map(file => Bun.write(file, Buffer.from(PIXEL_PNG, "base64"))));

				await hold();
				const claimed = watchClaim();
				composer.setDraft(oldText);
				composer.submit();
				pending.push(mode.waitForSubmissionDispatches());
				await wait(claimed, "the old input to wait at its claim while the branch is held");

				const paste = gate();
				releases.push(paste.release);
				const linkImages = uiHelpers.materializeImageChipLinks;
				vi.spyOn(uiHelpers, "materializeImageChipLinks").mockImplementationOnce(async (...args) => {
					await wait(paste.hold(), "the image paste to be released");
					return linkImages(...args);
				});
				const replayed = Promise.withResolvers<void>();
				const submit = composer.onSubmit;
				if (!submit) throw new Error("Expected the TUI to wire the editor submit handler");
				vi.spyOn(composer, "onSubmit").mockImplementationOnce((text, richText) => {
					const result = submit(text, richText);
					replayed.resolve();
					return result;
				});
				composer.setDraft(`${DRAFT_TEXT} `);
				term.paste(paths.map(file => `"${file.replaceAll("\\", "/")}"`).join("\n"));
				await wait(paste.entered, "the bracketed image paste to reach link creation");
				pressKey(mode.shell, "enter");
				expect(composer.waitingForAttachments()).toBe(false);

				await install();
				await wait(Promise.all(pending), "the old input's dispatch to settle");
				await wait(session.waitForIdle(), "the branch and drop events to settle");
				expect(mock.calls).toEqual([]);

				paste.release();
				await wait(replayed.promise, "the held Enter to reach the composer");
				const sent = mode.waitForSubmissionDispatches();
				pending.push(sent);
				await wait(sent, "the newer submission's dispatch to settle");
				await wait(session.waitForIdle(), "the newer submission's turn to finish");

				expect(mock.calls).toHaveLength(1);
				const messages = mock.calls[0]?.context.messages;
				const image = expect.objectContaining({
					type: "image",
					data: expect.stringMatching(/.+/),
					mimeType: expect.stringMatching(/^image\//),
				});
				expect(messages?.findLast(message => message.role === "user")?.content).toEqual([
					expect.objectContaining({ type: "text", text: expect.stringMatching(new RegExp(`^${DRAFT_TEXT}`)) }),
					image,
					image,
				]);
				expect(JSON.stringify(messages)).not.toContain(oldText);
				expect(composer.expandedText()).toBe(oldText);
				expect(composer.pendingImages).toEqual([]);
			}),
		30_000,
	);

	it.each([
		{
			title: "returns an editor skill and its image a branch drops ahead of a draft typed meanwhile",
			followUp: false,
		},
		{
			title: "returns an editor skill and its follow-up a branch drops ahead of a draft typed meanwhile, in order",
			followUp: true,
		},
	])(
		"$title",
		async ({ followUp }) =>
			withBranch(async ({ fixture, mock, hold, install, pending }) => {
				const { mode, session } = fixture;
				await hold();
				const image = pngImage(PIXEL_PNG);
				const draftImage = pngImage(PIXEL_PNG);
				const followUpText = "Check the outcome next";
				const skillText = `${SKILL_INPUT} [Image #1]`;
				// The skill and any follow-up first, the skill's image now the second one; then the draft, whose image
				// keeps its number and link.
				const returnedSkill: RichText = [`${SKILL_INPUT} `, { type: "image", n: 2 }];
				mode.composer.setRichText(
					[
						followUp ? formatQueuedRichText([returnedSkill, followUpText]) : returnedSkill,
						`\n\n${DRAFT_TEXT} `,
						{ type: "image", n: 1 },
					],
					[draftImage, image],
					[DRAFT_LINK],
				);
				const expected = mode.composer.expandedText();
				const handback = vi.spyOn(mode, "restoreDroppedPrompt");
				const claimed = watchClaim();
				if (followUp) {
					// The editor hands a skill with follow-ups to the interactive input loop, which runs it.
					const input = wait(mode.getUserInput(), "the skill and its follow-up to reach the input loop");
					pending.push(input.then(next => submitInteractiveInput(mode, session, next)));
				}
				mode.composer.setDraft(followUp ? formatQueueShorthand([skillText, followUpText]) : skillText, [image]);
				mode.composer.submit();
				pending.push(mode.waitForSubmissionDispatches());
				await wait(claimed, "the editor skill to wait at its claim while the branch is held");
				typeDraft(mode, draftImage);
				await install();
				await wait(Promise.all(pending), "the editor submission to settle");
				await wait(session.waitForIdle(), "the branch and skill events to settle");

				expect(mock.calls).toEqual([]);
				expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
				expect(handback).toHaveBeenCalledTimes(1);
				expect(mode.composer.expandedText()).toBe(expected);
				expect(mode.composer.pendingImages).toHaveLength(2);
				expect(mode.composer.pendingImages[0]).toBe(draftImage);
				expect(mode.composer.pendingImages[1]).toBe(image);
				expect(mode.composer.pendingImageLinks[0]).toBe(DRAFT_LINK);
			}),
		30_000,
	);

	// No branch here: these drops never go ahead of a draft typed meanwhile, so the editor keeps that draft alone.
	it.each([
		{
			title: "keeps only a draft typed meanwhile when an abort drops an editor prompt while its image is prepared",
			holdPrompt: holdImages,
			drop: (session: AgentSession) => session.abort({ reason: USER_INTERRUPT_LABEL }),
		},
		{
			title: "keeps only a draft typed meanwhile when an abort drops an editor prompt in its turn setup",
			holdPrompt: holdTurnSetup,
			drop: (session: AgentSession) => session.abort({ reason: USER_INTERRUPT_LABEL }),
		},
		{
			title: "keeps only a draft typed meanwhile when the cost cap refuses an editor prompt in its turn setup",
			holdPrompt: holdImages,
			drop: async (session: AgentSession) => {
				vi.spyOn(session.costGate, "check").mockReturnValue({ spent: 2, cap: 1, message: "Cost cap reached" });
			},
		},
	])(
		"$title",
		async ({ holdPrompt, drop }) =>
			withBranch(async ({ fixture, mock, pending, releases }) => {
				const { mode, session } = fixture;
				const release = Promise.withResolvers<void>();
				releases.push(() => release.resolve());
				const held = holdPrompt(release.promise);
				sendFromEditor(mode, pending, pngImage(PIXEL_PNG));
				await wait(held, "the editor prompt to be held before it is dropped");
				const draftImage = pngImage(PIXEL_PNG);
				typeDraft(mode, draftImage);
				const expected = mode.composer.expandedText();
				await wait(drop(session), "the drop to be set up");
				release.resolve();
				await wait(Promise.all(pending), "the editor submission to settle");
				await wait(session.waitForIdle(), "the prompt events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.composer.expandedText()).toBe(expected);
				expect(mode.composer.pendingImages).toHaveLength(1);
				expect(mode.composer.pendingImages[0]).toBe(draftImage);
				expect(mode.composer.pendingImageLinks).toEqual([DRAFT_LINK]);
			}),
		30_000,
	);

	it.each([
		{ title: "does not return an aborted prompt after Enter waits for an image", paste: false },
		{ title: "does not return an aborted prompt after Enter waits for two pasted images", paste: true },
	])(
		"$title",
		async ({ paste }) =>
			withBranch(async ({ fixture, mock, pending, releases }) => {
				const { mode, session, term } = fixture;
				const { composer } = mode;
				const releaseSetup = Promise.withResolvers<void>();
				releases.push(releaseSetup.resolve);
				const settingUp = holdTurnSetup(releaseSetup.promise);
				const handback = vi.spyOn(mode, "restoreDroppedPrompt");
				sendFromEditor(mode, pending);
				await wait(settingUp, "the old prompt to reach turn setup");

				const submitted = Promise.withResolvers<void>();
				const submit = composer.onSubmit;
				if (!submit) throw new Error("Expected the TUI to wire the editor submit handler");
				vi.spyOn(composer, "onSubmit").mockImplementationOnce((text, richText) => {
					const result = submit(text, richText);
					submitted.resolve();
					return result;
				});
				composer.setDraft(`${DRAFT_TEXT} `);
				let releaseDraft: () => void;
				if (paste) {
					const paths = ["first shot.png", "second shot.png"].map(name => path.join(tempDir.path(), name));
					await Promise.all(paths.map(file => Bun.write(file, Buffer.from(PIXEL_PNG, "base64"))));
					const pasteGate = gate();
					releases.push(pasteGate.release);
					const linkImages = uiHelpers.materializeImageChipLinks;
					vi.spyOn(uiHelpers, "materializeImageChipLinks").mockImplementationOnce(async (...args) => {
						await wait(pasteGate.hold(), "the image paste to be released");
						return linkImages(...args);
					});
					term.paste(paths.map(file => `"${file.replaceAll("\\", "/")}"`).join("\n"));
					await wait(pasteGate.entered, "the bracketed image paste to reach link creation");
					releaseDraft = pasteGate.release;
				} else {
					const load = composer.beginAttachment("image");
					releases.push(load.fail);
					releaseDraft = () => load.land(pngImage(PIXEL_PNG), undefined, undefined);
				}
				pressKey(mode.shell, "enter");
				expect(composer.waitingForAttachments()).toBe(!paste);
				const draft = composer.expandedText();

				await wait(session.abort({ reason: USER_INTERRUPT_LABEL }), "the old prompt to be aborted");
				releaseSetup.resolve();
				await wait(session.waitForAdmittedSubmissions(), "the session to report the aborted prompt");
				expect(handback).toHaveBeenCalledTimes(1);
				expect(handback.mock.calls[0]?.[0].text).toBe(EDITOR_PROMPT);
				expect(handback.mock.calls[0]?.[0].branchDropped).toBeUndefined();
				expect(composer.expandedText()).toBe(draft);
				expect(mock.calls).toEqual([]);

				releaseDraft();
				await wait(submitted.promise, "the held Enter to reach the submit handler");
				const sent = mode.waitForSubmissionDispatches();
				pending.push(sent);
				await wait(sent, "the newer submission to reach the session");
				await wait(session.waitForIdle(), "the newer submission's turn to finish");

				expect(mock.calls).toHaveLength(1);
				const messages = mock.calls[0]?.context.messages;
				const image = expect.objectContaining({
					type: "image",
					data: expect.stringMatching(/.+/),
					mimeType: expect.stringMatching(/^image\//),
				});
				expect(messages?.findLast(message => message.role === "user")?.content).toEqual([
					expect.objectContaining({ type: "text", text: expect.stringMatching(new RegExp(`^${DRAFT_TEXT}`)) }),
					image,
					...(paste ? [image] : []),
				]);
				expect(JSON.stringify(messages)).not.toContain(EDITOR_PROMPT);
				expect(composer.expandedText()).toBe("");
				expect(composer.pendingImages).toEqual([]);
				expect(handback.mock.results[0]?.value).toBe(false);
			}),
		30_000,
	);

	it(
		"returns an aborted prompt to an empty editor when the drop is reported",
		async () =>
			withBranch(async ({ fixture, mock, pending, releases }) => {
				const { mode, session } = fixture;
				const releaseSetup = Promise.withResolvers<void>();
				releases.push(releaseSetup.resolve);
				const settingUp = holdTurnSetup(releaseSetup.promise);
				const restore = mode.restoreDroppedPrompt.bind(mode);
				const restored = Promise.withResolvers<{ accepted: boolean; text: string }>();
				vi.spyOn(mode, "restoreDroppedPrompt").mockImplementationOnce(prompt => {
					const accepted = restore(prompt);
					restored.resolve({ accepted, text: mode.composer.expandedText() });
					return accepted;
				});
				sendFromEditor(mode, pending);
				await wait(settingUp, "the prompt to reach turn setup");
				expect(mode.composer.expandedText()).toBe("");

				await wait(session.abort({ reason: USER_INTERRUPT_LABEL }), "the prompt to be aborted");
				releaseSetup.resolve();
				expect(await wait(restored.promise, "the drop to be reported")).toEqual({
					accepted: true,
					text: EDITOR_PROMPT,
				});
				expect(mock.calls).toEqual([]);
			}),
		30_000,
	);

	it(
		"keeps only the editor draft when an image-preparation abort follows a failed first-entry branch",
		async () =>
			withBranch(async ({ fixture, mock, firstEntryId, pending, releases }) => {
				const { mode, session } = fixture;
				const { sessionManager: manager } = session;
				const oldId = manager.getSessionId();
				const admitted = Promise.withResolvers<void>();
				const resumeAdmission = Promise.withResolvers<void>();
				const resumeImages = Promise.withResolvers<void>();
				releases.push(resumeAdmission.resolve, resumeImages.resolve);
				const prompt = session.prompt.bind(session);
				vi.spyOn(session, "prompt").mockImplementationOnce((...args) => {
					// The editor also loads deferred extensions. Arm this hold only as it hands off to the session.
					session.setDeferredExtensionLoader(async () => {
						admitted.resolve();
						await resumeAdmission.promise;
					});
					return prompt(...args);
				});
				sendFromEditor(mode, pending, pngImage(PIXEL_PNG));
				await wait(admitted.promise, "the editor prompt to take its branch stamp and wait in admission");

				const failure = new Error("Cannot close the old session writer");
				vi.spyOn(manager, "newSession").mockRejectedValueOnce(failure);
				const branched = session.branch(firstEntryId).catch((error: unknown) => error);
				pending.push(branched);
				expect(await wait(branched, "the first-entry branch to fail")).toBe(failure);
				expect(manager.getSessionId()).toBe(oldId);

				const normalizing = holdImages(resumeImages.promise);
				resumeAdmission.resolve();
				await wait(normalizing, "the editor prompt to prepare its image after the failed branch");
				const draftImage = pngImage(PIXEL_PNG);
				typeDraft(mode, draftImage);
				const expected = mode.composer.expandedText();
				await wait(session.abort({ reason: USER_INTERRUPT_LABEL }), "the abort to settle");
				resumeImages.resolve();
				await wait(Promise.all(pending), "the editor submission to settle");
				await wait(session.waitForAdmittedSubmissions(), "the session to report the aborted prompt");
				await wait(session.waitForIdle(), "the prompt events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.composer.expandedText()).toBe(expected);
				expect(mode.composer.pendingImages).toEqual([draftImage]);
				expect(mode.composer.pendingImageLinks).toEqual([DRAFT_LINK]);
			}),
		30_000,
	);

	it(
		"returns an editor prompt the API key preflight refuses once, ahead of a draft typed meanwhile",
		async () =>
			withBranch(async ({ fixture, mock, pending, releases }) => {
				const { mode, session, modelRegistry } = fixture;
				const image = pngImage(PIXEL_PNG);
				const draftImage = pngImage(PIXEL_PNG);
				// As the editor puts back a submission that failed: the prompt, its image now the second one, then the draft.
				mode.composer.setRichText(
					[`${EDITOR_PROMPT} `, { type: "image", n: 2 }, `\n\n${DRAFT_TEXT} `, { type: "image", n: 1 }],
					[draftImage, image],
					[DRAFT_LINK],
				);
				const expected = mode.composer.expandedText();
				const release = Promise.withResolvers<void>();
				releases.push(() => release.resolve());
				const held = holdImages(release.promise);
				sendFromEditor(mode, pending, image);
				await wait(held, "the editor prompt to prepare its image");
				typeDraft(mode, draftImage);
				vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue(undefined);
				release.resolve();
				await wait(Promise.all(pending), "the editor submission to settle");
				await wait(session.waitForIdle(), "the prompt events to settle");

				expect(mock.calls).toEqual([]);
				expect(mode.composer.expandedText()).toBe(expected);
				expect(mode.composer.pendingImages).toHaveLength(2);
				expect(mode.composer.pendingImages[0]).toBe(draftImage);
				expect(mode.composer.pendingImageLinks[0]).toBe(DRAFT_LINK);
			}),
		30_000,
	);
});

/** A real `AgentSession` with helpers that queue steers the way its producers do. */
class RealSession {
	constructor(
		readonly session: AgentSession,
		readonly authStorage: AuthStorage,
		readonly dir: TempDir,
	) {}

	static async create(): Promise<RealSession> {
		const dir = TempDir.createSync("@pi-skill-queue-real-");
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

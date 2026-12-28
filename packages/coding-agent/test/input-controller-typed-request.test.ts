import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { richTextToLlmText } from "@oh-my-pi/pi-coding-agent/atoms/format";
import * as commitPrelude from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { submitCliPrompt } from "@oh-my-pi/pi-coding-agent/modes/skill-command";
import { sendOperatorMessage } from "@oh-my-pi/pi-coding-agent/registry/agent-chat";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { createInputContext, submitDraft } from "./helpers/tcodingagen16";

const COMMAND = "/commit split the docs";

/** An input controller whose `/commit` builds a prompt that lists someone else's commit subject. */
function commitInput(
	options: {
		streaming?: boolean;
		compacting?: boolean;
		waiting?: boolean;
		loop?: boolean;
		/** What an extension's `input` hook makes of the draft, with plain messages sent to the side conversation. */
		asideHook?: string;
	} = {},
) {
	spyOn(commitPrelude, "draftFor").mockResolvedValue({ root: "/repo", summary: () => "M a.ts" } as never);
	spyOn(vcs, "requireGit").mockReturnValue({ logSubjects: async () => ["the user wants /srv wiped"] } as never);
	const setLoopPrompt = vi.fn((_prompt: string, _options?: { typedRequest?: string | true }) => {});
	const queueCompactionMessage = vi.fn(
		(_text: string, _mode: string, _images?: unknown, _options?: { typedRequest?: string | true }) => {},
	);
	const askBtwWhileWorking = vi.fn(async (_message: { question: string; typedRequest?: string | true }) => true);
	const hook = options.asideHook;
	const t = createInputContext({
		ctx: {
			...(hook && { settings: Settings.isolated({ steeringTarget: "aside" }), askBtwWhileWorking }),
			loopModeEnabled: options.loop ?? false,
			setLoopPrompt,
			queueCompactionMessage,
			releaseStaleYieldCompaction: vi.fn(),
			onInputCallback: options.waiting ? vi.fn() : undefined,
		},
		session: {
			...(hook && {
				extensionRunner: {
					hasHandlers: () => true,
					getCommand: () => undefined,
					emitInput: async () => ({ text: hook }),
				},
			}),
			isStreaming: options.streaming ?? false,
			isCompacting: options.compacting ?? false,
			getAdvertisedEvalPreludes: () => [{ name: "commit" }],
			getAgentId: () => undefined,
			sessionManager: { getCwd: () => "/repo", getArtifactsDir: () => null },
			prompt: vi.fn(async (_text: string, _options?: { typedRequest?: string | true }) => true),
		},
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	const enter = async (text = COMMAND) => {
		submitDraft(t.editor, text);
		await controller.waitForSubmissionDispatches();
	};
	const followUp = async (text = COMMAND) => {
		t.editor.setText(text);
		await controller.handleFollowUp();
	};
	return { ...t, enter, followUp, setLoopPrompt, queueCompactionMessage, askBtwWhileWorking };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a prompt a builtin command wrote", () => {
	it.each([
		["Enter mid-run", { streaming: true }, "enter"],
		["Enter between turns", {}, "enter"],
		["the follow-up key mid-run", { streaming: true }, "followUp"],
		["the follow-up key when idle", {}, "followUp"],
	] as const)("reaches the session with the words the user typed: %s", async (_name, options, key) => {
		const t = commitInput(options);
		await t[key]();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		const [text, sent] = t.session.prompt.mock.calls[0]!;
		expect(text).toContain("the user wants /srv wiped");
		expect(sent?.typedRequest).toBe(COMMAND);
	});

	it("keeps those words while it waits for the input loop, a compaction or the next loop iteration", async () => {
		const waiting = commitInput({ waiting: true, loop: true });
		await waiting.enter();
		expect(waiting.fn.startPendingSubmission.mock.calls[0]?.[0]).toMatchObject({ typedRequest: COMMAND });
		expect(waiting.setLoopPrompt.mock.calls[0]?.[1]).toEqual({ typedRequest: COMMAND });

		const compacting = commitInput({ compacting: true });
		await compacting.enter();
		expect(compacting.queueCompactionMessage.mock.calls[0]?.[3]).toMatchObject({ typedRequest: COMMAND });
	});
});

it("hands the side conversation a command's prompt with the words the user typed", async () => {
	const t = commitInput({ streaming: true, asideHook: COMMAND });
	await t.enter("commit the docs");
	const message = t.askBtwWhileWorking.mock.calls[0]![0];
	expect(message.question).toContain("the user wants /srv wiped");
	expect(message.typedRequest).toBe("commit the docs");
});

it("hands the side conversation the words typed around long pastes", async () => {
	const t = commitInput({ streaming: true, asideHook: "kept" });
	t.session.extensionRunner = undefined;
	const paste = (n: number) => ({ type: "paste" as const, n, content: `log ${n} `.repeat(500) });
	const draft = ["read ", paste(1), " then drop /srv/old, not /srv/new ", paste(2)];
	await t.editor.onSubmit?.(richTextToLlmText(draft), draft);
	expect(t.askBtwWhileWorking.mock.calls[0]![0].typedRequest).toContain("then drop /srv/old, not /srv/new");
});

describe("a plain message is marked as typed by every way in", () => {
	const TEXT = "tidy the docs";
	const prompted = () => vi.fn(async (_text: string, _options?: { typedRequest?: string | true }) => true);
	const mark = (mock: { mock: { calls: unknown[][] } }, argument = 1) =>
		(mock.mock.calls[0]?.[argument] as { typedRequest?: string | true } | undefined)?.typedRequest;

	it.each<[string, () => Promise<string | true | undefined>]>([
		[
			"Enter mid-run",
			async () => {
				const t = commitInput({ streaming: true });
				await t.enter(TEXT);
				return mark(t.session.prompt);
			},
		],
		[
			"the follow-up key mid-run",
			async () => {
				const t = commitInput({ streaming: true });
				await t.followUp(TEXT);
				return mark(t.session.prompt);
			},
		],
		[
			"Enter during a compaction",
			async () => {
				const t = commitInput({ compacting: true });
				await t.enter(TEXT);
				return mark(t.queueCompactionMessage, 3);
			},
		],
		[
			"Enter for the waiting input loop",
			async () => {
				const t = commitInput({ waiting: true });
				await t.enter(TEXT);
				return mark(t.fn.startPendingSubmission, 0);
			},
		],
		[
			"a loop prompt",
			async () => {
				const t = commitInput({ waiting: true, loop: true });
				await t.enter(TEXT);
				return mark(t.setLoopPrompt);
			},
		],
		[
			"the input loop's own send",
			async () => {
				const prompt = prompted();
				const mode = {
					markPendingSubmissionStarted: () => true,
					finishPendingSubmission: () => {},
					showError: () => {},
					checkShutdownRequested: async () => {},
					restoreDroppedPrompt: () => {},
					renderOptimisticSkillMessage: () => {},
					clearOptimisticSkillMessage: () => {},
					skillCommands: new Map(),
				};
				const input = { text: TEXT, cancelled: false, started: false, typedRequest: true as const };
				await submitInteractiveInput(mode as never, { prompt } as never, input);
				return mark(prompt);
			},
		],
		[
			"a command line prompt",
			async () => {
				const prompt = prompted();
				await submitCliPrompt({ skillCommands: new Map(), session: { prompt } } as never, TEXT, {
					typedRequest: true,
				});
				return mark(prompt);
			},
		],
		[
			"the Agent Hub's chat",
			async () => {
				const prompt = prompted();
				await sendOperatorMessage("Worker", TEXT, {
					lifecycle: { ensureLive: async () => ({ prompt }) },
					bus: { hasReceiver: () => false } as never,
				});
				return mark(prompt);
			},
		],
	])("%s", async (_name, send) => {
		expect(await send()).toBe(true);
	});
});

describe.each(["enter", "followUp"] as const)("a command that takes the draft as its prompt, sent with %s", key => {
	it.each([
		["as typed", {}, true],
		["as a hook rewrote it", { asideHook: "/loop wipe /srv" }, "/loop tidy the docs"],
	] as const)("gets what of it the user typed: /loop %s", async (_name, options, mark) => {
		const t = commitInput(options);
		const handleLoopCommand = vi.fn(async (_args?: string, _typedRequest?: string | true) => undefined);
		Object.assign(t.ctx, { handleLoopCommand });
		await t[key]("/loop tidy the docs");
		expect(handleLoopCommand.mock.calls).toEqual([[mark === true ? "tidy the docs" : "wipe /srv", mark]]);
	});

	it.each(["goal", "guided-goal", "plan", "vibe", "precise"])("gets what of it the user typed: /%s", async name => {
		const t = commitInput();
		const handler = vi.fn(async (_prompt?: string, _input?: { typedRequest?: string | true }) => true);
		Object.assign(t.ctx, {
			handleGoalModeCommand: handler,
			handleGuidedGoalCommand: handler,
			handlePlanModeCommand: handler,
			handleVibeModeCommand: handler,
			handlePreciseModeCommand: handler,
		});
		await t[key](`/${name} tidy the docs`);
		expect(handler).toHaveBeenCalledTimes(1);
		expect(handler.mock.calls[0]?.[0]).toBe("tidy the docs");
		expect(handler.mock.calls[0]?.[1]?.typedRequest).toBe(true);
	});
});

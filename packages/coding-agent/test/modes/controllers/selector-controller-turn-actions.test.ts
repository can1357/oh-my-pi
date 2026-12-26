import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { cfgEditStreamingAbort } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { cfgFeaturesUnexpectedStopDetection, cfgRetryBaseDelayMs } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as unexpectedStopClassifier from "@oh-my-pi/pi-coding-agent/session/unexpected-stop-classifier";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { initTheme } from "../../../src/ui/theme/service";
import { stubTool } from "../../helpers/agent-session-setup";
import { useModeHarness } from "../../helpers/tcodingagen19";
import { until } from "../../helpers/tcodingagen21";

beforeAll(() => {
	initTheme();
});

function entry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: "2026-01-01T00:00:00Z", message } as SessionEntry;
}

const prompt = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp }) as AgentMessage;
const answer = (timestamp: number) =>
	({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp }) as unknown as AgentMessage;

/** In-place navigation a rewind asks for: picker/turn-action defaults, never a summary. */
const REWIND = { summarize: false, customInstructions: undefined, allowAskReopen: true, requireIdle: true };

/** u1 (t=10) → a1 (t=11) → u2 (t=20) → a2 (t=21), the leaf at a2. */
function harness(draft = "") {
	const branch = [
		entry("u1", null, prompt("first prompt", 10)),
		entry("a1", "u1", answer(11)),
		entry("u2", "a1", prompt("second prompt", 20)),
		entry("a2", "u2", answer(21)),
	];
	const prompts: Record<string, string> = { u1: "first prompt", u2: "second prompt" };
	const editor = { text: draft, submitted: [] as string[] };
	const statuses: string[] = [];
	let leaf = "a2";
	// A user prompt rewinds past itself and hands its draft back; any other entry becomes the leaf.
	const navigateTree = vi.fn(async (id: string, _options?: object) => {
		const target = branch.find(e => e.id === id)!;
		leaf = id in prompts ? (target.parentId ?? "") : id;
		return { cancelled: false, editorText: prompts[id] };
	});
	const ctx = {
		sessionManager: {
			getBranch: () => branch,
			getEntry: (id: string) => branch.find(e => e.id === id),
			getLeafId: () => leaf,
		},
		session: { navigateTree, isBusyForSnapshot: false, abortForRewind: async () => {} },
		eventController: { resetTranscriptAnchors: () => {} },
		statusLine: { refresh: () => {} },
		cancelGoalContinuation: () => {},
		cancelPendingSubmission: () => false,
		updatePendingMessagesDisplay: () => {},
		clearTransientSessionUi: () => {},
		composer: {
			text: () => editor.text,
			richText: () => [editor.text],
			pendingImages: [],
			pendingImageLinks: [],
			setRichText: (rich: unknown[]) => {
				editor.text = rich
					.flat(Infinity)
					.filter(part => typeof part === "string")
					.join("");
			},
			setDraft: (text: string) => {
				editor.text = text;
			},
			submit: () => {
				editor.submitted.push(editor.text);
				editor.text = "";
			},
		},
		truncateTranscriptFromMessage: () => false,
		renderInitialMessages: vi.fn(async () => {}),
		reloadTodos: vi.fn(async () => {}),
		showStatus: (message: string) => {
			statuses.push(message);
		},
		showError: vi.fn(),
	} as unknown as InteractiveModeContext;
	return { controller: new SelectorController(ctx), navigateTree, editor, statuses };
}

describe("SelectorController turn actions", () => {
	it("retries an answer's turn: rewinds past its prompt and sends that prompt again", async () => {
		const h = harness();

		await h.controller.runTurnAction("retry", { role: "assistant", at: 21 });

		expect(h.navigateTree).toHaveBeenCalledWith("u2", REWIND);
		expect(h.editor.submitted).toEqual(["second prompt"]);
		expect(h.statuses).toEqual([]);
	});

	it("keeps an unsent draft: retry refuses instead of sending over it", async () => {
		const h = harness("half-typed");

		await h.controller.runTurnAction("retry", { role: "user", at: 10 });

		expect(h.navigateTree).not.toHaveBeenCalled();
		expect(h.editor).toMatchObject({ text: "half-typed", submitted: [] });
	});

	it("edits a prompt into the editor in place, without a status toast", async () => {
		const h = harness("half-typed");

		await h.controller.runTurnAction("edit", { role: "user", at: 10 });

		expect(h.navigateTree).toHaveBeenCalledWith("u1", REWIND);
		expect(h.editor).toMatchObject({ text: "first prompt", submitted: [] });
		expect(h.statuses).toEqual([]);
	});
});

describe("Fork from here", () => {
	/** The model's reply to each request, in order; a request past them stays open until it is aborted. */
	let replies: (MockResponse | Promise<MockResponse>)[];
	const model = createMockModel({
		// The session's own model, so an overflow it reports is recovered by compaction.
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		handler: () => replies.shift() ?? Promise.withResolvers<MockResponse>().promise,
	});
	let jobs: AsyncJobManager;
	let job: PromiseWithResolvers<string>;
	/** The extension's answer to the next `session_stop`, once. */
	let stopHook: (() => Promise<{ decision: "block"; reason: string } | undefined>) | undefined;
	let runtime: ExtensionRuntime;
	let extension: Extension;
	const h = useModeHarness({
		session: ({ dir, modelRegistry, sessionManager }) => {
			jobs = new AsyncJobManager({});
			job = Promise.withResolvers<string>();
			const extensionRunner = new ExtensionRunner([extension], runtime, dir, sessionManager, modelRegistry);
			return { asyncJobManager: jobs, extensionRunner };
		},
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
		setup: async ({ dir, authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
			stopHook = undefined;
			runtime = new ExtensionRuntime();
			extension = await loadExtensionFromFactory(
				pi => {
					pi.on("session_stop", async () => {
						const answer = stopHook;
						stopHook = undefined;
						return answer?.();
					});
					pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "compacted", firstKeptEntryId, tokensBefore },
					}));
				},
				dir,
				new EventBus(),
				runtime,
				"fork-turn-end",
			);
		},
		terminal: { columns: 120, rows: 40 },
	});
	afterEach(async () => {
		job.resolve("done");
		jobs.cancelAll();
		await jobs.dispose();
	});
	const asked = (screen: string[]) => screen.some(row => row.includes("Fork from here?"));
	// Below the runner's own 5 s limit, so a question that never shows or never closes fails with the screen.
	const questionOpens = () => h.term.waitFor(asked, 2000);
	const questionCloses = () => h.term.waitFor(screen => !asked(screen), 2000);
	const userTexts = () =>
		h.session.messages.flatMap(m =>
			m.role === "user"
				? [typeof m.content === "string" ? m.content : m.content.map(c => "text" in c && c.text).join("")]
				: [],
		);
	/** Resolves once the model has a request past its first `calls`; bounded like the question's waits. */
	const modelReached = (calls: number) =>
		until(() => model.calls.length > calls, "no further request reached the model", 2000);

	/** One answered turn, then `Fork from here` on its prompt as `fork()`. */
	async function start() {
		await h.mode.init({ suppressWelcomeIntro: true });
		await h.session.prompt("first prompt");
		const first = h.session.messages.find(m => m.role === "user")!;
		const id = h.session.sessionManager.getSessionId();
		return {
			fork: () => new SelectorController(h.mode).runTurnAction("fork", { role: "user", at: first.timestamp }),
			forked: () => h.session.sessionManager.getSessionId() !== id,
		};
	}

	/** Send `text` and resolve once the model has the request. */
	async function run(text: string): Promise<{ turn: Promise<unknown> }> {
		const calls = model.calls.length;
		const turn = h.session.prompt(text);
		await modelReached(calls);
		return { turn };
	}

	it("forks an idle session without asking", async () => {
		replies = [{ content: ["one"] }];
		const s = await start();
		const confirm = vi.spyOn(h.mode, "showHookConfirm");

		await s.fork();

		expect(confirm).not.toHaveBeenCalled();
		expect(s.forked()).toBe(true);
	});

	it("stops the running turn and forks on Yes", async () => {
		replies = [{ content: ["one"] }];
		const s = await start();
		const { turn } = await run("second prompt");

		const fork = s.fork();
		await questionOpens();
		expect(h.session.isStreaming).toBe(true);
		expect(s.forked()).toBe(false);
		h.term.press("enter");
		await fork;
		await turn;

		expect(h.session.isStreaming).toBe(false);
		expect(s.forked()).toBe(true);
		expect(userTexts()).toEqual(["first prompt"]);
	});

	it.each([
		["No", ["down", "enter"]],
		["Esc", ["escape"]],
	])("leaves the turn, the queue and the draft alone on %s", async (_answer, keys) => {
		const reply = Promise.withResolvers<MockResponse>();
		replies = [{ content: ["one"] }, reply.promise, { content: ["three"] }];
		const s = await start();
		const { turn } = await run("second prompt");
		await h.session.followUp("queued prompt");
		h.mode.composer.setText("half-typed");
		const queued = h.session.getQueuedMessages();

		const fork = s.fork();
		await questionOpens();
		for (const key of keys) h.term.press(key);
		await fork;

		expect(h.session.isStreaming).toBe(true);
		expect(h.session.getQueuedMessages()).toEqual(queued);
		expect(h.mode.composer.text()).toBe("half-typed");
		expect(s.forked()).toBe(false);
		// The turn was never interrupted: it completes and the queued message follows it.
		reply.resolve({ content: ["two"] });
		await turn;
		await h.session.waitForIdle();
		expect(userTexts()).toEqual(["first prompt", "second prompt", "queued prompt"]);
	});

	it("keeps the question through the turn's tool calls, and Yes still stops it", async () => {
		const reply = Promise.withResolvers<MockResponse>();
		replies = [{ content: ["one"] }, reply.promise];
		const s = await start();
		h.session.agent.setTools([stubTool("probe")]);
		const { turn } = await run("second prompt");
		const calls = model.calls.length;

		const fork = s.fork();
		await questionOpens();
		reply.resolve({ content: [{ type: "toolCall", name: "probe", arguments: {} }] });
		await modelReached(calls);
		await h.term.settle();
		expect(asked(h.term.screen())).toBe(true);
		h.term.press("enter");
		await fork;
		await turn;

		expect(h.session.isStreaming).toBe(false);
		expect(s.forked()).toBe(true);
	});

	it.each<[string, string, string, (ui: ExtensionUIContext, signal?: AbortSignal) => Promise<unknown> | undefined]>([
		[
			"a tool approval",
			"Allow probe",
			"escape",
			(ui, signal) => ui.approve?.({ full: "Allow probe", compact: "Allow probe" }, { signal }),
		],
		[
			"an ask",
			"Which way?",
			"enter",
			(ui, signal) =>
				ui.askDialog?.([{ id: "way", question: "Which way?", options: [{ label: "Left" }, { label: "Right" }] }], {
					signal,
				}),
		],
	])("says at once that %s has to be answered first, and asks once it is", async (_dialog, title, key, open) => {
		replies = [{ content: ["one"] }, { content: [{ type: "toolCall", name: "probe", arguments: {} }] }];
		const s = await start();
		const probe = stubTool("probe", async (_id, _params, signal) => {
			await open(h.mode.getToolUIContext()!, signal);
			return { content: [{ type: "text", text: "ok" }] };
		});
		h.session.agent.setTools([probe]);
		const { turn } = await run("second prompt");
		const shown = (screen: string[]) => screen.some(row => row.includes(title));
		await h.term.waitFor(shown, 2000);
		const status = vi.spyOn(h.mode, "showStatus");
		const calls = model.calls.length;

		const fork = s.fork();
		await h.term.settle();
		expect(status).toHaveBeenCalledTimes(1);
		await fork;
		expect(shown(h.term.screen())).toBe(true);
		expect(h.session.isStreaming).toBe(true);
		expect(s.forked()).toBe(false);

		// Nothing was left waiting behind the dialog, and the same turn can be asked about after it.
		h.term.press(key);
		await modelReached(calls);
		await h.term.settle();
		expect(asked(h.term.screen())).toBe(false);
		const again = s.fork();
		await questionOpens();
		h.term.press("enter");
		await again;
		await turn;
		expect(s.forked()).toBe(true);
	});

	it("asks once when the action is chosen again while its question is open", async () => {
		replies = [{ content: ["one"] }];
		const s = await start();
		await run("second prompt");
		const status = vi.spyOn(h.mode, "showStatus");

		const fork = s.fork();
		await questionOpens();
		const again = s.fork();
		await h.term.settle();
		expect(status).toHaveBeenCalledTimes(1);
		h.term.press("escape");
		await Promise.all([fork, again]);
		await h.term.settle();

		expect(asked(h.term.screen())).toBe(false);
		expect(h.session.isStreaming).toBe(true);
		expect(s.forked()).toBe(false);
	});

	it("takes the question down with its turn", async () => {
		const reply = Promise.withResolvers<MockResponse>();
		replies = [{ content: ["one"] }, reply.promise];
		const s = await start();
		const status = vi.spyOn(h.mode, "showStatus");
		const { turn } = await run("second prompt");

		const fork = s.fork();
		await questionOpens();
		reply.resolve({ content: ["two"] });
		await questionCloses();
		await fork;
		await turn;

		expect(status).toHaveBeenCalled();
		expect(s.forked()).toBe(false);
	});

	/** Fails the running request's streamed edit preview, which aborts it and has the edit guard retry the turn. */
	const failEditPreview = () =>
		h.session.agent.emitExternalEvent({
			type: "tool_stream_update",
			toolCallId: "call-edit",
			toolName: "edit",
			update: { streaming: false, files: [{ path: "a.ts", error: "anchor mismatch" }] },
		});

	it.each<[string, () => MockResponse | undefined]>([
		["fails", () => ({ stopReason: "error", errorMessage: "overloaded_error" })],
		["stops empty", () => ({ content: [] })],
		["has a failed edit preview", () => void failEditPreview()],
	])("takes the question down when its turn %s and is retried, and asks about the retry anew", async (_end, end) => {
		const reply = Promise.withResolvers<MockResponse>();
		replies = [{ content: ["one"] }, reply.promise];
		const s = await start();
		cfgRetryBaseDelayMs.set(h.session.settings, 1);
		cfgEditStreamingAbort.set(h.session.settings, true);
		const { turn } = await run("second prompt");
		const calls = model.calls.length;

		const fork = s.fork();
		await questionOpens();
		const response = end();
		if (response) reply.resolve(response);
		await questionCloses();
		await fork;
		await modelReached(calls);
		expect(h.session.isStreaming).toBe(true);
		expect(s.forked()).toBe(false);

		const again = s.fork();
		await questionOpens();
		h.term.press("enter");
		await again;
		await turn;
		expect(s.forked()).toBe(true);
	});

	it("takes the question down before the request for a queued message, in the same loop, is prepared", async () => {
		const reply = Promise.withResolvers<MockResponse>();
		replies = [{ content: ["one"] }, reply.promise];
		const s = await start();
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let requests = 0;
		h.session.agent.addBeforeModelCall(() => {
			if (++requests < 2) return;
			reached.resolve();
			return gate.promise;
		});
		const status = vi.spyOn(h.mode, "showStatus");
		let loops = 0;
		h.session.agent.subscribe(event => {
			if (event.type === "agent_start") loops++;
		});
		await run("second prompt");
		await h.session.followUp("queued prompt");
		const calls = model.calls.length;

		const fork = s.fork();
		await questionOpens();
		reply.resolve({ content: ["two"] });
		await reached.promise;
		try {
			await questionCloses();
		} finally {
			gate.resolve();
		}
		await fork;
		await modelReached(calls);

		expect(loops).toBe(1);
		expect(status).toHaveBeenCalled();
		expect(s.forked()).toBe(false);
		expect(h.session.isStreaming).toBe(true);
		expect(userTexts()).toEqual(["first prompt", "second prompt", "queued prompt"]);
	});

	/** Answers Yes if a question is open: about a turn that is over, it must not reach the one running now. */
	async function answerYesIfAsked() {
		await h.term.settle();
		if (asked(h.term.screen())) h.term.press("enter");
	}

	it("asks nothing while a prompt is set up, which then runs", async () => {
		replies = [{ content: ["one"] }];
		const s = await start();
		const setup = Promise.withResolvers<string>();
		vi.spyOn(h.modelRegistry, "getApiKey").mockReturnValueOnce(setup.promise);
		const status = vi.spyOn(h.mode, "showStatus");
		const calls = model.calls.length;
		const turn = h.session.prompt("second prompt");
		await until(() => h.session.isStreaming, "the prompt never started", 2000);

		const fork = s.fork();
		await answerYesIfAsked();
		await fork;
		expect(status).toHaveBeenCalled();
		expect(s.forked()).toBe(false);
		setup.resolve("test-key");
		await modelReached(calls);

		const again = s.fork();
		await questionOpens();
		h.term.press("enter");
		await again;
		await turn;
		expect(s.forked()).toBe(true);
	});

	it("asks nothing while a failed turn waits for its retry, and forks once Esc has ended the wait", async () => {
		const reply = Promise.withResolvers<MockResponse>();
		replies = [{ content: ["one"] }, reply.promise];
		const s = await start();
		cfgRetryBaseDelayMs.set(h.session.settings, 60_000);
		const { turn } = await run("second prompt");
		reply.resolve({ stopReason: "error", errorMessage: "overloaded_error" });
		await until(() => h.session.isRetrying, "the failed turn is not retried", 2000);
		const confirm = vi.spyOn(h.mode, "showHookConfirm");
		const status = vi.spyOn(h.mode, "showStatus");

		await s.fork();
		expect(status).toHaveBeenCalled();
		expect(h.session.isRetrying).toBe(true);
		expect(s.forked()).toBe(false);

		h.term.press("escape");
		await turn;
		await until(() => !h.session.isStreaming, "Esc did not end the wait", 2000);
		await s.fork();
		expect(confirm).not.toHaveBeenCalled();
		expect(s.forked()).toBe(true);
	});

	it("takes the question down when the session is replaced", async () => {
		replies = [{ content: ["one"] }];
		const s = await start();
		await run("second prompt");

		const fork = s.fork();
		await questionOpens();
		await h.session.newSession();
		await questionCloses();
		await fork;
		expect(h.session.messages).toEqual([]);
	});

	it("leaves an older prompt's turn alone when it starts ahead of the prompt that is being set up", async () => {
		replies = [{ content: ["one"] }];
		const s = await start();
		const setups = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
		const getApiKey = vi.spyOn(h.modelRegistry, "getApiKey");
		for (const setup of setups) getApiKey.mockReturnValueOnce(setup.promise);
		// The older prompt starts while an abort finishes, which then takes its bracket out of the count.
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(h.session.goalRuntime, "onTaskAborted").mockImplementationOnce(() => {
			reached.resolve();
			return gate.promise;
		});
		const aborting = h.session.abort();
		await reached.promise;
		const older = h.session.prompt("older prompt").catch(() => {});
		await until(() => getApiKey.mock.calls.length === 1, "the older prompt never started", 2000);
		gate.resolve();
		await aborting;
		expect(h.session.isStreaming).toBe(false);
		const newer = h.session.prompt("newer prompt").catch(() => {});
		await until(() => getApiKey.mock.calls.length === 2, "the newer prompt never started", 2000);
		const calls = model.calls.length;

		const fork = s.fork();
		await h.term.settle();
		setups[0].resolve("test-key");
		await modelReached(calls);
		await answerYesIfAsked();
		await fork;

		expect(h.session.isStreaming).toBe(true);
		expect(s.forked()).toBe(false);
		expect(userTexts()).toEqual(["first prompt", "older prompt"]);
		expect(model.calls.length).toBe(calls + 1);
		const stopping = h.session.abort();
		setups[1].resolve("test-key");
		await Promise.all([stopping, older, newer]);
	});

	const sendExtensionTurn = () =>
		h.session.sendCustomMessage(
			{ customType: "extension-turn", content: "extension turn", display: false },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);

	it.each(["before", "after"])(
		"leaves an extension's turn alone when its message arrives %s the edit preview fails",
		async order => {
			replies = [{ content: ["one"] }];
			const s = await start();
			cfgEditStreamingAbort.set(h.session.settings, true);
			await run("second prompt");
			const calls = model.calls.length;

			const fork = s.fork();
			await questionOpens();
			if (order === "after") failEditPreview();
			const prompted = vi.spyOn(h.session.agent, "prompt");
			await sendExtensionTurn();
			if (order === "before") {
				// Its prompt waits for the running loop to end, ahead of the edit guard.
				await until(() => prompted.mock.calls.length > 0, "the extension's prompt never came", 2000);
				failEditPreview();
			}
			await modelReached(calls);
			await answerYesIfAsked();
			await fork;

			expect(h.session.isStreaming).toBe(true);
			expect(s.forked()).toBe(false);
			expect(model.calls.length).toBe(calls + 1);
		},
	);

	it("leaves an extension's turn alone when the queued message ahead of it is withdrawn", async () => {
		replies = [{ content: ["one"] }];
		const s = await start();
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		h.session.agent.addBeforeQueuedMessageDequeueHook(() => {
			reached.resolve();
			return gate.promise;
		});
		const calls = model.calls.length;
		await h.session.followUp("queued prompt");
		await reached.promise;
		// The extension's prompt waits for the agent, which is still preparing the queued message.
		const prompted = vi.spyOn(h.session.agent, "prompt");
		await sendExtensionTurn();
		await until(() => prompted.mock.calls.length > 0, "the extension's prompt never came", 2000);
		expect(h.session.popLastQueuedMessage()?.text).toBe("queued prompt");

		const fork = s.fork();
		await h.term.settle();
		gate.resolve();
		await modelReached(calls);
		await answerYesIfAsked();
		await fork;

		expect(h.session.isStreaming).toBe(true);
		expect(s.forked()).toBe(false);
		expect(userTexts()).toEqual(["first prompt"]);
	});

	it("leaves an earlier turn's late retry alone when it starts ahead of the failed turn's own", async () => {
		const reply = Promise.withResolvers<MockResponse>();
		replies = [{ content: ["one"] }, { content: ["seen"] }, reply.promise];
		const s = await start();
		cfgFeaturesUnexpectedStopDetection.set(h.session.settings, "smart");
		// Long enough that the failed turn's own retry never comes.
		cfgRetryBaseDelayMs.set(h.session.settings, 10_000);
		const judged = Promise.withResolvers<void>();
		const verdict = Promise.withResolvers<boolean>();
		vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockImplementationOnce(() => {
			judged.resolve();
			return verdict.promise;
		});
		deliverBackgroundResult();
		await judged.promise;
		await until(() => !h.session.isStreaming, "the background turn kept the session", 2000);
		await run("second prompt");
		const calls = model.calls.length;

		const fork = s.fork();
		await questionOpens();
		reply.resolve({ stopReason: "error", errorMessage: "overloaded_error" });
		await until(() => h.session.isRetrying, "the failed turn is not retried", 2000);
		verdict.resolve(true);
		await modelReached(calls);
		await answerYesIfAsked();
		await fork;

		expect(h.session.isStreaming).toBe(true);
		expect(s.forked()).toBe(false);
		expect(model.calls.length).toBe(calls + 1);
	});

	it.each(["is still queued", "has its request prepared"])(
		"asks nothing after the final answer, while the next message %s",
		async gap => {
			const reply = Promise.withResolvers<MockResponse>();
			replies = [{ content: ["one"] }, reply.promise];
			const s = await start();
			const reached = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const hold = () => {
				reached.resolve();
				return gate.promise;
			};
			let requests = 0;
			if (gap === "is still queued") h.session.agent.addBeforeQueuedMessageDequeueHook(hold);
			else h.session.agent.addBeforeModelCall(() => (++requests === 2 ? hold() : undefined));
			const status = vi.spyOn(h.mode, "showStatus");
			await run("second prompt");
			await h.session.followUp("queued prompt");
			const calls = model.calls.length;
			reply.resolve({ content: ["two"] });
			await reached.promise;
			expect(h.session.isStreaming).toBe(true);

			const abort = vi.spyOn(h.session, "abort");
			const fork = s.fork();
			await h.term.settle();
			// A question here would be about a turn that is over: its Yes must not reach the queued message.
			if (asked(h.term.screen())) {
				h.term.press("enter");
				await questionCloses();
			}
			gate.resolve();
			await fork;
			expect(abort).not.toHaveBeenCalled();
			expect(s.forked()).toBe(false);
			await modelReached(calls);

			expect(status).toHaveBeenCalled();
			expect(userTexts()).toEqual(["first prompt", "second prompt", "queued prompt"]);
			// The queued message's own turn can be asked about.
			const again = s.fork();
			await questionOpens();
			h.term.press("escape");
			await again;
			expect(h.session.isStreaming).toBe(true);
		},
	);

	it("asks about a turn begun while an earlier abort was finishing", async () => {
		replies = [{ content: ["one"] }];
		const s = await start();
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(h.session.goalRuntime, "onTaskAborted").mockImplementationOnce(() => {
			reached.resolve();
			return gate.promise;
		});
		const aborting = h.session.abort();
		await reached.promise;
		const { turn } = await run("second prompt");
		gate.resolve();
		await aborting;

		const fork = s.fork();
		await questionOpens();
		h.term.press("enter");
		await fork;
		await turn;
		expect(s.forked()).toBe(true);
	});

	/** Hands the session a background result: an idle session starts a turn for it, a running one takes it along. */
	function deliverBackgroundResult() {
		h.session.yieldQueue.register<string>("test-result", {
			build: ([content]) => ({ role: "custom", customType: "test-result", content, display: false, timestamp: 1 }),
		});
		h.session.yieldQueue.enqueue("test-result", "done");
	}

	/** Starts "second prompt" while the last turn, one that a background message started, is still in its maintenance. */
	async function runDuringMaintenance() {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(h.session.goalRuntime, "onAgentEnd").mockImplementationOnce(() => {
			reached.resolve();
			return gate.promise;
		});
		deliverBackgroundResult();
		await reached.promise;
		await until(() => !h.session.isStreaming, "the background turn kept the session", 2000);
		return { ...(await run("second prompt")), finishMaintenance: gate.resolve };
	}

	it("keeps a running turn's question when an earlier turn's maintenance finishes late", async () => {
		replies = [{ content: ["one"] }, { content: ["seen"] }];
		const s = await start();
		const { turn, finishMaintenance } = await runDuringMaintenance();
		const hooked = Promise.withResolvers<void>();
		stopHook = async () => {
			hooked.resolve();
			return undefined;
		};

		const fork = s.fork();
		await questionOpens();
		finishMaintenance();
		await hooked.promise;
		await h.term.settle();
		expect(asked(h.term.screen())).toBe(true);
		h.term.press("enter");
		await fork;
		await turn;

		expect(s.forked()).toBe(true);
	});

	it("keeps a running turn's question when an interrupted prompt unwinds late", async () => {
		replies = [{ content: ["one"] }];
		const s = await start();
		const setup = Promise.withResolvers<string>();
		vi.spyOn(h.modelRegistry, "getApiKey").mockReturnValueOnce(setup.promise);
		const interrupted = h.session.prompt("interrupted prompt");
		await until(() => h.session.isStreaming, "the prompt never started", 2000);
		await h.session.abort();
		// The second prompt starts while another abort finishes, which then takes its bracket out of the count.
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(h.session.goalRuntime, "onTaskAborted").mockImplementationOnce(() => {
			reached.resolve();
			return gate.promise;
		});
		const aborting = h.session.abort();
		await reached.promise;
		const { turn } = await run("second prompt");
		gate.resolve();
		await aborting;

		const fork = s.fork();
		await questionOpens();
		setup.resolve("test-key");
		await interrupted;
		await h.term.settle();
		expect(asked(h.term.screen())).toBe(true);
		h.term.press("enter");
		await fork;
		await turn;

		expect(s.forked()).toBe(true);
	});

	it("leaves the next turn alone when a project move holds the Yes until the asked turn ended", async () => {
		const reply = Promise.withResolvers<MockResponse>();
		replies = [{ content: ["one"] }, reply.promise];
		const s = await start();
		await run("second prompt");
		await h.session.followUp("queued prompt");
		const calls = model.calls.length;

		const fork = s.fork();
		await questionOpens();
		h.session.holdProjectMoveInput();
		try {
			h.term.press("enter");
			await questionCloses();
			reply.resolve({ content: ["two"] });
			await modelReached(calls);
		} finally {
			h.session.releaseProjectMoveInput();
		}
		await fork;

		expect(s.forked()).toBe(false);
		expect(h.session.isStreaming).toBe(true);
		expect(userTexts()).toEqual(["first prompt", "second prompt", "queued prompt"]);
	});

	it("takes the question down when the turn ends but its run waits for a background job", async () => {
		const reply = Promise.withResolvers<MockResponse>();
		replies = [{ content: ["one"] }, reply.promise];
		const s = await start();
		const status = vi.spyOn(h.mode, "showStatus");
		const { turn } = await run("second prompt");
		jobs.register("bash", "sleep 150", () => job.promise);

		const fork = s.fork();
		await questionOpens();
		reply.resolve({ content: ["two"] });
		await turn;
		await questionCloses();
		await fork;

		expect(h.session.isRunActive).toBe(true);
		expect(status).toHaveBeenCalled();
		expect(s.forked()).toBe(false);
	});
});

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { cfgSteeringTarget } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { cfgBranchSummaryEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SKILL_PROMPT_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { postmortem } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createModeHarness, type ModeHarness } from "../helpers/tcodingagen19";

/** `steeringTarget: aside` in a real interactive session: main's turn and every side turn stay open until told. */
describe("undecided asides return to the prompt once", () => {
	const secret = "hunter2-very-secret-value";
	let h: ModeHarness;
	let teardown: ((reason: postmortem.Reason) => void | Promise<void>) | undefined;
	let sideCalls = 0;
	let extensions: Extension[];
	/** Main's answer, for a test that ends its turn. */
	let mainReply: Promise<MockResponse> | undefined;
	/** The next side turn's answer, for a test that needs one. */
	let sideReply: Promise<MockResponse> | undefined;
	let jobs: AsyncJobManager;

	beforeAll(() => initTheme());

	const hang = (_context: unknown, options?: { signal?: AbortSignal }): Promise<MockResponse> => {
		const { promise, resolve } = Promise.withResolvers<MockResponse>();
		const stop = () => resolve({ content: ["Stopped"] });
		if (options?.signal?.aborted) stop();
		else options?.signal?.addEventListener("abort", stop, { once: true });
		return promise;
	};

	beforeEach(async () => {
		sideCalls = 0;
		extensions = [];
		teardown = undefined;
		mainReply = undefined;
		sideReply = undefined;
		const register = postmortem.register;
		vi.spyOn(postmortem, "register").mockImplementation((id, callback) => {
			if (id === "session-teardown") teardown = callback;
			return register(id, callback);
		});
		jobs = new AsyncJobManager({});
		const live = createMockModel({ handler: (context, options) => mainReply ?? hang(context, options) });
		const side = createMockModel({
			handler: (context, options) => {
				sideCalls++;
				const reply = sideReply;
				sideReply = undefined;
				return reply ?? hang(context, options);
			},
		});
		h = await createModeHarness({
			agent: { streamFn: live.stream, getApiKey: () => "test-key" },
			session: ({ dir, modelRegistry, sessionManager }) => ({
				sideStreamFn: side.stream,
				agentId: "Main",
				asyncJobManager: jobs,
				obfuscator: new SecretObfuscator([{ type: "plain", content: secret }]),
				extensionRunner: new ExtensionRunner(
					extensions,
					new ExtensionRuntime(),
					dir,
					sessionManager,
					modelRegistry,
				),
			}),
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			terminal: { columns: 120, rows: 40 },
		});
		cfgSteeringTarget.set(h.mode.settings, "aside");
		await h.mode.init({ suppressWelcomeIntro: true });
	});

	afterEach(() => h.dispose());

	const joined = (...parts: string[]) => parts.filter(Boolean).join("\n\n");

	/** Sends `asides` (the first one answering, the others queued behind it), then types `draft`. */
	async function ask(draft: string, asides: readonly string[] = ["first aside", "second aside"]): Promise<void> {
		const calls = sideCalls;
		for (const text of asides) {
			h.mode.composer.setText("");
			await h.mode.composer.onSubmit?.(text, [text]);
			await h.term.waitFor(() => sideCalls > calls);
		}
		h.mode.composer.setText(draft);
	}

	/** Main working on "Long task"; `finish` ends its turn. */
	async function working(): Promise<{ finish: () => void }> {
		const reply = Promise.withResolvers<MockResponse>();
		mainReply = reply.promise;
		void h.session.prompt("Long task").catch(() => {});
		await h.term.waitFor(() => h.session.isRunActive);
		return {
			finish: () => {
				mainReply = undefined;
				reply.resolve({ content: ["Done."] });
			},
		};
	}

	/** Holds the next key lookup, so the next prompt stays in its setup until `answer`. */
	function heldSetup() {
		const key = Promise.withResolvers<string | undefined>();
		const lookup = vi.spyOn(h.modelRegistry, "getApiKey").mockImplementationOnce(() => key.promise);
		return { entered: () => h.term.waitFor(() => lookup.mock.calls.length > 0), answer: key.resolve };
	}

	/** Holds every `event`; for `session_stop`, a run stays open past its last message until `release`. */
	async function heldHook(event: "session_stop" | "session_before_compact") {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		extensions.push(
			await loadExtensionFromFactory(
				pi => {
					const hold = async () => {
						entered.resolve();
						await gate.promise;
					};
					if (event === "session_stop") pi.on("session_stop", hold);
					else pi.on("session_before_compact", hold);
				},
				h.dir,
				h.eventBus,
				new ExtensionRuntime(),
			),
		);
		return { entered: entered.promise, release: () => gate.resolve() };
	}

	/** Presses Esc and waits until it reached the session: the terminal holds a lone Esc back for a moment. */
	async function pressEsc(): Promise<void> {
		const abort = vi.spyOn(h.session, "abort");
		h.term.press("escape");
		await h.term.waitFor(() => abort.mock.calls.length > 0);
	}

	/** Registers `/skill:foo`. */
	async function addSkill(): Promise<void> {
		const filePath = path.join(h.dir, "SKILL.md");
		await Bun.write(filePath, "Do foo.");
		h.mode.skillCommands.set("skill:foo", {
			name: "foo",
			description: "Does foo",
			filePath,
			baseDir: h.dir,
			source: "test",
		});
	}

	async function idle(): Promise<void> {
		await h.term.waitFor(() => !h.session.isRunActive && !h.session.isStreaming);
		await h.term.settle();
	}

	describe.each(["", "my draft"])("with the draft %p", draft => {
		const returned = joined("first aside", "second aside", draft);

		it.each(["/new", "/fork", "resume"])("on %s", async how => {
			const manager = h.session.sessionManager;
			await manager.ensureOnDisk();
			const first = manager.getSessionFile()!;
			if (how === "resume") await h.mode.handleNewCommand();
			await working();
			await ask(draft);
			const left = manager.getSessionId();
			if (how === "/new") await h.mode.handleNewCommand();
			else if (how === "/fork") await h.mode.handleForkCommand();
			else await h.mode.handleResumeSession(first);
			await h.term.settle();
			expect(manager.getSessionId()).not.toBe(left);
			expect(h.mode.composer.text()).toBe(returned);
		});

		it("on /new, for one sent while an extension still decides about it", async () => {
			const asked = Promise.withResolvers<void>();
			const decision = Promise.withResolvers<{ cancel: boolean }>();
			extensions.push(
				await loadExtensionFromFactory(
					pi =>
						pi.on("session_before_switch", () => {
							asked.resolve();
							return decision.promise;
						}),
					h.dir,
					h.eventBus,
					new ExtensionRuntime(),
				),
			);
			await working();
			const switching = h.mode.handleNewCommand();
			await asked.promise;
			await ask(draft);
			decision.resolve({ cancel: false });
			await switching;
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(returned);
		});

		it("in the draft saved on quit", async () => {
			await working();
			await ask(draft);
			const save = vi.spyOn(h.session.sessionManager, "saveDraft");
			await teardown!(postmortem.Reason.SIGTERM);
			expect(save.mock.calls).toEqual([[returned]]);
		});

		it("when Esc ends a run that only waits for a background job", async () => {
			const job = Promise.withResolvers<string>();
			jobs.register("bash", "build", () => job.promise, { ownerId: "Main" });
			const { finish } = await working();
			await ask(draft);
			finish();
			await h.term.waitFor(() => !h.session.isStreaming && h.session.wakeSources !== undefined);
			const sent = vi.spyOn(h.session, "prompt");
			h.term.press("escape");
			await idle();
			expect(h.mode.composer.text()).toBe(returned);
			expect(sent).not.toHaveBeenCalled();
			job.resolve("done");
		});

		it("when Esc comes after the last message, while a session_stop hook keeps the run open", async () => {
			const hook = await heldHook("session_stop");
			const { finish } = await working();
			await ask(draft);
			finish();
			await hook.entered;
			const sent = vi.spyOn(h.session, "prompt");
			await pressEsc();
			hook.release();
			await idle();
			expect(h.mode.composer.text()).toBe(returned);
			expect(sent).not.toHaveBeenCalled();

			// The next run neither returns nor sends them again, and its own asides go to the agent.
			h.mode.composer.setText("");
			const next = await working();
			await ask("", ["third aside"]);
			next.finish();
			await h.term.waitFor(() => sent.mock.calls.length === 2);
			await h.term.settle();
			expect(sent.mock.calls.map(([text]) => text)).toEqual(["Long task", "third aside"]);
			expect(h.mode.composer.text()).toBe("");
		});

		it.each(["stopped", "refused"])("when the turn being prepared is %s", async how => {
			const setup = heldSetup();
			const prompted = h.session.prompt("Long task").catch(() => {});
			await setup.entered();
			await ask(draft);
			const stopped = how === "stopped" ? h.session.abort({ reason: USER_INTERRUPT_LABEL }) : undefined;
			setup.answer(undefined);
			await stopped;
			await prompted;
			await h.term.settle();
			// The dropped prompt itself returns only to an empty prompt.
			expect(h.mode.composer.text()).toBe(joined(draft ? "" : "Long task", returned));
		});

		it.each(["/new", "/fork", "a fork from a message"])("when %s drops the turn being prepared", async how => {
			await h.session.sessionManager.ensureOnDisk();
			mainReply = Promise.resolve({ content: ["Done."] });
			await h.session.prompt("Long task");
			await idle();
			mainReply = undefined;
			const user = h.session.messages.find(message => message.role === "user")!;
			const left = h.session.sessionManager.getSessionId();
			const setup = heldSetup();
			const prompted = h.session.prompt("Next task").catch(() => {});
			await setup.entered();
			await ask(draft);
			const abort = vi.spyOn(h.session, "abort");
			const leaving =
				how === "/new"
					? h.mode.handleNewCommand()
					: how === "/fork"
						? h.mode.handleForkCommand()
						: new SelectorController(h.mode).runTurnAction("fork", { role: "user", at: user.timestamp });
			await h.term.waitFor(() => abort.mock.calls.length > 0);
			setup.answer(undefined);
			await prompted;
			await leaving;
			await h.term.settle();
			expect(h.session.sessionManager.getSessionId()).not.toBe(left);
			// The dropped prompt itself returns only to an empty prompt.
			expect(h.mode.composer.text()).toBe(joined(draft ? "" : "Next task", returned));
		});

		it.each(["stopped", "refused"])("when the skill turn being prepared is %s", async how => {
			await addSkill();
			const setup = heldSetup();
			const text = "/skill:foo now";
			const prompted = h.mode.composer.onSubmit?.(text, [text]);
			await setup.entered();
			await ask(draft);
			const stopped = how === "stopped" ? h.session.abort({ reason: USER_INTERRUPT_LABEL }) : undefined;
			setup.answer(undefined);
			await stopped;
			await prompted;
			await h.term.settle();
			// Only a refused skill prompt returns.
			expect(h.mode.composer.text()).toBe(joined(how === "refused" ? text : "", returned));
		});

		it("behind the prompt when Esc withdraws a turn without output", async () => {
			await working();
			await ask(draft);
			expect(h.mode.restoreUnstartedTurn()).toBe(true);
			await h.term.waitFor(() => h.mode.composer.text().startsWith("Long task"));
			expect(h.mode.composer.text()).toBe(`Long task\n${returned}`);
		});

		it("for one whose text the session obfuscates, when its request is refused", async () => {
			const { finish } = await working();
			// Enter replaces a secret it knows; this is the text of one the session learned about later.
			const text = `use ${secret}`;
			expect(await h.mode.askBtwWhileWorking({ question: text, draft: { text } })).toBe(true);
			await h.term.waitFor(() => sideCalls === 1);
			h.mode.composer.setText(draft);
			const setup = heldSetup();
			finish();
			await setup.entered();
			setup.answer(undefined);
			await idle();
			expect(h.mode.composer.text()).toBe(joined(text, draft));
		});

		it("when the agent refuses the request an aside made", async () => {
			await working();
			vi.spyOn(h.session, "promptCustomMessage").mockRejectedValue(new Error("refused"));
			const answer = Promise.withResolvers<MockResponse>();
			sideReply = answer.promise;
			await ask(draft, ["do this too"]);
			answer.resolve({ content: ["<inject>Do this too.</inject>"] });
			await h.term.waitFor(() => h.mode.composer.text().includes("do this too"));
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(joined("do this too", draft));
		});
	});

	it("once when a job started by the hook resumes the run after Esc", async () => {
		const hook = await heldHook("session_stop");
		const { finish } = await working();
		await ask("my draft");
		finish();
		await hook.entered;
		const job = Promise.withResolvers<string>();
		jobs.register("bash", "build", () => job.promise, { ownerId: "Main" });
		const sent = vi.spyOn(h.session, "prompt");
		await pressEsc();
		hook.release();
		await h.term.waitFor(() => !h.session.isStreaming && h.session.wakeSources !== undefined);
		await h.term.settle();
		expect(h.session.isRunActive).toBe(true);
		expect(h.mode.composer.text()).toBe(joined("first aside", "second aside", "my draft"));

		// The job's result still wakes the agent, and an aside sent to that turn is not a stopped one.
		const next = Promise.withResolvers<MockResponse>();
		mainReply = next.promise;
		job.resolve("done");
		await h.term.waitFor(() => h.session.agent.state.isStreaming);
		await ask("my draft", ["third aside"]);
		mainReply = undefined;
		next.resolve({ content: ["Done."] });
		await h.term.waitFor(() => sent.mock.calls.length === 1);
		await h.term.settle();
		expect(sent.mock.calls.map(([text]) => text)).toEqual(["third aside"]);
		expect(h.mode.composer.text()).toBe("my draft");
	});

	it("when Esc cancels the compaction after the last message", async () => {
		const hook = await heldHook("session_before_compact");
		const reply = Promise.withResolvers<MockResponse>();
		mainReply = reply.promise;
		void h.session.prompt("Long task").catch(() => {});
		await h.term.waitFor(() => h.session.isRunActive);
		await ask("my draft");
		reply.resolve({ content: ["Done."], usage: { input: 199_000, output: 10, totalTokens: 199_010 } });
		await hook.entered;
		const sent = vi.spyOn(h.session, "prompt");
		const cancel = vi.spyOn(h.session, "abortCompaction");
		h.term.press("escape");
		await h.term.waitFor(() => cancel.mock.calls.length > 0);
		hook.release();
		await idle();
		expect(h.mode.composer.text()).toBe(joined("first aside", "second aside", "my draft"));
		expect(sent).not.toHaveBeenCalled();
	});

	it("when a fork from a message stops a run past its last message", async () => {
		await h.session.sessionManager.ensureOnDisk();
		const hook = await heldHook("session_stop");
		const { finish } = await working();
		await ask("my draft");
		finish();
		await hook.entered;
		const sent = vi.spyOn(h.session, "prompt");
		const abort = vi.spyOn(h.session, "abort");
		const left = h.session.sessionManager.getSessionId();
		const user = h.session.messages.find(message => message.role === "user")!;
		const forking = new SelectorController(h.mode).runTurnAction("fork", { role: "user", at: user.timestamp });
		await h.term.waitFor(() => abort.mock.calls.length > 0);
		hook.release();
		await forking;
		await idle();
		expect(h.session.sessionManager.getSessionId()).not.toBe(left);
		expect(h.mode.composer.text()).toBe(joined("first aside", "second aside", "my draft"));
		expect(sent).not.toHaveBeenCalled();
	});

	it("but stay with the turn whose setup they were sent in, once it starts", async () => {
		const setup = heldSetup();
		const reply = Promise.withResolvers<MockResponse>();
		mainReply = reply.promise;
		void h.session.prompt("Long task").catch(() => {});
		await setup.entered();
		await ask("my draft");
		const sent = vi.spyOn(h.session, "prompt");
		setup.answer("test-key");
		await h.term.waitFor(() => h.session.isRunActive);
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("my draft");
		mainReply = undefined;
		reply.resolve({ content: ["Done."] });
		await h.term.waitFor(() => sent.mock.calls.length === 2);
		await h.term.settle();
		expect(sent.mock.calls.map(([text]) => text)).toEqual(["first aside", "second aside"]);
		expect(h.mode.composer.text()).toBe("my draft");
	});

	it("but go to the agent when a slow session_stop hook ends without Esc", async () => {
		const hook = await heldHook("session_stop");
		const { finish } = await working();
		await ask("my draft");
		finish();
		await hook.entered;
		const sent = vi.spyOn(h.session, "prompt");
		hook.release();
		await h.term.waitFor(() => sent.mock.calls.length === 2);
		await h.term.settle();
		expect(sent.mock.calls.map(([text]) => text)).toEqual(["first aside", "second aside"]);
		expect(h.mode.composer.text()).toBe("my draft");
	});

	it("but go to the agent when the stop only hurried a queued message along", async () => {
		await working();
		await ask("my draft");
		await h.session.steer("Do this now");
		const next = Promise.withResolvers<MockResponse>();
		mainReply = next.promise;
		await h.session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
		await h.term.waitFor(() => h.session.agent.state.isStreaming);
		const sent = vi.spyOn(h.session, "prompt");
		mainReply = undefined;
		next.resolve({ content: ["Done."] });
		await h.term.waitFor(() => sent.mock.calls.length === 2);
		await h.term.settle();
		expect(sent.mock.calls.map(([text]) => text)).toEqual(["first aside", "second aside"]);
		expect(h.mode.composer.text()).toBe("my draft");
	});

	it("for the first of two with the same text, when only its request is refused", async () => {
		const { finish } = await working();
		await ask("", ["any update?", "any update?"]);
		const setup = heldSetup();
		finish();
		await setup.entered();
		await h.term.waitFor(() => h.session.agent.peekSteeringQueue().length === 1);
		setup.answer(undefined);
		// The second one stays queued, and starts the next turn.
		await h.term.waitFor(() => h.session.isRunActive);
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("any update?");
	});

	it("when a skill turn is sent again by retry", async () => {
		await addSkill();
		const text = "/skill:foo now";
		const skills = () =>
			h.session.messages.filter(
				message => message.role === "custom" && message.customType === SKILL_PROMPT_MESSAGE_TYPE,
			);
		const answers = () => h.session.messages.filter(message => message.role === "assistant");
		const step = Promise.withResolvers<MockResponse>();
		mainReply = step.promise;
		void h.mode.composer.onSubmit?.(text, [text]);
		await h.term.waitFor(() => h.session.isRunActive && skills().length === 1);
		// A finished step gives the turn an answer to pick Retry on; the next one stays open.
		mainReply = undefined;
		step.resolve({ content: [{ type: "toolCall", name: "missing", arguments: {} }] });
		await h.term.waitFor(() => h.session.messages.some(message => message.role === "toolResult"));
		await ask("");
		const sent = vi.spyOn(h.session, "promptCustomMessage");
		await new SelectorController(h.mode).runTurnAction("retry", { role: "assistant", at: answers()[0]!.timestamp });
		await h.term.waitFor(() => sent.mock.calls.length > 0);
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(joined("first aside", "second aside"));
		expect(sent).toHaveBeenCalledTimes(1);
	});

	it.each(["edit", "retry"] as const)("behind the prompt on %s", async turn => {
		await working();
		await ask(turn === "edit" ? "my draft" : "");
		const users = () => h.session.messages.filter(message => message.role === "user");
		await h.term.waitFor(() => users().length === 1);
		const sent = vi.spyOn(h.session, "prompt");
		await new SelectorController(h.mode).runTurnAction(turn, { role: "user", at: users()[0]!.timestamp });
		await h.term.waitFor(() => turn === "edit" || sent.mock.calls.length > 0);
		expect(h.mode.composer.text()).toBe(joined(turn === "edit" ? "Long task" : "", "first aside", "second aside"));
		expect(sent.mock.calls.map(([text]) => text)).toEqual(turn === "edit" ? [] : ["Long task"]);
	});

	it.each(["/tree", "/rewind"])(
		"behind the prompt when %s is picked again after its summary is cancelled",
		async how => {
			const shows = (text: string) => (screen: string[]) => screen.some(line => line.includes(text));
			const rewound = vi.spyOn(h.session, "navigateTree");
			await working();
			await ask("my draft");
			await h.term.waitFor(() => h.session.messages.some(message => message.role === "user"));
			if (how === "/tree") {
				await h.mode.showTreeSelector();
				await h.term.waitFor(shows("Session Tree"));
				// Cancelled like a provider's request: an aborted delay ends as aborted.
				sideReply = Promise.resolve({ content: ["Summary"], delayMs: 60_000 });
				// press() sends Shift+Enter as a plain Enter here: the terminal has no Kitty keyboard mode on.
				h.term.feed("\x1b[13;2u");
				await h.term.waitFor(shows("Summarizing branch"));
				await h.term.waitFor(() => sideReply === undefined);
				h.session.abortBranchSummary();
				await h.term.waitFor(shows("Session Tree"));
				// It reopens on the reply the stop cut off, one below the prompt.
				h.term.press("up");
			} else {
				cfgBranchSummaryEnabled.set(settings, true);
				await h.mode.showUserMessageSelector();
				await h.term.waitFor(shows("rewind"));
				h.term.press("enter");
				await h.term.waitFor(shows("Summarize branch?"));
				h.term.press("escape");
				await h.term.waitFor(shows("rewind"));
				cfgBranchSummaryEnabled.set(settings, false);
			}
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(joined("first aside", "second aside", "my draft"));
			const before = rewound.mock.calls.length;
			h.term.press("enter");
			await h.term.waitFor(
				() => rewound.mock.calls.length > before && h.mode.composer.text().startsWith("Long task"),
			);
			expect(h.mode.composer.text()).toBe(joined("Long task", "first aside", "second aside"));
		},
	);
});

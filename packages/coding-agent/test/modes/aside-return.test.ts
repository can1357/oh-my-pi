import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { cfgBareSlashCommands, cfgSteeringTarget } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import {
	cfgBranchSummaryEnabled,
	cfgCompactionEnabled,
	cfgCompactionKeepRecentTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import {
	BTW_INJECT_MESSAGE_TYPE,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import * as ternPane from "@oh-my-pi/pi-coding-agent/tools/browser/tern/kind";
import { getProjectDir, postmortem, setProjectDir } from "@oh-my-pi/pi-utils";
import { legacyTextToRichText } from "../../src/atoms";
import { restoreDetachedDraft } from "../../src/slash-commands/helpers/draft";
import { initTheme } from "../../src/ui/theme/service";
import { createModeHarness, type ModeHarness } from "../helpers/tcodingagen19";
import { withEnv } from "../helpers/Ucodingagen4";
import { startFakeDaemon } from "../tools/tern-fake-daemon";

/** `steeringTarget: aside` in a real interactive session: main's turn and every side turn stay open until told. */
describe("undecided asides return to the prompt once", () => {
	const secret = "hunter2-very-secret-value";
	let h: ModeHarness;
	let teardown: ((reason: postmortem.Reason) => void | Promise<void>) | undefined;
	let sideCalls = 0;
	let extensions: Extension[];
	/** Main's next answer, for a test that ends its turn; the request that reads it uses it up. */
	let mainReply: Promise<MockResponse> | undefined;
	/** The next side turn's answer, for a test that needs one. */
	let sideReply: Promise<MockResponse> | undefined;
	let jobs: AsyncJobManager;
	/** The messages of each of main's requests, as JSON. */
	let mainRequests: string[];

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
		mainRequests = [];
		const register = postmortem.register;
		vi.spyOn(postmortem, "register").mockImplementation((id, callback) => {
			if (id === "session-teardown") teardown = callback;
			return register(id, callback);
		});
		jobs = new AsyncJobManager({});
		const live = createMockModel({
			handler: (context, options) => {
				mainRequests.push(JSON.stringify(context.messages));
				const reply = mainReply;
				mainReply = undefined;
				return reply ?? hang(context, options);
			},
		});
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

	/**
	 * Sends `asides` (the first one answering, the others queued behind it), then types `draft`. They skip Enter's
	 * wait for a second one, a real 400 ms each, which has its own tests.
	 */
	async function ask(draft: string, asides: readonly string[] = ["first aside", "second aside"]): Promise<void> {
		const calls = sideCalls;
		for (const text of asides) {
			expect(await h.mode.askBtwWhileWorking({ question: text, draft: { text, richText: [text] } })).toBe(true);
		}
		await h.term.waitFor(() => sideCalls > calls);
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
		const before = abort.mock.calls.length;
		h.term.press("escape");
		await h.term.waitFor(() => abort.mock.calls.length > before);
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

	/** Whether `message` is a request a side turn sent to main. */
	const isRequest = (message: AgentMessage): boolean =>
		message.role === "custom" && message.customType === BTW_INJECT_MESSAGE_TYPE;

	/** Leaves the session (`resume` to the one in `file`) or quits; the draft it leaves. */
	async function leave(how: string, file?: string): Promise<string> {
		if (how === "quit") {
			const save = vi.spyOn(h.session.sessionManager, "saveDraft");
			await teardown!(postmortem.Reason.SIGTERM);
			expect(save).toHaveBeenCalledTimes(1);
			return save.mock.calls[0]![0];
		}
		const left = h.session.sessionManager.getSessionId();
		if (how === "resume") await h.mode.handleResumeSession(file!);
		else await h.mode.handleNewCommand();
		await h.term.settle();
		expect(h.session.sessionManager.getSessionId()).not.toBe(left);
		return h.mode.composer.text();
	}

	/** Puts omp in a pane of a Tern that opens forks. */
	async function startFakeTern() {
		const daemon = await startFakeDaemon(() => ({ ok: {} }), {
			welcome: { ops: ["browser", "fork"] },
			fork: () => ({ ok: { block: 9 } }),
		});
		vi.spyOn(ternPane, "resolveTernPane").mockReturnValue({ socketPath: daemon.socketPath, pane: 5 });
		return { forks: daemon.forks, [Symbol.asyncDispose]: () => daemon.close() };
	}

	async function idle(): Promise<void> {
		await h.term.waitFor(() => !h.session.isRunActive && !h.session.isStreaming);
		await h.term.settle();
	}

	it("behind a prompt dropped in its setup, when /new finds the composer empty", async () => {
		const setup = heldSetup();
		const prompted = h.session.prompt("Next task").catch(() => {});
		await setup.entered();
		await ask("");
		const abort = vi.spyOn(h.session, "abort");
		const leaving = h.mode.handleNewCommand();
		await h.term.waitFor(() => abort.mock.calls.length > 0);
		setup.answer(undefined);
		await prompted;
		await leaving;
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(joined("Next task", "first aside", "second aside"));
	});

	describe("in front of the draft", () => {
		const draft = "my draft";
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
			// The dropped prompt itself returns only to an empty composer.
			expect(h.mode.composer.text()).toBe(returned);
		});

		it.each(["/new", "/fork", "a fork from a message"])("when %s drops the turn being prepared", async how => {
			await h.session.sessionManager.ensureOnDisk();
			mainReply = Promise.resolve({ content: ["Done."] });
			await h.session.prompt("Long task");
			await idle();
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
			// The dropped prompt itself returns only to an empty composer.
			expect(h.mode.composer.text()).toBe(returned);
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

		it.each(["/new", "quit"])("on %s, for a request the agent refused and nobody retried", async how => {
			await working();
			vi.spyOn(h.session, "promptCustomMessage").mockRejectedValue(new Error("refused"));
			const answer = Promise.withResolvers<MockResponse>();
			sideReply = answer.promise;
			await ask(draft, ["do this too"]);
			answer.resolve({ content: ["<inject>Do this too.</inject>"] });
			await h.term.waitFor(() => h.term.screen().join("\n").includes("Retry steer"));
			await h.term.settle();
			// Its card offers the retry meanwhile.
			expect(h.mode.composer.text()).toBe(draft);
			const save = vi.spyOn(h.session.sessionManager, "saveDraft");
			if (how === "/new") await h.mode.handleNewCommand();
			else await teardown!(postmortem.Reason.SIGTERM);
			await h.term.settle();
			if (how === "/new") expect(h.mode.composer.text()).toBe(joined("do this too", draft));
			else expect(save.mock.calls).toEqual([[joined("do this too", draft)]]);
		});

		it("on a stop, for one still waiting for a second Enter", async () => {
			await working();
			await ask("", ["first aside"]);
			const held = h.mode.composer.onSubmit?.("second aside", ["second aside"]);
			await h.term.waitFor(() => /second aside[^]*Enter again to steer/.test(h.term.screen().join("\n")));
			h.mode.composer.setText(draft);
			await h.session.abort({ reason: USER_INTERRUPT_LABEL });
			await held;
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(returned);
		});
	});

	it("but not one whose refused request was retried and taken", async () => {
		const { finish } = await working();
		const send = vi.spyOn(h.session, "promptCustomMessage").mockRejectedValueOnce(new Error("refused"));
		sideReply = Promise.resolve({ content: ["<inject>Do this too.</inject>"] });
		await ask("my draft", ["do this too"]);
		await h.term.waitFor(() => h.term.screen().join("\n").includes("Retry steer"));
		expect(h.mode.handleBtwInjectKey()).toBe(true);
		await h.term.waitFor(() => h.session.agent.peekSteeringQueue().length === 1);
		expect(send).toHaveBeenCalledTimes(2);
		finish();
		await h.term.waitFor(() => h.session.messages.some(isRequest));
		await h.mode.handleNewCommand();
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("my draft");
	});

	it.each(["/new", "resume", "quit"])("on %s, for a request still on the agent's queue", async how => {
		const manager = h.session.sessionManager;
		await manager.ensureOnDisk();
		const first = manager.getSessionFile()!;
		if (how === "resume") await h.mode.handleNewCommand();
		await working();
		sideReply = Promise.resolve({ content: ["<inject>Do this too.</inject>"] });
		await ask("my draft", ["do this too"]);
		await h.term.waitFor(() => h.session.agent.peekSteeringQueue().length === 1);
		expect(await leave(how, first)).toBe(joined("do this too", "my draft"));
	});

	it("once when the queue is taken back to the prompt before /new", async () => {
		const { finish } = await working();
		await ask("", ["first aside", "second aside"]);
		const setup = heldSetup();
		finish();
		await setup.entered();
		await h.term.waitFor(() => h.session.agent.peekSteeringQueue().length === 1);
		const { steering } = h.session.clearQueue();
		expect(steering.map(({ text }) => text)).toEqual(["second aside"]);
		h.mode.composer.setText("second aside");
		await h.term.settle();
		await h.mode.handleNewCommand();
		setup.answer(undefined);
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(joined("first aside", "second aside"));
	});

	it.each(["/new", "resume", "quit"])(
		"on %s, when the finished run handed them over and the first one's turn is being prepared",
		async how => {
			const manager = h.session.sessionManager;
			await manager.ensureOnDisk();
			const first = manager.getSessionFile()!;
			if (how === "resume") await h.mode.handleNewCommand();
			const { finish } = await working();
			await ask("my draft", ["first aside", "second aside", "third aside"]);
			const setup = heldSetup();
			finish();
			await setup.entered();
			await h.term.waitFor(() => h.session.agent.peekSteeringQueue().length === 2);
			const returned = joined("first aside", "second aside", "third aside", "my draft");
			expect(await leave(how, first)).toBe(returned);
			// The setup goes on after the session is gone: it neither sends the message nor returns it again.
			setup.answer("test-key");
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(returned);
			expect(JSON.stringify(h.session.messages)).not.toContain("aside");
		},
	);

	it("behind the prompt on edit, when the finished run handed them over and the first one's turn is being prepared", async () => {
		const { finish } = await working();
		await ask("");
		const setup = heldSetup();
		finish();
		await setup.entered();
		await h.term.waitFor(() => h.session.agent.peekSteeringQueue().length === 1);
		const user = h.session.messages.find(message => message.role === "user")!;
		const edited = new SelectorController(h.mode).runTurnAction("edit", { role: "user", at: user.timestamp });
		setup.answer("test-key");
		await edited;
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(joined("Long task", "first aside", "second aside"));
		expect(h.session.agent.peekSteeringQueue()).toEqual([]);
	});

	it.each(["/new", "quit"])("on %s, for a request whose own turn is being prepared", async how => {
		const job = Promise.withResolvers<string>();
		jobs.register("bash", "build", () => job.promise, { ownerId: "Main" });
		const { finish } = await working();
		const answer = Promise.withResolvers<MockResponse>();
		sideReply = answer.promise;
		await ask("my draft", ["do this too"]);
		finish();
		await h.term.waitFor(() => !h.session.isStreaming && h.session.wakeSources !== undefined);
		const setup = heldSetup();
		answer.resolve({ content: ["<inject>Do this too.</inject>"] });
		await setup.entered();
		const failed = vi.spyOn(h.mode, "showError");
		const returned = joined("do this too", "my draft");
		// The key arrives only once the session is gone.
		expect(await leave(how)).toBe(returned);
		setup.answer("test-key");
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(returned);
		expect(h.session.messages.some(isRequest)).toBe(false);
		expect(failed).not.toHaveBeenCalled();
		job.resolve("done");
	});

	it("on /new, for a side turn still starting while the run goes on", async () => {
		await working();
		const disk = Promise.withResolvers<void>();
		const start = vi.spyOn(h.session.sessionManager, "ensureOnDisk").mockImplementationOnce(() => disk.promise);
		void h.mode.askBtwWhileWorking({ question: "first aside", draft: { text: "first aside" } });
		await h.term.waitFor(() => start.mock.calls.length > 0);
		void h.mode.askBtwWhileWorking({ question: "second aside", draft: { text: "second aside" } });
		h.mode.composer.setText("my draft");
		const leaving = leave("/new");
		disk.resolve();
		expect(await leaving).toBe(joined("first aside", "second aside", "my draft"));
	});

	it("but not one sent in the new session while the old one's side turn is still being saved", async () => {
		const manager = h.session.sessionManager;
		await manager.ensureOnDisk();
		const first = manager.getSessionFile()!;
		await h.mode.handleNewCommand();
		await working();
		await ask("");
		const saved = Promise.withResolvers<void>();
		const upsert = BtwHistoryStore.prototype.upsert;
		vi.spyOn(BtwHistoryStore.prototype, "upsert").mockImplementationOnce(async function (
			this: BtwHistoryStore,
			record,
		) {
			await saved.promise;
			await upsert.call(this, record);
		});
		expect(await leave("resume", first)).toBe(joined("first aside", "second aside"));
		h.mode.composer.setText("");
		await working();
		void h.mode.askBtwWhileWorking({ question: "third aside", draft: { text: "third aside" } });
		saved.resolve();
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("");
	});

	it("on /delete, without writing the stopped side turn into the deleted session's files", async () => {
		const manager = h.session.sessionManager;
		await manager.ensureOnDisk();
		const artifacts = manager.getArtifactsDir()!;
		await working();
		await ask("my draft");
		await h.mode.handleDeleteCommand();
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(joined("first aside", "second aside", "my draft"));
		expect(await fs.exists(artifacts)).toBe(false);
	});

	/** The entry of the prompt main works on, once recorded. */
	async function promptEntryId(): Promise<string> {
		await h.term.waitFor(() => h.session.messages.some(message => message.role === "user"));
		const branch = h.session.sessionManager.getBranch();
		return branch.find(entry => entry.type === "message" && entry.message.role === "user")!.id;
	}

	it("behind the prompt an extension command branches from", async () => {
		await working();
		await ask("");
		const prompt = await promptEntryId();
		const manager = h.session.sessionManager;
		const left = manager.getSessionId();
		const context = h.session.extensionRunner!.createCommandContext();
		expect(await context.branch(prompt)).toEqual({ cancelled: false });
		await h.term.settle();
		expect(manager.getSessionId()).not.toBe(left);
		expect(h.mode.composer.text()).toBe(joined("Long task", "first aside", "second aside"));
	});

	it("with one sent once an extension command's branch has its new session but is not done yet", async () => {
		await working();
		await ask("");
		const prompt = await promptEntryId();
		const manager = h.session.sessionManager;
		const left = manager.getSessionId();
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const load = SessionSecrets.prototype.load;
		vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (this: SessionSecrets, ...args) {
			entered.resolve();
			await gate.promise;
			await load.apply(this, args);
		});
		const branching = h.session.extensionRunner!.createCommandContext().branch(prompt);
		await entered.promise;
		expect(manager.getSessionId()).not.toBe(left);
		expect(h.session.isStreaming).toBe(true);
		await h.mode.askBtwWhileWorking({ question: "third aside", draft: { text: "third aside" } });
		gate.resolve();
		expect(await branching).toEqual({ cancelled: false });
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(joined("Long task", "first aside", "second aside", "third aside"));
	});

	describe("held for a second Enter while an extension command's branch has its new session but is not done yet", () => {
		/** Keeps each message held for a second Enter until its function, in the order they were sent, is called. */
		function heldTimers(): (() => void)[] {
			const ends: (() => void)[] = [];
			const sleep = Bun.sleep.bind(Bun);
			vi.spyOn(Bun, "sleep").mockImplementation(ms => {
				if (ms !== 400) return sleep(ms);
				const { promise, resolve } = Promise.withResolvers<void>();
				ends.push(resolve);
				return promise;
			});
			return ends;
		}

		/** Branches from the prompt and stops in that window; `finish` completes the branch. */
		async function branchWindow(): Promise<{ finish: () => Promise<void> }> {
			const prompt = await promptEntryId();
			const manager = h.session.sessionManager;
			const left = manager.getSessionId();
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const load = SessionSecrets.prototype.load;
			vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (
				this: SessionSecrets,
				...args
			) {
				entered.resolve();
				await gate.promise;
				await load.apply(this, args);
			});
			const branching = h.session.extensionRunner!.createCommandContext().branch(prompt);
			await entered.promise;
			expect(manager.getSessionId()).not.toBe(left);
			return {
				finish: async () => {
					gate.resolve();
					expect(await branching).toEqual({ cancelled: false });
					await h.term.settle();
				},
			};
		}

		it.each([
			["runs out", "", []],
			["runs out", "my draft", ["first aside", "second aside"]],
			["ends with a second Enter", "", []],
			["ends with a second Enter", "my draft", ["first aside", "second aside"]],
		] as const)("which %s, with the draft %p and %j before it", async (end, draft, asides) => {
			await working();
			if (asides.length > 0) await ask("", asides);
			const ends = heldTimers();
			const enteredAt = Date.now();
			const { sent } = await hold();
			const { finish } = await branchWindow();
			h.mode.composer.setText(draft);
			if (end === "ends with a second Enter") {
				const now = vi.spyOn(Date, "now").mockReturnValue(enteredAt);
				await h.mode.composer.onSubmit?.("", []);
				now.mockRestore();
			} else ends[0]!();
			await sent;
			const returned = [...asides, "held note", draft];
			expect(h.mode.composer.text()).toBe(joined(...returned));
			await finish();
			expect(h.mode.composer.text()).toBe(joined("Long task", ...returned));
			expect(JSON.stringify(mainRequests)).not.toContain("held note");
			expect(h.session.agent.hasQueuedMessages()).toBe(false);
		});

		it("together with one held after it", async () => {
			await working();
			const ends = heldTimers();
			const { sent } = await hold();
			const later = Promise.resolve(h.mode.composer.onSubmit?.("later note", ["later note"]));
			await h.term.waitFor(() => ends.length === 2);
			await h.term.waitFor(() => h.term.screen().join("\n").includes("later note"));
			const { finish } = await branchWindow();
			ends[0]!();
			await sent;
			await later;
			expect(h.mode.composer.text()).toBe(joined("held note", "later note"));
			ends[1]!();
			await finish();
			expect(h.mode.composer.text()).toBe(joined("Long task", "held note", "later note"));
		});

		it("without taking back one sent in the new session since", async () => {
			await working();
			const ends = heldTimers();
			const { sent } = await hold();
			const { finish } = await branchWindow();
			await h.mode.askBtwWhileWorking({ question: "new aside", draft: { text: "new aside" } });
			ends[0]!();
			await sent;
			await h.term.settle();
			expect(h.mode.composer.text()).toBe("held note");
			await finish();
			expect(h.mode.composer.text()).toBe(joined("Long task", "held note", "new aside"));
		});
	});

	it("behind the prompt an extension command branches from once it has stopped the agent", async () => {
		await working();
		await ask("");
		const prompt = await promptEntryId();
		const context = h.session.extensionRunner!.createCommandContext();
		context.abort();
		await idle();
		expect(h.mode.composer.text()).toBe(joined("first aside", "second aside"));
		await context.branch(prompt);
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(joined("Long task", "first aside", "second aside"));
	});

	it.each(["edited", "deleted and undone", "replaced by a recalled prompt", "sent and recalled", "cleared"])(
		"behind the prompt an extension command branches from while the draft still goes back to them, once it was %s",
		async how => {
			const { composer } = h.mode;
			await working();
			await ask("");
			const prompt = await promptEntryId();
			const context = h.session.extensionRunner!.createCommandContext();
			context.abort();
			await idle();
			expect(composer.text()).toBe(joined("first aside", "second aside"));
			if (how === "deleted and undone") {
				composer.setText("");
				composer.insertText("typed");
				composer.undo();
				composer.undo();
			} else if (how === "replaced by a recalled prompt") {
				composer.addToHistory("old prompt");
				// Vim's `k` off the first line recalls over a draft.
				composer.setVimStartMode("normal");
				composer.setVim(true);
				composer.setCursor(0);
				h.term.press("k");
				await h.term.waitFor(() => composer.text() === "old prompt");
			} else if (how === "sent and recalled") {
				composer.onSubmit = text => composer.addToHistory(text);
				composer.submit();
				expect(composer.text()).toBe("");
				h.term.press("up");
				await h.term.waitFor(() => composer.text() === joined("first aside", "second aside"));
			} else {
				if (how === "cleared") composer.clearDraft();
				composer.insertText(" please");
			}
			await context.branch(prompt);
			await h.term.settle();
			expect(composer.text()).toBe(
				how === "edited"
					? joined("Long task", "first aside", "second aside please")
					: how === "deleted and undone"
						? joined("Long task", "first aside", "second aside")
						: "Long task",
			);
		},
	);

	it("but a draft without any is replaced by the prompt an extension command branches from", async () => {
		mainReply = Promise.resolve({ content: ["Done."] });
		await h.session.prompt("Long task");
		await idle();
		const prompt = await promptEntryId();
		h.mode.composer.setText("my draft");
		await h.session.extensionRunner!.createCommandContext().branch(prompt);
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("Long task");
	});

	it.each(["/fork opens a Tern pane", "an extension cancels /new", "an extension cancels a resume"])(
		"but stay with the run when %s",
		async how => {
			const manager = h.session.sessionManager;
			await manager.ensureOnDisk();
			const first = manager.getSessionFile()!;
			if (how === "an extension cancels a resume") await h.mode.handleNewCommand();
			const { finish } = await working();
			await ask("my draft");
			const left = manager.getSessionId();
			const status = vi.spyOn(h.mode, "showStatus");
			if (how === "/fork opens a Tern pane") {
				await using tern = await startFakeTern();
				await h.mode.handleForkCommand();
				expect(tern.forks).toHaveLength(1);
			} else {
				const cancel = await loadExtensionFromFactory(
					pi => pi.on("session_before_switch", () => ({ cancel: true })),
					h.dir,
					h.eventBus,
					new ExtensionRuntime(),
				);
				extensions.push(cancel);
				if (how === "an extension cancels /new") await h.mode.handleNewCommand();
				else await h.mode.handleResumeSession(first);
			}
			await h.term.settle();
			expect(manager.getSessionId()).toBe(left);
			expect(h.mode.composer.text()).toBe("my draft");
			expect(status.mock.calls.filter(([text]) => text.includes("The agent stopped"))).toEqual([]);
			const sent = vi.spyOn(h.session, "prompt");
			finish();
			await h.term.waitFor(() => sent.mock.calls.length === 2);
			await h.term.settle();
			expect(sent.mock.calls.map(([text]) => text)).toEqual(["first aside", "second aside"]);
			expect(h.mode.composer.text()).toBe("my draft");
		},
	);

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
		next.resolve({ content: ["Done."] });
		await h.term.waitFor(() => sent.mock.calls.length === 1);
		await h.term.settle();
		expect(sent.mock.calls.map(([text]) => text)).toEqual(["third aside"]);
		expect(h.mode.composer.text()).toBe("my draft");
	});

	describe("while the run waits for a background job", () => {
		const returned = joined("first aside", "second aside");
		let job: PromiseWithResolvers<string>;

		/** A run whose last message ended while a job it owns still works. */
		async function waiting(): Promise<void> {
			job = Promise.withResolvers<string>();
			jobs.register("bash", "build", () => job.promise, { ownerId: "Main" });
			mainReply = Promise.resolve({ content: ["Done."] });
			void h.session.prompt("Long task").catch(() => {});
			await h.term.waitFor(
				() => h.session.isRunActive && !h.session.isStreaming && h.session.wakeSources !== undefined,
			);
			expect(h.session.isRunActive).toBe(true);
		}

		/** Prepares the next turn, a typed prompt or a skill, and sends asides during its setup. */
		async function preparing(kind: string) {
			if (kind === "skill") await addSkill();
			const setup = heldSetup();
			const text = "/skill:foo now";
			const prompted =
				kind === "skill" ? h.mode.composer.onSubmit?.(text, [text]) : h.session.prompt("Next task").catch(() => {});
			await setup.entered();
			await ask("");
			const typed = vi.spyOn(h.session, "prompt");
			const custom = vi.spyOn(h.session, "promptCustomMessage");
			return {
				text: kind === "skill" ? text : "Next task",
				drop: async () => {
					setup.answer(undefined);
					await prompted;
				},
				start: () => setup.answer("test-key"),
				sent: () => [
					...typed.mock.calls.map(([text]) => text),
					...custom.mock.calls.map(([message]) => message.content),
				],
			};
		}

		/** The job's result starts a turn, which answers it. */
		async function wake(): Promise<void> {
			mainReply = Promise.resolve({ content: ["Build seen."] });
			job.resolve("done");
			await h.term.waitFor(() => JSON.stringify(h.session.messages).includes("Build seen."));
		}

		async function finishJob(): Promise<void> {
			await wake();
			await idle();
			await h.term.settle();
		}

		it.each([
			["prompt", 1],
			["prompt", 2],
			["skill", 1],
		])("when Esc stops the %s being prepared, pressed %d time(s)", async (kind, presses) => {
			await waiting();
			const next = await preparing(kind);
			for (let i = 0; i < presses; i++) await pressEsc();
			// On the stop itself, not once the setup has unwound.
			expect(h.mode.composer.text()).toBe(returned);
			await next.drop();
			await h.term.settle();
			const text = joined(kind === "skill" ? "" : next.text, returned);
			expect(h.mode.composer.text()).toBe(text);

			// The job still wakes the agent, unless the second Esc ended the wait too; the asides neither go nor return again.
			if (presses === 1) await finishJob();
			else {
				await idle();
				job.resolve("done");
				await h.term.settle();
				expect(h.session.isRunActive).toBe(false);
			}
			expect(next.sent()).toEqual([]);
			expect(h.mode.composer.text()).toBe(text);
		});

		it.each(["prompt", "skill"])("when the %s being prepared is refused", async kind => {
			await waiting();
			const next = await preparing(kind);
			await next.drop();
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(joined(next.text, returned));
			await finishJob();
			expect(next.sent()).toEqual([]);
			expect(h.mode.composer.text()).toBe(joined(next.text, returned));
		});

		it.each(["prompt", "skill"])("when the job finishes right after Esc, before the %s has unwound", async kind => {
			await waiting();
			const next = await preparing(kind);
			await pressEsc();
			// Its result waits for the setup to unwind, then wakes the agent.
			job.resolve("done");
			await h.term.settle();
			await next.drop();
			await finishJob();
			await h.term.settle();
			expect(next.sent()).toEqual([]);
			expect(h.mode.composer.text()).toBe(joined(kind === "skill" ? "" : next.text, returned));
		});

		it("when Esc cancels the wait before a retry", async () => {
			job = Promise.withResolvers<string>();
			jobs.register("bash", "build", () => job.promise, { ownerId: "Main" });
			const reply = Promise.withResolvers<MockResponse>();
			mainReply = reply.promise;
			void h.session.prompt("Long task").catch(() => {});
			await h.term.waitFor(() => h.session.agent.state.isStreaming);
			await ask("");
			const sent = vi.spyOn(h.session, "prompt");
			reply.resolve({ throw: new Error("503 service unavailable: overloaded_error") });
			await h.term.waitFor(() => h.session.isRetrying);
			const cancel = vi.spyOn(h.session, "abortRetry");
			h.term.press("escape");
			await h.term.waitFor(() => cancel.mock.calls.length > 0 && !h.session.isStreaming);
			await h.term.settle();
			expect(h.session.isRunActive).toBe(true);
			expect(h.mode.composer.text()).toBe(returned);
			await finishJob();
			expect(sent).not.toHaveBeenCalled();
			expect(h.mode.composer.text()).toBe(returned);
		});

		it("not at all when Esc cancels only a background compaction", async () => {
			job = Promise.withResolvers<string>();
			jobs.register("bash", "build", () => job.promise, { ownerId: "Main" });
			const { finish } = await working();
			await ask("");
			finish();
			await h.term.waitFor(() => !h.session.isStreaming && h.session.wakeSources !== undefined);
			const hook = await heldHook("session_before_compact");
			// Otherwise the session is too small to compact.
			cfgCompactionKeepRecentTokens.set(h.session.settings, 1);
			void h.mode.handleCompactCommand(undefined, "handoff");
			await hook.entered;
			expect(h.session.isBackgroundCompacting).toBe(true);
			const sent = vi.spyOn(h.session, "prompt");
			const cancel = vi.spyOn(h.session, "abortCompaction");
			h.term.press("escape");
			await h.term.waitFor(() => cancel.mock.calls.length > 0);
			hook.release();
			await h.term.settle();
			expect(h.mode.composer.text()).toBe("");
			await wake();
			await h.term.waitFor(() => sent.mock.calls.length === 2);
			expect(sent.mock.calls.map(([text]) => text)).toEqual(["first aside", "second aside"]);
			expect(h.mode.composer.text()).toBe("");
		});

		it("not at all when the prompt being prepared starts", async () => {
			await waiting();
			const next = await preparing("prompt");
			const reply = Promise.withResolvers<MockResponse>();
			mainReply = reply.promise;
			next.start();
			await h.term.waitFor(() => h.session.agent.state.isStreaming);
			await h.term.settle();
			expect(h.mode.composer.text()).toBe("");
			reply.resolve({ content: ["Done."] });
			await wake();
			await h.term.waitFor(() => next.sent().length === 2);
			expect(next.sent()).toEqual(["first aside", "second aside"]);
			expect(h.mode.composer.text()).toBe("");
		});

		it("not again when Esc stops the waiting run itself with no prompt in setup", async () => {
			await waiting();
			h.mode.composer.setText("my draft");
			await pressEsc();
			await idle();
			job.resolve("done");
			await h.term.settle();
			expect(h.session.isRunActive).toBe(false);
			expect(h.mode.composer.text()).toBe("my draft");
		});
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

	it("but stay with the turn when Esc cancels only the compaction in its setup", async () => {
		cfgCompactionEnabled.set(h.session.settings, false);
		mainReply = Promise.resolve({
			content: ["Done."],
			usage: { input: 199_000, output: 10, totalTokens: 199_010 },
		});
		await h.session.prompt("Long task");
		await idle();
		cfgCompactionEnabled.set(h.session.settings, true);
		const hook = await heldHook("session_before_compact");
		const reply = Promise.withResolvers<MockResponse>();
		mainReply = reply.promise;
		const setup = heldSetup();
		void h.session.prompt("Next task").catch(() => {});
		await setup.entered();
		await ask("my draft");
		setup.answer("test-key");
		await hook.entered;
		const sent = vi.spyOn(h.session, "prompt");
		const cancel = vi.spyOn(h.session, "abortCompaction");
		h.term.press("escape");
		await h.term.waitFor(() => cancel.mock.calls.length > 0);
		hook.release();
		await h.term.waitFor(() => h.session.agent.state.isStreaming);
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("my draft");
		cfgCompactionEnabled.set(h.session.settings, false);
		reply.resolve({ content: ["Done."] });
		await h.term.waitFor(() => sent.mock.calls.length === 2);
		await h.term.settle();
		expect(sent.mock.calls.map(([text]) => text)).toEqual(["first aside", "second aside"]);
		expect(h.mode.composer.text()).toBe("my draft");
	});

	it("but not a request still queued when Esc pauses the loop: the agent gets it", async () => {
		h.mode.loopModeEnabled = true;
		h.mode.setLoopPrompt("Long task");
		void h.session.prompt("Long task").catch(() => {});
		await h.term.waitFor(() => h.session.agent.state.isStreaming);
		sideReply = Promise.resolve({ content: ["<inject>Also add tests.</inject>"] });
		await ask("", ["also add tests"]);
		await h.term.waitFor(() => h.session.agent.peekSteeringQueue().length === 1);
		await pressEsc();
		await h.term.waitFor(() => h.session.messages.some(isRequest));
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("");
		const screen = h.term.screen().join("\n");
		expect(screen).toContain("also add tests");
		expect(screen).not.toContain("Back in the editor");
	});

	it.each(["quit", "/new"])("when a side turn is still starting after the run ended, on %s", async how => {
		const { finish } = await working();
		const disk = Promise.withResolvers<void>();
		const manager = h.session.sessionManager;
		const start = vi.spyOn(manager, "ensureOnDisk").mockImplementationOnce(() => disk.promise);
		void h.mode.askBtwWhileWorking({ question: "first aside", draft: { text: "first aside" } });
		await h.term.waitFor(() => start.mock.calls.length > 0);
		void h.mode.askBtwWhileWorking({ question: "second aside", draft: { text: "second aside" } });
		h.mode.composer.setText("my draft");
		finish();
		await idle();
		const sent = vi.spyOn(h.session, "prompt");
		const returned = joined("first aside", "second aside", "my draft");
		if (how === "quit") {
			const save = vi.spyOn(manager, "saveDraft");
			const quitting = teardown!(postmortem.Reason.SIGTERM);
			disk.resolve();
			await quitting;
			expect(save.mock.calls).toEqual([[returned]]);
		} else {
			const moving = h.mode.handleNewCommand();
			disk.resolve();
			await moving;
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(returned);
		}
		expect(sent).not.toHaveBeenCalled();
	});

	it("in the draft saved on quit, when the agent has not taken them in yet", async () => {
		const { finish } = await working();
		await ask("my draft");
		// The send stays on its way: neither admitted nor refused.
		const send = Promise.withResolvers<boolean>();
		const sent = vi.spyOn(h.session, "prompt").mockImplementation(() => send.promise);
		finish();
		await h.term.waitFor(() => sent.mock.calls.length > 0);
		const save = vi.spyOn(h.session.sessionManager, "saveDraft");
		await teardown!(postmortem.Reason.SIGTERM);
		expect(save.mock.calls).toEqual([[joined("first aside", "second aside", "my draft")]]);
		send.resolve(true);
	});

	it.each(["the current point", "an earlier point"])(
		"when /tree picks %s while the run waits for background work, which goes on",
		async point => {
			const shows = (text: string) => (screen: string[]) => screen.some(line => line.includes(text));
			const signals: AbortSignal[] = [];
			const build = Promise.withResolvers<string>();
			const subagent = Promise.withResolvers<string>();
			const work = (result: Promise<string>) => (run: { signal: AbortSignal }) => {
				signals.push(run.signal);
				return result;
			};
			const ids = [
				jobs.register("bash", "build", work(build.promise), { ownerId: "Main" }),
				jobs.register("task", "subagent", work(subagent.promise), { ownerId: "Main" }),
			];
			const { finish } = await working();
			await ask("my draft");
			finish();
			await h.term.waitFor(() => !h.session.isStreaming && h.session.wakeSources !== undefined);
			expect(h.session.isBusyForSnapshot).toBe(false);
			const sent = vi.spyOn(h.session, "prompt");
			const status = vi.spyOn(h.mode, "showStatus");
			await h.mode.showTreeSelector();
			await h.term.waitFor(shows("Session Tree"));
			if (point === "an earlier point") {
				h.term.press("up");
				await h.term.settle();
			}
			h.term.press("enter");
			if (point === "an earlier point") await h.term.waitFor(() => h.mode.composer.text().startsWith("Long task"));
			else await h.term.waitFor(() => status.mock.calls.some(([text]) => text === "Already at this point"));
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(
				point === "an earlier point"
					? joined("Long task", "first aside", "second aside")
					: joined("first aside", "second aside", "my draft"),
			);
			expect(signals.map(({ aborted }) => aborted)).toEqual([false, false]);
			expect(ids.map(id => jobs.getJob(id)?.status)).toEqual(["running", "running"]);
			expect(sent).not.toHaveBeenCalled();
			// Their results still reach the agent.
			build.resolve("build result");
			subagent.resolve("subagent result");
			await h.term.waitFor(() => {
				const messages = JSON.stringify(h.session.messages);
				return messages.includes("build result") && messages.includes("subagent result");
			});
		},
	);

	/** Sends `text` with Enter and waits until it is held for a second one. */
	async function hold(text = "held note"): Promise<{ sent: Promise<void> }> {
		const sent = Promise.resolve(h.mode.composer.onSubmit?.(text, [text]));
		await h.term.waitFor(() => new RegExp(`${text}[^]*Enter again to steer`).test(h.term.screen().join("\n")));
		return { sent };
	}

	const queuedNote = () => h.session.agent.peekSteeringQueue().length === 1;

	it.each(["/new", "resume", "quit"])("on %s, for one held for a second Enter when the run finished", async how => {
		const manager = h.session.sessionManager;
		await manager.ensureOnDisk();
		const first = manager.getSessionFile()!;
		if (how === "resume") await h.mode.handleNewCommand();
		const { finish } = await working();
		await ask("", ["first aside"]);
		const { sent } = await hold();
		h.mode.composer.setText("my draft");
		const setup = heldSetup();
		finish();
		await setup.entered();
		await sent;
		await h.term.waitFor(queuedNote);
		expect(await leave(how, first)).toBe(joined("first aside", "held note", "my draft"));
		setup.answer("test-key");
		await h.term.settle();
		expect(JSON.stringify(h.session.messages)).not.toContain("held note");
	});

	it.each(["/new", "quit"])(
		"on %s, for one held for a second Enter when the run began to wait for a job",
		async how => {
			const job = Promise.withResolvers<string>();
			jobs.register("bash", "build", () => job.promise, { ownerId: "Main" });
			const { finish } = await working();
			await hold();
			h.mode.composer.setText("my draft");
			const setup = heldSetup();
			finish();
			await setup.entered();
			expect(await leave(how)).toBe(joined("held note", "my draft"));
			setup.answer("test-key");
			await h.term.settle();
			expect(JSON.stringify(h.session.messages)).not.toContain("held note");
			job.resolve("done");
		},
	);

	it.each(["its end", "its cancel", "/new", "quit"])(
		"or go to the agent once, for one held for a second Enter when a compaction started, on %s",
		async how => {
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			extensions.push(
				await loadExtensionFromFactory(
					pi =>
						pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
							entered.resolve();
							await gate.promise;
							return { compaction: { summary: "Summary.", firstKeptEntryId, tokensBefore } };
						}),
					h.dir,
					h.eventBus,
					new ExtensionRuntime(),
				),
			);
			const reply = Promise.withResolvers<MockResponse>();
			mainReply = reply.promise;
			void h.session.prompt("Long task").catch(() => {});
			await h.term.waitFor(() => h.session.isRunActive);
			const { sent } = await hold();
			h.mode.composer.setText("my draft");
			reply.resolve({ content: ["Done."], usage: { input: 199_000, output: 10, totalTokens: 199_010 } });
			await entered.promise;
			expect(h.session.isCompacting).toBe(true);
			await Promise.race([sent, h.term.waitFor(queuedNote)]);
			// One compaction is enough: cancelled, it would start over.
			cfgCompactionEnabled.set(h.session.settings, false);
			if (how === "/new" || how === "quit") {
				const manager = h.session.sessionManager;
				await manager.ensureOnDisk();
				const left = manager.getSessionFile()!;
				const leaving = leave(how);
				gate.resolve();
				const draft = await leaving;
				await manager.flush();
				// `/new` cancels the compaction first, so the run may still take the message in before it is left.
				const recorded = /"role":"user".*held note/.test(await Bun.file(left).text());
				expect(draft).toBe(joined(recorded ? "" : "held note", "my draft"));
				return;
			}
			if (how === "its cancel") h.session.abortCompaction();
			gate.resolve();
			const notes = () =>
				h.session.messages.filter(
					({ role, ...rest }) => role === "user" && JSON.stringify(rest).includes("held note"),
				);
			await h.term.waitFor(() => notes().length > 0);
			await h.term.settle();
			expect(notes()).toHaveLength(1);
			expect(h.mode.composer.text()).toBe("my draft");
		},
	);

	/** Holds main's second model call, with what the run took for it, until `release` or an abort. */
	function heldSecondCall(first?: () => Promise<void>) {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let calls = 0;
		h.session.agent.addBeforeModelCallHook(async () => {
			if (++calls === 1) await first?.();
			else if (calls === 2) {
				entered.resolve();
				await gate.promise;
			}
		});
		const abort = h.session.agent.abort.bind(h.session.agent);
		vi.spyOn(h.session.agent, "abort").mockImplementation((...args) => {
			abort(...args);
			gate.resolve();
		});
		return { entered: entered.promise, release: gate.resolve };
	}

	/** Steers `text` from aside mode with a second Enter. */
	async function steerAside(text?: string): Promise<void> {
		const { sent } = await hold(text);
		await h.mode.composer.onSubmit?.("", []);
		await sent;
		await h.term.waitFor(queuedNote);
	}

	/** The run took "held note", steered from aside mode, for its second model call. */
	async function takenAside(): Promise<{ release: () => void }> {
		const { entered, release } = heldSecondCall();
		const { finish } = await working();
		await steerAside();
		finish();
		await entered;
		expect(h.session.agent.hasQueuedMessages()).toBe(false);
		expect(h.session.agent.peekUndeliveredQueuedMessages()).toHaveLength(1);
		h.mode.composer.setText("my draft");
		return { release };
	}

	it.each(["a steer", "a follow-up"])("on Esc, in front of %s the run took for its next request", async kind => {
		const { entered } = heldSecondCall(() =>
			kind === "a steer" ? h.session.steer("taken note") : h.session.followUp("taken note"),
		);
		mainReply = Promise.resolve({ content: ["Working."] });
		void h.session.prompt("Long task").catch(() => {});
		await entered;
		await steerAside();
		h.mode.composer.setText("my draft");
		new InputController(h.mode).restoreQueuedMessagesToEditor({ abort: true });
		await idle();
		expect(h.mode.composer.text()).toBe(joined("held note", "taken note", "my draft"));
		expect(JSON.stringify(h.session.messages)).not.toContain("note");
		expect(mainRequests).toHaveLength(1);
	});

	it.each(["/new", "quit", "Esc"])(
		"on %s, for one the run took for its next request before a later one was taken back",
		async how => {
			await takenAside();
			await steerAside("later note");
			h.mode.handleDequeue();
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(joined("later note", "my draft"));
			if (how === "Esc") {
				new InputController(h.mode).restoreQueuedMessagesToEditor({ abort: true });
				await idle();
			}
			const draft = how === "Esc" ? h.mode.composer.text() : await leave(how);
			expect(draft).toBe(joined("held note", "later note", "my draft"));
			expect(JSON.stringify(h.session.messages)).not.toContain("held note");
			expect(mainRequests).toHaveLength(1);
		},
	);

	it.each(["a failed flush drops what it queued", "plan mode ends with its rules queued"])(
		"on /new, for one the run took for its next request before %s",
		async how => {
			await takenAside();
			const { agent } = h.session;
			if (how === "plan mode ends with its rules queued") {
				agent.steer({
					role: "custom",
					customType: PLAN_MODE_CONTEXT_MESSAGE_TYPE,
					content: "Plan only.",
					display: false,
					timestamp: Date.now(),
				});
				h.session.setPlanModeState(undefined);
			} else {
				await h.session.steer("flushed note");
				h.session.dropQueuedMessages(agent.peekSteeringQueue());
			}
			expect(agent.hasQueuedMessages()).toBe(false);
			await h.term.settle();
			expect(await leave("/new")).toBe(joined("held note", "my draft"));
		},
	);

	it("on quit, for one the run took for its next request, which it no longer sends", async () => {
		const { release } = await takenAside();
		const saved = Promise.withResolvers<void>();
		const save = vi.spyOn(h.session.sessionManager, "saveDraft").mockImplementation(() => saved.promise);
		const quitting = teardown!(postmortem.Reason.SIGTERM);
		// The request would go ahead while the quit still writes the draft.
		release();
		await h.term.settle();
		saved.resolve();
		await quitting;
		expect(save.mock.calls).toEqual([[joined("held note", "my draft")]]);
		expect(mainRequests).toHaveLength(1);
	});

	it("but not one the run took when a quit fails to save the side conversation: the agent gets it", async () => {
		const { release } = await takenAside();
		await ask("my draft", ["first aside"]);
		const saving = Promise.withResolvers<void>();
		const upsert = vi.spyOn(BtwHistoryStore.prototype, "upsert").mockImplementationOnce(() => saving.promise);
		vi.spyOn(postmortem, "quit").mockResolvedValue();
		const quitting = h.mode.shutdown();
		await h.term.waitFor(() => upsert.mock.calls.length > 0);
		saving.reject(new Error("disk full"));
		await quitting;
		expect(h.session.isDisposed).toBe(false);
		release();
		await h.term.waitFor(() => mainRequests.length === 2);
		expect(mainRequests[1]).toContain("held note");
		expect(h.mode.composer.text()).toBe(joined("first aside", "my draft"));
	});

	describe("but not other input of the user's, which a quit leaves out of the draft", () => {
		it.each(["a queued steer", "a queued follow-up", "a prompt in its setup"])("%s", async kind => {
			const setup = kind === "a prompt in its setup" ? heldSetup() : undefined;
			let sent: Promise<unknown> | undefined;
			if (setup) {
				sent = h.session.prompt("plain note").catch(() => {});
				await setup.entered();
			} else {
				await working();
				if (kind === "a queued steer") await h.session.steer("plain note");
				else await h.session.followUp("plain note");
			}
			h.mode.composer.setText("my draft");
			expect(await leave("quit")).toBe("my draft");
			setup?.answer(undefined);
			await sent;
		});

		it("one the run took for its next request, which may still go", async () => {
			const { entered, release } = heldSecondCall(() => h.session.steer("plain note"));
			mainReply = Promise.resolve({ content: ["Working."] });
			void h.session.prompt("Long task").catch(() => {});
			await entered;
			h.mode.composer.setText("my draft");
			const saved = Promise.withResolvers<void>();
			const save = vi.spyOn(h.session.sessionManager, "saveDraft").mockImplementation(() => saved.promise);
			const quitting = teardown!(postmortem.Reason.SIGTERM);
			release();
			await h.term.waitFor(() => mainRequests.length === 2);
			expect(mainRequests[1]).toContain("plain note");
			saved.resolve();
			await quitting;
			expect(save.mock.calls).toEqual([["my draft"]]);
		});
	});

	describe.each(["aside", "steer"])("in the order they were sent, with the %s first", first => {
		const returned = first === "aside" ? ["first aside", "held note"] : ["held note", "first aside"];

		/** An undecided aside and a steer still on the agent's queue. */
		async function both(): Promise<void> {
			await working();
			if (first === "aside") await ask("", ["first aside"]);
			const { sent } = await hold();
			await h.mode.composer.onSubmit?.("", []);
			await sent;
			await h.term.waitFor(queuedNote);
			if (first === "steer") await ask("", ["first aside"]);
			h.mode.composer.setText("my draft");
		}

		it.each(["/new", "resume", "quit"])("on %s", async how => {
			const manager = h.session.sessionManager;
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			if (how === "resume") await h.mode.handleNewCommand();
			await both();
			expect(await leave(how, file)).toBe(joined(...returned, "my draft"));
		});

		it("behind the prompt on edit", async () => {
			await both();
			const user = h.session.messages.find(message => message.role === "user")!;
			await new SelectorController(h.mode).runTurnAction("edit", { role: "user", at: user.timestamp });
			expect(h.mode.composer.text()).toBe(joined("Long task", ...returned));
		});

		it("behind the prompt when Esc withdraws a turn without output", async () => {
			await both();
			h.term.press("escape");
			await h.term.waitFor(() => h.mode.composer.text().startsWith("Long task"));
			await h.term.settle();
			expect(h.mode.composer.text()).toBe(`Long task\n${joined(...returned, "my draft")}`);
			expect(h.session.agent.hasQueuedMessages()).toBe(false);
		});
	});

	describe.each(["left as an aside", "steered"])("for one sent while a stop unwinds and %s", kind => {
		it.each([
			["Esc", ""],
			["Esc", "first aside"],
			["edit", ""],
			["edit", "first aside"],
		])("behind the prompt on %s, with %p returned before", async (how, earlier) => {
			await working();
			if (earlier) await ask("", [earlier]);
			await h.term.waitFor(() => h.session.messages.some(message => message.role === "user"));
			const user = h.session.messages.find(message => message.role === "user")!;
			// The run stays open until the abort is let go, as with a provider slow to end its stream.
			const gate = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const abort = h.session.agent.abort.bind(h.session.agent);
			vi.spyOn(h.session.agent, "abort").mockImplementationOnce((...args) => {
				entered.resolve();
				void gate.promise.then(() => abort(...args));
			});
			const rewound = vi.spyOn(h.session, "navigateTree");
			let edited: Promise<void> | undefined;
			if (how === "Esc") h.term.press("escape");
			else edited = new SelectorController(h.mode).runTurnAction("edit", { role: "user", at: user.timestamp });
			await entered.promise;
			expect(h.session.isStreaming).toBe(true);
			// Enter takes the composer's text, which an earlier aside went back to.
			const text = joined(h.mode.composer.text(), "held note");
			h.mode.composer.setText("");
			const sent = Promise.resolve(h.mode.composer.onSubmit?.(text, [text]));
			await h.term.waitFor(() => h.term.screen().join("\n").includes("Enter again to steer"));
			if (kind === "steered") {
				await h.mode.composer.onSubmit?.("", []);
				await h.term.waitFor(queuedNote);
			}
			gate.resolve();
			await edited;
			await sent;
			await h.term.waitFor(() => rewound.mock.calls.length > 0 && h.mode.composer.text().startsWith("Long task"));
			await h.term.settle();
			const separator = how === "Esc" ? "\n" : "\n\n";
			expect(h.mode.composer.text()).toBe(`Long task${separator}${joined(earlier, "held note")}`);
			expect(h.session.agent.hasQueuedMessages()).toBe(false);
		});
	});

	it("once behind a prompt edited during its setup, for one sent while the setup unwinds", async () => {
		const setup = heldSetup();
		const pending = { text: "Long task", submittedAt: Date.now(), started: true, cancelled: false };
		const prompted = h.session.prompt(pending.text, { submittedAt: pending.submittedAt }).catch(() => {});
		await setup.entered();
		const abort = vi.spyOn(h.session, "abort");
		const edited = new SelectorController(h.mode).runTurnAction(
			"edit",
			{ role: "user", at: pending.submittedAt },
			pending,
		);
		await h.term.waitFor(() => abort.mock.calls.length > 0);
		const { sent } = await hold();
		setup.answer(undefined);
		await Promise.all([prompted, edited, sent]);
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(joined("Long task", "held note"));
	});

	it("with an edit made once the prompt dropped before its dispatch was back in front of them", async () => {
		const { composer } = h.mode;
		const pending = { text: "Long task", submittedAt: Date.now(), started: true, cancelled: false };
		const setup = heldSetup();
		const prompted = h.session.prompt(pending.text, { submittedAt: pending.submittedAt }).catch(() => {});
		await setup.entered();
		await ask("", ["first aside"]);
		// The rewind goes on only after the edit.
		const gate = Promise.withResolvers<void>();
		const stop = h.session.abortForRewind.bind(h.session);
		vi.spyOn(h.session, "abortForRewind").mockImplementationOnce(async beforeDrop => {
			await stop(beforeDrop);
			await gate.promise;
		});
		const edited = new SelectorController(h.mode).runTurnAction(
			"edit",
			{ role: "user", at: pending.submittedAt },
			pending,
		);
		setup.answer(undefined);
		await prompted;
		await h.term.waitFor(() => composer.text().startsWith("Long task"));
		await h.term.settle();
		expect(composer.text()).toBe(joined("Long task", "first aside"));
		composer.setText(joined("Longer task", "first aside"));
		gate.resolve();
		await edited;
		await h.term.settle();
		expect(composer.text()).toBe(joined("Longer task", "first aside"));
	});

	it("in the order they were sent, before another queued message, with an earlier one already back", async () => {
		const { composer } = h.mode;
		await working();
		await ask("my draft", ["first aside"]);
		h.mode.returnAsides();
		const calls = sideCalls;
		await h.mode.askBtwWhileWorking({ question: "second aside", draft: { text: "second aside" } });
		await h.term.waitFor(() => sideCalls > calls);
		await h.session.followUp("queued note");
		new InputController(h.mode).restoreQueuedMessagesToEditor({ abort: true });
		await idle();
		expect(composer.text()).toBe(joined("first aside", "second aside", "queued note", "my draft"));
	});

	it.each(["as it was", "edited"])(
		"beside a prompt cancelled before its dispatch, once, with the draft %s",
		async how => {
			const { composer } = h.mode;
			const clip = { type: "audio" as const, data: "aGk=", mimeType: "audio/mpeg" };
			await working();
			await ask("", ["first aside"]);
			const pending = h.mode.startPendingSubmission({ text: "Next task" });
			composer.attachAudio(clip);
			const gate = Promise.withResolvers<void>();
			const stop = h.session.abortForRewind.bind(h.session);
			const stopping = vi.spyOn(h.session, "abortForRewind").mockImplementationOnce(async beforeDrop => {
				await gate.promise;
				await stop(beforeDrop);
			});
			const edited = new SelectorController(h.mode).runTurnAction(
				"edit",
				{ role: "user", at: pending.submittedAt! },
				pending,
			);
			await h.term.waitFor(() => stopping.mock.calls.length > 0);
			expect(composer.pendingAudios.map(({ data }) => data)).toEqual([clip.data]);
			if (how === "edited") composer.insertText("typed later");
			gate.resolve();
			await edited;
			await h.term.settle();
			expect(composer.text().split("Next task")).toHaveLength(2);
			expect(composer.text().split("first aside")).toHaveLength(2);
			if (how === "edited") {
				expect(composer.text()).toContain("typed later");
				expect(composer.pendingAudios.map(({ data }) => data)).toEqual([clip.data]);
			}
		},
	);

	it.each(["Esc", "edit", "edit before dispatch"])("with an edit made while the stop unwinds, on %s", async how => {
		const { composer } = h.mode;
		const pending = { text: "Long task", submittedAt: Date.now(), started: true, cancelled: false };
		const setup = how === "edit before dispatch" ? heldSetup() : undefined;
		let prompted: Promise<unknown> | undefined;
		if (setup) {
			prompted = h.session.prompt(pending.text, { submittedAt: pending.submittedAt }).catch(() => {});
			await setup.entered();
		} else await working();
		await ask("", ["first aside"]);
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const abort = h.session.agent.abort.bind(h.session.agent);
		if (!setup) {
			await h.term.waitFor(() => h.session.messages.some(message => message.role === "user"));
			vi.spyOn(h.session.agent, "abort").mockImplementationOnce((...args) => {
				entered.resolve();
				void gate.promise.then(() => abort(...args));
			});
		}
		const stopping = vi.spyOn(h.session, "abort");
		let edited: Promise<void> | undefined;
		if (how === "Esc") h.term.press("escape");
		else {
			const user = h.session.messages.find(message => message.role === "user");
			const act = new SelectorController(h.mode);
			edited = user
				? act.runTurnAction("edit", { role: "user", at: user.timestamp })
				: act.runTurnAction("edit", { role: "user", at: pending.submittedAt }, pending);
		}
		await h.term.waitFor(() => stopping.mock.calls.length > 0);
		if (!setup) await entered.promise;
		expect(composer.text()).toBe("first aside");
		composer.setText("first aside, edited");
		gate.resolve();
		setup?.answer(undefined);
		await Promise.all([prompted, edited]);
		await h.term.waitFor(() => composer.text().startsWith("Long task"));
		await h.term.settle();
		expect(composer.text()).toBe(`Long task${how === "Esc" ? "\n" : "\n\n"}first aside, edited`);
	});

	describe.each(["held", "starting", "queued", "in setup", "recorded"])("for a message that is %s", state => {
		/** Brings "held note" into `state`; `release` ends what holds it there. */
		async function reach(): Promise<{ release: () => void }> {
			const { finish } = await working();
			if (state === "held") {
				await hold();
				return { release: () => {} };
			}
			if (state === "starting") {
				const disk = Promise.withResolvers<void>();
				const start = vi.spyOn(h.session.sessionManager, "ensureOnDisk").mockImplementationOnce(() => disk.promise);
				void h.mode.askBtwWhileWorking({ question: "held note", draft: { text: "held note" } });
				await h.term.waitFor(() => start.mock.calls.length > 0);
				return { release: disk.resolve };
			}
			if (state === "queued") {
				const open = vi.spyOn(BtwHistoryStore, "open").mockRejectedValueOnce(new Error("unreadable"));
				await (
					await hold()
				).sent;
				await h.term.waitFor(queuedNote);
				open.mockRestore();
				return { release: () => {} };
			}
			await ask("", ["held note"]);
			const setup = heldSetup();
			finish();
			await setup.entered();
			if (state === "in setup") return { release: () => setup.answer("test-key") };
			setup.answer("test-key");
			await h.term.waitFor(() => JSON.stringify(h.session.messages).includes("held note"));
			return { release: () => {} };
		}

		const userTexts = (lines: string) =>
			lines.split("\n").filter(line => /"role":"user".*held note/.test(line)).length;

		it.each(["/new", "resume", "/fork", "/move", "/tree", "/rewind", "quit"])(
			"%s keeps it exactly once",
			async how => {
				const manager = h.session.sessionManager;
				await manager.ensureOnDisk();
				const first = manager.getSessionFile()!;
				await h.mode.handleNewCommand();
				await manager.ensureOnDisk();
				const { release } = await reach();
				h.mode.composer.setText("my draft");
				const left = manager.getSessionFile()!;
				const task = manager.getBranch().find(entry => entry.type === "message" && entry.message.role === "user")!;
				const save = vi.spyOn(manager, "saveDraft");
				const cwd = getProjectDir();
				const target = path.join(h.dir, "moved");
				await fs.mkdir(target);
				const status = vi.spyOn(h.mode, "showStatus");
				const act = async (): Promise<void> => {
					if (how === "/new") return h.mode.handleNewCommand();
					if (how === "resume") return h.mode.handleResumeSession(first);
					if (how === "/fork") return h.mode.handleForkCommand();
					if (how === "/move") return h.mode.handleMoveCommand(target);
					if (how === "quit") return teardown!(postmortem.Reason.SIGTERM);
					if (how === "/tree") await h.mode.showTreeSelector();
					else await h.mode.showUserMessageSelector({ startAt: task.id });
					await h.term.settle();
					h.term.press("enter");
					await h.term.settle();
					release();
					await h.term.waitFor(() =>
						how === "/tree"
							? status.mock.calls.some(([text]) => text === "Already at this point") ||
								h.mode.composer.text().includes("held note")
							: h.mode.composer.text().startsWith("Long task"),
					);
				};
				try {
					const stopping = vi.spyOn(h.session, "abort");
					const acting = act();
					// Were its setup to go on before the session is being left, the turn would record it there.
					if (state === "in setup" && !["/tree", "/rewind", "quit"].includes(how))
						await h.term.waitFor(() => stopping.mock.calls.length > 0);
					await h.term.settle();
					// A picker holds the message where it is until the pick itself.
					if (how !== "/tree" && how !== "/rewind") release();
					await acting;
					await h.term.settle();
					const now = manager.getSessionFile()!;
					await manager.flush();
					// A fork copies what the session it leaves recorded.
					const files = new Set(how === "/new" || how === "resume" ? [left, now] : [now]);
					let kept = 0;
					// Picking the recorded message itself takes it off the branch, into the prompt.
					if (how === "/tree")
						kept += userTexts(
							manager
								.getBranch()
								.map(entry => JSON.stringify(entry))
								.join("\n"),
						);
					else for (const file of files) kept += userTexts(await Bun.file(file).text());
					const queued = [...h.session.agent.peekSteeringQueue(), ...h.session.agent.peekFollowUpQueue()];
					kept += queued.filter(message => JSON.stringify(message).includes("held note")).length;
					const draft = how === "quit" ? save.mock.calls[0]![0] : h.mode.composer.text();
					kept += draft.split("held note").length - 1;
					expect(kept).toBe(1);
					// What the agent recorded is not typed again; what a left session did not record is.
					if (["/new", "resume", "/fork", "quit"].includes(how)) {
						expect(draft).toBe(joined(state === "recorded" ? "" : "held note", "my draft"));
					} else if (state === "recorded") {
						if (how !== "/tree") expect(draft).not.toContain("held note");
					} else if (how !== "/move") expect(draft).toContain("held note");
				} finally {
					setProjectDir(cwd);
				}
			},
		);
	});

	it.each(["the turn is stopped", "Esc withdraws a turn without output"])(
		"beside a recording in the draft, when %s",
		async how => {
			const clip = { type: "audio" as const, data: "aGk=", mimeType: "audio/mpeg" };
			await working();
			await ask("");
			h.mode.composer.attachAudio(clip, { link: "/tmp/clip.mp3" });
			if (how === "the turn is stopped") await h.session.abort({ reason: USER_INTERRUPT_LABEL });
			else expect(h.mode.restoreUnstartedTurn()).toBe(true);
			await h.term.waitFor(() => h.mode.composer.text().includes("second aside"));
			await h.term.settle();
			expect(h.mode.composer.pendingAudios.map(({ data }) => data)).toEqual([clip.data]);
			expect(h.mode.composer.pendingAudioLinks).toEqual(["/tmp/clip.mp3"]);
			const chips = h.mode.composer.richText().filter(part => typeof part !== "string" && part.type === "audio");
			expect(chips).toMatchObject([{ n: 1, link: "/tmp/clip.mp3" }]);
		},
	);

	it("in front of a recording swapped since an earlier one returned", async () => {
		const clip = (data: string) => ({ type: "audio" as const, data, mimeType: "audio/mpeg" });
		const { composer } = h.mode;
		await working();
		await ask("", ["first aside"]);
		composer.attachAudio(clip("b2xk"));
		h.mode.returnAsides();
		const text = composer.text();
		await ask("", ["second aside"]);
		// The new recording reads the same as the one it replaces.
		composer.setRichText(["first aside\n\n", { type: "audio", n: 1 }, " "], [], [], [clip("bmV3")]);
		expect(composer.text()).toBe(text);
		h.mode.returnAsides();
		expect(composer.text()).toContain("second aside");
		expect(composer.pendingAudios.map(({ data }) => data)).toEqual(["bmV3"]);
	});

	/** Puts a pasted-text chip holding "original" behind the draft; `edit` changes its content, not its label. */
	function pasteChip() {
		const { composer } = h.mode;
		composer.insertTextAttachment("original");
		return {
			label: composer.chips().at(-1)!.label,
			edit: () =>
				composer.replacePaste(
					composer.chips().find(chip => chip.data.type === "paste")!,
					"edited",
				),
		};
	}

	it.each(["/new", "quit"])("with a paste edited since an earlier one returned, on %s", async how => {
		await working();
		vi.spyOn(h.session, "promptCustomMessage").mockRejectedValue(new Error("refused"));
		sideReply = Promise.resolve({ content: ["<inject>Do this too.</inject>"] });
		await ask("", ["first aside"]);
		await h.term.waitFor(() => h.term.screen().join("\n").includes("Retry steer"));
		await ask("", ["second aside"]);
		const paste = pasteChip();
		// The refused request keeps its retry until the session is left.
		await h.session.abort({ reason: USER_INTERRUPT_LABEL });
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(`second aside\n\n${paste.label} `);
		paste.edit();
		const draft = await leave(how);
		if (how === "quit") expect(draft).toBe("first aside\n\nsecond aside\n\nedited ");
		else expect(draft).toBe(`first aside\n\nsecond aside\n\n${paste.label} `);
		expect(h.mode.composer.expandedText()).toBe("first aside\n\nsecond aside\n\nedited ");
	});

	it("with a paste edited after a cancelled summary returned them, when /tree is picked again", async () => {
		const shows = (text: string) => (screen: string[]) => screen.some(line => line.includes(text));
		await working();
		await ask("", ["first aside"]);
		await h.term.waitFor(() => h.session.messages.some(message => message.role === "user"));
		const paste = pasteChip();
		await h.mode.showTreeSelector();
		await h.term.waitFor(shows("Session Tree"));
		sideReply = Promise.resolve({ content: ["Summary"], delayMs: 60_000 });
		h.term.feed("\x1b[13;2u");
		await h.term.waitFor(shows("Summarizing branch"));
		await h.term.waitFor(() => sideReply === undefined);
		paste.edit();
		h.session.abortBranchSummary();
		await h.term.waitFor(shows("Session Tree"));
		// It reopens on the reply the stop cut off, one below the prompt.
		h.term.press("up");
		await h.term.settle();
		h.term.press("enter");
		await h.term.waitFor(() => h.mode.composer.text().startsWith("Long task"));
		expect(h.mode.composer.expandedText()).toBe("Long task\n\nfirst aside\n\nedited ");
	});

	it("beside a recording that finished loading since an earlier one returned", async () => {
		const { composer } = h.mode;
		await working();
		await ask("", ["first aside"]);
		const load = composer.beginAudioAttachment();
		h.mode.returnAsides();
		const calls = sideCalls;
		await h.mode.askBtwWhileWorking({ question: "second aside", draft: { text: "second aside" } });
		await h.term.waitFor(() => sideCalls > calls);
		load.land({ type: "audio", data: "bmV3", mimeType: "audio/mpeg" }, undefined, undefined, [0.5, 1]);
		h.mode.returnAsides();
		expect(composer.text()).toContain("second aside");
		expect(composer.richText()).toContainEqual({ type: "audio", n: 1, waveform: [0.5, 1] });
	});

	it("in the order they were sent, when only the link of the draft's image was found in between", async () => {
		const { composer } = h.mode;
		const image = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
		await working();
		await ask("", ["first aside"]);
		const link = Promise.withResolvers<(string | undefined)[]>();
		composer.setImageLinkResolver(() => link.promise);
		composer.attachImage(image);
		h.mode.returnAsides();
		link.resolve(["/tmp/found.png"]);
		await h.term.waitFor(() => composer.pendingImageLinks[0] === "/tmp/found.png");
		const calls = sideCalls;
		await h.mode.askBtwWhileWorking({ question: "second aside", draft: { text: "second aside" } });
		await h.term.waitFor(() => sideCalls > calls);
		h.mode.returnAsides();
		expect(composer.text().startsWith(joined("first aside", "second aside"))).toBe(true);
		expect(composer.pendingImages.map(({ data }) => data)).toEqual([image.data]);
	});

	it.each(["stops the turn", "withdraws a turn without output"])(
		"beside a recording in the draft and another queued message, when Esc %s",
		async how => {
			const clip = { type: "audio" as const, data: "aGk=", mimeType: "audio/mpeg" };
			const { composer } = h.mode;
			await working();
			await ask("", ["first aside"]);
			await h.session.followUp("queued note");
			composer.attachAudio(clip, { link: "/tmp/clip.mp3" });
			if (how === "stops the turn") new InputController(h.mode).restoreQueuedMessagesToEditor({ abort: true });
			else await pressEsc();
			await h.term.waitFor(() => composer.text().includes("first aside"));
			await idle();
			expect(composer.text()).toContain(joined("first aside", "queued note"));
			expect(composer.pendingAudios.map(({ data }) => data)).toEqual([clip.data]);
			expect(composer.pendingAudioLinks).toEqual(["/tmp/clip.mp3"]);
			expect(composer.richText()).toContainEqual({ type: "audio", n: 1, link: "/tmp/clip.mp3" });
		},
	);

	it("but not when Esc cancels only a compaction and a background job can still resume the run", async () => {
		const job = Promise.withResolvers<string>();
		jobs.register("bash", "build", () => job.promise, { ownerId: "Main" });
		const { finish } = await working();
		await ask("my draft");
		finish();
		await h.term.waitFor(() => !h.session.isStreaming && h.session.wakeSources !== undefined);
		const compacting = vi.spyOn(h.session, "isCompacting", "get").mockReturnValue(true);
		const cancel = vi.spyOn(h.session, "abortCompaction");
		h.term.press("escape");
		await h.term.waitFor(() => cancel.mock.calls.length > 0);
		compacting.mockRestore();
		await h.term.settle();
		expect(h.session.isRunActive).toBe(true);
		expect(h.mode.composer.text()).toBe("my draft");
		job.resolve("done");
	});

	it.each(["steered", "typed during it"])(
		"but not when Esc cancels only a compaction and a message %s resumes the run",
		async how => {
			const hook = await heldHook("session_before_compact");
			const reply = Promise.withResolvers<MockResponse>();
			mainReply = reply.promise;
			void h.session.prompt("Long task").catch(() => {});
			await h.term.waitFor(() => h.session.isRunActive);
			await ask("", ["first aside"]);
			const held = how === "steered" ? await hold() : undefined;
			h.mode.composer.setText("my draft");
			reply.resolve({ content: ["Done."], usage: { input: 199_000, output: 10, totalTokens: 199_010 } });
			await hook.entered;
			if (held) {
				await held.sent;
				await h.term.waitFor(queuedNote);
			} else {
				await h.mode.composer.onSubmit?.("held note", ["held note"]);
				h.mode.composer.setText("my draft");
			}
			// One compaction is enough: cancelled, it would start over.
			cfgCompactionEnabled.set(h.session.settings, false);
			const cancel = vi.spyOn(h.session, "abortCompaction");
			h.term.press("escape");
			await h.term.waitFor(() => cancel.mock.calls.length > 0);
			hook.release();
			await h.term.waitFor(() =>
				h.session.messages.some(
					({ role, ...rest }) => role === "user" && JSON.stringify(rest).includes("held note"),
				),
			);
			await h.term.settle();
			expect(h.session.isRunActive).toBe(true);
			expect(h.mode.composer.text()).toBe("my draft");
		},
	);

	it("but not when Esc cancels only the wait before a retry and a steered message resumes the run", async () => {
		const reply = Promise.withResolvers<MockResponse>();
		mainReply = reply.promise;
		void h.session.prompt("Long task").catch(() => {});
		await h.term.waitFor(() => h.session.agent.state.isStreaming);
		await ask("", ["first aside"]);
		const { sent } = await hold();
		await h.mode.composer.onSubmit?.("", []);
		await sent;
		await h.term.waitFor(queuedNote);
		h.mode.composer.setText("my draft");
		reply.resolve({ throw: new Error("503 service unavailable: overloaded_error") });
		await h.term.waitFor(() => h.session.isRetrying);
		const cancel = vi.spyOn(h.session, "abortRetry");
		h.term.press("escape");
		await h.term.waitFor(() => cancel.mock.calls.length > 0);
		await h.term.waitFor(() => JSON.stringify(h.session.messages).includes("held note"));
		await h.term.settle();
		expect(h.session.isRunActive).toBe(true);
		expect(h.mode.composer.text()).toBe("my draft");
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

	it("but stay with the run when a resume interrupts it only to go on", async () => {
		await working();
		await ask("my draft");
		const next = Promise.withResolvers<MockResponse>();
		mainReply = next.promise;
		await h.session.resume();
		await h.term.waitFor(() => h.session.agent.state.isStreaming);
		await h.term.settle();
		expect(h.mode.composer.text()).toBe("my draft");
		const sent = vi.spyOn(h.session, "prompt");
		next.resolve({ content: ["Done."] });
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

	describe("behind a plan review that stopped the agent", () => {
		beforeEach(async () => {
			const plan = resolveLocalUrlToPath("local://ship-plan.md", {
				getArtifactsDir: () => h.session.sessionManager.getArtifactsDir(),
				getSessionId: () => h.session.sessionManager.getSessionId(),
			});
			await Bun.write(plan, "# Ship\n\nShip it.");
			h.mode.planModeEnabled = true;
			h.mode.planModePlanFilePath = "local://ship-plan.md";
		});

		it("opened with /plan-review", async () => {
			const review = Promise.withResolvers<string | undefined>();
			const shown = vi.spyOn(h.mode, "showPlanReview").mockImplementation(() => review.promise);
			await working();
			await ask("", ["first aside"]);
			await h.mode.composer.onSubmit?.("/plan-review", ["/plan-review"]);
			expect(shown).toHaveBeenCalledTimes(1);
			await idle();
			expect(h.mode.composer.text()).toBe("first aside");
			review.resolve(undefined);
		});

		it("when Refine sends its feedback", async () => {
			const sent: string[] = [];
			vi.spyOn(h.mode, "showPlanReview").mockImplementation(async (_plan, _title, _options, dialog) => {
				await idle();
				h.mode.onInputCallback = input => void sent.push(input.text);
				dialog?.onFeedbackChange?.("Add a rollback");
				return "refine";
			});
			await working();
			await ask("my draft", ["first aside"]);
			await h.mode.handlePlanApproval({ planFilePath: "local://ship-plan.md", planExists: true, title: "Ship" });
			expect(sent).toEqual(["Add a rollback"]);
			expect(h.mode.composer.text()).toBe(joined("first aside", "my draft"));
			expect(h.mode.cancelPendingSubmission()).toBe(true);
			expect(h.mode.composer.text()).toBe(`Add a rollback\n${joined("first aside", "my draft")}`);
		});
	});

	it.each([
		["my draft", "edited"],
		["", "written"],
	])("in front of what the external editor makes of %p", async (draft, text) => {
		const script = path.join(h.dir, "editor.ts");
		await Bun.write(script, `await Bun.write(process.argv[2]!, ${JSON.stringify(text)});`);
		vi.spyOn(h.mode, "suspend").mockImplementation(async run => {
			await h.session.abort({ reason: USER_INTERRUPT_LABEL });
			await idle();
			return await run();
		});
		await working();
		await ask(draft, ["first aside"]);
		await withEnv({ VISUAL: `"${process.execPath}" "${script}"` }, () =>
			new InputController(h.mode).openExternalEditor(),
		);
		expect(h.mode.composer.text()).toBe(joined("first aside", text));
	});

	it("in front of the prompt picked from the history, when the agent stops meanwhile", async () => {
		vi.spyOn(h.mode.historyStorage!, "getRecent").mockReturnValue([
			{ id: 1, prompt: "older prompt", created_at: 0, useCount: 1 },
		]);
		await working();
		await ask("my draft", ["first aside"]);
		new SelectorController(h.mode).showHistorySearch();
		await h.term.waitFor(screen => screen.some(line => line.includes("older prompt")));
		await h.session.abort({ reason: USER_INTERRUPT_LABEL });
		await idle();
		h.term.press("enter");
		await h.term.waitFor(() => h.mode.composer.text().includes("older prompt"));
		expect(h.mode.composer.text()).toBe(joined("first aside", "older prompt"));
	});

	describe("next to one already back when the composer was hidden", () => {
		/** "first aside" back in front of `draft`, and `aside` not decided yet. */
		async function oneBack(draft: string, aside: string): Promise<void> {
			await working();
			await ask(draft, ["first aside"]);
			h.mode.returnAsides();
			expect(h.mode.composer.text()).toBe(joined("first aside", draft));
			const calls = sideCalls;
			await h.mode.askBtwWhileWorking({ question: aside, draft: { text: aside } });
			await h.term.waitFor(() => sideCalls > calls);
		}

		it.each([
			["my draft", "second aside"],
			["", "second aside"],
			// The old prompt is also the end of what the stop makes of it.
			["my draft", "not the first aside"],
		])("by the external editor, with %p behind it and %p to return", async (draft, aside) => {
			const text = joined("first aside", "edited");
			const script = path.join(h.dir, "editor.ts");
			await Bun.write(script, `await Bun.write(process.argv[2]!, ${JSON.stringify(text)});`);
			vi.spyOn(h.mode, "suspend").mockImplementation(async run => {
				await h.session.abort({ reason: USER_INTERRUPT_LABEL });
				await idle();
				expect(h.mode.composer.text()).toBe(joined("first aside", aside, draft));
				return await run();
			});
			await oneBack(draft, aside);
			await withEnv({ VISUAL: `"${process.execPath}" "${script}"` }, () =>
				new InputController(h.mode).openExternalEditor(),
			);
			expect(h.mode.composer.text()).toBe(joined(aside, text));
		});

		it("by the external editor, with a failed submission and a third one back too", async () => {
			const script = path.join(h.dir, "editor.ts");
			await Bun.write(script, `await Bun.write(process.argv[2]!, "edited");`);
			vi.spyOn(h.mode, "suspend").mockImplementation(async run => {
				h.mode.returnAsides();
				restoreDetachedDraft(h.mode.composer, "failed prompt");
				await h.mode.askBtwWhileWorking({ question: "third aside", draft: { text: "third aside" } });
				h.mode.returnAsides();
				return await run();
			});
			await oneBack("my draft", "second aside");
			await withEnv({ VISUAL: `"${process.execPath}" "${script}"` }, () =>
				new InputController(h.mode).openExternalEditor(),
			);
			expect(h.mode.composer.text()).toBe(joined("third aside", "failed prompt", "second aside", "edited"));
		});

		it("by the history search", async () => {
			vi.spyOn(h.mode.historyStorage!, "getRecent").mockReturnValue([
				{ id: 1, prompt: "older prompt", created_at: 0, useCount: 1 },
			]);
			await oneBack("my draft", "second aside");
			new SelectorController(h.mode).showHistorySearch();
			await h.term.waitFor(screen => screen.some(line => line.includes("older prompt")));
			await h.session.abort({ reason: USER_INTERRUPT_LABEL });
			await idle();
			h.term.press("enter");
			await h.term.waitFor(() => h.mode.composer.text().includes("older prompt"));
			expect(h.mode.composer.text()).toBe(joined("second aside", "older prompt"));
		});
	});

	it("when the turn /retry runs is stopped", async () => {
		vi.spyOn(h.session, "retry").mockImplementation(async () => {
			await working();
			await ask("", ["first aside"]);
			await h.session.abort({ reason: USER_INTERRUPT_LABEL });
			await idle();
			return true;
		});
		await h.mode.composer.onSubmit?.("/retry", ["/retry"]);
		expect(h.mode.composer.text()).toBe("first aside");
	});

	describe("when an input hook stops the agent before it lets the submission through", () => {
		/** Submits `text` with Enter, `enters` times; `stopped` runs once the hook has stopped the agent on the last. */
		async function submitStopping(text: string, stopped?: () => void, enters = 1): Promise<void> {
			let left = enters;
			extensions.push(
				await loadExtensionFromFactory(
					pi => {
						pi.registerCommand("noop", { description: "Does nothing", handler: async () => {} });
						pi.on("input", async () => {
							if (--left > 0) return;
							await h.session.abort({ reason: USER_INTERRUPT_LABEL });
							await idle();
							stopped?.();
						});
					},
					h.dir,
					h.eventBus,
					new ExtensionRuntime(),
				),
			);
			await working();
			await ask("", ["first aside"]);
			for (let i = 0; i < enters; i++) {
				// Enter takes the text out before it submits it.
				h.mode.composer.setText("");
				await h.mode.composer.onSubmit?.(text, [text]);
			}
		}

		it("and a command typed without its slash runs", async () => {
			cfgBareSlashCommands.set(settings, true);
			const planned = vi.spyOn(h.mode, "handlePlanModeCommand").mockResolvedValue(true);
			await submitStopping("plan", undefined, 2);
			expect(planned).toHaveBeenCalledTimes(1);
			expect(h.mode.composer.text()).toBe("first aside");
		});

		it.each(["/stats --bogus", "/noop"])("and %s runs", async text => {
			await submitStopping(text);
			expect(h.mode.composer.text()).toBe("first aside");
		});

		it.each(["/queue later", "=> later"])("and %s sends its message alone", async text => {
			const sent: string[] = [];
			await submitStopping(text, () => {
				h.mode.onInputCallback = input => void sent.push(input.text);
			});
			expect(sent).toEqual(["later"]);
			expect(h.mode.composer.text()).toBe("first aside");
		});

		it("and a compaction queues the message", async () => {
			await submitStopping("later", () => {
				vi.spyOn(h.session, "isCompacting", "get").mockReturnValue(true);
			});
			expect(h.mode.compactionQueuedMessages.map(({ text }) => text)).toEqual(["later"]);
			expect(h.mode.composer.text()).toBe("first aside");
		});

		it.each([
			["!ls", "isBashRunning"],
			["$ 1 + 1", "isEvalRunning"],
		] as const)("and %s is refused, back in front of them", async (text, running) => {
			await submitStopping(text, () => {
				vi.spyOn(h.session, running, "get").mockReturnValue(true);
			});
			expect(h.mode.composer.text()).toBe(joined(text, "first aside"));
		});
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

	it("behind the prompt on edit, with the draft, once a stop had returned them", async () => {
		await working();
		await ask("my draft", ["first aside"]);
		await promptEntryId();
		const user = h.session.messages.find(message => message.role === "user")!;
		new InputController(h.mode).restoreQueuedMessagesToEditor({ abort: true });
		await idle();
		expect(h.mode.composer.text()).toBe(joined("first aside", "my draft"));
		await new SelectorController(h.mode).runTurnAction("edit", { role: "user", at: user.timestamp });
		expect(h.mode.composer.text()).toBe(joined("Long task", "first aside", "my draft"));
	});

	it("behind the prompt on edit, in the order they were sent, with an earlier one already back", async () => {
		await working();
		await ask("my draft", ["first aside"]);
		await promptEntryId();
		h.mode.returnAsides();
		const calls = sideCalls;
		await h.mode.askBtwWhileWorking({ question: "second aside", draft: { text: "second aside" } });
		await h.term.waitFor(() => sideCalls > calls);
		const user = h.session.messages.find(message => message.role === "user")!;
		await new SelectorController(h.mode).runTurnAction("edit", { role: "user", at: user.timestamp });
		expect(h.mode.composer.text()).toBe(joined("Long task", "first aside", "second aside", "my draft"));
	});

	it.each(["edit", "Esc"])(
		"behind the prompt of a second edit, which replaces the one restored by %s before",
		async how => {
			mainReply = Promise.resolve({ content: ["Done."] });
			await h.session.prompt("First task");
			await idle();
			await working();
			await ask("", ["first aside"]);
			await h.term.waitFor(() => JSON.stringify(h.session.messages).includes("Long task"));
			const [first, second] = h.session.messages.filter(message => message.role === "user");
			const selector = new SelectorController(h.mode);
			if (how === "edit") await selector.runTurnAction("edit", { role: "user", at: second!.timestamp });
			else await selector.restoreUnstartedTurn();
			expect(h.mode.composer.text()).toBe(`Long task${how === "Esc" ? "\n" : "\n\n"}first aside`);
			await selector.runTurnAction("edit", { role: "user", at: first!.timestamp });
			expect(h.mode.composer.text()).toBe(joined("First task", "first aside"));
		},
	);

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

	it.each([
		["one was edited", "first aside, edited\n\nok", "first aside, edited\n\nok"],
		["a short one was deleted and another word holds it", "first aside\n\nlook", "first aside\n\nlook"],
		["one of two alike was deleted", "first aside", "first aside"],
		["all were deleted", "", ""],
	])("as the user left them when a rewind is picked again after %s", async (_what, left, kept) => {
		const shows = (text: string) => (screen: string[]) => screen.some(line => line.includes(text));
		await working();
		await ask("", ["first aside", "ok", "first aside"]);
		await h.term.waitFor(() => h.session.messages.some(message => message.role === "user"));
		await h.mode.showTreeSelector();
		await h.term.waitFor(shows("Session Tree"));
		sideReply = Promise.resolve({ content: ["Summary"], delayMs: 60_000 });
		h.term.feed("\x1b[13;2u");
		await h.term.waitFor(shows("Summarizing branch"));
		await h.term.waitFor(() => sideReply === undefined);
		expect(h.mode.composer.text()).toBe(joined("first aside", "ok", "first aside"));
		h.mode.composer.setText(left);
		h.session.abortBranchSummary();
		await h.term.waitFor(shows("Session Tree"));
		h.term.press("up");
		await h.term.settle();
		h.term.press("enter");
		await h.term.waitFor(() => h.mode.composer.text().startsWith("Long task"));
		expect(h.mode.composer.text()).toBe(joined("Long task", kept));
	});

	it.each([
		["one was edited and one deleted", "first aside, edited"],
		["all were deleted", ""],
	])("as the user left them when a rewind's summary completes after %s", async (_what, left) => {
		const shows = (text: string) => (screen: string[]) => screen.some(line => line.includes(text));
		await working();
		await ask("");
		await h.term.waitFor(() => h.session.messages.some(message => message.role === "user"));
		await h.mode.showTreeSelector();
		await h.term.waitFor(shows("Session Tree"));
		const summary = Promise.withResolvers<MockResponse>();
		sideReply = summary.promise;
		h.term.feed("\x1b[13;2u");
		await h.term.waitFor(shows("Summarizing branch"));
		await h.term.waitFor(() => sideReply === undefined);
		expect(h.mode.composer.text()).toBe(joined("first aside", "second aside"));
		h.mode.composer.setText(left);
		summary.resolve({ content: ["Summary"] });
		await h.term.waitFor(() => h.mode.composer.text().startsWith("Long task"));
		await h.term.settle();
		expect(h.mode.composer.text()).toBe(joined("Long task", left));
	});

	it.each(["kept", "deleted"])("with its image %s when a rewind is picked again", async how => {
		const shows = (text: string) => (screen: string[]) => screen.some(line => line.includes(text));
		const image = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
		const richText = legacyTextToRichText("[Image #1]", { imageCount: 1 });
		await working();
		expect(
			await h.mode.askBtwWhileWorking({
				question: "[Image #1]",
				images: [image],
				draft: { text: "[Image #1]", richText },
			}),
		).toBe(true);
		await h.term.waitFor(() => sideCalls === 1 && h.session.messages.some(message => message.role === "user"));
		await h.mode.showTreeSelector();
		await h.term.waitFor(shows("Session Tree"));
		sideReply = Promise.resolve({ content: ["Summary"], delayMs: 60_000 });
		h.term.feed("\x1b[13;2u");
		await h.term.waitFor(shows("Summarizing branch"));
		await h.term.waitFor(() => sideReply === undefined);
		expect(h.mode.composer.pendingImages.map(({ data }) => data)).toEqual([image.data]);
		if (how === "deleted") h.mode.composer.setRichText([], []);
		h.session.abortBranchSummary();
		await h.term.waitFor(shows("Session Tree"));
		h.term.press("up");
		await h.term.settle();
		h.term.press("enter");
		await h.term.waitFor(() => h.mode.composer.text().startsWith("Long task"));
		expect(h.mode.composer.pendingImages.map(({ data }) => data)).toEqual(how === "kept" ? [image.data] : []);
	});
});

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { cfgSteeringTarget } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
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

		it("for two with the same text, when the turn the first one started is stopped", async () => {
			const { finish } = await working();
			await ask(draft, ["any update?", "any update?"]);
			const setup = heldSetup();
			finish();
			await setup.entered();
			await h.term.waitFor(() => h.session.agent.peekSteeringQueue().length === 1);
			new InputController(h.mode).restoreQueuedMessagesToEditor({ abort: true });
			setup.answer(undefined);
			await idle();
			expect(h.mode.composer.text()).toBe(joined("any update?", "any update?", draft));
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
});

// Slash commands in a `=>` list sent while a turn streams run as commands, never as prose (#6884, #13095).
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { parseQueueShorthand } from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/queue-input";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { parseLoopArgs } from "@oh-my-pi/pi-coding-agent/modes/loop-limit";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { Skill } from "../src/extensibility/skills";
import { Composer } from "../src/ui/composer/composer";

function requestedPrompts(mock: MockModel): string[] {
	return mock.calls.map(call => {
		const message = call.context.messages.findLast(message => message.role === "user");
		if (!message) return "";
		if (typeof message.content === "string") return message.content;
		return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
	});
}

describe("queue shorthand sent while a turn streams", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		vi.restoreAllMocks();
	});

	async function setup() {
		const turn = Promise.withResolvers<void>();
		const streaming = Promise.withResolvers<void>();
		let first = true;
		let gate: { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
		let failNextCall = false;
		let onHotkeys: (() => Promise<unknown>) | undefined;
		let goalGate: { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
		let btwBusy = false;
		let keepBtwRunning = false;
		let focusedAgentId: string | undefined;
		const heldWhileFocused = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async () => {
				// Hold the first turn open so the list arrives mid-turn.
				if (first) {
					first = false;
					streaming.resolve();
					await turn.promise;
				} else if (gate) {
					const held = gate;
					gate = undefined;
					held.reached.resolve();
					await held.release.promise;
				} else if (failNextCall) {
					failNextCall = false;
					return { stopReason: "error", errorMessage: "provider down" };
				}
				return { content: ["ok"] };
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
			convertToLlm,
		});
		authStorage = await AuthStorage.create(":memory:");
		const modelRegistry = new ModelRegistry(authStorage);
		let apiKey = async (): Promise<string | undefined> => "test-key";
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(() => apiKey());
		const sessionManager = SessionManager.inMemory();
		const events: string[] = [];
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.registerCommand("fail", {
					handler: async () => {
						throw new Error("setup broke");
					},
				});
				pi.registerCommand("note", {
					handler: async args => {
						events.push(`note ${args} streaming=${session?.isStreaming}`);
					},
				});
			},
			process.cwd(),
			new EventBus(),
			runtime,
			"queue-mid-turn-test",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
		const live = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false, "retry.enabled": false }),
			modelRegistry,
			extensionRunner,
			// A file command runs a model turn of its own; a `side` one answers as a /btw side question.
			slashCommands: [
				{ name: "ask", description: "Ask", content: "ASK $ARGUMENTS", source: "test" },
				{ name: "aside", description: "Aside", content: "ASIDE $ARGUMENTS", side: true, source: "test" },
			],
			customCommands: [
				{
					path: "boom",
					resolvedPath: "boom",
					source: "bundled",
					command: {
						name: "boom",
						description: "Throws",
						execute: () => {
							throw new Error("setup broke");
						},
					},
				},
			],
		});
		session = live;
		live.setFollowUpMode("one-at-a-time", false);
		// As in interactive mode: a dropped prompt the session reports lands in an empty composer.
		live.setPromptDropped(prompt => {
			if (!composer.text().trim()) composer.setText(prompt.text);
		});

		const showError = vi.fn();
		const composer = new Composer();
		const skillCommands = new Map<string, Skill>();
		const ctx = {
			composer,
			session: live,
			viewSession: live,
			sessionManager: live.sessionManager,
			collabGuest: undefined,
			/** The step watcher reads this only once the run yielded: a read then while focused means it held the steps. */
			get focusedAgentId() {
				if (focusedAgentId !== undefined && !live.isStreaming) heldWhileFocused.resolve();
				return focusedAgentId;
			},
			yieldCompaction: undefined,
			compactionQueueOrigin: undefined,
			compactionQueuedMessages: [],
			fileSlashCommands: new Set<string>(["ask", "aside"]),
			skillCommands,
			locallySubmittedUserSignatures: new Set<string>(),
			loopModeEnabled: false,
			loopPrompt: undefined as string | undefined,
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError,
			updatePendingMessagesDisplay: () => {},
			recordLocalSubmission: () => () => {},
			withLocalSubmission: async <T>(_text: string, fn: () => Promise<T>) => fn(),
			hasPendingSubmission: () => false,
			handleHotkeysCommand: async () => {
				events.push(`hotkeys streaming=${live.isStreaming}`);
				await onHotkeys?.();
			},
			handleGoalModeCommand: async (objective?: string) => {
				events.push(`goal ${objective} streaming=${live.isStreaming}`);
				if (goalGate) {
					goalGate.reached.resolve();
					await goalGate.release.promise;
				}
				return true;
			},
			// As interactive mode's `/loop`: enable the loop and return the inline body to send.
			handleLoopCommand: async (args: string) => {
				const parsed = parseLoopArgs(args);
				if (typeof parsed === "string") throw new Error(parsed);
				ctx.loopModeEnabled = true;
				return parsed.prompt;
			},
			setLoopPrompt: (prompt: string) => {
				if (ctx.loopModeEnabled) ctx.loopPrompt = prompt;
			},
			pauseLoop: () => {
				ctx.loopPrompt = undefined;
			},
			handleBtwCommand: async (question: string, _images: unknown, title?: string) => {
				// As the /btw controller: a second question cannot start while the first still runs.
				if (btwBusy) return false;
				btwBusy = keepBtwRunning;
				events.push(`btw ${question} (${title}) streaming=${live.isStreaming}`);
				return true;
			},
			// As interactive mode's `/new`: replace the session, then reset the session UI.
			handleNewCommand: async () => {
				await live.newSession();
				ctx.clearTransientSessionUi({ sessionReplaced: true });
			},
			clearTransientSessionUi: () => input.releaseCompactionQueueOnReset(),
		} as unknown as InteractiveModeContext;
		const helpers = new UiHelpers(ctx);
		const input = new InputController(ctx);
		const commands = new CommandController(ctx);
		let atYield: Promise<void> | undefined;
		Object.assign(ctx, {
			isKnownSlashCommand: (text: string) => helpers.isKnownSlashCommand(text),
			flushCompactionQueue: (options?: { willRetry?: boolean; step?: boolean }) =>
				helpers.flushCompactionQueue(options),
			queueCompactionMessage: (
				text: string,
				mode: "steer" | "followUp",
				images?: ImageContent[],
				options?: { preserveDraft?: boolean; richText?: readonly RichTextPart[]; audios?: AudioContent[] },
			) => helpers.queueCompactionMessage(text, mode, images, options),
			restoreCompactionQueueToEditor: (status?: string) => input.restoreCompactionQueueToEditor(status),
			waitForSubmissionDispatches: () => input.waitForSubmissionDispatches(),
			runQueuedStepsAtYield: () => {
				atYield = commands.runQueuedStepsAtYield();
			},
		});

		const running = live.prompt("long turn");
		await streaming.promise;
		mock.reset();

		const queueMidTurn = async (list: string) => {
			const body = parseQueueShorthand(list);
			if (body === undefined) throw new Error("Expected queue shorthand");
			await input.handleQueueCommand(body);
		};
		const finishTurn = async () => {
			turn.resolve();
			await running;
			await live.waitForIdle();
			await atYield;
			// The step flush starts its prompt without awaiting it.
			await live.waitForAdmittedSubmissions();
			await live.waitForIdle();
		};
		/** Focus a subagent (`id`) or main (`undefined`), as the session focus controller does. */
		const focus = (id: string | undefined) => {
			focusedAgentId = id;
		};
		const setApiKey = (key: () => Promise<string | undefined>) => {
			apiKey = key;
		};
		/** Hold the next model call until released. */
		const holdNextCall = () => {
			gate = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			return gate;
		};
		/** End the next model call in a provider error. */
		const failNextModelCall = () => {
			failNextCall = true;
		};
		/** Run `hook` inside the next `/hotkeys`, before it returns. */
		const duringHotkeys = (hook: () => Promise<unknown>) => {
			onHotkeys = hook;
		};
		/** Hold `/goal` once it runs until released. */
		const holdGoal = () => {
			goalGate = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			return goalGate;
		};
		/** Keep each /btw side question running, so the next one cannot start. */
		const keepSideQuestionsRunning = () => {
			keepBtwRunning = true;
		};
		return {
			mock,
			events,
			showError,
			holdGoal,
			keepSideQuestionsRunning,
			composer,
			ctx,
			input,
			skillCommands,
			live,
			queueMidTurn,
			finishTurn,
			setApiKey,
			holdNextCall,
			failNextModelCall,
			duringHotkeys,
			focus,
			heldWhileFocused: heldWhileFocused.promise,
		};
	}

	it("runs a read-only builtin at once and applies the others when the turn yields", async () => {
		const { mock, events, showError, queueMidTurn, finishTurn } = await setup();

		await queueMidTurn("=>\n1. /hotkeys\n2. /goal ship it\n3. ITEM THREE");
		expect(events).toEqual(["hotkeys streaming=true"]);

		await finishTurn();
		expect(events).toEqual(["hotkeys streaming=true", "goal ship it streaming=false"]);
		expect(requestedPrompts(mock)).toEqual(["ITEM THREE"]);
		expect(showError).not.toHaveBeenCalled();
	});

	it("runs a queued extension command at the yield, in list order", async () => {
		const { mock, events, showError, queueMidTurn, finishTurn } = await setup();

		await queueMidTurn("=>\n1. ITEM ONE\n2. /note hi\n3. ITEM THREE");
		expect(showError).not.toHaveBeenCalled();
		expect(events).toEqual([]);

		await finishTurn();
		expect(events).toEqual(["note hi streaming=false"]);
		expect(requestedPrompts(mock)).toEqual(["ITEM ONE", "ITEM THREE"]);
	});

	it("holds a read-only builtin listed after a held step until that step ran", async () => {
		const { mock, events, queueMidTurn, finishTurn } = await setup();

		await queueMidTurn("=>\n1. /goal ship it\n2. /hotkeys\n3. ITEM THREE");
		expect(events).toEqual([]);

		await finishTurn();
		expect(events).toEqual(["goal ship it streaming=false", "hotkeys streaming=false"]);
		expect(requestedPrompts(mock)).toEqual(["ITEM THREE"]);
	});

	it("holds the steps while a subagent is focused and applies them to main once it is back", async () => {
		const { mock, events, queueMidTurn, finishTurn, focus, heldWhileFocused } = await setup();

		await queueMidTurn("=>\n1. /goal ship it\n2. ITEM TWO");
		focus("sub-1");
		const finished = finishTurn();
		await heldWhileFocused;
		expect(events).toEqual([]);
		expect(requestedPrompts(mock)).toEqual([]);

		focus(undefined);
		await finished;
		expect(events).toEqual(["goal ship it streaming=false"]);
		expect(requestedPrompts(mock)).toEqual(["ITEM TWO"]);
	});

	it("returns the rest of the list when the conversation changes while a read-only builtin runs", async () => {
		const { mock, events, composer, live, queueMidTurn, finishTurn, duringHotkeys } = await setup();
		duringHotkeys(() => live.sessionManager.newSession());

		await queueMidTurn("=>\n1. /hotkeys\n2. ITEM TWO\n3. /note dependent");
		await finishTurn();

		expect(events).toEqual(["hotkeys streaming=true"]);
		expect(requestedPrompts(mock)).toEqual([]);
		expect(composer.text()).toBe("=>\n1. ITEM TWO\n2. /note dependent");
	});

	it("returns the rest of the list when the run is stopped while a read-only builtin runs", async () => {
		const { mock, events, composer, input, queueMidTurn, finishTurn, duringHotkeys } = await setup();
		// Esc's stop path: hand the queue back to the editor and abort the turn.
		duringHotkeys(async () => input.restoreQueuedMessagesToEditor({ abort: true }));

		await queueMidTurn("=>\n1. /hotkeys\n2. /goal ship it\n3. ITEM THREE");
		await finishTurn();

		expect(events).toEqual(["hotkeys streaming=true"]);
		expect(requestedPrompts(mock)).toEqual([]);
		expect(composer.text()).toBe("=>\n1. /goal ship it\n2. ITEM THREE");
	});

	it("stops the list at a builtin that reports failure", async () => {
		const { mock, events, composer, queueMidTurn, finishTurn } = await setup();

		// `/commit` without the eval `commit` namespace consumes the input and reports failure.
		await queueMidTurn("=>\n1. /commit\n2. ITEM TWO\n3. /note dependent");
		await finishTurn();

		expect(requestedPrompts(mock)).toEqual([]);
		expect(events).toEqual([]);
		expect(composer.text()).toBe("=>\n1. /commit\n2. ITEM TWO\n3. /note dependent");
	});

	it("keeps later input behind the held steps", async () => {
		const { mock, queueMidTurn, finishTurn } = await setup();

		await queueMidTurn("=>\n1. /goal ship it\n2. ITEM TWO");
		await queueMidTurn("=> LATER");

		await finishTurn();
		await finishTurn();
		expect(requestedPrompts(mock)).toEqual(["ITEM TWO", "LATER"]);
	});

	it("returns a failed step and every step after it to the editor", async () => {
		const { mock, events, composer, queueMidTurn, finishTurn, setApiKey } = await setup();

		await queueMidTurn("=>\n1. /goal ship it\n2. ITEM TWO\n3. /note hi\n4. ITEM FOUR");
		setApiKey(async () => undefined);
		await finishTurn();

		expect(requestedPrompts(mock)).toEqual([]);
		expect(events).toEqual(["goal ship it streaming=false"]);
		const restored = composer.text();
		for (const step of ["ITEM TWO", "/note hi", "ITEM FOUR"]) expect(restored).toContain(step);
	});

	it("stops the list at a step prompt dropped before it reached the model", async () => {
		const { mock, events, composer, live, queueMidTurn, finishTurn, setApiKey } = await setup();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		setApiKey(async () => {
			reached.resolve();
			await release.promise;
			return "test-key";
		});

		await queueMidTurn("=>\n1. /goal ship it\n2. ITEM TWO\n3. /note hi\n4. ITEM FOUR");
		const finished = finishTurn();
		await reached.promise;
		// An abort racing turn setup drops the step prompt without rejecting it by default.
		await live.abort();
		release.resolve();
		await finished;

		expect(requestedPrompts(mock)).toEqual([]);
		expect(events).toEqual(["goal ship it streaming=false"]);
		for (const step of ["ITEM TWO", "/note hi", "ITEM FOUR"]) expect(composer.text()).toContain(step);
	});

	it("stops the list at an extension command that fails", async () => {
		const { mock, events, composer, queueMidTurn, finishTurn } = await setup();

		await queueMidTurn("=>\n1. /fail\n2. ITEM TWO\n3. /note dependent");
		await finishTurn();

		expect(requestedPrompts(mock)).toEqual([]);
		expect(events).toEqual([]);
		expect(composer.text()).toBe("=>\n1. /fail\n2. ITEM TWO\n3. /note dependent");
	});

	it("returns the later steps on Esc while a leading command runs its own turn", async () => {
		const { mock, events, composer, input, queueMidTurn, finishTurn, holdNextCall } = await setup();

		await queueMidTurn("=>\n1. /ask why\n2. /note dependent\n3. ITEM THREE");
		const call = holdNextCall();
		const finished = finishTurn();
		await call.reached.promise;
		input.restoreQueuedMessagesToEditor({ abort: true });
		call.release.resolve();
		await finished;

		expect(requestedPrompts(mock)).toEqual(["ASK why"]);
		expect(events).toEqual([]);
		expect(composer.text()).toBe("=>\n1. /note dependent\n2. ITEM THREE");
	});

	it("returns held steps to the editor as a list", async () => {
		const { composer, input, queueMidTurn, finishTurn } = await setup();

		await queueMidTurn("=>\n1. /note hi\n2. B");
		input.restoreQueuedMessagesToEditor({ abort: true });
		await finishTurn();

		expect(composer.text()).toBe("=>\n1. /note hi\n2. B");
	});

	it("dequeues the newest held step before an earlier follow-up", async () => {
		const { mock, events, composer, input, queueMidTurn, finishTurn } = await setup();

		await queueMidTurn("=>\n1. ITEM ONE\n2. /goal X\n3. ITEM THREE");
		input.handleDequeue();
		expect(composer.text()).toBe("=> ITEM THREE");
		composer.setText("");

		await finishTurn();
		expect(requestedPrompts(mock)).toEqual(["ITEM ONE"]);
		expect(events).toEqual(["goal X streaming=false"]);
	});

	it("returns a final step prompt that fails after its setup began", async () => {
		const { mock, events, composer, ctx, queueMidTurn, finishTurn, setApiKey } = await setup();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		setApiKey(async () => {
			reached.resolve();
			await release.promise;
			return undefined;
		});

		await queueMidTurn("=>\n1. /note hi\n2. A");
		const finished = finishTurn();
		await reached.promise;
		release.resolve();
		await finished;

		expect(requestedPrompts(mock)).toEqual([]);
		expect(events).toEqual(["note hi streaming=false"]);
		expect(ctx.compactionQueuedMessages).toEqual([]);
		expect(composer.text()).toBe("=> A");
	});

	it("stops the list at a skill step dropped before it reached the model", async () => {
		const { mock, events, composer, skillCommands, live, queueMidTurn, finishTurn, setApiKey } = await setup();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "queue-skill-"));
		try {
			const filePath = path.join(dir, "SKILL.md");
			await Bun.write(filePath, "---\nname: setup\ndescription: Setup\n---\nSet things up.\n");
			skillCommands.set("skill:setup", { name: "setup", filePath, baseDir: dir } as Skill);
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			setApiKey(async () => {
				reached.resolve();
				await release.promise;
				return "test-key";
			});

			await queueMidTurn("=>\n1. /goal ship it\n2. /skill:setup now\n3. /note dependent");
			const finished = finishTurn();
			await reached.promise;
			await live.abort();
			release.resolve();
			await finished;

			expect(requestedPrompts(mock)).toEqual([]);
			expect(events).toEqual(["goal ship it streaming=false"]);
			expect(composer.text()).toContain("/note dependent");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("stops the list at a custom command that fails", async () => {
		const { mock, events, composer, queueMidTurn, finishTurn } = await setup();

		await queueMidTurn("=>\n1. /boom\n2. ITEM TWO\n3. /note dependent");
		await finishTurn();

		expect(requestedPrompts(mock)).toEqual([]);
		expect(events).toEqual([]);
		expect(composer.text()).toBe("=>\n1. /boom\n2. ITEM TWO\n3. /note dependent");
	});

	it("stops the list when a step's turn ends in a provider error", async () => {
		const { mock, events, composer, queueMidTurn, finishTurn, failNextModelCall } = await setup();
		failNextModelCall();

		await queueMidTurn("=>\n1. /goal ship it\n2. ITEM TWO\n3. /note dependent\n4. ITEM FOUR");
		await finishTurn();

		expect(requestedPrompts(mock)).toEqual(["ITEM TWO"]);
		expect(events).toEqual(["goal ship it streaming=false"]);
		expect(composer.text()).toBe("=>\n1. /note dependent\n2. ITEM FOUR");
	});

	it("continues the rest of the list in the new session a held /new starts", async () => {
		const { mock, composer, live, queueMidTurn, finishTurn } = await setup();
		const before = live.sessionManager.getSessionId();

		await queueMidTurn("=>\n1. /new\n2. ITEM TWO");
		await finishTurn();

		expect(live.sessionManager.getSessionId()).not.toBe(before);
		expect(requestedPrompts(mock)).toEqual(["ITEM TWO"]);
		expect(mock.calls.at(-1)?.context.messages.filter(message => message.role === "user")).toHaveLength(1);
		expect(composer.text()).toBe("");
	});

	it("keeps the body of a held /loop as the loop prompt", async () => {
		const { mock, ctx, queueMidTurn, finishTurn } = await setup();

		await queueMidTurn("=>\n1. /loop 3 fix bugs\n2. /note after");
		await finishTurn();

		expect(requestedPrompts(mock)).toEqual(["fix bugs"]);
		expect(ctx.loopModeEnabled).toBe(true);
		expect(ctx.loopPrompt).toBe("fix bugs");
	});

	it("answers a held side file command as a /btw side question", async () => {
		const { mock, events, queueMidTurn, finishTurn } = await setup();

		await queueMidTurn("=>\n1. /aside why\n2. ITEM TWO");
		await finishTurn();

		expect(events).toEqual(["btw ASIDE why (/aside why) streaming=false"]);
		expect(requestedPrompts(mock)).toEqual(["ITEM TWO"]);
	});

	it("returns the rest of the list on a /new the user runs while a held command awaits", async () => {
		const { mock, events, ctx, composer, queueMidTurn, finishTurn, holdGoal } = await setup();
		const goal = holdGoal();

		await queueMidTurn("=>\n1. /goal ship it\n2. ITEM TWO\n3. /note dependent");
		const finished = finishTurn();
		await goal.reached.promise;
		// Started from the editor, outside the held command.
		await ctx.handleNewCommand();
		goal.release.resolve();
		await finished;

		expect(requestedPrompts(mock)).toEqual([]);
		expect(events).toEqual(["goal ship it streaming=false"]);
		expect(composer.text()).toBe("=>\n1. ITEM TWO\n2. /note dependent");
	});

	it("returns a held side command that cannot start, and the steps after it", async () => {
		const { mock, events, composer, queueMidTurn, finishTurn, keepSideQuestionsRunning } = await setup();
		keepSideQuestionsRunning();

		await queueMidTurn("=>\n1. /aside one\n2. /aside two\n3. ITEM THREE");
		await finishTurn();

		expect(events).toEqual(["btw ASIDE one (/aside one) streaming=false"]);
		expect(requestedPrompts(mock)).toEqual([]);
		expect(composer.text()).toBe("=>\n1. /aside two\n2. ITEM THREE");
	});

	it("returns a held step that would open a picker, and the steps after it", async () => {
		const { mock, events, ctx, composer, queueMidTurn, finishTurn } = await setup();
		Object.assign(ctx, { showModelSelector: () => events.push("model picker") });

		await queueMidTurn("=>\n1. /goal ship it\n2. /model\n3. ITEM THREE");
		await finishTurn();

		expect(events).toEqual(["goal ship it streaming=false"]);
		expect(requestedPrompts(mock)).toEqual([]);
		expect(composer.text()).toBe("=>\n1. /model\n2. ITEM THREE");
	});

	it("stops the list when a step compacts first and its turn then ends in a provider error", async () => {
		const { mock, events, composer, live, queueMidTurn, finishTurn, setApiKey, failNextModelCall } = await setup();
		failNextModelCall();
		// As pre-prompt compaction does: a shorter transcript replaces the messages while the step's turn sets up.
		setApiKey(async () => {
			setApiKey(async () => "test-key");
			live.replaceMessagesFromSessionContext([]);
			return "test-key";
		});

		await queueMidTurn("=>\n1. /goal ship it\n2. ITEM TWO\n3. /note dependent\n4. ITEM FOUR");
		await finishTurn();

		expect(requestedPrompts(mock)).toEqual(["ITEM TWO"]);
		expect(events).toEqual(["goal ship it streaming=false"]);
		expect(composer.text()).toBe("=>\n1. /note dependent\n2. ITEM FOUR");
	});

	it.each(["/model no-such-model", "/switch no-such-model", "/effort no-such-level", "/force:no-such-tool"])(
		"stops the list at a held %s",
		async command => {
			const { mock, ctx, composer, live, showError, queueMidTurn, finishTurn } = await setup();
			Object.assign(ctx, { settings: live.settings });

			await queueMidTurn(`=>\n1. ${command}\n2. ITEM TWO`);
			await finishTurn();

			expect(showError).toHaveBeenCalled();
			expect(requestedPrompts(mock)).toEqual([]);
			expect(composer.text()).toBe(`=>\n1. ${command}\n2. ITEM TWO`);
		},
	);

	it("stops the list at a held /model whose switch fails", async () => {
		const { mock, ctx, composer, live, queueMidTurn, finishTurn } = await setup();
		const model = live.modelRegistry.getAll()[0]!;
		const switchSessionModel = vi.fn(async () => false);
		Object.assign(ctx, { settings: live.settings, switchSessionModel });

		await queueMidTurn(`=>\n1. /model ${model.provider}/${model.id}\n2. ITEM TWO`);
		await finishTurn();

		expect(switchSessionModel).toHaveBeenCalledTimes(1);
		expect(requestedPrompts(mock)).toEqual([]);
		expect(composer.text()).toBe(`=>\n1. /model ${model.provider}/${model.id}\n2. ITEM TWO`);
	});

	it("stops the list at a held /resume whose switch is cancelled", async () => {
		const { mock, ctx, composer, live, queueMidTurn, finishTurn } = await setup();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "queue-resume-"));
		try {
			const id = "019ed676-0000-7000-8000-000000000000";
			const cwd = live.sessionManager.getCwd();
			const header = { type: "session", id, timestamp: "2026-01-01T00:00:00.000Z", cwd };
			await Bun.write(path.join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`), `${JSON.stringify(header)}\n`);
			vi.spyOn(live.sessionManager, "getSessionDir").mockReturnValue(dir);
			const handleResumeSession = vi.fn(async () => false);
			Object.assign(ctx, { handleResumeSession });

			await queueMidTurn(`=>\n1. /resume ${id}\n2. ITEM TWO`);
			await finishTurn();

			expect(handleResumeSession).toHaveBeenCalledTimes(1);
			expect(requestedPrompts(mock)).toEqual([]);
			expect(composer.text()).toBe(`=>\n1. /resume ${id}\n2. ITEM TWO`);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it.each(["/resume @claude", "/login anthropic", "/logout anthropic", "/marketplace install"])(
		"returns a held %s, whose argument still opens a picker, and the steps after it",
		async command => {
			const { mock, events, ctx, composer, queueMidTurn, finishTurn } = await setup();
			const open = async () => void events.push("picker");
			Object.assign(ctx, {
				showSessionSelector: open,
				showOAuthSelector: open,
				showPluginSelector: open,
				oauthManualInput: { hasPending: () => false },
			});

			await queueMidTurn(`=>\n1. ${command}\n2. ITEM TWO`);
			await finishTurn();

			expect(events).toEqual([]);
			expect(requestedPrompts(mock)).toEqual([]);
			expect(composer.text()).toBe(`=>\n1. ${command}\n2. ITEM TWO`);
		},
	);

	it("invokes a skill listed first instead of sending its command as text", async () => {
		const { mock, events, skillCommands, queueMidTurn, finishTurn } = await setup();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "queue-skill-"));
		try {
			const filePath = path.join(dir, "SKILL.md");
			await Bun.write(filePath, "---\nname: setup\ndescription: Setup\n---\nSet things up.\n");
			skillCommands.set("skill:setup", { name: "setup", filePath, baseDir: dir } as Skill);

			await queueMidTurn("=>\n1. /skill:setup now\n2. /note after");
			await finishTurn();

			expect(requestedPrompts(mock)).toHaveLength(1);
			expect(requestedPrompts(mock)[0]).toContain("Set things up.");
			expect(events).toEqual(["note after streaming=false"]);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("returns the rest of the list on Esc while a held step's command runs after the turn ended", async () => {
		const { mock, events, ctx, input, composer, queueMidTurn, finishTurn, holdGoal } = await setup();
		// Nothing else owns Esc: no side panel, report, ask or async wait.
		Object.assign(ctx, {
			mcpTestEscapeHandlers: new Set(),
			hasActiveBtw: () => false,
			handleTangentEscape: () => false,
			hasActiveOmfg: () => false,
			hasActiveCleanse: () => false,
			dismissCommandReport: () => false,
			dismissDeferredCommandOutput: () => false,
			eventController: { isAwaitingAsyncWork: () => false },
			cancelAsk: () => false,
		});
		const goal = holdGoal();

		await queueMidTurn("=>\n1. /goal ship it\n2. ITEM TWO\n3. /note dependent");
		const finished = finishTurn();
		await goal.reached.promise;
		input.handleInterrupt();
		goal.release.resolve();
		await finished;

		expect(events).toEqual(["goal ship it streaming=false"]);
		expect(requestedPrompts(mock)).toEqual([]);
		expect(composer.text()).toBe("=>\n1. ITEM TWO\n2. /note dependent");
	});

	it("keeps the recording of a follow-up sent behind held steps", async () => {
		const { mock, composer, input, queueMidTurn, finishTurn } = await setup();
		const audio: AudioContent = { type: "audio", data: "YXVkaW8=", mimeType: "audio/mpeg" };

		await queueMidTurn("=>\n1. /goal ship it\n2. ITEM TWO");
		composer.attachAudio(audio);
		composer.insertText("listen");
		await input.handleFollowUp();
		await finishTurn();

		const sent = mock.calls.at(-1)?.context.messages.findLast(message => message.role === "user");
		expect(Array.isArray(sent?.content) && sent.content.some(part => part.type === "audio")).toBe(true);
	});
});

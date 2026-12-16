// Slash commands in a `=>` list sent while a turn streams run as commands, never as prose (#6884, #13095).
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
		const mock = createMockModel({
			handler: async () => {
				// Hold the first turn open so the list arrives mid-turn.
				if (first) {
					first = false;
					streaming.resolve();
					await turn.promise;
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
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry,
			extensionRunner,
		});
		session = live;
		live.setFollowUpMode("one-at-a-time", false);

		const showError = vi.fn();
		const composer = new Composer();
		const ctx = {
			composer,
			session: live,
			viewSession: live,
			sessionManager: live.sessionManager,
			collabGuest: undefined,
			focusedAgentId: undefined,
			yieldCompaction: undefined,
			compactionQueueOrigin: undefined,
			compactionQueuedMessages: [],
			fileSlashCommands: new Set<string>(),
			skillCommands: new Map(),
			loopModeEnabled: false,
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError,
			updatePendingMessagesDisplay: () => {},
			recordLocalSubmission: () => () => {},
			withLocalSubmission: async <T>(_text: string, fn: () => Promise<T>) => fn(),
			hasPendingSubmission: () => false,
			handleHotkeysCommand: () => {
				events.push(`hotkeys streaming=${live.isStreaming}`);
			},
			handleGoalModeCommand: async (objective?: string) => {
				events.push(`goal ${objective} streaming=${live.isStreaming}`);
				return true;
			},
		} as unknown as InteractiveModeContext;
		const helpers = new UiHelpers(ctx);
		const input = new InputController(ctx);
		const commands = new CommandController(ctx);
		let atYield: Promise<void> | undefined;
		Object.assign(ctx, {
			isKnownSlashCommand: (text: string) => helpers.isKnownSlashCommand(text),
			flushCompactionQueue: (options?: { willRetry?: boolean; throwOnDrop?: boolean }) =>
				helpers.flushCompactionQueue(options),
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
		const setApiKey = (key: () => Promise<string | undefined>) => {
			apiKey = key;
		};
		return { mock, events, showError, composer, live, queueMidTurn, finishTurn, setApiKey };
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
});

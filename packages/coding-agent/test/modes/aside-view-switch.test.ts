/**
 * An aside (`steeringTarget: aside`) belongs to main's chat: it leaves the screen while a subagent's
 * view covers main and comes back with it, whatever happened to it meanwhile. Drives a real
 * `InteractiveMode`, so the focus change, the parked transcript and the keys are the real ones.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { nodeText } from "../helpers/btw-ui";
import { createModeTerminal, type ModeTerminal } from "../helpers/mode-terminal";
import { assistantMessage } from "../helpers/tcodingagen17";

describe.each([
	["Tern", true],
	["a plain terminal", false],
] as const)("an aside across a subagent view in %s", (_name, native) => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let main: AgentSession;
	let worker: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let answers: PromiseWithResolvers<EphemeralTurnResult>[];
	/** Saves of side answers: a view switch waits for them, and refuses a new question meanwhile. */
	let saves: Promise<unknown>[];

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-aside-view-");
		await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides: { "startup.quiet": true } });
		authStorage = await AuthStorage.create(":memory:");
		const models = new ModelRegistry(authStorage);
		const model = models.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 in the registry");
		const agent = () => new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		main = new AgentSession({
			agent: agent(),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({
				"startup.quiet": true,
				steeringTarget: "aside",
				"display.smoothStreaming": false,
			}),
			modelRegistry: models,
		});
		worker = new AgentSession({
			agent: agent(),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: models,
		});
		answers = [];
		saves = [];
		const upsert = BtwHistoryStore.prototype.upsert;
		vi.spyOn(BtwHistoryStore.prototype, "upsert").mockImplementation(function (this: BtwHistoryStore, record) {
			const save = upsert.call(this, record);
			saves.push(save);
			return save;
		});
		vi.spyOn(main, "runEphemeralTurn").mockImplementation(() => {
			const answer = Promise.withResolvers<EphemeralTurnResult>();
			answers.push(answer);
			return answer.promise;
		});
		term = createModeTerminal({ columns: 120, rows: 40 });
		await term.start();
		vi.spyOn(term.frame.shell, "native").mockReturnValue(native);
		mode = new InteractiveMode(main, "test", undefined, undefined, undefined, undefined, term.frame);
		await mode.init({ suppressWelcomeIntro: true });
		AgentRegistry.global().register({
			id: "AsideWorker",
			displayName: "AsideWorker",
			kind: "sub",
			parentId: "Main",
			session: worker,
			status: "running",
		});
		await mode.renderInitialMessages();
		await says(worker, user("WORKER_PROMPT"));
		await says(main, user("MAIN_PROMPT"));
	});

	afterEach(async () => {
		AgentRegistry.global().unregister("AsideWorker");
		await worker.dispose();
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await main.dispose();
		vi.restoreAllMocks();
		authStorage.close();
		tempDir.removeSync();
	});

	let clock = 0;
	/** Message times strictly increase, as in a real chat. */
	const stamp = () => (clock = Math.max(Date.now(), clock + 1));
	const user = (text: string): AgentMessage => ({
		role: "user",
		content: [{ type: "text", text }],
		timestamp: stamp(),
	});
	const reply = (text: string): AssistantMessage => ({ ...assistantMessage(text), timestamp: stamp() });

	async function says(session: AgentSession, message: AgentMessage): Promise<void> {
		session.agent.emitExternalEvent({ type: "message_start", message });
		session.agent.emitExternalEvent({ type: "message_end", message });
		await settle();
	}

	/** Main begins `partial` and leaves it streaming. */
	function streams(partial: AssistantMessage): void {
		main.agent.emitExternalEvent({ type: "message_start", message: partial });
		main.agent.emitExternalEvent({
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "", partial },
		});
	}

	async function settle(): Promise<void> {
		await main.settleInFlightMessagePersistence();
		await worker.settleInFlightMessagePersistence();
		await Bun.sleep(5);
		await Promise.all(saves);
	}

	const ask = async (text: string) => {
		const asked = answers.length;
		expect(await mode.askBtwWhileWorking({ question: text, draft: { text } })).toBe(true);
		await settle();
		// Later messages are newer than this one.
		await Bun.sleep(2);
		return asked;
	};
	const answer = async (index: number, text: string) => {
		const message = assistantMessage(text);
		answers[index]!.resolve({
			replyText: text,
			assistantMessage: message,
			messages: [message],
		} as EphemeralTurnResult);
		await settle();
	};
	/** Leaves the subagent's view with main's rebuild held back, as by an event still being handled, until `finish()`. */
	const startReturn = () => {
		const handling = Promise.withResolvers<void>();
		const handled = mode.eventController.runSerialized(() => handling.promise);
		const back = mode.unfocusSession();
		return async () => {
			expect(chat()).not.toContain("MAIN_PROMPT");
			handling.resolve();
			await Promise.all([handled, back]);
			await settle();
		};
	};
	const viewWorker = async () => {
		await mode.focusAgentSession("AsideWorker");
		await settle();
		expect(chat()).toContain("WORKER_PROMPT");
	};
	const viewMain = async () => {
		await mode.unfocusSession();
		await settle();
		expect(chat()).toContain("MAIN_PROMPT");
	};

	const heldCard = (): string => {
		const view = mode.shell.dock.slot("btwAside").view();
		return view ? nodeText(view as UiNode) : "";
	};
	const rows = () => mode.shell.transcript.blocks().map(block => nodeText(block.node));
	const chat = () => rows().join("\n");
	const onScreen = () => `${chat()}\n${heldCard()}`;
	const order = (...needles: string[]) => rows().flatMap(row => needles.filter(needle => row.includes(needle)));

	it("hides a running aside with main's chat and shows it again once, still running", async () => {
		await ask("ASIDE_QUESTION");
		expect(heldCard()).toContain("ASIDE_QUESTION");

		await viewWorker();
		expect(onScreen()).not.toContain("ASIDE_QUESTION");

		await viewMain();
		expect(heldCard()).toContain("ASIDE_QUESTION");
		expect(chat()).not.toContain("ASIDE_QUESTION");
		await answer(0, "ASIDE_ANSWER");
		expect(heldCard()).toContain("ASIDE_ANSWER");
	});

	it("shows an answer that finished behind the subagent's view on return only", async () => {
		await ask("ASIDE_QUESTION");
		await viewWorker();
		await answer(0, "ASIDE_ANSWER");
		expect(onScreen()).not.toContain("ASIDE_");

		await viewMain();
		expect(heldCard()).toContain("ASIDE_ANSWER");
	});

	it("leaves an aside alone when Tab, the fold key, Escape or copy is pressed in the subagent's view", async () => {
		await ask("ASIDE_QUESTION");
		await answer(0, "ASIDE_ANSWER");
		await viewWorker();

		expect(mode.handleBtwTabKey()).toBe(false);
		expect(mode.handleBtwFoldKey()).toBe(false);
		expect(mode.hasActiveBtw()).toBe(false);
		expect(mode.handleBtwEscape()).toBe(false);
		expect(mode.canCopyBtw()).toBe(false);
		expect(onScreen()).not.toContain("ASIDE_");

		await viewMain();
		expect(heldCard()).toContain("ASIDE_ANSWER");
		// The keys work again on the card that came back.
		expect(mode.handleBtwTabKey()).toBe(true);
		expect(heldCard()).toBe("");
		expect(mode.handleBtwFoldKey()).toBe(true);
		expect(chat()).toContain("ASIDE_ANSWER");
	});

	it.each([
		["main's final reply ends the turn", "turn_end"],
		["a prompt retires the card", "retire"],
		["main's run ends", "agent_end"],
	] as const)("places the card in main's chat, not the subagent's, when %s", async (_event, event) => {
		await ask("ASIDE_QUESTION");
		await answer(0, "ASIDE_ANSWER");
		await viewWorker();
		const final = reply("MAIN_REPLY");
		await says(main, final);
		if (event === "turn_end") main.agent.emitExternalEvent({ type: "turn_end", message: final, toolResults: [] });
		else if (event === "agent_end") main.agent.emitExternalEvent({ type: "agent_end", messages: [final] });
		else mode.retireHeldAside();
		await settle();
		expect(onScreen()).not.toContain("ASIDE_QUESTION");

		await viewMain();
		expect(heldCard()).toBe("");
		// Where it was sent: above the reply main gave later, minimized, once.
		expect(order("MAIN_PROMPT", "ASIDE_QUESTION", "MAIN_REPLY")).toEqual([
			"MAIN_PROMPT",
			"ASIDE_QUESTION",
			"MAIN_REPLY",
		]);
		expect(chat()).not.toContain("ASIDE_ANSWER");

		// Placed for good: another round trip neither moves nor repeats it.
		await viewWorker();
		expect(onScreen()).not.toContain("ASIDE_QUESTION");
		await viewMain();
		expect(order("MAIN_PROMPT", "ASIDE_QUESTION", "MAIN_REPLY")).toEqual([
			"MAIN_PROMPT",
			"ASIDE_QUESTION",
			"MAIN_REPLY",
		]);
	});

	it("keeps its place under a reply that was still streaming when the view switched", async () => {
		const partial = reply("STREAMING_REPLY");
		streams(partial);
		await settle();
		await ask("ASIDE_QUESTION");
		await answer(0, "ASIDE_ANSWER");
		await viewWorker();
		main.agent.emitExternalEvent({ type: "message_end", message: partial });
		await settle();
		await says(main, reply("LATER_REPLY"));
		mode.retireHeldAside();

		await viewMain();
		expect(order("STREAMING_REPLY", "ASIDE_QUESTION", "LATER_REPLY")).toEqual([
			"STREAMING_REPLY",
			"ASIDE_QUESTION",
			"LATER_REPLY",
		]);
	});

	it("puts asides sent before main's chat is back into main's chat, in order, with an answer that finished there", async () => {
		await ask("FIRST_ASIDE");
		await answer(0, "FIRST_ANSWER");
		await viewWorker();
		const finish = startReturn();
		await ask("SECOND_ASIDE");
		await answer(1, "SECOND_ANSWER");
		await ask("THIRD_ASIDE");
		await answer(2, "THIRD_ANSWER");
		expect(onScreen()).not.toContain("_ASIDE");
		await finish();
		expect(order("MAIN_PROMPT", "FIRST_ASIDE", "SECOND_ASIDE", "THIRD_ASIDE", "WORKER_PROMPT")).toEqual([
			"MAIN_PROMPT",
			"FIRST_ASIDE",
			"SECOND_ASIDE",
		]);
		expect(heldCard()).toContain("THIRD_ANSWER");
	});

	it("places an aside under the reply it was sent under while that reply still streams on return", async () => {
		const partial = reply("STREAMING_REPLY");
		streams(partial);
		await settle();
		await ask("FIRST_ASIDE");
		await answer(0, "FIRST_ANSWER");
		await viewWorker();
		const finish = startReturn();
		await ask("SECOND_ASIDE");
		await answer(1, "SECOND_ANSWER");
		await finish();
		const placed = ["MAIN_PROMPT", "STREAMING_REPLY", "FIRST_ASIDE"];
		expect(order(...placed)).toEqual(placed);

		// The next round trip leaves the placed card on main's chat and redraws only the reply.
		await viewWorker();
		await viewMain();
		expect(order(...placed)).toEqual(placed);

		main.agent.emitExternalEvent({ type: "message_end", message: partial });
		await settle();
		await says(main, reply("LATER_REPLY"));
		mode.handleBtwTabKey();
		const all = [...placed, "SECOND_ASIDE", "LATER_REPLY"];
		expect(order(...all)).toEqual(all);
	});

	it("places an aside under the tool call its reply was streaming", async () => {
		streams({
			...reply("STREAMING_REPLY"),
			content: [
				{ type: "text", text: "STREAMING_REPLY" },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "TOOL_PREVIEW" } },
			],
		});
		await settle();
		await ask("FIRST_ASIDE");
		await answer(0, "FIRST_ANSWER");
		await viewWorker();
		const finish = startReturn();
		await ask("SECOND_ASIDE");
		await finish();
		const placed = ["MAIN_PROMPT", "STREAMING_REPLY", "TOOL_PREVIEW", "FIRST_ASIDE"];
		expect(order(...placed)).toEqual(placed);
	});

	it.each([
		["after the view came back", false],
		["behind the subagent's view", true],
	] as const)("places an aside under a reply it waited with, first answering %s", async (_when, behind) => {
		main.requests.begin(main.model!);
		await settle();
		await ask("FIRST_ASIDE");
		await answer(0, "FIRST_ANSWER");
		await viewWorker();
		if (behind) streams(reply("WAITED_REPLY"));
		const finish = startReturn();
		await ask("SECOND_ASIDE");
		await finish();
		if (!behind) streams(reply("WAITED_REPLY"));
		await settle();
		const placed = ["MAIN_PROMPT", "WAITED_REPLY", "FIRST_ASIDE"];
		expect(order(...placed)).toEqual(placed);
	});

	it("places an aside above a reply that began after it and still streams on return", async () => {
		await viewWorker();
		const finish = startReturn();
		await ask("FIRST_ASIDE");
		await answer(0, "FIRST_ANSWER");
		streams(reply("STREAMING_REPLY"));
		await ask("SECOND_ASIDE");
		await finish();
		const placed = ["MAIN_PROMPT", "FIRST_ASIDE", "STREAMING_REPLY"];
		expect(order(...placed)).toEqual(placed);
	});

	it("places an aside sent before main's chat is back above a reply main gave before it was", async () => {
		await viewWorker();
		const finish = startReturn();
		await ask("ASIDE_QUESTION");
		await says(main, reply("LATER_REPLY"));
		await finish();
		expect(heldCard()).toContain("ASIDE_QUESTION");
		mode.handleBtwTabKey();
		expect(order("MAIN_PROMPT", "ASIDE_QUESTION", "LATER_REPLY")).toEqual([
			"MAIN_PROMPT",
			"ASIDE_QUESTION",
			"LATER_REPLY",
		]);
	});

	it("keeps an aside sent on the way back hidden when another agent is viewed before main's chat is back", async () => {
		await viewWorker();
		const finish = startReturn();
		await ask("ASIDE_QUESTION");
		const again = mode.focusAgentSession("AsideWorker");
		await finish();
		await again;
		await settle();
		expect(chat()).toContain("WORKER_PROMPT");
		expect(onScreen()).not.toContain("ASIDE_QUESTION");
		await viewMain();
		expect(heldCard()).toContain("ASIDE_QUESTION");
		expect(chat()).not.toContain("ASIDE_QUESTION");
	});

	it("shows the aside again when the subagent's view fails to open", async () => {
		await ask("ASIDE_QUESTION");
		vi.spyOn(worker, "buildTranscriptSessionContext").mockImplementation(() => {
			throw new Error("broken transcript");
		});
		await expect(mode.focusAgentSession("AsideWorker")).rejects.toThrow("broken transcript");
		await settle();
		expect(chat()).toContain("MAIN_PROMPT");
		expect(heldCard()).toContain("ASIDE_QUESTION");
	});

	// Only Tern draws a /btw answer in the chat; a plain terminal has a panel for it.
	it.skipIf(!native)("minimizes a /btw answer asked before main's chat is back, not the aside before it", async () => {
		await ask("ASIDE_QUESTION");
		await answer(0, "ASIDE_ANSWER");
		await viewWorker();
		const finish = startReturn();
		expect(await mode.handleBtwCommand("NOTE_QUESTION")).toBe(true);
		await answer(1, "NOTE_ANSWER");
		await finish();
		expect(order("MAIN_PROMPT", "ASIDE_ANSWER", "NOTE_ANSWER")).toEqual([
			"MAIN_PROMPT",
			"ASIDE_ANSWER",
			"NOTE_ANSWER",
		]);

		expect(mode.handleBtwFoldKey()).toBe(true);
		expect(chat()).toContain("ASIDE_ANSWER");
		expect(chat()).toContain("NOTE_QUESTION");
		expect(chat()).not.toContain("NOTE_ANSWER");
	});

	it("does not bring back a card dropped by a session move behind the subagent's view", async () => {
		await ask("ASIDE_QUESTION");
		await viewWorker();
		await main.newSession();
		await mode.unfocusSession();
		await settle();
		expect(onScreen()).not.toContain("ASIDE_QUESTION");
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import { TempDir } from "@oh-my-pi/pi-utils";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";
import type { FakeTern } from "../../tui/test/native/fake-tern";
import { AppFrame } from "../src/modes/interactive/frame";
import { initTheme, setTerminalSymbolPreset } from "../src/ui/theme/service";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { type NativeNode, type NativeSurface, nativeShell } from "./helpers/native-shell";

/** What these tests use of the {@link nativeShell} they start. */
interface NativeTerminal extends AsyncDisposable {
	readonly tern: FakeTern;
	surface(): NativeSurface;
	children(parent: NativeNode): readonly NativeNode[];
}

describe("chat topics in the transcript", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let tern: NativeTerminal;
	let previousNoTitle: string | undefined;

	beforeEach(async () => {
		previousNoTitle = Bun.env.PI_NO_TITLE;
		delete Bun.env.PI_NO_TITLE;
		initTheme();
		resetSettingsForTest();
		tempDir = TempDir.createSync("@omp-topics-mode-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
		else Bun.env.PI_NO_TITLE = previousNoTitle;
		vi.restoreAllMocks();
		mode.stop();
		await tern[Symbol.asyncDispose]();
		// The native frame switched the icons, for the whole process.
		await setTerminalSymbolPreset(undefined);
		await session.dispose();
		authStorage.close();
		resetSettingsForTest();
		await tempDir.remove();
	});

	/** A chat with a prompt sent at each of `times`, each with a reply. */
	function chat(times: readonly number[]): SessionManager {
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		for (const timestamp of times) {
			manager.appendMessage({ role: "user", content: `prompt at ${timestamp}`, attribution: "user", timestamp });
			manager.appendMessage({ ...createAssistantMessage("reply"), timestamp: timestamp + 1 });
		}
		return manager;
	}

	/** Opens the chat in a Tern whose `hello` lists `features`. */
	async function open(
		sessionManager: SessionManager,
		features: readonly string[] = ["topics"],
		reply: MockHandler = { content: ["done"] },
	): Promise<void> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: sessionManager.buildSessionContext().messages,
				},
				streamFn: createMockModel({ handler: reply }).stream,
			}),
			sessionManager,
			settings: Settings.isolated({
				"startup.quiet": true,
				modelRoles: { tiny: `${model.provider}/${model.id}` },
			}),
			modelRegistry: new ModelRegistry(authStorage),
		});
		const driver: TerminalDriverOptions = {};
		const frame = new AppFrame({ version: "test", shape: "box", quiet: true, terminal: { driver } });
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, new EventBus(), frame);
		tern = await nativeShell(mode.shell, {
			features,
			start: async options => {
				Object.assign(driver, options);
				await mode.init({ suppressWelcomeIntro: true });
			},
		});
		await mode.renderInitialMessages();
		await session.topics.update();
	}

	/** The `topic` of each prompt Tern holds, by the prop its frames carried; `-` for one without. */
	async function received(): Promise<string[]> {
		for (let sent = -1; sent !== tern.tern.frames.length;) {
			sent = tern.tern.frames.length;
			tern.tern.ackAll();
			tern.tern.pump();
			await nextTurn();
		}
		expect(tern.tern.errors).toEqual([]);
		const topics: string[] = [];
		const visit = (node: NativeNode): void => {
			const { role, chatPart, topic } = node.p;
			if (role === "omp.user" || chatPart === "prompt") topics.push(typeof topic === "string" ? topic : "-");
			for (const child of tern.children(node)) visit(child);
		};
		for (const node of tern.surface().main) visit(node);
		return topics;
	}

	const run = (count: number, name: string): string[] => Array(count).fill(name);
	const TIMES = [10, 20, 30, 40, 50, 60, 70, 80];

	it("sends the topics of a resumed chat, also of two prompts sent at the same time", async () => {
		const request = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("1-3 Alpha\n4-8 Beta"));
		await open(chat([10, 20, 30, 30, 50, 60, 70, 80]));
		expect(await received()).toEqual([...run(3, "Alpha"), ...run(5, "Beta")]);
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("sends each collab guest prompt's own topic when it shares its time with prompts of another", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("1-3 Alpha\n4-5 Beta\n6-8 Gamma"));
		const manager = chat([10, 30]);
		const guest = (from: string, content: string, timestamp: number) =>
			manager.appendCustomMessageEntry(COLLAB_PROMPT_MESSAGE_TYPE, content, true, { from }, "user", timestamp);
		// The user and two guests at once: the guests' prompts differ only in their sender.
		guest("ann", "yes", 30);
		guest("bob", "yes", 30);
		// One guest twice at once.
		guest("ann", "first", 60);
		guest("ann", "second", 60);
		guest("bob", "third", 70);
		guest("bob", "fourth", 80);
		await open(manager);
		expect(await received()).toEqual([...run(3, "Alpha"), ...run(2, "Beta"), ...run(3, "Gamma")]);
	});

	it("groups and names a collab guest's prompt like the user's", async () => {
		const request = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("1-3 Alpha\n4-8 Beta"));
		await open(chat(TIMES.slice(0, 7)));
		expect(await received()).toEqual(run(7, "-"));
		const grouped = Promise.withResolvers<void>();
		session.topics.subscribe(grouped.resolve);

		await session.promptCustomMessage({
			customType: COLLAB_PROMPT_MESSAGE_TYPE,
			content: "from the guest",
			display: true,
			details: { from: "guest" },
			attribution: "user",
		});
		await grouped.promise;
		expect(JSON.stringify(request.mock.calls[0]?.[1].messages)).toContain("[8] from the guest");
		expect(await received()).toEqual([...run(3, "Alpha"), ...run(5, "Beta")]);
	});

	it("sends a queued guest prompt's own topic when the user's prompt of another has the same time", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("1-7 Alpha\n8 Beta"));
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		await open(chat(TIMES.slice(0, 6)), ["topics"], async () => {
			started.resolve();
			await finish.promise;
			return { content: ["done"] };
		});
		const grouped = Promise.withResolvers<void>();
		session.topics.subscribe(grouped.resolve);

		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
		const turn = session.prompt("prompt 7");
		await started.promise;
		await session.promptCustomMessage(
			{
				customType: COLLAB_PROMPT_MESSAGE_TYPE,
				content: "from the guest",
				display: true,
				details: { from: "guest" },
				attribution: "user",
			},
			{ streamingBehavior: "steer", queueChipText: "from the guest" },
		);
		clock.mockRestore();
		finish.resolve();
		await turn;
		await grouped.promise;
		expect(await received()).toEqual([...run(7, "Alpha"), "Beta"]);
	});

	it("asks nothing when the transcript is replayed while a turn runs", async () => {
		const request = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("1-3 Alpha\n4-8 Beta"));
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		await open(chat(TIMES.slice(0, 7)), ["topics"], async () => {
			started.resolve();
			await finish.promise;
			return { content: ["done"] };
		});
		const grouped = Promise.withResolvers<void>();
		session.topics.subscribe(grouped.resolve);

		const turn = session.prompt("prompt 8");
		await started.promise;
		await session.settleInFlightMessagePersistence();
		// What opening or leaving a subagent's view does.
		await mode.renderInitialMessages();
		// Settles once a request the replay started is answered.
		await session.topics.update();
		const askedMidTurn = request.mock.calls.length;
		finish.resolve();
		await turn;
		await grouped.promise;
		expect(askedMidTurn).toBe(0);
		expect(await received()).toEqual([...run(3, "Alpha"), ...run(5, "Beta")]);
	});

	it("keeps the topics of the prompts left when a rewind cuts the transcript in place", async () => {
		const request = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("1-3 Alpha\n4-8 Beta"));
		const manager = chat(TIMES);
		await open(manager);
		const cut = manager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "user" && entry.message.timestamp === 70);
		if (cut?.type !== "message") throw new Error("Expected prompt 7 on the branch");
		manager.branch(cut.parentId!);
		expect(mode.truncateTranscriptFromMessage(cut.message)).toBe(true);
		expect(await received()).toEqual([...run(3, "Alpha"), ...run(3, "Beta")]);
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("neither asks for topics nor sends saved ones when automatic titles are off", async () => {
		Bun.env.PI_NO_TITLE = "1";
		const request = vi.spyOn(ai, "completeSimple");
		const manager = chat(TIMES);
		const prompts = manager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "user");
		manager.appendTopics([{ startId: prompts[0].id, name: "Alpha" }], prompts[7].id);
		await open(manager);
		expect(await received()).toEqual(run(8, "-"));
		expect(request).not.toHaveBeenCalled();
	});

	it("asks no model in a terminal that does not draw topics", async () => {
		const request = vi.spyOn(ai, "completeSimple");
		await open(chat(TIMES), []);
		expect(await received()).toEqual(run(8, "-"));
		expect(request).not.toHaveBeenCalled();
	});
});

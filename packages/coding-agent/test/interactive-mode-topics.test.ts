import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTopics } from "@oh-my-pi/pi-coding-agent/session/session-topics";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createRoot, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

/** `root` and every node under it. */
const nodesOf = (root: UiNode): UiNode[] => [root, ...root.children().flatMap(nodesOf)];

describe("chat topics in the transcript", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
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
		if (previousNoTitle !== undefined) Bun.env.PI_NO_TITLE = previousNoTitle;
		vi.restoreAllMocks();
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await session.dispose();
		authStorage.close();
		resetSettingsForTest();
		await tempDir.remove();
	});

	/** Opens a chat of eight prompts in a native host that lists the features `features` holds. */
	async function open(features: () => ReadonlySet<string>): Promise<void> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		for (let i = 1; i <= 8; i++) {
			sessionManager.appendMessage({ role: "user", content: `prompt ${i}`, attribution: "user", timestamp: i * 2 });
			sessionManager.appendMessage({ ...createAssistantMessage(`reply ${i}`), timestamp: i * 2 + 1 });
		}
		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: sessionManager.buildSessionContext().messages,
				},
			}),
			sessionManager,
			settings: Settings.isolated({
				"startup.quiet": true,
				modelRoles: { tiny: `${model.provider}/${model.id}` },
			}),
			modelRegistry: new ModelRegistry(authStorage),
		});
		term = createModeTerminal({ columns: 120, rows: 40 });
		await term.start();
		vi.spyOn(term.frame.shell.host!, "feature").mockImplementation(name => features().has(name));
		vi.spyOn(term.frame.shell, "native").mockImplementation(() => true);
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, new EventBus(), term.frame);
		await mode.init({ suppressWelcomeIntro: true });
		await mode.renderInitialMessages();
		await session.topics.update();
	}

	/** The `topic` prop of each prompt block, as the host receives it. */
	function sent(): (string | undefined)[] {
		return createRoot(dispose => {
			try {
				return resolveChildren(term.frame.shell.transcript.nativeNodes)()
					.flatMap(nodesOf)
					.map(node => node.props() as { role?: string; topic?: string })
					.filter(props => props.role === "omp.user")
					.map(props => props.topic);
			} finally {
				dispose();
			}
		});
	}

	const grouped = ["Alpha", "Alpha", "Alpha", "Beta", "Beta", "Beta", "Beta", "Beta"];

	it("names the topics of a resumed chat on the prompts already drawn, and drops them with the feature", async () => {
		const request = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("1-3 Alpha\n4-8 Beta"));
		const features = signal<ReadonlySet<string>>(new Set(["topics"]));
		await open(features);
		expect(sent()).toEqual(grouped);
		expect(request).toHaveBeenCalledTimes(1);

		features.set(new Set());
		expect(sent()).toEqual(Array(8).fill(undefined));
		features.set(new Set(["topics"]));
		expect(sent()).toEqual(grouped);
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("saves the topics of the prompts left when a rewind cuts the transcript in place", async () => {
		const request = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("1-3 Alpha\n4-8 Beta"));
		await open(() => new Set(["topics"]));
		const manager = session.sessionManager;
		const cut = manager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "user" && entry.message.timestamp === 14);
		if (cut?.type !== "message") throw new Error("Expected prompt 7 on the branch");
		manager.branch(cut.parentId!);
		expect(mode.truncateTranscriptFromMessage(cut.message)).toBe(true);

		const reader = new SessionTopics({
			sessionManager: () => manager,
			generate: async () => undefined,
			redact: text => text,
		});
		expect([...reader.names().values()]).toEqual(grouped.slice(0, 6));
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("asks no model in a terminal that does not draw topics", async () => {
		const request = vi.spyOn(ai, "completeSimple");
		await open(() => new Set(["jobs"]));
		expect(sent()).toEqual(Array(8).fill(undefined));
		expect(request).not.toHaveBeenCalled();
	});
});

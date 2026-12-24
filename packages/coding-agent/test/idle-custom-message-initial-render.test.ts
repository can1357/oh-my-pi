import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { jsx } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

const IDLE_NOTICE = "IDLE_EXTENSION_NOTICE";

let tempDir: TempDir;
let authStorage: AuthStorage;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

beforeEach(async () => {
	tempDir = TempDir.createSync("pi-idle-initial-render-");
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorage.keys.setRuntime("openai", "openai-test-key");
});

afterEach(() => {
	vi.restoreAllMocks();
	authStorage.close();
	tempDir.removeSync();
});

function createInteractiveTranscript(
	history: Message[] = [],
	options?: {
		sessionManager?: SessionManager;
		modelRegistry?: ModelRegistry;
		extensionRunner?: ExtensionRunner;
		streamFn?: () => AssistantMessageEventStream;
		serializeEvents?: boolean;
		flushPendingModelSwitch?: () => Promise<void>;
	},
) {
	const sessionManager = options?.sessionManager ?? SessionManager.inMemory(tempDir.path());
	for (const message of history) sessionManager.appendMessage(message);
	const model = createMockModel({ provider: "openai", id: "gpt-test" }).model;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: history },
		convertToLlm,
		streamFn: options?.streamFn ?? (() => new AssistantMessageEventStream()),
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"todo.enabled": false,
	});
	settings.setModelRole("default", `${model.provider}/${model.id}`);
	const created = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: options?.modelRegistry ?? new ModelRegistry(authStorage),
		toolRegistry: new Map(),
		...(options?.extensionRunner ? { extensionRunner: options.extensionRunner } : {}),
	});
	const ctx = createInteractiveModeContext({
		session: created,
		sessionManager,
		initialChatRendered: false,
		setToolUIContext: vi.fn(),
		syncComposerShape: vi.fn(),
		syncExtensionLinks: vi.fn(),
		...(options?.flushPendingModelSwitch ? { flushPendingModelSwitch: options.flushPendingModelSwitch } : {}),
	});
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	ctx.renderSessionContext = helpers.renderSessionContext.bind(helpers);
	ctx.renderSessionContextIncrementally = helpers.renderSessionContextIncrementally.bind(helpers);
	ctx.renderInitialMessages = helpers.renderInitialMessages.bind(helpers);
	const controller = new EventController(ctx);
	ctx.eventController = controller;
	if (options?.serializeEvents) {
		controller.subscribeToAgent();
	} else {
		created.subscribe(event => controller.handleEvent(event));
	}
	ctx.present(() => jsx("text", { spans: [{ t: "WELCOME_BANNER" }] }));
	return {
		ctx,
		created,
		controller,
		[Symbol.asyncDispose]: async () => {
			controller.dispose();
			await created.dispose();
		},
		sendIdleDisplay: (body: string) =>
			created.sendCustomMessage(
				{
					customType: "idle-status",
					content: body,
					display: true,
					attribution: "agent",
				},
				{ triggerTurn: false },
			),
		copiesOf: (text: string) => renderTranscript(ctx).filter(line => line.includes(text)).length,
	};
}

describe("idle display messages during initial transcript render", () => {
	it.each(["before", "after"])("paints exactly once when sent %s initial render", async timing => {
		await using h = createInteractiveTranscript();
		if (timing === "before") await h.sendIdleDisplay("NOTICE");
		await h.ctx.renderInitialMessages({ preserveExistingChat: true });
		if (timing === "after") await h.sendIdleDisplay("NOTICE");
		expect(h.copiesOf("NOTICE")).toBe(1);
		expect(h.copiesOf("WELCOME_BANNER")).toBe(1);
	});

	it.each([0, 1, 2, 3, 4, 5])("replays a message landing as the final pass ends (offset %s)", async offset => {
		await using h = createInteractiveTranscript();
		const render = h.ctx.renderSessionContextIncrementally;
		let sent: Promise<boolean> | undefined;
		h.ctx.renderSessionContextIncrementally = async (...args) => {
			await render(...args);
			if (sent) return;
			sent = h.sendIdleDisplay("FINAL_PASS_BODY");
			for (let tick = 0; tick < offset; tick++) await Promise.resolve();
		};
		await h.ctx.renderInitialMessages({ preserveExistingChat: true });
		await sent;
		expect(h.copiesOf("FINAL_PASS_BODY")).toBe(1);
	});
});

it.each([true, false])("keeps existing transcript blocks when an extension sends display:%s", async display => {
	await using h = createInteractiveTranscript([
		{ role: "user", content: "FIRST_PROMPT", timestamp: 1 },
		{
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } }],
			stopReason: "toolUse",
		},
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "hi" }],
			isError: false,
			timestamp: 3,
		},
		createAssistantMessage("FINAL_REPLY"),
	]);
	const { ctx, created } = h;
	let actions: ExtensionActions | undefined;
	const fakeRunner = {
		initialize: (a: ExtensionActions) => {
			actions = a;
		},
		onError: () => {},
		emit: async () => undefined,
		hasHandlers: () => false,
		setToolApprovalPreviewWaiter: () => () => {},
		getMessageRenderer: () => undefined,
		getAssistantThinkingRenderers: () => undefined,
		getAssistantTextRenderers: () => [],
		getComposerShapes: () => [],
	};
	Object.defineProperty(created, "extensionRunner", {
		value: fakeRunner,
		configurable: true,
	});

	const rebuild = vi.fn();
	ctx.rebuildChatFromMessages = rebuild;
	await new ExtensionUiController(ctx).initHooksAndCustomTools();
	await ctx.renderInitialMessages({ preserveExistingChat: true });
	const before = [...ctx.shell.transcript.blocks()];
	expect(before.some(block => ctx.transcriptEntry(block)?.kind === "tool")).toBe(true);

	const send = vi.spyOn(created, "sendCustomMessage");
	actions!.sendMessage(
		{ customType: "example.notice", content: IDLE_NOTICE, display, attribution: "agent" },
		{ deliverAs: "nextTurn", triggerTurn: false },
	);
	// The controller registered its paint continuation before this await.
	await send.mock.results.at(-1)?.value;

	const after = ctx.shell.transcript.blocks();
	expect(rebuild).not.toHaveBeenCalled();
	expect(after).toHaveLength(before.length + Number(display));
	for (const [index, block] of before.entries()) expect(after[index]).toBe(block);
	expect(h.copiesOf(IDLE_NOTICE)).toBe(Number(display));
	if (display) {
		const rendered = renderTranscript(ctx).join("\n");
		expect(rendered.indexOf("FINAL_REPLY")).toBeLessThan(rendered.indexOf(IDLE_NOTICE));
	}
});

it.each([true, false])(
	"paints a default idle extension message once when message_start queues behind agent_end (excludeFromContext:%s)",
	async excludeFromContext => {
		const agentEndGate = Promise.withResolvers<void>();
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const modelRegistry = new ModelRegistry(authStorage);
		const runtime = new ExtensionRuntime();
		let n = 0;
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("agent_end", () => {
					pi.sendMessage({
						customType: "dup-test",
						content: `DUP-${++n}`,
						display: true,
						excludeFromContext,
					});
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"dup-test",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		await using h = createInteractiveTranscript([], {
			sessionManager,
			modelRegistry,
			extensionRunner,
			serializeEvents: true,
			flushPendingModelSwitch: () => agentEndGate.promise,
			streamFn: () => {
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("TURN_REPLY") });
				});
				return stream;
			},
		});
		const { ctx, created, controller } = h;
		const rebuild = vi.fn(() => {
			ctx.shell.transcript.clear();
			ctx.renderSessionContext(created.buildTranscriptSessionContext({ includeLiveTranscript: true }));
		});
		ctx.rebuildChatFromMessages = rebuild;
		try {
			await new ExtensionUiController(ctx).initHooksAndCustomTools();
			await ctx.renderInitialMessages({ preserveExistingChat: true });

			const sendDone = Promise.withResolvers<void>();
			const originalSend = created.sendCustomMessage.bind(created);
			vi.spyOn(created, "sendCustomMessage").mockImplementation((message, options) => {
				const result = originalSend(message, options);
				void result.finally(() => sendDone.resolve());
				return result;
			});

			await created.prompt("hi");
			// Wait for sendCustomMessage and its .then(#applyCustomMessageDisplay) while agent_end is still suspended.
			await sendDone.promise;
			await Bun.sleep(0);

			agentEndGate.resolve();
			await controller.runSerialized(async () => {});

			expect(h.copiesOf("DUP-1")).toBe(1);
			expect(rebuild).not.toHaveBeenCalled();
			expect(
				sessionManager
					.getEntries()
					.filter(entry => entry.type === "custom_message" && entry.customType === "dup-test"),
			).toHaveLength(1);
		} finally {
			agentEndGate.resolve();
		}
	},
);

it("paints back-to-back idle extension messages of the same customType in the same millisecond", async () => {
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const modelRegistry = new ModelRegistry(authStorage);
	const runtime = new ExtensionRuntime();
	let sendBurst: (() => void) | undefined;
	const extension = await loadExtensionFromFactory(
		pi => {
			sendBurst = () => {
				pi.sendMessage({ customType: "burst", content: "FIRST_ROW", display: true });
				pi.sendMessage({ customType: "burst", content: "SECOND_ROW", display: true });
				pi.sendMessage({ customType: "burst", content: "SAME_ROW", display: true });
				pi.sendMessage({ customType: "burst", content: "SAME_ROW", display: true });
			};
		},
		tempDir.path(),
		new EventBus(),
		runtime,
		"burst-test",
	);
	const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
	await using h = createInteractiveTranscript([], {
		sessionManager,
		modelRegistry,
		extensionRunner,
		serializeEvents: true,
	});
	const { ctx, created, controller } = h;
	await new ExtensionUiController(ctx).initHooksAndCustomTools();
	await ctx.renderInitialMessages({ preserveExistingChat: true });

	const pending: Array<Promise<boolean>> = [];
	const originalSend = created.sendCustomMessage.bind(created);
	vi.spyOn(created, "sendCustomMessage").mockImplementation((message, options) => {
		const result = originalSend(message, options);
		pending.push(result);
		return result;
	});

	const clock = spyOn(Date, "now").mockReturnValue(10_000);
	try {
		sendBurst!();
		await Promise.all(pending);
	} finally {
		clock.mockRestore();
	}
	await controller.runSerialized(async () => {});

	expect(h.copiesOf("FIRST_ROW")).toBe(1);
	expect(h.copiesOf("SECOND_ROW")).toBe(1);
	expect(h.copiesOf("SAME_ROW")).toBe(2);
	expect(
		sessionManager.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === "burst"),
	).toHaveLength(4);
});

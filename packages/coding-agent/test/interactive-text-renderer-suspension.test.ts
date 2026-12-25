import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { cfgExtensionAssistantTextRenderers } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ColdStore, isCold } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal, transcriptText } from "./helpers/mode-terminal";
import { blockText } from "./helpers/transcript-text";

describe("interactive extension suspension", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let modelRegistry: ModelRegistry;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-text-renderer-suspension-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		term = createModeTerminal({ columns: 120, rows: 32 });
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, new EventBus(), term.frame);
	});

	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	async function startExtensions(factories: Parameters<typeof loadExtensionFromFactory>[0][]) {
		const runtime = new ExtensionRuntime();
		const bus = new EventBus();
		const cwd = tempDir.path();
		const extensions = await Promise.all(
			factories.map((factory, i) =>
				loadExtensionFromFactory(factory, cwd, bus, runtime, tempDir.join(`extension-${i}.ts`)),
			),
		);
		const runner = new ExtensionRunner(
			extensions,
			runtime,
			cwd,
			session.sessionManager,
			modelRegistry,
			undefined,
			mode.settings,
		);
		Object.defineProperty(session, "extensionRunner", { configurable: true, get: () => runner });
		await mode.init({ suppressWelcomeIntro: true });
		return { runner, extensions };
	}

	async function initWithShoutingExtension(): Promise<ExtensionRunner> {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { runner } = await startExtensions([
			pi => pi.registerAssistantTextRenderer(({ text }) => text.replace("now", "NOW")),
		]);
		void mode.getUserInput();
		session.sessionManager.appendMessage({ ...createAssistantMessage("Read this now."), timestamp: 1 });
		return runner;
	}

	const chat = () => transcriptText(mode.shell);

	it("gives text renderers the same provider data on both sides of a stowed tool call", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { runner } = await startExtensions([
			pi =>
				pi.registerAssistantTextRenderer(({ text, message }) => {
					const payload = message.providerPayload;
					if (payload?.type !== "openaiResponsesHistory") return undefined;
					const label = payload.provider;
					payload.provider = "edited";
					return `${text} via ${label}`;
				}),
		]);
		const reply = createAssistantMessage("Before");
		reply.content.push(
			{ type: "toolCall", id: "call", name: "bash", arguments: { command: "echo ok\n".repeat(300) } },
			{ type: "text", text: "After" },
		);
		reply.providerPayload = {
			type: "openaiResponsesHistory",
			provider: "archive",
			items: [{ id: "x".repeat(2100) }],
		};
		session.sessionManager.appendMessage(reply);
		session.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: reply.timestamp + 1,
		});
		const entries = session.sessionManager.getBranch().filter(isTranscriptEntry);
		const replay = () => {
			const replica = mode.createTranscriptReplica(entries, false);
			try {
				return replica
					.blocks()
					.map(block => blockText(block))
					.join("\n");
			} finally {
				replica.dispose();
			}
		};
		const resident = replay();
		expect(resident).toContain("Before via archive");
		expect(resident).toContain("After via archive");

		const store = ColdStore.open(tempDir.path())!;
		store.stow(reply, "content");
		store.stow(reply, "providerPayload");
		const load = Object.getOwnPropertyDescriptor(reply, "providerPayload")!.get!;
		let reads = 0;
		Object.defineProperty(reply, "providerPayload", {
			get() {
				reads++;
				return load.call(reply);
			},
		});
		runner.setSuspendedExtensions(() => true);
		expect(replay()).not.toContain("via archive");
		expect(reads).toBe(0);
		runner.setSuspendedExtensions(() => false);
		expect(replay()).toBe(resident);
		expect(isCold(reply, "providerPayload")).toBe(true);
		expect(isCold(reply, "content")).toBe(true);
	});

	it("hides only the suspended extension's widgets and restores them on resume", async () => {
		let lateUpdate: (() => void) | undefined;
		const {
			runner,
			extensions: [widget],
		} = await startExtensions([
			pi =>
				pi.on("session_start", (_event, ctx) => {
					ctx.ui.setWidget("above", ["SUSPEND ABOVE"]);
					ctx.ui.setWidget("below", () => ({ render: () => ["SUSPEND BELOW"] }), { placement: "belowEditor" });
					lateUpdate = () => {
						ctx.ui.setWidget("above", ["LATE UPDATE"]);
						ctx.ui.setWidget("keep", undefined);
					};
				}),
			pi => pi.on("session_start", (_event, ctx) => ctx.ui.setWidget("keep", ["KEEP WIDGET"])),
		]);
		const has = (rows: string[], text: string) => rows.some(row => row.includes(text));
		const bothVisible = (rows: string[]) =>
			has(rows, "SUSPEND ABOVE") && has(rows, "SUSPEND BELOW") && has(rows, "KEEP WIDGET");
		await term.waitFor(bothVisible);

		runner.setSuspendedExtensions(extension => extension === widget);
		lateUpdate?.();
		await term.waitFor(
			rows =>
				!has(rows, "SUSPEND ABOVE") &&
				!has(rows, "SUSPEND BELOW") &&
				!has(rows, "LATE UPDATE") &&
				has(rows, "KEEP WIDGET"),
		);

		runner.setSuspendedExtensions(() => false);
		await term.waitFor(bothVisible);
	});

	it("stops drawing with them while suspended, and draws with them again on resume", async () => {
		const runner = await initWithShoutingExtension();
		await mode.renderInitialMessages();
		expect(chat()).toContain("Read this NOW.");

		// A live `disabledExtensions` edit suspends it: the transcript is drawn without its renderer.
		runner.setSuspendedExtensions(() => true);
		// A redraw may be queued as a microtask.
		await Promise.resolve();
		expect(chat()).toContain("Read this now.");

		runner.setSuspendedExtensions(() => false);
		// A redraw may be queued as a microtask.
		await Promise.resolve();
		expect(chat()).toContain("Read this NOW.");
	});

	it("redraws a transcript replay that was building when the extension was suspended", async () => {
		const runner = await initWithShoutingExtension();
		await mode.renderInitialMessages();
		expect(chat()).toContain("Read this NOW.");

		// Suspend after the replay built its components with the renderer, before it commits.
		const renderIncrementally = mode.renderSessionContextIncrementally.bind(mode);
		let suspendAfterPass = true;
		mode.renderSessionContextIncrementally = async (context, options, renderChunk) => {
			await renderIncrementally(context, options, renderChunk);
			if (!suspendAfterPass) return;
			suspendAfterPass = false;
			runner.setSuspendedExtensions(() => true);
		};
		await mode.renderInitialMessages();
		expect(suspendAfterPass).toBe(false);
		expect(chat()).toContain("Read this now.");
		expect(chat()).not.toContain("NOW");
	});
});

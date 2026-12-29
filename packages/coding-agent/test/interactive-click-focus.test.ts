import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { cfgExtensionAssistantTextRenderers } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { jsx, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as mux from "@oh-my-pi/pi-tui/driver/mux/detect";
import { cfgTuiMouse } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal, transcriptText } from "./helpers/mode-terminal";

describe("inline click-to-focus geometry", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let eventBus: EventBus;
	/** Whether the shell renders natively (Tern took the screen). */
	const native = signal(false);
	let modelRegistry: ModelRegistry;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-click-focus-e2e-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		term = createModeTerminal({ columns: 120, rows: 32 });
		eventBus = new EventBus();
		native.set(false);
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, eventBus, term.frame);
		vi.spyOn(mode.shell, "native").mockImplementation(() => native());
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	/** A live `task` card whose one running agent is `id`; resolves once its row is on screen. */
	async function showLiveTask(id: string): Promise<void> {
		// The built-in `task` card (the fixture session registers no tools).
		vi.spyOn(session, "hasBuiltInTool").mockImplementation(name => name === "task");
		const card = mode.presentToolCall({ name: "task", args: {}, tool: undefined, id: "task-1", cwd: tempDir.path() });
		const progress: AgentProgress = {
			index: 0,
			id,
			agent: "task",
			agentSource: "bundled",
			status: "running",
			task: "do clickable work",
			recentTools: [],
			recentOutput: [],
			toolCount: 1,
			requests: 1,
			tokens: 0,
			cost: 0,
			durationMs: 0,
		};
		card.updateResult(
			{
				content: [{ type: "text", text: "Running 1 agent..." }],
				details: { projectAgentsDir: null, results: [], totalDurationMs: 1, progress: [progress] },
			},
			true,
			"task-1",
		);
		await term.waitFor(() => term.screen().some(row => row.includes(id)));
	}

	it("focuses the agent whose live task row is clicked in the transcript", async () => {
		cfgTuiMouse.set(mode.settings, true);
		await start();
		const focus = vi.spyOn(mode, "focusAgentSession").mockResolvedValue();
		await showLiveTask("ClickWorker");

		const row = screenRow("ClickWorker");
		term.mouse({ x: 5, y: row });
		await term.waitFor(() => focus.mock.calls.length > 0);
		expect(focus.mock.calls).toEqual([["ClickWorker"]]);

		// The status line names no agent.
		focus.mockClear();
		term.mouse({ x: 5, y: term.screen().length - 1 });
		await term.settle();
		expect(focus).not.toHaveBeenCalled();
	});

	it("bands the hovered live task row and clears it off-target", async () => {
		cfgTuiMouse.set(mode.settings, true);
		await start();
		await showLiveTask("HoverWorker");
		const workerRow = () => screenRow("HoverWorker");
		const workerBg = (): string => {
			const row = workerRow();
			return JSON.stringify(Array.from({ length: 20 }, (_, x) => term.engine.cell(x, row)?.bg));
		};
		const before = workerBg();

		term.mouse({ x: 5, y: workerRow(), button: "none", action: "move" });
		await term.waitFor(() => workerBg() !== before);

		// Moving onto the status line restores the row's colors.
		term.mouse({ x: 5, y: term.screen().length - 1, button: "none", action: "move" });
		await term.waitFor(() => workerBg() === before);

		// Turning mouse capture off mid-hover drops the band; back on, motion bands the row again.
		term.mouse({ x: 5, y: workerRow(), button: "none", action: "move" });
		await term.waitFor(() => workerBg() !== before);
		cfgTuiMouse.set(mode.settings, false);
		await term.waitFor(() => workerBg() === before);
		cfgTuiMouse.set(mode.settings, true);
		await term.settle();
		term.mouse({ x: 5, y: workerRow(), button: "none", action: "move" });
		await term.waitFor(() => workerBg() !== before);
	});

	it("expands and collapses the pinned jump list through SGR clicks", async () => {
		cfgTuiMouse.set(mode.settings, true);
		await start();

		for (let index = 0; index < 5; index++) {
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: `ToggleAgent${index}`,
				index,
				agent: "task",
				agentSource: "bundled",
				description: `toggle job ${index}`,
				status: "started",
				parentToolCallId: "tool-call",
				detached: true,
			});
		}
		// Collapsed by default: three rows plus the expander.
		await term.waitFor(() => term.screen().some(row => row.includes("more — expand")));
		expect(term.screen().some(row => row.includes("ToggleAgent3"))).toBe(false);

		// Clicking the expander paints the slotted window with a collapse row.
		clickLabel("more — expand", 4);
		await term.waitFor(() => term.screen().some(row => row.includes("show less")));
		expect(term.screen().some(row => row.includes("ToggleAgent4"))).toBe(true);
		// Clicking it again collapses back to a few rows.
		clickLabel("show less", 4);
		await term.waitFor(() => term.screen().some(row => row.includes("more — expand")));
		expect(term.screen().some(row => row.includes("ToggleAgent3"))).toBe(false);
	});

	/**
	 * Install a runner whose one extension claims `schemes` (`demo:` by default) and records each
	 * `link_activate` URL.
	 */
	function demoExtension(
		handlers: Extension["handlers"],
		renderers: Extension["assistantTextRenderers"] = [],
		schemes = ["demo"],
	): Extension {
		return {
			path: "/test/links.ts",
			resolvedPath: "/test/links.ts",
			handlers,
			tools: new Map(),
			assistantThinkingRenderers: [],
			assistantTextRenderers: renderers,
			transcriptPresenters: [],
			linkSchemes: schemes,
			fileWriteFallbackHandlers: [],
			fileDeleteFallbackHandlers: [],
			messageRenderers: new Map(),
			composerShapes: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		};
	}

	function linkRunner(extension: Extension): ExtensionRunner {
		return new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			tempDir.path(),
			session.sessionManager,
			modelRegistry,
			undefined,
			mode.settings,
		);
	}

	function bindRunner(runner: ExtensionRunner): void {
		Object.defineProperty(session, "extensionRunner", { configurable: true, get: () => runner });
	}

	function installDemoLinkExtension(schemes?: string[]) {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const activated: string[] = [];
		const first = Promise.withResolvers<void>();
		const extension = demoExtension(
			new Map([
				[
					"link_activate",
					[
						async (...args: unknown[]) => {
							const [event] = args;
							if (event && typeof event === "object" && "url" in event && typeof event.url === "string") {
								activated.push(event.url);
							}
							first.resolve();
						},
					],
				],
			]),
			[],
			schemes,
		);
		const runner = linkRunner(extension);
		bindRunner(runner);
		return { activated, firstActivation: first.promise, extension, runner };
	}

	async function start() {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
	}

	const screenRow = (label: string) => term.screen().findIndex(row => row.includes(label));
	const screenHas = (label: string) => screenRow(label) >= 0;
	function clickLabel(label: string, column?: number) {
		const row = screenRow(label);
		const x = column ?? term.screen()[row].indexOf(label) + 1;
		term.feed(`\x1b[<0;${x + 1};${row + 1}M`);
	}
	const browsing = () => screenHas("Extension links");
	const chat = () => transcriptText(mode.shell);

	async function openLateLinkBrowser() {
		term.feed("\x1bo");
		await term.waitFor(() => tagDrawnOver("the late link"));
		term.feed("\x1bo");
		await term.waitFor(browsing);
	}

	function scrollPastReply(count = 40) {
		for (let index = 0; index < count; index++) appendReply(`Filler paragraph ${index}.`, 10 + index);
	}

	function watchStatuses(): string[] {
		const statuses: string[] = [];
		const showStatus = mode.showStatus.bind(mode);
		vi.spyOn(mode, "showStatus").mockImplementation((message, options) => {
			statuses.push(message);
			showStatus(message, options);
		});
		return statuses;
	}

	function appendReply(text: string, timestamp = 1): void {
		session.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp,
		});
	}

	/** A one-line panel that records the text (or id) of every key it takes. */
	function keyCatcher(text: string, keys: string[]) {
		return jsx("col", {
			children: [jsx("text", { text })],
			onKey: (key: KeyEvent) => {
				keys.push(key.text ?? key.id);
				return true;
			},
		});
	}

	/** Whether a hint tag (drawn in reverse video) covers the first cell of `label` on screen. */
	function tagDrawnOver(label: string): boolean {
		const rows = term.screen();
		const row = rows.findIndex(line => line.includes(label));
		return row >= 0 && term.engine.cell(rows[row]!.indexOf(label), row)?.reverse === true;
	}

	/** Draw one assistant reply with `text` and wait until `visible` shows on screen. */
	async function showReply(text: string, visible: string): Promise<void> {
		appendReply(text);
		await mode.renderInitialMessages();
		await term.waitFor(() => term.screen().some(row => row.includes(visible)));
	}

	it("leaves a link change before the startup replay to that replay, drawing the transcript once", async () => {
		const { extension } = installDemoLinkExtension([]);
		appendReply("Open [the details](demo:open/7) now.");
		await start();
		// A startup notice (MCP, LSP) lands in the chat before the replay; then a scheme is claimed.
		mode.showWarning("early notice");
		extension.linkSchemes.push("demo");
		mode.syncExtensionLinks();
		// Any rebuild the change queued runs as a microtask, before this continuation.
		await Promise.resolve();
		await mode.renderInitialMessages({ preserveExistingChat: true });
		const chat = transcriptText(mode.shell);
		expect(chat.split("Open the details now.").length - 1).toBe(1);
		expect(chat.split("early notice").length - 1).toBe(1);
	});

	it("hands a click on an extension-owned link to its extension with tui.mouse on, other links unchanged", async () => {
		cfgTuiMouse.set(mode.settings, true);
		const { activated, firstActivation } = installDemoLinkExtension();
		await start();

		const from = term.memory.output.length;
		const written = () => term.memory.output.slice(from);
		await showReply("Open [the details](demo:open/7) or read [the docs](https://example.com/docs).", "the details");
		// The terminal never receives the extension URL, so it has no hyperlink of its own to open.
		expect(written().join("")).not.toContain("demo:open/7");
		expect(written().join("")).toContain("https://example.com/docs");
		const row = term.screen()[screenRow("the details")];
		expect(row).not.toContain("demo:open/7");
		expect(row).toContain("the docs (https://example.com/docs)");
		clickLabel("the docs");
		clickLabel("the details");
		await firstActivation;
		expect(activated).toEqual(["demo:open/7"]);
	});

	it("picks an extension link by its hint tag with tui.mouse off; Esc cancels without picking", async () => {
		const { activated, firstActivation } = installDemoLinkExtension();
		await start();
		// A user rebinding of the hint key is honored.
		mode.keybindings.setUserBindings({ "app.links.hint": "alt+k" });
		expect(cfgTuiMouse.get(mode.settings)).toBe(false);
		expect(session.extensionRunner?.getUIContext()?.getLinkClicksAvailable()).toBe(true);

		await showReply("Open [the details](demo:open/7) or read [the docs](https://example.com/docs).", "the details");
		// The hint key opens the link browser, every extension link tagged: the tag is the letter it covers, `t`.
		const tagged = () => tagDrawnOver("the details");
		const hintKey = "\x1bk";

		// Esc leaves without any pick, and the next letter types into the editor again.
		term.feed(hintKey);
		await term.waitFor(() => browsing() && tagged());
		term.feed("\x1b");
		await term.waitFor(() => !browsing());
		term.feed("a");
		await term.waitFor(() => mode.composer.text() === "a");
		expect(activated).toEqual([]);

		// The tag drawn over the label picks it, closing the browser.
		term.feed(hintKey);
		await term.waitFor(() => browsing() && tagged());
		term.feed("t");
		await firstActivation;
		expect(activated).toEqual(["demo:open/7"]);
		await term.waitFor(() => !browsing());
		expect(mode.composer.text()).toBe("a");
		expect(mode.shell.focused()).toBe(mode.composer.field);

		// An overlay opening over the browser (e.g. an extension's custom UI) gets the keys; no link is picked.
		term.feed(hintKey);
		await term.waitFor(() => browsing() && tagged());
		const overlayInput: string[] = [];
		const overlay = mode.shell.overlays.show(() => keyCatcher("overlay", overlayInput));
		term.feed("a");
		await term.waitFor(() => overlayInput.length > 0);
		expect(overlayInput).toEqual(["a"]);
		expect(activated).toEqual(["demo:open/7"]);
		overlay.close();
		term.feed("\x1b");
		await term.waitFor(() => !browsing());

		// The hint key does nothing while a dialog in the editor area (ask, selectors) has focus: it takes the key.
		const dialogInput: string[] = [];
		const dialog = mode.showEditorAreaDialog(() => keyCatcher("dialog", dialogInput));
		term.feed(hintKey);
		await term.waitFor(() => dialogInput.length > 0);
		expect(browsing()).toBe(false);
		dialog.close();
		expect(activated).toEqual(["demo:open/7"]);
	});

	it("reports links as unavailable with the hint key unbound until tui.mouse turns on", async () => {
		installDemoLinkExtension();
		await start();
		const ui = session.extensionRunner?.getUIContext();
		expect(ui?.getLinkClicksAvailable()).toBe(true);
		mode.keybindings.setUserBindings({ "app.links.hint": [] });
		expect(ui?.getLinkClicksAvailable()).toBe(false);
		cfgTuiMouse.set(mode.settings, true);
		// The mode picks the change up from its settings listener, after `set` returns.
		await term.waitFor(() => ui?.getLinkClicksAvailable() === true);
	});

	it("redraws a focused subagent's reply when its extension handles a click on its link", async () => {
		cfgTuiMouse.set(mode.settings, true);
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const mainRunner = linkRunner(demoExtension(new Map()));
		let opened = false;
		const handled = Promise.withResolvers<void>();
		const childHandlers: Extension["handlers"] = new Map();
		childHandlers.set("link_activate", [
			async (...args: unknown[]) => {
				opened = true;
				const ctx = args[1] as { ui: { rerenderMessage(timestamp: number): void } };
				ctx.ui.rerenderMessage(1);
				handled.resolve();
			},
		]);
		const childRunner = linkRunner(
			demoExtension(childHandlers, [
				({ text }) => (opened ? text.replace("[the details](demo:toggle)", "OPENED") : undefined),
			]),
		);
		bindRunner(mainRunner);
		await start();
		// Focus the subagent: its transcript, renderers and link schemes come from its runner.
		const focused = new Proxy(session, {
			get: (target, property) => {
				if (property === "extensionRunner") return childRunner;
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		Object.defineProperty(mode, "viewSession", { configurable: true, get: () => focused });
		await showReply("Open [the details](demo:toggle) now.", "the details");
		// The subagent's runner has no UI of its own, yet its links are picked here: it says so too.
		expect(mainRunner.getUIContext()?.getLinkClicksAvailable()).toBe(true);
		expect(childRunner.hasUI()).toBe(false);
		expect(childRunner.getUIContext()?.getLinkClicksAvailable()).toBe(true);
		clickLabel("the details");
		await handled.promise;
		await term.waitFor(() => screenHas("OPENED"));
		expect(screenHas("Open OPENED now.")).toBe(true);

		// Disabling the extension live suspends only the main copy; the subagent's copy stops drawing too.
		mainRunner.setSuspendedExtensions(() => true);
		await Promise.resolve();
		const chat = transcriptText(mode.shell);
		expect(chat).toContain("Open the details (demo:toggle) now.");
		expect(await childRunner.emitLinkActivate("demo:toggle")).toBe(false);
	});

	it("re-runs assistant text renderers when Tern's native view takes the screen and hands it back", async () => {
		const { extension, runner } = installDemoLinkExtension();
		// Draws the link only while it can be picked here, its target inline otherwise.
		extension.assistantTextRenderers.push(({ text }) =>
			runner.getUIContext()?.getLinkClicksAvailable()
				? undefined
				: text.replace("[the details](demo:open/7)", "INLINE"),
		);
		await start();
		await showReply("Open [the details](demo:open/7) now.", "the details");
		expect(chat()).toContain("Open the details now.");
		try {
			native.set(true);
			// The redraw's rebuild runs as a microtask, before this continuation.
			await Promise.resolve();
			expect(chat()).toContain("Open INLINE now.");
		} finally {
			native.set(false);
		}
		await Promise.resolve();
		expect(chat()).toContain("Open the details now.");
	});

	it("drops a suspended extension's link scheme and renderers from the transcript, and restores them on resume", async () => {
		const { extension, runner } = installDemoLinkExtension();
		extension.assistantTextRenderers.push(({ text }) => text.replace("now", "NOW"));
		await start();
		await showReply("Open [the details](demo:open/7) now.", "the details");
		expect(chat()).toContain("Open the details NOW.");

		// A live `disabledExtensions` edit suspends it: its scheme is no longer claimed, its renderer gone.
		runner.setSuspendedExtensions(() => true);
		expect(runner.getLinkSchemes()).toEqual([]);
		await Promise.resolve();
		expect(chat()).toContain("Open the details (demo:open/7) now.");

		runner.setSuspendedExtensions(() => false);
		await Promise.resolve();
		expect(chat()).toContain("Open the details NOW.");
	});

	it("browses to a link scrolled off the screen, picks it by tag, and redraws its reply", async () => {
		const { activated, extension } = installDemoLinkExtension();
		// Opening the early link expands its reply; the handler asks omp to redraw it.
		let expanded = false;
		extension.assistantTextRenderers.push(({ text, message }) =>
			expanded && message.timestamp === 1
				? text.replace("here.", "here.\n\nEXPANDED one.\n\nEXPANDED two.")
				: undefined,
		);
		const handled = Promise.withResolvers<void>();
		extension.handlers.get("link_activate")!.push(async (...args: unknown[]) => {
			expanded = true;
			// The runner hands every link_activate handler its ExtensionContext as the second argument.
			const ctx = args[1] as { ui: { rerenderMessage(timestamp: number): void } };
			ctx.ui.rerenderMessage(1);
			handled.resolve();
		});
		await start();
		expect(cfgTuiMouse.get(mode.settings)).toBe(false);

		appendReply("Early [the early link](demo:early) here.", 1);
		scrollPastReply();
		appendReply("Late [the late link](demo:late) here.", 2);
		await mode.renderInitialMessages();
		await term.waitFor(() => screenHas("the late link"));
		// The early link has scrolled into terminal scrollback, where no tag can reach it.
		expect(screenHas("the early link")).toBe(false);

		const resets = vi.spyOn(mode.shell.host!, "replayHistory");
		const hintKey = "\x1bo";
		// The hint key opens the browser, at the bottom, every link tagged.
		term.feed(hintKey);
		await term.waitFor(browsing);
		expect(tagDrawnOver("the late link")).toBe(true);
		expect(screenHas("Early")).toBe(false);

		// Scrolled to the top, the early link is tagged; typing its tag raises link_activate for it.
		term.feed("\x1b[H");
		await term.waitFor(() => tagDrawnOver("the early link"));
		term.feed("t");
		await handled.promise;
		expect(activated).toEqual(["demo:early"]);

		// The pick closes the browser; the reply redrawn by the handler (in scrollback) replays history once.
		await term.waitFor(() => !browsing());
		expect(transcriptText(mode.shell)).toContain("EXPANDED two.");
		await term.settle();
		expect(resets).toHaveBeenCalledTimes(1);
		expect(mode.shell.focused()).toBe(mode.composer.field);
	});

	it("opens the link browser from the hint key when no extension link is on screen", async () => {
		const statuses = watchStatuses();
		installDemoLinkExtension();
		await start();

		// Nothing in the transcript draws a link: the status says so and nothing opens.
		await showReply("Nothing to pick in this reply.", "Nothing to pick");
		term.feed("\x1bo");
		await term.waitFor(() => statuses.includes("No extension links in the transcript"));
		expect(statuses).toContain("No extension links in the transcript");
		expect(mode.shell.overlays.open()).toBe(false);

		appendReply("Early [the early link](demo:early) here.", 1);
		scrollPastReply();
		await mode.renderInitialMessages();
		await term.waitFor(() => screenHas("Filler paragraph 39."));
		expect(screenHas("the early link")).toBe(false);
		term.feed("\x1bo");
		await term.waitFor(browsing);
	});

	it("finds a link an assistant text renderer draws into a reply, once the reply is redrawn with it", async () => {
		const statuses = watchStatuses();
		const { extension } = installDemoLinkExtension();
		let linked = false;
		extension.assistantTextRenderers.push(({ text, message }) =>
			linked && message.timestamp === 1
				? text.replace("Early reply", "Early [the early link](demo:early)")
				: undefined,
		);
		await start();
		appendReply("Early reply here.", 1);
		scrollPastReply(20);
		await mode.renderInitialMessages();
		await term.waitFor(() => screenHas("Filler paragraph 19."));

		// No reply draws a link yet: the hint key says so and opens nothing.
		term.feed("\x1bo");
		await term.waitFor(() => statuses.includes("No extension links in the transcript"));
		expect(mode.shell.overlays.open()).toBe(false);

		// The extension redraws the early reply, now with a link (in scrollback): the key finds it.
		linked = true;
		session.extensionRunner!.getUIContext().rerenderMessage(1);
		term.feed("\x1bo");
		await term.waitFor(browsing);
		expect(statuses.filter(status => status === "No extension links in the transcript")).toHaveLength(1);
	});

	/** A session long enough that its newest part is drawn first, after a prompt. */
	function appendLongSession(): void {
		appendReply("Early reply here.", 1);
		scrollPastReply(90);
		session.sessionManager.appendMessage({ role: "user", content: "the latest prompt", timestamp: 200 });
		for (let index = 0; index < 40; index++) appendReply(`Newest paragraph ${index}.`, 300 + index);
	}

	it("redraws a reply of the older history while that is still being built", async () => {
		vi.spyOn(mux, "insideMultiplexer").mockReturnValue(false);
		const { extension } = installDemoLinkExtension();
		const { transcript } = mode.shell;
		let ready = false;
		let pendingAtRedraw = false;
		// Draws a placeholder, and asks for a redraw once its async work is done.
		extension.assistantTextRenderers.push(({ text, message }) => {
			if (message.timestamp !== 1) return undefined;
			if (ready) return text.replace("Early reply", "Finished reply");
			queueMicrotask(() => {
				if (ready) return;
				ready = true;
				pendingAtRedraw = transcript.olderPending;
				session.extensionRunner!.getUIContext().rerenderMessage(1);
			});
			return text.replace("Early reply", "Placeholder reply");
		});
		await start();
		appendLongSession();
		await mode.renderInitialMessages({ newestFirst: true });
		expect(transcript.olderPending).toBe(true);
		await term.waitFor(() => !transcript.olderPending && term.text().includes("Filler paragraph 0."));
		expect(pendingAtRedraw).toBe(true);
		expect(term.text()).toContain("Finished reply here.");
		expect(term.text()).not.toContain("Placeholder reply");
	});

	it("leaves the whole transcript in scrollback when it quits before the older history landed", async () => {
		vi.spyOn(mux, "insideMultiplexer").mockReturnValue(false);
		await start();
		appendLongSession();
		await mode.renderInitialMessages({ newestFirst: true });
		expect(mode.shell.transcript.olderPending).toBe(true);
		await mode.shell.stop();

		const text = term.text();
		const at = ["Early reply here.", "Filler paragraph 89.", "the latest prompt", "Newest paragraph 39."].map(row => {
			expect(text.split(row)).toHaveLength(2);
			return text.indexOf(row);
		});
		expect(at).toEqual(at.toSorted((a, b) => a - b));
	});

	it("closes the link browser when extension renderers are turned off or the extension is suspended", async () => {
		const { runner } = installDemoLinkExtension();
		await start();
		await showReply("See [the late link](demo:late) here.", "the late link");
		const expectClosed = async () => {
			await term.waitFor(() => !browsing());
			expect(browsing()).toBe(false);
			expect(mode.shell.overlays.open()).toBe(false);
			expect(mode.shell.focused()).toBe(mode.composer.field);
		};

		// Suspended live, its renderers and scheme are gone: the browser's copy would draw with them.
		await openLateLinkBrowser();
		expect(mode.shell.overlays.open()).toBe(true);
		runner.setSuspendedExtensions(() => true);
		await expectClosed();
		runner.setSuspendedExtensions(() => false);
		// Resumed, the reply is rebuilt with its link drawn as a label again.
		await term.waitFor(() => screenHas("See the late link here."));

		await openLateLinkBrowser();
		expect(mode.shell.overlays.open()).toBe(true);
		cfgExtensionAssistantTextRenderers.set(mode.settings, false);
		await expectClosed();
	});

	it("leaves the keys with an overlay drawn over the link browser when the browser closes under it", async () => {
		const { runner } = installDemoLinkExtension();
		await start();
		await showReply("See [the late link](demo:late) here.", "the late link");
		await openLateLinkBrowser();
		// A link handler's `ctx.ui.custom(…, { overlay: true })` draws over the browser and takes the keys.
		const keys: string[] = [];
		const handle = mode.shell.overlays.show(() => keyCatcher("Handler panel", keys));
		const panel = handle.node;
		expect(mode.shell.focused()).toBe(panel);

		runner.setSuspendedExtensions(() => true);
		await term.waitFor(() => !browsing());
		expect(mode.shell.focused()).toBe(panel);
		term.feed("x");
		await term.settle();
		expect(keys).toEqual(["x"]);
		handle.close();
		expect(mode.shell.focused()).toBe(mode.composer.field);
	});

	it("closes the link browser when a picked link's handler opens a dialog, so the dialog gets the keys", async () => {
		const { extension } = installDemoLinkExtension();
		const answered = Promise.withResolvers<boolean>();
		extension.handlers.get("link_activate")!.push(async (...args: unknown[]) => {
			const ctx = args[1] as { ui: { confirm(title: string, message: string): Promise<boolean> } };
			answered.resolve(await ctx.ui.confirm("Open the link?", "It goes somewhere."));
		});
		await start();
		await showReply("See [the late link](demo:late) here.", "the late link");

		await openLateLinkBrowser();
		term.feed("t");
		await term.waitFor(() => screenHas("Open the link?"));
		expect(browsing()).toBe(false);
		expect(mode.shell.overlays.open()).toBe(false);
		// The keys reach the dialog: Enter takes its first choice.
		term.feed("\r");
		expect(await answered.promise).toBe(true);
	});
});

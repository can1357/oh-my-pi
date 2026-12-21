/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Fullscreen chrome pointer interactions (`tui.screen: fullscreen`):
 * - Preserves drag mouse reporting (DECSET 1002h + 1006h) by default when `tui.mouse: false` while
 *   enabling click targets, and upgrades to any-motion (1003h + 1006h) when `tui.mouse: true`.
 * - Keeps mouse-only controls (`[stop]`, `[send]`, `[×]`, `[expand]`/`[collapse]`) off whenever
 *   pointer tracking is off (inline `tui.mouse: false`, fullscreen `tui.fullscreenMouse: false`).
 * - Verifies compact-mode coexistence (`WorkingRow` `[stop]` + compact TODO), `/btw` click-to-focus
 *   and main composer focus recovery, Kitty release filtering, identity-bound queue actions, guards
 *   against overlays/`editorArea`/`approval`/`ask`/`term.faint`, ASCII preset geometry, and wide-char placement.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import {
	cfgBtwInject,
	cfgComposerShape,
	cfgStatusLineCompactThinkingLevel,
	cfgTuiFullscreenMouse,
	cfgTuiMouse,
	cfgTuiScreen,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AsyncJobSnapshot, AsyncJobTree } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { TodoPhase, TodoStatus } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { TempDir } from "@oh-my-pi/pi-utils";
import { QUEUE_LABEL, QueuedMessages, QueueModel } from "../src/ui/dock/queue";
import { BtwPanel, BtwPanelState } from "../src/ui/overlays/panels/btw-panel";
import { composerShape, topStatusPlacement } from "../src/ui/styles/composer/shapes";
import { hoverHighlight } from "../src/ui/styles/hover";
import { initTheme, setTerminalSymbolPreset } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

function todos(name: string, tasks: Record<string, TodoStatus>): TodoPhase[] {
	return [{ name, tasks: Object.entries(tasks).map(([content, status]) => ({ content, status })) }];
}

function fakeAssistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("fullscreen chrome mouse interactions", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let eventBus: EventBus;
	let originalBindings: KeybindingsManager | undefined;
	let copyToClipboardSpy: ReturnType<typeof vi.spyOn>;

	beforeAll(() => {
		initTheme();
	});

	async function setupMode(
		overrides: Record<string, unknown> = {},
		size: { columns: number; rows: number } = { columns: 120, rows: 32 },
	): Promise<void> {
		const merged = {
			"startup.quiet": true,
			"tui.screen": "fullscreen",
			"tui.mouse": false,
			"statusLine.preset": "custom",
			"statusLine.leftSegments": ["model", "path"],
			"statusLine.rightSegments": ["context_pct", "subagents"],
			...overrides,
		};
		await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides: merged });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5")!;
		eventBus = new EventBus();
		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					thinkingLevel: ThinkingLevel.Low,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(merged),
			modelRegistry,
		});
		term = createModeTerminal(size);
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, eventBus, term.frame);
	}

	beforeEach(async () => {
		resetSettingsForTest();
		originalBindings = getKeybindings();
		copyToClipboardSpy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		tempDir = TempDir.createSync("pi-fullscreen-chrome-mouse-");
		await setupMode();
	});

	afterEach(async () => {
		if (originalBindings) setKeybindings(originalBindings);
		originalBindings = undefined;
		await setTerminalSymbolPreset(undefined);
		vi.restoreAllMocks();
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	async function restartWith(
		overrides: Record<string, unknown>,
		size: { columns: number; rows: number } = { columns: 120, rows: 32 },
	): Promise<void> {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		resetSettingsForTest();
		await setupMode(overrides, size);
	}

	async function start(expectAltScreen = true): Promise<void> {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.waitFor(
			() =>
				mode.shell.host !== undefined && (expectAltScreen ? !term.engine.isMainScreen : term.engine.isMainScreen),
		);
	}

	/** Locate the row and visible terminal column (0-based) of `needle` on the live screen. */
	function locate(needle: string, fromBottom = false): { readonly row: number; readonly col: number } {
		const lines = term.screen();
		const indices = lines.map((_, i) => i);
		if (fromBottom) indices.reverse();
		for (const row of indices) {
			const idx = lines[row]!.indexOf(needle);
			if (idx >= 0) return { row, col: Bun.stringWidth(lines[row]!.slice(0, idx)) };
		}
		throw new Error(`Could not find ${JSON.stringify(needle)} on screen:\n${lines.join("\n")}`);
	}

	function hoverAt(row: number, col: number): void {
		term.mouse({ x: col, y: row, button: "none", action: "move" });
	}

	function clickAt(row: number, col: number, button: "left" | "middle" | "right" = "left"): void {
		term.mouse({ x: col, y: row, button, action: "press" });
		term.mouse({ x: col, y: row, button, action: "release" });
	}

	function rowBg(row: number, col: number, length: number): string {
		return JSON.stringify(Array.from({ length }, (_, offset) => term.engine.cell(col + offset, row)?.bg));
	}

	it("preserves fullscreen drag reporting by default (tui.mouse: false), upgrades to any-motion when tui.mouse: true, and toggles subagent HUD", async () => {
		expect(cfgTuiScreen.get(mode.settings)).toBe("fullscreen");
		expect(cfgTuiMouse.get(mode.settings)).toBe(false);
		await start();
		// Preserve existing default drag reporting (1002h/1006h) unless tui.mouse is opted in.
		const defaultOutput = term.memory.output.join("");
		expect(defaultOutput).toContain("\x1b[?1002h\x1b[?1006h");
		expect(defaultOutput).not.toContain("\x1b[?1003h");

		// Explicit opt-in (`tui.mouse: true`) upgrades fullscreen to any-motion reporting (1003h/1006h).
		await restartWith({ "tui.screen": "fullscreen", "tui.mouse": true });
		await start();
		expect(term.memory.output.join("")).toContain("\x1b[?1003h\x1b[?1006h");

		for (let index = 0; index < 4; index++) {
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: `Worker${index}`,
				index,
				agent: "task",
				agentSource: "bundled",
				description: `inspect module ${index}`,
				status: "started",
				parentToolCallId: "tool-call",
				detached: true,
			});
		}
		await term.waitFor(rows => rows.some(row => row.includes("more — expand")));
		const target = locate("Worker0");
		const before = rowBg(target.row, target.col, 8);
		hoverAt(target.row, target.col);
		await term.waitFor(() => rowBg(target.row, target.col, 8) !== before);

		const expander = locate("more — expand");
		clickAt(expander.row, expander.col + 2);
		await term.waitFor(
			rows => rows.some(row => row.includes("Worker3")) && rows.some(row => row.includes("show less")),
		);
	});

	it("omits mouse-only chrome buttons when inline tui.mouse is false or fullscreen tui.fullscreenMouse is false", async () => {
		// 1. Inline mode with tui.mouse: false
		await restartWith({ "tui.screen": "inline", "tui.mouse": false });
		const gate1 = Promise.withResolvers<void>();
		const mock1 = createMockModel({
			responses: [
				async (_ctx, options) => {
					options?.signal?.addEventListener("abort", () => gate1.resolve(), { once: true });
					await gate1.promise;
					return { content: ["done"], stopReason: "aborted" };
				},
			],
		});
		session.agent.streamFn = (...args) => mock1.stream(...args);
		await start(false);
		expect(term.memory.output.join("")).not.toContain("\x1b[?1003h");

		mode.setTodos(todos("Plan", { "Task A": "in_progress", "Task B": "pending" }));
		const turn1 = session.prompt("run inline");
		await term.waitFor(() => session.isStreaming);
		session.agent.followUp({ role: "user", content: "queued inline", attribution: "user", timestamp: Date.now() });
		mode.updatePendingMessagesDisplay();
		await term.waitFor(
			rows => rows.some(row => row.includes("Task A")) && rows.some(row => row.includes("queued inline")),
		);
		const inlineScreen = term.screen().join("\n");
		expect(inlineScreen).not.toContain("[stop]");
		expect(inlineScreen).not.toContain("[send]");
		expect(inlineScreen).not.toContain("[expand]");
		expect(inlineScreen).not.toContain("[×]");
		expect(inlineScreen).not.toContain("[x]");
		await session.abort();
		await turn1;

		// 2. Fullscreen mode with tui.fullscreenMouse: false and tui.mouse: true: tracking stays off and extension links stay unavailable without hint key.
		await restartWith({ "tui.screen": "fullscreen", "tui.fullscreenMouse": false, "tui.mouse": true });
		expect(cfgTuiFullscreenMouse.get(mode.settings)).toBe(false);
		setKeybindings(KeybindingsManager.inMemory({ "app.links.hint": [] }));
		const ext: Extension = {
			path: "demo-link.ts",
			resolvedPath: "demo-link.ts",
			handlers: new Map([["link_activate", []]]),
			tools: new Map(),
			assistantThinkingRenderers: [],
			assistantTextRenderers: [],
			transcriptPresenters: [],
			linkSchemes: ["demo"],
			fileWriteFallbackHandlers: [],
			fileDeleteFallbackHandlers: [],
			messageRenderers: new Map(),
			composerShapes: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		};
		const runner = new ExtensionRunner(
			[ext],
			new ExtensionRuntime(),
			tempDir.path(),
			session.sessionManager,
			modelRegistry,
			undefined,
			mode.settings,
		);
		Object.defineProperty(session, "extensionRunner", { configurable: true, get: () => runner });
		await start(true);
		mode.syncExtensionLinks();
		expect(term.memory.output.join("")).not.toContain("\x1b[?1003h");
		expect(runner.getUIContext()?.getLinkClicksAvailable()).toBe(false);

		mode.setTodos(todos("Plan", { "Task FS": "in_progress", "Task FS 2": "pending" }));
		await term.waitFor(rows => rows.some(row => row.includes("Task FS")));
		expect(term.screen().join("\n")).not.toContain("[expand]");
		expect(term.screen().join("\n")).not.toContain("[×]");

		// Compact TODO layout (< 18 rows) stays folded on `/todo expand` when pointer reporting is off.
		term.resize(120, 14);
		await term.waitFor(rows => rows.some(row => row.includes("TODO 0/2")));
		mode.setTodoExpanded(true);
		await term.settle();
		expect(term.screen().some(row => row.includes("TODO 0/2"))).toBe(true);
		expect(term.screen().some(row => row.includes("Task FS 2"))).toBe(false);
	});

	it("interrupts a live turn on [stop], preserves [stop] next to compact TODO, and guards overlays/approval", async () => {
		await restartWith({ "tui.screen": "fullscreen", "tui.mouse": true });
		const aborted = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async (_ctx, options) => {
					options?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
					await aborted.promise;
					return { content: ["partial"], stopReason: "aborted" };
				},
			],
		});
		session.agent.streamFn = (...args) => mock.stream(...args);

		await start();
		const turn = session.prompt("run long task");
		await term.waitFor(rows => rows.some(row => row.includes("[stop]")));

		const stopPos = locate("[stop]");
		const beforeStopBg = rowBg(stopPos.row, stopPos.col, 6);
		hoverAt(stopPos.row, stopPos.col + 1);
		await term.waitFor(() => rowBg(stopPos.row, stopPos.col, 6) !== beforeStopBg);

		// Compact mode (< 18 rows) with both active WorkingRow and compact TODO keeps [stop] intact without dangling ellipsis.
		const tasks: Record<string, TodoStatus> = {};
		for (let i = 1; i <= 4; i++) tasks[`Inspect server ${i}`] = i === 1 ? "in_progress" : "pending";
		mode.setTodos(todos("Ops", tasks));
		term.resize(120, 14);
		await term.waitFor(rows => rows.some(row => row.includes("[stop]") && row.includes("TODO 0/4")));
		const compactRow = term.screen().find(row => row.includes("[stop]") && row.includes("TODO 0/4"))!;
		expect(compactRow).not.toMatch(/\s+…\s+TODO/);

		// Clicking compact TODO expands the TODO HUD visibly even on a short terminal, and clicking [collapse] folds it back.
		const compactTodo = locate("TODO 0/4");
		clickAt(compactTodo.row, compactTodo.col + 2);
		await term.waitFor(
			rows => rows.some(row => row.includes("Inspect server 4")) && rows.some(row => row.includes("[collapse]")),
		);
		expect(mode.todoExpanded).toBe(true);
		const collapseBtn = locate("[collapse]");
		clickAt(collapseBtn.row, collapseBtn.col + 2);
		await term.waitFor(rows => rows.some(row => row.includes("[stop]") && row.includes("TODO 0/4")));
		expect(mode.todoExpanded).toBe(false);
		term.resize(120, 32);
		await term.waitFor(rows => rows.some(row => row.includes("[expand]")));

		// While an overlay is open on top, clicking [stop] must not abort the active turn.
		const overlay = mode.shell.overlays.show(() => (
			<overlay anchor="center" size="sm" modal>
				<text text="Blocking dialog" />
			</overlay>
		));
		await term.waitFor(rows => rows.some(row => row.includes("Blocking dialog")));
		const stopUnderOverlay = locate("[stop]");
		clickAt(stopUnderOverlay.row, stopUnderOverlay.col + 1);
		await term.settle();
		expect(session.isStreaming).toBe(true);
		overlay.close();
		await term.waitFor(rows => !rows.some(row => row.includes("Blocking dialog")));

		// While a blocking approval dock slot is mounted, clicking [stop] must not abort either.
		mode.shell.dock.slot("approval").set(() => <text text="Approve tool call?" />);
		await term.waitFor(rows => rows.some(row => row.includes("Approve tool call?")));
		const stopWithApproval = locate("[stop]");
		clickAt(stopWithApproval.row, stopWithApproval.col + 1);
		await term.settle();
		expect(session.isStreaming).toBe(true);
		mode.shell.dock.slot("approval").clear();
		await term.waitFor(rows => !rows.some(row => row.includes("Approve tool call?")));

		// Now clicking [stop] aborts the running turn cleanly through the standard interrupt path.
		const liveStop = locate("[stop]");
		clickAt(liveStop.row, liveStop.col + 1);
		await aborted.promise;
		await turn;
		expect(session.isStreaming).toBe(false);

		// Maintenance row `(Esc to cancel)` click interrupts compaction runs.
		let maintenanceAborted = false;
		const origAbortCompaction = session.abortCompaction.bind(session);
		session.abortCompaction = () => {
			maintenanceAborted = true;
			origAbortCompaction();
		};
		Object.defineProperty(session, "isCompacting", { configurable: true, get: () => !maintenanceAborted });
		mode.showWorking("compaction", {
			label: "Compacting context…",
			startedAt: Date.now(),
			variant: { kind: "compaction" },
			interruptKey: "escape",
		});
		await term.waitFor(rows => rows.some(row => row.includes("to cancel)")));
		const cancelPos = locate("to cancel)");
		clickAt(cancelPos.row, cancelPos.col + 1);
		await term.waitFor(() => maintenanceAborted);
		mode.clearWorking("compaction");
	});

	it("highlights embedded context gauge and routes status-bar clicks across shapes with real overlay checks and guards", async () => {
		await restartWith({ "tui.screen": "fullscreen", "tui.mouse": true });
		await start();
		await term.waitFor(rows => rows.some(row => row.includes("Sonnet 4.5") && row.includes("200K")));

		// 1. Hover and click compact thinking indicator to cycle thinking level without opening model selector.
		const modelPos = locate("Sonnet 4.5", true);
		const thinkingRow = modelPos.row;
		const thinkingCol = Math.max(0, modelPos.col - 2);
		const modelBgBefore = rowBg(modelPos.row, modelPos.col, 6);
		const thinkingBgBefore = rowBg(thinkingRow, thinkingCol, 1);
		const beforeConfigured = session.configuredThinkingLevel();
		hoverAt(thinkingRow, thinkingCol);
		await term.waitFor(() => rowBg(thinkingRow, thinkingCol, 1) !== thinkingBgBefore);
		expect(rowBg(modelPos.row, modelPos.col, 6)).toBe(modelBgBefore);

		clickAt(thinkingRow, thinkingCol);
		await term.waitFor(() => session.configuredThinkingLevel() !== beforeConfigured);
		expect(mode.shell.overlays.open()).toBe(false);

		// 2. Click model name to open the model selector overlay and verify its actual content.
		const freshModel = locate("Sonnet 4.5", true);
		clickAt(freshModel.row, freshModel.col + 2);
		await term.waitFor(rows => mode.shell.overlays.open() && rows.some(row => row.includes("Switch Model")));
		mode.shell.overlays.closeAll();
		await mode.shell.nextFrame();
		await term.waitFor(rows => !mode.shell.overlays.open() && rows.some(row => row.includes("200K")));

		// 3. Hover embedded context gauge (P1-1: verify real cell background change!) and click to open /context.
		const gaugePos = locate("200K", true);
		const gaugeBgBefore = rowBg(gaugePos.row, gaugePos.col, 4);
		hoverAt(gaugePos.row, gaugePos.col + 1);
		await term.waitFor(() => rowBg(gaugePos.row, gaugePos.col, 4) !== gaugeBgBefore);
		clickAt(gaugePos.row, gaugePos.col + 1);
		await term.waitFor(rows => mode.shell.overlays.open() && rows.some(row => row.includes("Context")));
		mode.shell.overlays.closeAll();
		await mode.shell.nextFrame();
		await term.waitFor(rows => !mode.shell.overlays.open() && rows.some(row => row.includes("Sonnet 4.5")));

		// 4. Click CWD path segment (located directly after the model separator) to copy path to clipboard.
		const cwdLine = term.screen()[gaugePos.row]!;
		const modelEndIdx = cwdLine.indexOf("Sonnet 4.5");
		expect(modelEndIdx).toBeGreaterThan(-1);
		const sepIdx = cwdLine.indexOf(">", modelEndIdx);
		expect(sepIdx).toBeGreaterThan(-1);
		const cwdCol = Bun.stringWidth(cwdLine.slice(0, sepIdx + 4));
		copyToClipboardSpy.mockClear();
		clickAt(gaugePos.row, cwdCol);
		await term.waitFor(rows => rows.some(row => row.includes("Copied path to clipboard:")));
		expect(copyToClipboardSpy).toHaveBeenCalledWith(session.sessionManager.getCwd());

		// 5. term.faint suppresses top status bar hits.
		mode.composer.setFaint(true);
		await mode.shell.nextFrame();
		const faintModel = locate("Sonnet 4.5", true);
		clickAt(faintModel.row, faintModel.col + 2);
		await term.settle();
		expect(mode.shell.overlays.open()).toBe(false);
		mode.composer.setFaint(false);
		await mode.shell.nextFrame();

		// 6. Switch to standalone bottom-bar shape (`pi`): guard during approval/ask, and verify subagent + jobs badges.
		cfgComposerShape.set(Settings.instance, "pi");
		mode.syncComposerShape();
		mode.statusLine.setRunningSubagents(["StatusAgent"]);
		const runningJob = {
			id: "j1",
			type: "bash" as const,
			label: "build",
			status: "running" as const,
			startTime: Date.now(),
		};
		const jobSnapshot: AsyncJobSnapshot = {
			running: [runningJob],
			recent: [],
			delivery: { queued: 0, delivering: false, pendingJobIds: [] },
		};
		const jobTree: AsyncJobTree = {
			running: [runningJob],
			recent: [],
			agents: [],
		};
		vi.spyOn(session, "getAsyncJobSnapshot").mockReturnValue(jobSnapshot);
		vi.spyOn(session, "getAsyncJobTree").mockReturnValue(jobTree);
		mode.statusLine.refreshJobs();
		await term.waitFor(rows => {
			const bar = rows.at(-1) ?? "";
			return bar.includes("Sonnet 4.5") && bar.includes("1");
		});

		// P2-2: approval and ask dock slots must block bottom status-bar clicks.
		const piBarRow = term.screen().length - 1;
		const piModel = locate("Sonnet 4.5", true);
		mode.shell.dock.slot("approval").set(() => <text text="Approve?" />);
		await term.waitFor(rows => rows.some(row => row.includes("Approve?")));
		clickAt(piModel.row, piModel.col + 2);
		await term.settle();
		expect(mode.shell.overlays.open()).toBe(false);
		mode.shell.dock.slot("approval").clear();
		await term.waitFor(rows => !rows.some(row => row.includes("Approve?")));

		mode.shell.dock.slot("ask").set(() => <text text="Question?" />);
		await term.waitFor(rows => rows.some(row => row.includes("Question?")));
		clickAt(piModel.row, piModel.col + 2);
		await term.settle();
		expect(mode.shell.overlays.open()).toBe(false);
		mode.shell.dock.slot("ask").clear();
		await term.waitFor(rows => !rows.some(row => row.includes("Question?")));

		// Click subagent badge -> opens Agent Hub showing Agent Hub header.
		const barLine = term.screen()[piBarRow]!;
		const badgeMatches = [...barLine.matchAll(/\s1(?:\s|$)/g)];
		expect(badgeMatches.length).toBeGreaterThanOrEqual(2);
		const firstBadgeCol = Bun.stringWidth(barLine.slice(0, badgeMatches[0]!.index! + 1));
		clickAt(piBarRow, firstBadgeCol);
		await term.waitFor(rows => mode.shell.overlays.open() && rows.some(row => row.includes("Agent Hub")));
		mode.shell.overlays.closeAll();
		await mode.shell.nextFrame();
		await term.waitFor(() => !mode.shell.overlays.open());

		// Click jobs badge -> opens Jobs sheet showing running job `build`.
		const secondBadgeCol = Bun.stringWidth(barLine.slice(0, badgeMatches[1]!.index! + 1));
		clickAt(piBarRow, secondBadgeCol);
		await term.waitFor(
			rows => mode.shell.overlays.open() && rows.some(row => row.includes("Jobs") || row.includes("build")),
		);
		mode.shell.overlays.closeAll();
		await mode.shell.nextFrame();
	});

	it("expands, collapses, persists TODO dismissal across reload, and hits ASCII [x] rightmost cell", async () => {
		await start();
		const tasks: Record<string, TodoStatus> = {};
		for (let i = 1; i <= 7; i++) tasks[`TodoItem ${i}`] = i === 1 ? "in_progress" : "pending";
		const phases = todos("Implementation", tasks);
		session.sessionManager.appendCustomEntry("user_todo_edit", { phases });
		session.setTodoPhases(phases);
		mode.setTodos(phases);
		await term.waitFor(
			rows => rows.some(row => row.includes("[expand]")) && rows.some(row => row.includes("TodoItem 1")),
		);
		expect(term.screen().some(row => row.includes("TodoItem 7"))).toBe(false);

		// Click [expand] on tail row -> shows all 7 items and switches control to [collapse].
		const expandPos = locate("[expand]");
		clickAt(expandPos.row, expandPos.col + 2);
		await term.waitFor(
			rows => rows.some(row => row.includes("TodoItem 7")) && rows.some(row => row.includes("[collapse]")),
		);
		expect(mode.todoExpanded).toBe(true);

		// Click TODO header -> collapses back to bounded preview.
		const headerPos = locate("TODO");
		clickAt(headerPos.row, headerPos.col + 1);
		await term.waitFor(
			rows => rows.some(row => row.includes("[expand]")) && !rows.some(row => row.includes("TodoItem 7")),
		);
		expect(mode.todoExpanded).toBe(false);

		// P2-1: Switch to ASCII symbol preset and verify the rightmost cell (`]`) of `[expand]` and `[x]` hits cleanly.
		await setTerminalSymbolPreset("ascii");
		await term.waitFor(rows => rows.some(row => row.includes("`------  [expand] [x]")));
		const asciiExpand = locate("[expand]");
		clickAt(asciiExpand.row, asciiExpand.col + "[expand]".length - 1);
		await term.waitFor(rows => rows.some(row => row.includes("[collapse]")));
		const asciiClose = locate("[x]");
		clickAt(asciiClose.row, asciiClose.col + "[x]".length - 1);
		await term.waitFor(rows => !rows.some(row => row.includes("TodoItem 1")));
		expect(mode.todoPhases[0]?.tasks).toHaveLength(7);

		// Dismissal persists across reloading session todos.
		await mode.reloadTodos(session);
		await term.settle();
		expect(term.screen().some(row => row.includes("TodoItem 1"))).toBe(false);
	});

	it("handles queue item hover over chips, duplicate-text index targeting, locking, overlay guard, and inoperable-item hiding", async () => {
		await restartWith({ "tui.screen": "fullscreen", "tui.mouse": true });
		const gate = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async (_ctx, options) => {
					options?.signal?.addEventListener("abort", () => gate.resolve(), { once: true });
					await gate.promise;
					return { content: ["first done"], stopReason: "aborted" };
				},
				{ content: ["steered reply"], stopReason: "stop" },
			],
		});
		session.agent.streamFn = (...args) => mock.stream(...args);

		await start();
		const turn = session.prompt("active turn");
		await term.waitFor(() => session.isStreaming);

		// P1-1: Queue item containing a real pill chip (`skill` atom -> customMessageBg + `\x1b[49m`) resumes hover highlight after the chip.
		session.agent.followUp({
			role: "user",
			content: "check /skill:lint trailing words",
			richText: ["check ", { type: "skill", name: "lint" }, " trailing words"],
			attribution: "user",
			timestamp: Date.now(),
		});
		// P1-5: Duplicate message texts with distinct image attachments to verify index-exact delete/promote.
		session.agent.followUp({
			role: "user",
			content: [
				{ type: "text", text: "duplicate msg" },
				{ type: "image", data: "AAAA", mimeType: "image/png" },
			],
			attribution: "user",
			timestamp: Date.now(),
		});
		session.agent.followUp({
			role: "user",
			content: [
				{ type: "text", text: "duplicate msg" },
				{ type: "image", data: "BBBB", mimeType: "image/png" },
				{ type: "image", data: "CCCC", mimeType: "image/png" },
			],
			attribution: "user",
			timestamp: Date.now(),
		});
		mode.updatePendingMessagesDisplay();
		await term.waitFor(rows => rows.some(row => row.includes("trailing words") && row.includes("[send]")));

		// Hover over the chip-containing queue row and verify cells after the /skill:lint chip change background.
		const trailingPos = locate("trailing words");
		const trailingBgBefore = rowBg(trailingPos.row, trailingPos.col, 8);
		hoverAt(trailingPos.row, trailingPos.col + 2);
		await term.waitFor(() => rowBg(trailingPos.row, trailingPos.col, 8) !== trailingBgBefore);

		// While a non-modal top overlay (not covering Queue at bottom) is open, clicking Queue must be blocked.
		const nonModal = mode.shell.overlays.show(() => (
			<overlay anchor="top" size="sm">
				<text text="Top non-modal sheet" />
			</overlay>
		));
		await term.waitFor(rows => rows.some(row => row.includes("Top non-modal sheet")));
		const blockedSendRow = locate("trailing words").row;
		const blockedSendCol = term.screen()[blockedSendRow]!.indexOf("[send]");
		clickAt(blockedSendRow, blockedSendCol + 1);
		await term.settle();
		expect(session.getQueuedMessages().steering).toEqual([]);
		expect(session.getQueuedMessages().followUp).toHaveLength(3);
		nonModal.close();
		await term.waitFor(rows => !rows.some(row => row.includes("Top non-modal sheet")));

		// While editorArea, approval, or ask dialogs are active, clicking Queue (text, [send], [×])
		// is blocked and preserves both dialog focus and queue/draft state.
		const assertQueueBlocked = async (label: string, expectedFocus: UiNode | null) => {
			expect(mode.shell.overlays.open()).toBe(false);
			expect(mode.chromeBlocked()).toBe(true);
			expect(mode.shell.focused()).toBe(expectedFocus);
			const textPos = locate("trailing words");
			const rowText = term.screen()[textPos.row]!;
			const sendCol = rowText.indexOf("[send]");
			const delNeedle = rowText.includes("[×]") ? "[×]" : "[x]";
			const delCol = rowText.indexOf(delNeedle);
			expect(sendCol).toBeGreaterThan(-1);
			expect(delCol).toBeGreaterThan(-1);
			clickAt(textPos.row, textPos.col + 2);
			clickAt(textPos.row, sendCol + 1);
			clickAt(textPos.row, delCol + 1);
			await term.settle();
			expect(mode.shell.focused(), label).toBe(expectedFocus);
			expect(mode.composer.text(), label).toBe("");
			expect(session.getQueuedMessages().steering, label).toEqual([]);
			expect(session.getQueuedMessages().followUp, label).toHaveLength(3);
		};

		const queueEditorDialog = mode.showEditorAreaDialog(() => (
			<col role="omp.test.editor-dialog">
				<text text="Blocking queue editor dialog" />
			</col>
		));
		await term.waitFor(rows => rows.some(row => row.includes("Blocking queue editor dialog")));
		await assertQueueBlocked("editorArea", queueEditorDialog.node);
		queueEditorDialog.close();
		await term.waitFor(rows => !rows.some(row => row.includes("Blocking queue editor dialog")));

		mode.shell.dock.slot("approval").set(() => (
			<col role="omp.test.approval">
				<text text="Queue approval dialog" />
			</col>
		));
		const queueApprovalNode = mode.shell.dock.slot("approval").view() as UiNode;
		mode.shell.focus(queueApprovalNode);
		await term.waitFor(rows => rows.some(row => row.includes("Queue approval dialog")));
		await assertQueueBlocked("approval", queueApprovalNode);
		mode.shell.dock.slot("approval").clear();
		mode.shell.focus(mode.composer.field);
		await term.waitFor(rows => !rows.some(row => row.includes("Queue approval dialog")));

		mode.shell.dock.slot("ask").set(() => (
			<col role="omp.test.ask">
				<text text="Queue ask dialog" />
			</col>
		));
		const queueAskNode = mode.shell.dock.slot("ask").view() as UiNode;
		mode.shell.focus(queueAskNode);
		await term.waitFor(rows => rows.some(row => row.includes("Queue ask dialog")));
		await assertQueueBlocked("ask", queueAskNode);
		mode.shell.dock.slot("ask").clear();
		mode.shell.focus(mode.composer.field);
		await term.waitFor(rows => !rows.some(row => row.includes("Queue ask dialog")));
		expect(mode.chromeBlocked()).toBe(false);

		// P1-5: Promote the SECOND `"duplicate msg"` (index 2, 2 images) -> index 1 (1 image) stays in followUp!
		const dup2Row = locate("3. duplicate msg").row;
		const dup2SendCol = term.screen()[dup2Row]!.indexOf("[send]");
		clickAt(dup2Row, dup2SendCol + 1);
		await term.waitFor(() => session.getQueuedMessages().steering.length === 1);
		const remainingFollowUps = session.agent.peekFollowUpQueue();
		const secondRemaining = remainingFollowUps[1];
		expect(
			secondRemaining?.role === "user" && Array.isArray(secondRemaining.content)
				? secondRemaining.content.filter(p => p.type === "image").length
				: 0,
		).toBe(1);
		const promotedSteer = session.agent.peekSteeringQueue()[0];
		expect(
			promotedSteer?.role === "user" && Array.isArray(promotedSteer.content)
				? promotedSteer.content.filter(p => p.type === "image").length
				: 0,
		).toBe(2);

		// P1-5: Verify locked liveSteered refuses `handleSendQueuedMessage` without aborting.
		const abortSpy = vi.spyOn(session, "abort");
		const origQueued = session.getQueuedMessages.bind(session);
		const lockedSteerId = origQueued().ids?.steering[0] ?? "";
		expect(lockedSteerId).not.toBe("");
		const queuedSpy = vi.spyOn(session, "getQueuedMessages").mockImplementation(() => {
			const snap = origQueued();
			return { ...snap, liveSteered: 1, deliveringFollowUp: 1 };
		});
		mode.updatePendingMessagesDisplay();
		await term.waitFor(rows => {
			const steerLine = rows.find(row => row.includes("1. duplicate msg")) ?? "";
			const fuLine = rows.find(row => row.includes("1. check")) ?? "";
			return !steerLine.includes("[send]") && !fuLine.includes("[send]");
		});
		await mode.handleSendQueuedMessage("steering", "stale-locked-id");
		expect(abortSpy).not.toHaveBeenCalled();
		queuedSpy.mockRestore();
		abortSpy.mockRestore();
		mode.updatePendingMessagesDisplay();
		await term.waitFor(rows => (rows.find(row => row.includes("1. duplicate msg")) ?? "").includes("[send]"));

		// Click [×] on second follow-up (`duplicate msg`) -> deletes it without touching composer draft.
		const dupFollowRow = locate("2. duplicate msg").row;
		const delNeedle = term.screen()[dupFollowRow]!.includes("[×]") ? "[×]" : "[x]";
		const delCol = term.screen()[dupFollowRow]!.indexOf(delNeedle);
		clickAt(dupFollowRow, delCol + 1);
		await term.waitFor(
			rows =>
				session.getQueuedMessages().followUp.length === 1 && !rows.some(row => row.includes("2. duplicate msg")),
		);
		expect(mode.composer.text()).toBe("");

		// Click message text of first follow-up -> restores to editor and removes the follow-up group heading.
		expect(term.screen().some(row => row.includes(QUEUE_LABEL["follow-up"]))).toBe(true);
		const firstPos = locate("trailing words");
		clickAt(firstPos.row, firstPos.col + 2);
		await term.waitFor(
			rows =>
				mode.composer.text().includes("trailing words") &&
				!rows.some(row => row.includes(QUEUE_LABEL["follow-up"])),
		);
		expect(session.getQueuedMessages().followUp).toEqual([]);

		// Click [send] on promoted steering -> interrupts and delivers immediately.
		const steerRow = locate("1. duplicate msg").row;
		const steerSendCol = term.screen()[steerRow]!.indexOf("[send]");
		clickAt(steerRow, steerSendCol + 1);
		await gate.promise;
		await turn;
		await session.waitForIdle();
		expect(session.getQueuedMessages().steering).toEqual([]);

		// P2-6 & compaction-held steering: yieldCompaction and compaction-held steering hide [send] while keeping [×];
		// non-local remote sessions omit steering [send] and per-item controls when entry identity is unavailable or claimed.
		const queueModel = new QueueModel();
		const fakeRemoteView = {
			instanceKey: "remote-worker:1",
			getQueuedMessages: () => ({
				steering: ["steer 1", "steer 2"],
				followUp: ["fu 1", "fu 2"],
				liveSteered: 0,
				ids: { steering: ["", "r-s2"], followUp: ["", "r-f2"] },
			}),
			takeQueuedMessageById: () => undefined,
		};
		const remoteHelpers = new UiHelpers({
			session,
			viewSession: fakeRemoteView,
			compactionQueuedMessages: [{ text: "held steer", mode: "steer" }],
			yieldCompaction: { text: "/compact", richText: ["/compact"] },
			keybindings: { keysFor: () => ["alt+up"] },
			hud: { queue: queueModel },
			chromeBlocked: () => false,
			handleDequeue: () => {},
		} as unknown as InteractiveModeContext);
		remoteHelpers.updatePendingMessagesDisplay();
		const ptrEnv = staticEnvironment(loadThemeSync("dark"), { pointer: true });
		const rendered = createRoot(dispose => {
			try {
				const root = resolveChildren(<QueuedMessages model={queueModel} />)()[0]!;
				return paintNode(ptrEnv, root, 80).rows.map(stripEscapes);
			} finally {
				dispose();
			}
		});
		const steer1Line = rendered.find(r => r.includes("1. steer 1"))!;
		const steer2Line = rendered.find(r => r.includes("2. steer 2"))!;
		const heldSteerLine = rendered.find(r => r.includes("3. held steer"))!;
		const fu1Line = rendered.find(r => r.includes("1. fu 1"))!;
		const fu2Line = rendered.find(r => r.includes("2. fu 2"))!;
		const compactLine = rendered.find(r => r.includes("/compact"))!;
		expect(steer1Line).not.toContain("[send]");
		expect(steer1Line).not.toContain("[×]");
		expect(steer2Line).not.toContain("[send]");
		expect(steer2Line).toContain("[×]");
		expect(heldSteerLine).not.toContain("[send]");
		expect(heldSteerLine).toContain("[×]");
		expect(fu1Line).not.toContain("[send]");
		expect(fu1Line).not.toContain("[×]");
		expect(fu2Line).not.toContain("[send]");
		expect(fu2Line).toContain("[×]");
		expect(compactLine).not.toContain("[send]");
		expect(compactLine).toContain("[×]");
	});

	it("drives real BtwController: stream cancel, focus, composer click recovery, Kitty release/rebind, passthrough shield, branching hint, and close", async () => {
		cfgBtwInject.set(mode.settings, true);
		session.sessionManager.appendMessage({ role: "user", content: "seed leaf", timestamp: Date.now() });
		await start();

		// 1. Streaming /btw: clicking [×] cancels the real in-flight stream and restores focus to composer.
		const streamHeld = Promise.withResolvers<{
			replyText: string;
			assistantMessage: AssistantMessage;
			messages: Message[];
		}>();
		let streamSignal: AbortSignal | undefined;
		const turnSpy = vi.spyOn(session, "runEphemeralTurn").mockImplementationOnce(async options => {
			streamSignal = options.signal;
			options.signal?.addEventListener("abort", () => streamHeld.reject(new Error("aborted")), { once: true });
			return streamHeld.promise;
		});
		const firstAsk = mode.handleBtwCommand("streaming question");
		await term.waitFor(rows => rows.some(row => row.includes("/btw streaming question")));
		const streamTopRow = locate("/btw streaming question").row;
		const streamCloseNeedle = term.screen()[streamTopRow]!.includes("[×]") ? "[×]" : "[x]";
		const streamCloseCol = term.screen()[streamTopRow]!.indexOf(streamCloseNeedle);
		clickAt(streamTopRow, streamCloseCol + 1);
		await firstAsk;
		await term.waitFor(rows => !rows.some(row => row.includes("/btw streaming question")));
		expect(streamSignal?.aborted).toBe(true);
		expect(mode.shell.focused()).toBe(mode.composer.field);

		// 2. Completed /btw through real BtwController with inject block.
		const replyBody = "Here is the side answer.\n<inject>Use the fast path.</inject>";
		turnSpy.mockImplementationOnce(async options => {
			await options.onTextDelta?.(replyBody);
			return { replyText: replyBody, assistantMessage: fakeAssistant(replyBody), messages: [] };
		});
		await mode.handleBtwCommand("why is it fast?");
		await term.waitFor(rows => rows.some(row => row.includes("Here is the side answer.")));
		expect(mode.shell.focused()).toBe(mode.composer.field);

		// Populate a scrolled multiline draft so clicking the visible first row in the composer
		// verifies focus returns to mode.composer.field without disturbing the scrolled cursor offset.
		const scrolledDraft = Array.from({ length: 15 }, (_, index) => `line-${String(index).padStart(2, "0")}`).join(
			"\n",
		);
		mode.composer.setMaxLines(4);
		mode.composer.setText(scrolledDraft);
		const cursorBefore = mode.composer.cursor();
		expect(cursorBefore).toBe(scrolledDraft.length);
		await term.waitFor(
			rows => rows.some(row => row.includes("line-11")) && rows.some(row => row.includes("line-14")),
		);

		// Click /btw body -> moves focus to omp.overlay.btw.
		const bodyPos = locate("Here is the side answer.");
		clickAt(bodyPos.row, bodyPos.col + 2);
		await term.waitFor(() => mode.shell.focused()?.props().role === "omp.overlay.btw");

		// Click main composer input row -> restores focus to mode.composer.field while /btw stays visible,
		// preserving the multiline scrolled cursor position and letting typing append at the end.
		const composerPos = locate("line-11", true);
		clickAt(composerPos.row, composerPos.col + 3);
		await term.waitFor(() => mode.shell.focused() === mode.composer.field);
		expect(mode.composer.cursor()).toBe(cursorBefore);
		expect(term.screen().some(row => row.includes("Here is the side answer."))).toBe(true);
		term.type("hello");
		await term.waitFor(() => mode.composer.text() === `${scrolledDraft}hello`);
		mode.composer.clearDraft({ recall: false });
		mode.composer.setMaxLines(undefined);

		// Click /btw body again -> focus moves back to /btw.
		const bodyPos2 = locate("Here is the side answer.");
		clickAt(bodyPos2.row, bodyPos2.col + 2);
		await term.waitFor(() => mode.shell.focused()?.props().role === "omp.overlay.btw");

		// P1-4: Verify /btw footer renders the rebound `app.btw.inject` binding (not hardcoded Alt+I)
		// and omits the inject hint when `app.btw.inject` is unbound.
		const renderBtwFooter = (): string => {
			const panelState = new BtwPanelState();
			panelState.setAnswer(replyBody);
			panelState.markComplete();
			const env = staticEnvironment(loadThemeSync("dark"), { pointer: true });
			return createRoot(dispose => {
				try {
					const node = resolveChildren(
						<BtwPanel
							question="why?"
							state={panelState}
							canFollowUp={() => true}
							canBranch={() => true}
							canInject={() => true}
						/>,
					)()[0]!;
					return paintNode(env, node, 100).rows.map(stripEscapes).join("\n");
				} finally {
					dispose();
				}
			});
		};
		setKeybindings(KeybindingsManager.inMemory({ "app.btw.inject": "ctrl+j" }));
		const reboundPanel = renderBtwFooter();
		expect(reboundPanel).toContain("to inject");
		expect(reboundPanel).toMatch(/Ctrl\+J|⌃J/);
		expect(reboundPanel).not.toMatch(/Alt\+I|⌥I/);

		setKeybindings(KeybindingsManager.inMemory({ "app.btw.inject": [] }));
		expect(renderBtwFooter()).not.toContain("to inject");

		// Kitty press + release on rebound `app.btw.inject` fires once, never twice on release.
		setKeybindings(KeybindingsManager.inMemory({ "app.btw.inject": "ctrl+j" }));
		const injectSpy = vi.spyOn(session, "promptCustomMessage").mockResolvedValue(true);
		mode.shell.host!.dispatch({ type: "key", key: { id: "ctrl+j", text: "", raw: "", kind: "press" } });
		mode.shell.host!.dispatch({ type: "key", key: { id: "ctrl+j", text: "", raw: "", kind: "release" } });
		await term.settle();
		expect(injectSpy).toHaveBeenCalledTimes(1);

		// P1-4: Kitty release on `c` does not fire copy a second time, and press copies the exact /btw answer via mocked clipboard.
		const statusSpy = vi.spyOn(mode, "showStatus");
		copyToClipboardSpy.mockClear();
		mode.shell.host!.dispatch({ type: "key", key: { id: "c", text: "c", raw: "c", kind: "release" } });
		await term.settle();
		expect(term.screen().some(row => row.includes("✓ Copied"))).toBe(false);
		expect(copyToClipboardSpy).not.toHaveBeenCalled();
		mode.shell.host!.dispatch({ type: "key", key: { id: "c", text: "c", raw: "c", kind: "press" } });
		mode.shell.host!.dispatch({ type: "key", key: { id: "c", text: "c", raw: "c", kind: "release" } });
		await term.waitFor(rows => rows.some(row => row.includes("✓ Copied")));
		expect(copyToClipboardSpy).toHaveBeenCalledWith(replyBody);

		// P2-5: Right-click and middle-click inside /btw are absorbed (no passthrough, focus stays on /btw).
		clickAt(bodyPos2.row, bodyPos2.col + 2, "right");
		clickAt(bodyPos2.row, bodyPos2.col + 2, "middle");
		await term.settle();
		expect(mode.shell.focused()?.props().role).toBe("omp.overlay.btw");

		// P2-5: When an uncovered non-modal overlay is open, clicking /btw neither steals focus nor closes /btw.
		const topOverlay = mode.shell.overlays.show(() => (
			<overlay anchor="top" size="sm">
				<text text="Uncovered sheet" />
			</overlay>
		));
		await term.waitFor(rows => rows.some(row => row.includes("Uncovered sheet")));
		const overlayNode = mode.shell.focused();
		expect(overlayNode).not.toBeNull();
		const topRowWithOverlay = locate("/btw why is it fast?").row;
		const closeNeedleWithOverlay = term.screen()[topRowWithOverlay]!.includes("[×]") ? "[×]" : "[x]";
		const closeColWithOverlay = term.screen()[topRowWithOverlay]!.indexOf(closeNeedleWithOverlay);
		clickAt(bodyPos2.row, bodyPos2.col + 2);
		clickAt(topRowWithOverlay, closeColWithOverlay + 1);
		await term.settle();
		expect(mode.shell.focused()).toBe(overlayNode);
		expect(term.screen().some(row => row.includes("Here is the side answer."))).toBe(true);
		topOverlay.close();
		await term.waitFor(rows => !rows.some(row => row.includes("Uncovered sheet")));

		// While editorArea, approval, or ask dialogs are open, clicking /btw body or [×]
		// is blocked and preserves the blocking dialog's focus and /btw panel state.
		const assertBtwBlocked = async (label: string, expectedFocus: UiNode | null) => {
			expect(mode.shell.overlays.open()).toBe(false);
			expect(mode.chromeBlocked()).toBe(true);
			expect(mode.shell.focused()).toBe(expectedFocus);
			const blockedBody = locate("Here is the side answer.");
			const blockedTop = locate("/btw why is it fast?").row;
			const blockedCloseNeedle = term.screen()[blockedTop]!.includes("[×]") ? "[×]" : "[x]";
			const blockedCloseCol = term.screen()[blockedTop]!.indexOf(blockedCloseNeedle);
			expect(blockedCloseCol).toBeGreaterThan(-1);
			clickAt(blockedBody.row, blockedBody.col + 2);
			clickAt(blockedTop, blockedCloseCol + 1);
			await term.settle();
			expect(mode.shell.focused(), label).toBe(expectedFocus);
			expect(
				term.screen().some(row => row.includes("Here is the side answer.")),
				label,
			).toBe(true);
		};

		const btwEditorDialog = mode.showEditorAreaDialog(() => (
			<col role="omp.test.editor-dialog">
				<text text="Blocking btw editor dialog" />
			</col>
		));
		await term.waitFor(rows => rows.some(row => row.includes("Blocking btw editor dialog")));
		await assertBtwBlocked("editorArea", btwEditorDialog.node);
		btwEditorDialog.close();
		await term.waitFor(rows => !rows.some(row => row.includes("Blocking btw editor dialog")));

		mode.shell.dock.slot("approval").set(() => (
			<col role="omp.test.approval">
				<text text="Btw approval dialog" />
			</col>
		));
		const btwApprovalNode = mode.shell.dock.slot("approval").view() as UiNode;
		mode.shell.focus(btwApprovalNode);
		await term.waitFor(rows => rows.some(row => row.includes("Btw approval dialog")));
		await assertBtwBlocked("approval", btwApprovalNode);
		mode.shell.dock.slot("approval").clear();
		await term.waitFor(rows => !rows.some(row => row.includes("Btw approval dialog")));

		mode.shell.dock.slot("ask").set(() => (
			<col role="omp.test.ask">
				<text text="Btw ask dialog" />
			</col>
		));
		const btwAskNode = mode.shell.dock.slot("ask").view() as UiNode;
		mode.shell.focus(btwAskNode);
		await term.waitFor(rows => rows.some(row => row.includes("Btw ask dialog")));
		await assertBtwBlocked("ask", btwAskNode);
		mode.shell.dock.slot("ask").clear();
		await term.waitFor(rows => !rows.some(row => row.includes("Btw ask dialog")));
		expect(mode.chromeBlocked()).toBe(false);

		// Re-focus /btw once blocking dialogs are closed so subsequent key actions target /btw.
		const refocusedBody = locate("Here is the side answer.");
		clickAt(refocusedBody.row, refocusedBody.col + 2);
		await term.waitFor(() => mode.shell.focused()?.props().role === "omp.overlay.btw");

		// P2-5: While branching is in flight, clicking [×] shows the progress hint and keeps /btw open.
		const branchGate = Promise.withResolvers<void>();
		vi.spyOn(mode, "handleBtwBranch").mockImplementation(async () => {
			await branchGate.promise;
		});
		mode.shell.host!.dispatch({ type: "key", key: { id: "b", text: "b", raw: "b", kind: "press" } });
		await term.waitFor(rows => rows.some(row => row.includes("Branching to chat…")));
		const branchingTop = locate("/btw why is it fast?").row;
		const branchingClose = term.screen()[branchingTop]!.indexOf(closeNeedleWithOverlay);
		clickAt(branchingTop, branchingClose + 1);
		await term.waitFor(() =>
			statusSpy.mock.calls.some(
				call => typeof call[0] === "string" && call[0].includes("/btw branch is in progress"),
			),
		);
		expect(term.screen().some(row => row.includes("Branching to chat…"))).toBe(true);
		branchGate.resolve();
		await term.waitFor(rows => !rows.some(row => row.includes("Branching to chat…")));

		// Re-open completed /btw and close via [×] -> real #hideInline restores focus to composer.
		turnSpy.mockImplementationOnce(async options => {
			await options.onTextDelta?.("Second side answer.");
			return {
				replyText: "Second side answer.",
				assistantMessage: fakeAssistant("Second side answer."),
				messages: [],
			};
		});
		await mode.handleBtwCommand("second check");
		await term.waitFor(rows => rows.some(row => row.includes("Second side answer.")));
		const secondBody = locate("Second side answer.");
		clickAt(secondBody.row, secondBody.col + 2);
		await term.waitFor(() => mode.shell.focused()?.props().role === "omp.overlay.btw");
		const secondTop = locate("/btw second check").row;
		const secondClose = term.screen()[secondTop]!.indexOf(closeNeedleWithOverlay);
		clickAt(secondTop, secondClose + 1);
		await term.waitFor(rows => !rows.some(row => row.includes("Second side answer.")));
		expect(mode.shell.focused()).toBe(mode.composer.field);
	});

	it("hands focus from clicked /btw to real askDialog with a draft and lets keyboard answer or cancel recover typing", async () => {
		session.sessionManager.appendMessage({ role: "user", content: "seed leaf", timestamp: Date.now() });
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir.path(),
			session.sessionManager,
			modelRegistry,
			undefined,
			mode.settings,
		);
		Object.defineProperty(session, "extensionRunner", { configurable: true, get: () => runner });
		await start();

		const askDialog = runner.getUIContext()?.askDialog;
		expect(askDialog).toBeDefined();

		vi.spyOn(session, "runEphemeralTurn").mockResolvedValueOnce({
			replyText: "Side panel answer.",
			assistantMessage: fakeAssistant("Side panel answer."),
			messages: [],
		});
		await mode.handleBtwCommand("side check");
		await term.waitFor(rows => rows.some(row => row.includes("Side panel answer.")));

		// Populate a non-empty composer draft, then click /btw body so focus rests on omp.overlay.btw.
		mode.composer.setText("draft in progress");
		const btwBody = locate("Side panel answer.");
		clickAt(btwBody.row, btwBody.col + 2);
		await term.waitFor(() => mode.shell.focused()?.props().role === "omp.overlay.btw");

		// 1. Real askDialog arrives while /btw holds focus and composer holds a draft:
		//    focus moves immediately to omp.ask.card, /btw clicks stay blocked, and Enter answers + recovers typing.
		const firstAsk = askDialog!([
			{ id: "deploy", question: "Proceed with rollout?", options: [{ label: "Yes" }, { label: "No" }] },
		]);
		await term.waitFor(
			rows =>
				rows.some(row => row.includes("Proceed with rollout?")) &&
				mode.shell.focused()?.props().role === "omp.ask.card",
		);
		expect(mode.chromeBlocked()).toBe(true);

		const btwTopDuringAsk = locate("/btw side check").row;
		const closeNeedle = term.screen()[btwTopDuringAsk]!.includes("[×]") ? "[×]" : "[x]";
		const closeColDuringAsk = term.screen()[btwTopDuringAsk]!.indexOf(closeNeedle);
		const btwBodyDuringAsk = locate("Side panel answer.");
		clickAt(btwBodyDuringAsk.row, btwBodyDuringAsk.col + 2);
		clickAt(btwTopDuringAsk, closeColDuringAsk + 1);
		await term.settle();
		expect(mode.shell.focused()?.props().role).toBe("omp.ask.card");
		expect(term.screen().some(row => row.includes("Side panel answer."))).toBe(true);

		term.press("enter");
		const firstResult = await firstAsk;
		expect(firstResult?.kind).toBe("submit");
		expect(firstResult?.kind === "submit" ? firstResult.results[0]?.selectedOptions : undefined).toEqual(["Yes"]);
		await term.waitFor(() => !mode.chromeBlocked() && mode.shell.focused() === mode.composer.field);
		expect(mode.composer.text()).toBe("draft in progress");
		term.type(" +1");
		await term.waitFor(() => mode.composer.text() === "draft in progress +1");

		// 2. Re-focus /btw with non-empty draft, mount a second real askDialog, and cancel via keyboard Escape:
		//    first Esc releases ask keys to composer, second Esc closes /btw, third Esc cancels the ask, and typing continues.
		const btwBodyAgain = locate("Side panel answer.");
		clickAt(btwBodyAgain.row, btwBodyAgain.col + 2);
		await term.waitFor(() => mode.shell.focused()?.props().role === "omp.overlay.btw");

		const secondAsk = askDialog!([
			{ id: "retry", question: "Keep waiting?", options: [{ label: "Wait" }, { label: "Stop" }] },
		]);
		await term.waitFor(
			rows =>
				rows.some(row => row.includes("Keep waiting?")) && mode.shell.focused()?.props().role === "omp.ask.card",
		);
		term.press("escape");
		await term.waitFor(() => mode.shell.focused() === mode.composer.field);
		expect(mode.shell.dock.slot("ask").occupied()).toBe(true);
		term.press("escape");
		await term.waitFor(rows => !rows.some(row => row.includes("Side panel answer.")));
		expect(mode.shell.dock.slot("ask").occupied()).toBe(true);
		term.press("escape");
		expect(await secondAsk).toBeUndefined();
		await term.waitFor(() => !mode.chromeBlocked() && mode.shell.focused() === mode.composer.field);
		term.type(" ok");
		await term.waitFor(() => mode.composer.text() === "draft in progress +1 ok");

		// 3. Even if chromeBlocked() becomes true while /btw already holds focus, Escape closes /btw instead of deadlocking.
		vi.spyOn(session, "runEphemeralTurn").mockResolvedValueOnce({
			replyText: "Focused btw fallback.",
			assistantMessage: fakeAssistant("Focused btw fallback."),
			messages: [],
		});
		await mode.handleBtwCommand("fallback check");
		await term.waitFor(rows => rows.some(row => row.includes("Focused btw fallback.")));
		const btwBodyBeforeEsc = locate("Focused btw fallback.");
		clickAt(btwBodyBeforeEsc.row, btwBodyBeforeEsc.col + 2);
		await term.waitFor(() => mode.shell.focused()?.props().role === "omp.overlay.btw");
		mode.shell.dock.slot("approval").set(() => (
			<col role="omp.test.approval-unfocused">
				<text text="Background approval guard" />
			</col>
		));
		await term.waitFor(rows => rows.some(row => row.includes("Background approval guard")));
		expect(mode.chromeBlocked()).toBe(true);
		expect(mode.shell.focused()?.props().role).toBe("omp.overlay.btw");
		// Pointer [×] MUST remain blocked while approval occupies its dock slot, even when /btw still holds focus.
		const fallbackTop = locate("/btw fallback check").row;
		const fallbackCloseCol = term.screen()[fallbackTop]!.indexOf(closeNeedle);
		expect(fallbackCloseCol).toBeGreaterThan(-1);
		clickAt(fallbackTop, fallbackCloseCol + 1);
		await term.settle();
		expect(term.screen().some(row => row.includes("Focused btw fallback."))).toBe(true);
		// Keyboard Escape on the focused /btw still closes it instead of deadlocking.
		term.press("escape");
		await term.waitFor(rows => !rows.some(row => row.includes("Focused btw fallback.")));
		mode.shell.dock.slot("approval").clear();
		await term.waitFor(rows => !rows.some(row => row.includes("Background approval guard")));
		expect(mode.shell.focused()).toBe(mode.composer.field);
	});

	it("routes status clicks in box, claude, and rule shapes and aligns top-rule-chip narrow wide-char truncation", async () => {
		await restartWith({ "tui.screen": "fullscreen", "tui.mouse": true });
		cfgStatusLineCompactThinkingLevel.set(Settings.instance, false);
		mode.statusLine.reloadSettings();
		await start();

		// Box shape embeds the status bar inside the top border; verify hover on embedded gauge too.
		cfgComposerShape.set(Settings.instance, "box");
		mode.syncComposerShape();
		await term.waitFor(rows =>
			rows.some(row => row.includes("╭") && row.includes("Sonnet 4.5") && row.includes("off")),
		);
		const boxGauge = locate("200K", true);
		const boxGaugeBgBefore = rowBg(boxGauge.row, boxGauge.col, 4);
		hoverAt(boxGauge.row, boxGauge.col + 1);
		await term.waitFor(() => rowBg(boxGauge.row, boxGauge.col, 4) !== boxGaugeBgBefore);

		const beforeConfigured = session.configuredThinkingLevel();
		const offPos = locate("off", true);
		clickAt(offPos.row, offPos.col + 1);
		await term.waitFor(() => session.configuredThinkingLevel() !== beforeConfigured);

		// Claude & rule shapes split left segments to bottom bar and right segments to a top-rule chip.
		for (const shapeId of ["claude", "rule"] as const) {
			cfgComposerShape.set(Settings.instance, shapeId);
			mode.syncComposerShape();
			await term.waitFor(
				rows =>
					rows.some(row => row.includes("─") && row.includes("200K")) &&
					rows.some(row => row.includes("Sonnet 4.5") && !row.includes("200K")),
			);

			const ctxPos = locate("200K", true);
			clickAt(ctxPos.row, ctxPos.col + 1);
			await term.waitFor(rows => mode.shell.overlays.open() && rows.some(row => row.includes("Context")));
			mode.shell.overlays.closeAll();
			await mode.shell.nextFrame();
			await term.waitFor(() => !mode.shell.overlays.open());

			const modelPos = locate("Sonnet 4.5", true);
			clickAt(modelPos.row, modelPos.col + 2);
			await term.waitFor(rows => mode.shell.overlays.open() && rows.some(row => row.includes("Switch Model")));
			mode.shell.overlays.closeAll();
			await mode.shell.nextFrame();
			await term.waitFor(() => !mode.shell.overlays.open());
		}

		// P2-7: Verify topStatusPlacement matches topRule's actual column on narrow width with wide CJK chars.
		const theme = loadThemeSync("dark");
		const claudeShape = composerShape("claude");
		const wideContent = "中文状态栏信息";
		const chrome = {
			width: 10,
			paddingX: 0,
			theme,
			border: (t: string) => t,
			accent: (t: string) => t,
			surface: (t: string) => t,
			box: theme.symbols.box,
			status: { content: wideContent, width: visibleWidth(wideContent) },
		};
		const topRow = stripEscapes(claudeShape.top!(chrome)!);
		const placed = topStatusPlacement(claudeShape, chrome)!;
		const actualStartCol = visibleWidth(topRow.slice(0, topRow.indexOf("中")));
		expect(placed.col).toBe(actualStartCol);
		expect(placed.maxWidth).toBe(visibleWidth(topRow) - actualStartCol - 1);
	});

	it("bands hovered live subagent task cards in fullscreen with tui.mouse enabled", async () => {
		await restartWith({ "tui.screen": "fullscreen", "tui.mouse": true });
		await start();
		const origHasBuiltIn = session.hasBuiltInTool.bind(session);
		session.hasBuiltInTool = name => name === "task" || origHasBuiltIn(name);
		const card = mode.presentToolCall({
			name: "task",
			args: {},
			tool: undefined,
			id: "task-fs",
			cwd: tempDir.path(),
		});
		const progress: AgentProgress = {
			index: 0,
			id: "FullscreenCardWorker",
			agent: "task",
			agentSource: "bundled",
			status: "running",
			task: "verify hover without tui.mouse",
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
			"task-fs",
		);
		await term.waitFor(rows => rows.some(row => row.includes("FullscreenCardWorker")));
		const pos = locate("FullscreenCardWorker");
		const before = rowBg(pos.row, pos.col, 10);
		hoverAt(pos.row, pos.col + 2);
		await term.waitFor(() => rowBg(pos.row, pos.col, 10) !== before);
	});

	it("resumes hoverHighlight across nested resets without misfiring on truecolor channels and falls back to underline", () => {
		const theme = loadThemeSync("dark");
		const open = theme.bg("selectedBg", "\u0000").split("\u0000")[0]!;
		expect(open.length).toBeGreaterThan(0);

		const gaugeRaw = "\x1b[49m\x1b[38;2;0;49;255m─── 0% ─── 200K \x1b[39m";
		const gaugeHover = hoverHighlight(theme, gaugeRaw);
		expect(gaugeHover.startsWith(`${open}\x1b[38;2;0;49;255m`)).toBe(true);
		expect(gaugeHover).not.toContain(`${open}\x1b[49m`);
		expect(gaugeHover.endsWith("\x1b[49m")).toBe(true);

		const chipRaw = "1. \x1b[48;2;1;2;3mchip\x1b[49m mid\x1b[0m tail";
		const chipHover = hoverHighlight(theme, chipRaw);
		expect(chipHover).toBe(`${open}1. \x1b[48;2;1;2;3mchip\x1b[49m${open} mid\x1b[0m${open} tail\x1b[49m`);

		const plainTheme: Theme = {
			name: theme.name,
			dark: theme.dark,
			depth: theme.depth,
			symbols: theme.symbols,
			style: (tokens, text) => theme.style(tokens, text),
			fg: (color, text) => theme.fg(color, text),
			fgResolved: (color, text) => theme.fgResolved(color, text),
			bg: (_key: string, text: string) => `\x1b[49m${text}\x1b[49m`,
			palette: (slot, text) => theme.palette(slot, text),
			has: color => theme.has(color),
			fgSgr: color => theme.fgSgr(color),
			hex: color => theme.hex(color),
		};
		expect(hoverHighlight(plainTheme, "plain")).toBe("\x1b[4mplain\x1b[24m");
		// Fallback underline must also resume after nested SGR 0 resets so trailing text stays highlighted.
		expect(hoverHighlight(plainTheme, "\x1b[31mred\x1b[0m tail")).toBe(
			"\x1b[31m\x1b[4mred\x1b[0m\x1b[4m tail\x1b[24m",
		);
	});

	it("binds queue hits to rendered message identity, protects remote entries, releases held /compact follow-ups, targets steering [send], and publishes deliveringFollowUp", async () => {
		// 1. Stale snapshot identity: [A, B, C] rendered, A leaves before click on B -> deletes B (not C),
		//    and a second click with B's stale id is a no-op (never deletes C).
		session.agent.followUp({ role: "user", content: "msg A", attribution: "user", timestamp: Date.now() });
		session.agent.followUp({ role: "user", content: "msg B", attribution: "user", timestamp: Date.now() });
		session.agent.followUp({ role: "user", content: "msg C", attribution: "user", timestamp: Date.now() });
		const snap = session.getQueuedMessages();
		const idB = snap.ids!.followUp[1]!;
		expect(snap.ids!.followUp).toHaveLength(3);
		// A is removed/recorded while the old snapshot is still on screen.
		expect(session.takeQueuedMessageById("followUp", snap.ids!.followUp[0]!)).toBeDefined();
		expect(session.getQueuedMessages().followUp).toEqual(["msg B", "msg C"]);
		// Clicking [×] beside B using B's rendered identity deletes B (even though B shifted to index 0), leaving C.
		mode.handleDeleteQueuedMessage("follow-up", idB);
		expect(session.getQueuedMessages().followUp).toEqual(["msg C"]);
		// Re-firing B's stale identity never touches C.
		mode.handleDeleteQueuedMessage("follow-up", idB);
		expect(session.getQueuedMessages().followUp).toEqual(["msg C"]);
		session.clearQueue();

		// 2. publish deliveringFollowUp pending-to-delivering transition on queue_update even when text/position match.
		const queueUpdates: Array<{ followUp: string[]; deliveringFollowUp?: number }> = [];
		const unsub = session.subscribe(event => {
			if (event.type === "queue_update") {
				queueUpdates.push({
					followUp: event.followUp,
					deliveringFollowUp: session.getQueuedMessages().deliveringFollowUp,
				});
			}
		});
		const fuMsg = {
			role: "user" as const,
			content: "same text",
			attribution: "user" as const,
			timestamp: Date.now(),
		};
		session.agent.followUp(fuMsg);
		expect(queueUpdates.at(-1)).toEqual({ followUp: ["same text"], deliveringFollowUp: undefined });
		// Simulate the agent claiming `fuMsg` into delivering state with identical text and position.
		const peekDeliveringSpy = vi
			.spyOn(session.agent, "peekDeliveringMessages")
			.mockImplementation(queue => (queue === "followUp" ? [fuMsg] : []));
		const peekFollowUpSpy = vi.spyOn(session.agent, "peekFollowUpQueue").mockReturnValue([]);
		// Trigger onQueueChange coalescing path via replaceQueues (identical visible text, deliveringFollowUp 0 -> 1).
		const countBefore = queueUpdates.length;
		session.agent.replaceQueues([...session.agent.peekSteeringQueue()], []);
		expect(queueUpdates.length).toBeGreaterThan(countBefore);
		expect(queueUpdates.at(-1)).toEqual({ followUp: ["same text"], deliveringFollowUp: 1 });
		peekDeliveringSpy.mockRestore();
		peekFollowUpSpy.mockRestore();
		unsub();
		session.clearQueue();

		// 3. Remote session: claiming the last steering entry makes its identity unrestorable and NEVER falls back to popLastQueuedMessage().
		const popFallbackSpy = vi.fn(() => ({ text: "unrelated follow-up", queue: "followUp" as const }));
		const remoteWithClaimed = {
			instanceKey: "remote-worker:2",
			getQueuedMessages: () => ({
				steering: ["claimed steer"],
				followUp: ["unrelated follow-up"],
				liveSteered: 0,
				ids: { steering: ["r-claimed"], followUp: ["r-fu"] },
			}),
			takeQueuedMessageById: () => undefined,
			popLastQueuedMessage: popFallbackSpy,
		};
		const prevView = Object.getOwnPropertyDescriptor(mode, "viewSession");
		Object.defineProperty(mode, "viewSession", { configurable: true, get: () => remoteWithClaimed });
		mode.handleDeleteQueuedMessage("steering", "r-claimed");
		expect(popFallbackSpy).not.toHaveBeenCalled();
		if (prevView) Object.defineProperty(mode, "viewSession", prevView);
		else delete (mode as unknown as Record<string, unknown>).viewSession;

		// 4. Removing a queued `/compact` (`yieldCompaction`) releases held `compactionQueuedMessages` into the session in original order.
		const gateCompact = Promise.withResolvers<void>();
		const compactMock = createMockModel({
			responses: [
				async (_ctx, options) => {
					options?.signal?.addEventListener("abort", () => gateCompact.resolve(), { once: true });
					await gateCompact.promise;
					return { content: ["done"], stopReason: "aborted" };
				},
			],
		});
		session.agent.streamFn = (...args) => compactMock.stream(...args);
		await start();
		const compactTurn = session.prompt("streaming before compact");
		await term.waitFor(() => session.isStreaming);
		mode.yieldCompaction = {
			text: "/compact",
			richText: ["/compact"],
			sessionId: session.sessionManager.getSessionId(),
			leafId: session.sessionManager.getLeafId(),
		};
		mode.compactionQueuedMessages = [
			{ text: "held follow-up 1", mode: "followUp" },
			{ text: "held follow-up 2", mode: "followUp" },
		];
		mode.updatePendingMessagesDisplay();
		await term.waitFor(
			rows => rows.some(row => row.includes("/compact")) && rows.some(row => row.includes("held follow-up 2")),
		);
		const compactRow = locate("/compact").row;
		const compactDelNeedle = term.screen()[compactRow]!.includes("[×]") ? "[×]" : "[x]";
		const compactDelCol = term.screen()[compactRow]!.indexOf(compactDelNeedle);
		clickAt(compactRow, compactDelCol + 1);
		await term.waitFor(
			() =>
				mode.yieldCompaction === undefined &&
				mode.compactionQueuedMessages.length === 0 &&
				session.getQueuedMessages().followUp.join("|") === "held follow-up 1|held follow-up 2",
		);
		expect(session.getQueuedMessages().followUp).toEqual(["held follow-up 1", "held follow-up 2"]);
		session.clearQueue();
		await session.abort();
		await compactTurn;

		// 5. Targeted steering [send]: in one-at-a-time mode, clicking [send] on the 2nd steering row
		//    delivers ONLY the 2nd steering row immediately while keeping the 1st steering row queued
		//    and leaving follow-ups untouched in "After yield".
		session.setSteeringMode("one-at-a-time");
		const gateTurn1 = Promise.withResolvers<void>();
		const gateTurn2 = Promise.withResolvers<void>();
		const seenUserPrompts: string[] = [];
		const steerMock = createMockModel({
			responses: [
				async (ctx, options) => {
					const lastUser = ctx.messages.findLast(m => m.role === "user");
					if (lastUser && typeof lastUser.content === "string") seenUserPrompts.push(lastUser.content);
					options?.signal?.addEventListener("abort", () => gateTurn1.resolve(), { once: true });
					await gateTurn1.promise;
					return { content: ["aborted turn 1"], stopReason: "aborted" };
				},
				async (ctx, options) => {
					const texts = ctx.messages
						.filter(m => m.role === "user")
						.map(m =>
							typeof m.content === "string"
								? m.content
								: m.content
										.filter(c => c.type === "text")
										.map(c => c.text)
										.join(""),
						);
					seenUserPrompts.push(texts.at(-1) ?? "");
					options?.signal?.addEventListener("abort", () => gateTurn2.resolve(), { once: true });
					await gateTurn2.promise;
					return { content: ["aborted turn 2"], stopReason: "aborted" };
				},
			],
		});
		session.agent.streamFn = (...args) => steerMock.stream(...args);
		const steerTurn = session.prompt("initial live turn");
		await term.waitFor(() => session.isStreaming);
		session.agent.steer({
			role: "user",
			content: "first steer",
			steering: true,
			attribution: "user",
			timestamp: Date.now(),
		});
		session.agent.steer({
			role: "user",
			content: "second steer",
			steering: true,
			attribution: "user",
			timestamp: Date.now(),
		});
		session.agent.followUp({ role: "user", content: "stay after yield", attribution: "user", timestamp: Date.now() });
		mode.updatePendingMessagesDisplay();
		await term.waitFor(
			rows =>
				rows.some(row => row.includes("2. second steer") && row.includes("[send]")) &&
				rows.some(row => row.includes("stay after yield")),
		);
		const secondSteerRow = locate("2. second steer").row;
		const secondSteerSendCol = term.screen()[secondSteerRow]!.indexOf("[send]");
		clickAt(secondSteerRow, secondSteerSendCol + 1);
		await gateTurn1.promise;
		await steerTurn;
		await term.waitFor(() => seenUserPrompts.includes("second steer"));
		// The immediate continuation received ONLY "second steer"; "first steer" stayed queued and "stay after yield" remained a follow-up!
		expect(seenUserPrompts).not.toContain("first steer");
		expect(session.getQueuedMessages().steering).toEqual(["first steer"]);
		expect(session.getQueuedMessages().followUp).toEqual(["stay after yield"]);
		session.clearQueue();
		await session.abort();
		await session.waitForIdle();

		// In "all" steering mode with 2 steering rows, [send] is omitted on steering rows so clicking cannot send unrelated input.
		session.setSteeringMode("all");
		session.agent.steer({
			role: "user",
			content: "batch steer 1",
			steering: true,
			attribution: "user",
			timestamp: Date.now(),
		});
		session.agent.steer({
			role: "user",
			content: "batch steer 2",
			steering: true,
			attribution: "user",
			timestamp: Date.now(),
		});
		mode.updatePendingMessagesDisplay();
		await term.waitFor(rows => rows.some(row => row.includes("2. batch steer 2")));
		expect(term.screen().find(r => r.includes("1. batch steer 1"))).not.toContain("[send]");
		expect(term.screen().find(r => r.includes("2. batch steer 2"))).not.toContain("[send]");
		session.clearQueue();
	});
});

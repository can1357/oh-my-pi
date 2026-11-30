import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { JobWidgetRegistry } from "@oh-my-pi/pi-coding-agent/job-widgets/types";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgDisplayPinnedAgents } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { asyncJobSnapshot, asyncJobTree } from "@oh-my-pi/pi-coding-agent/session/async-job-views";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import { recordRunSummary } from "@oh-my-pi/pi-coding-agent/task/run-record";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { JobWidgetView } from "@oh-my-pi/pi-coding-agent/tools/details/job-widget";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createRoot, isUiNode, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { NATIVE_DOCK } from "../src/ui/shell/dock";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

/** A node as the native backend describes it. */
interface NativeNode {
	readonly k: string;
	readonly key?: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly NativeNode[];
}

const nodes = (root: NativeNode): NativeNode[] => [root, ...(root.c ?? []).flatMap(nodes)];
const role = (node: NativeNode | undefined): unknown => node?.p?.role;
const children = (node: NativeNode | undefined): NativeNode[] => [...(node?.c ?? [])];
/** `node`'s subtree as roles (`omp.tray.` dropped) or kinds, children in parentheses. */
function outline(node: NativeNode): string {
	const name = String(role(node) ?? node.k).replace("omp.tray.", "");
	return node.c?.length ? `${name}(${node.c.map(outline).join(" ")})` : name;
}
/** `root` and every node under it. */
const nodesOf = (root: UiNode): UiNode[] => [root, ...root.children().flatMap(nodesOf)];

/** Let a coalesced tray rebuild run: the mode schedules it on the wall clock (`SUBAGENT_OBSERVER_UI_COALESCE_MS` = 100). */
const traySynced = () => Bun.sleep(120);

/** The mode's dock in Tern's order, described as a Tern host receives it. */
function describeDock(mode: InteractiveMode): NativeNode[] {
	const env = staticEnvironment(currentTheme());
	return createRoot(dispose => {
		try {
			return NATIVE_DOCK.flatMap(name =>
				resolveChildren(mode.shell.dock.slot(name).view)().map(node => describeTree(node, env, 120) as NativeNode),
			);
		} finally {
			dispose();
		}
	});
}

const decode: JobWidgetView = {
	title: "loadtest · decode",
	headline: { text: "186 tok/s", label: "decode" },
	stage: "warming up",
	blocks: [{ kind: "spark", label: "tok/s", values: [150, 170, 186], min: 0, max: 220, last: "186 tok/s" }],
	state: "live",
	updatedAt: 2_000,
};

const task = { agent: "task", agentSource: "bundled", parentToolCallId: "tool-call", detached: true } as const;

function progress(id: string, overrides: Partial<AgentProgress>): SubagentProgressPayload {
	return {
		...task,
		index: 0,
		task: id,
		progress: {
			...task,
			index: 0,
			id,
			status: "running",
			task: id,
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			requests: 0,
			tokens: 0,
			cost: 0,
			durationMs: 15_000,
			...overrides,
		},
	};
}

const lifecycle = (
	id: string,
	index: number,
	status: "started" | "completed",
	description: string,
): SubagentLifecyclePayload => ({ ...task, id, index, description, status });

describe("InteractiveMode tray", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let eventBus: EventBus;
	let manager: AsyncJobManager;
	let term: ModeTerminal;
	/** Whether the shell renders natively (on a tray host). */
	const native = signal(true);
	const pending: Array<() => void> = [];
	const sessions: AgentSession[] = [];
	/** When TrayScan's current call started: 12s before {@link seed}, so the closer look times it. */
	let callStart = 0;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		native.set(true);
		tempDir = TempDir.createSync("@pi-tray-");
		await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides: { "startup.quiet": true } });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		eventBus = new EventBus();
		manager = new AsyncJobManager({});
	});

	afterEach(async () => {
		for (const release of pending.splice(0)) release();
		for (const id of ["TrayScan", "TrayReview", "TrayOld", "TrayNext"]) AgentRegistry.global().unregister(id);
		for (const child of sessions.splice(0)) await child.dispose();
		vi.restoreAllMocks();
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await manager.dispose();
		await session.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	const model = (models: ModelRegistry, id = "claude-sonnet-4-5") => {
		const found = models.find("anthropic", id);
		if (!found) throw new Error(`Expected ${id} in the registry`);
		return found;
	};

	/** A live in-memory child session, disposed after the test. */
	const childSession = (models: ModelRegistry, thinkingLevel?: ThinkingLevel): AgentSession => {
		const child = new AgentSession({
			agent: new Agent({ initialState: { model: model(models), systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: models,
			thinkingLevel,
		});
		sessions.push(child);
		return child;
	};

	/**
	 * The interactive mode as a Tern host draws it, over `built` (default: an idle session on the
	 * fixture's job manager): native rendering on (the `native` signal) and the host advertising
	 * the `tray` feature. The terminal starts before the mode so it adopts the frame.
	 */
	async function open(built?: AgentSession): Promise<InteractiveMode> {
		if (built) session = built;
		else {
			const modelRegistry = new ModelRegistry(authStorage);
			session = new AgentSession({
				agent: new Agent({
					initialState: { model: model(modelRegistry), systemPrompt: ["Test"], tools: [], messages: [] },
				}),
				sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
				settings: Settings.isolated({ "startup.quiet": true }),
				modelRegistry,
			});
			Object.defineProperty(session, "asyncJobManager", { get: () => manager, configurable: true });
			spyOn(session, "getAsyncJobSnapshot").mockImplementation(options =>
				asyncJobSnapshot(manager, undefined, options),
			);
		}
		term = createModeTerminal({ columns: 120, rows: 40 });
		await term.start();
		vi.spyOn(term.frame.shell.host!, "feature").mockImplementation(name => name === "tray");
		vi.spyOn(term.frame.shell, "native").mockImplementation(() => native());
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, eventBus, term.frame);
		await mode.init({ suppressWelcomeIntro: true });
		return mode;
	}

	/** Agent `id`'s transcript, in this session's artifacts tree. */
	const transcript = (id: string): string => path.join(session.sessionManager.getArtifactsDir()!, `${id}.jsonl`);

	/** Registers an idle subagent of Main named after its id. */
	const sub = (id: string, extra: Partial<RegisterInput> = {}) =>
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			parentId: "Main",
			session: null,
			status: "idle",
			...extra,
		});

	/** A job body that runs until the test ends. */
	const hold = (): Promise<string> => {
		const { promise, resolve } = Promise.withResolvers<string>();
		pending.push(() => resolve("done"));
		return promise;
	};

	/**
	 * A running agent mid-call, an agent that settled with its job's result
	 * still undelivered, a finished agent with no card of its own, a job with a
	 * widget and a job without one.
	 */
	async function seed(): Promise<void> {
		callStart = Date.now() - 12_000;
		// A task subagent's display name is its agent type; its transcript lets focusing open it.
		sub("TrayScan", { displayName: "m2", sessionFile: transcript("TrayScan"), status: "running" });
		sub("TrayReview");
		sub("TrayOld");
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("TrayScan", 0, "started", "Scan the configs"));
		eventBus.emit(
			TASK_SUBAGENT_PROGRESS_CHANNEL,
			progress("TrayScan", {
				currentTool: "read",
				currentToolArgs: "config/app.toml",
				currentToolArgsKey: "path",
				currentToolIntent: "Reading the config",
				currentToolStartMs: callStart,
				toolCount: 3,
				resolvedModel: "anthropic/claude-sonnet-4-5",
				resolvedThinkingLevel: ThinkingLevel.Low,
				contextTokens: 22_000,
				contextWindow: 100_000,
			}),
		);
		for (const status of ["started", "completed"] as const) {
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("TrayReview", 1, status, "Cross-check regressions"));
		}
		manager.register("task", "review", async () => "reviewed", { id: "TrayReview", agentId: "TrayReview" });
		await manager.getJob("TrayReview")?.promise;
		manager.widgets = {
			view: job => (job.id === "bg_1" ? decode : undefined),
			caption: () => undefined,
			requestCaption: () => {},
			subscribe: () => () => {},
			forget: () => {},
			dispose: () => {},
		} satisfies JobWidgetRegistry;
		manager.register("bash", "loadtest", hold, { id: "bg_1" });
		manager.register(
			"bash",
			"npm test",
			async ctx => {
				await ctx.reportProgress("one\ntwo\nthree");
				return hold();
			},
			{ id: "bg_2" },
		);
		await traySynced();
	}

	/** An action Tern raises on `node` (a card's click, a peek, a composer control), routed as the host routes it. */
	function hostAction(node: UiNode, act: string, value?: string): void {
		node.handlers.onAction?.(act, { type: "action", key: "", act, value, mods: [] } as never);
	}

	/** An action Tern raises on the tray. */
	function trayAction(act: string, value: string): void {
		const node = mode.shell.dock.slot("tray").view();
		if (!isUiNode(node)) throw new Error("no tray in the dock");
		hostAction(node, act, value);
	}

	/** The first dock node with role `name`. */
	const dockNode = (name: string): NativeNode | undefined =>
		describeDock(mode!)
			.flatMap(nodes)
			.find(node => role(node) === name);

	/** The tray node the dock sends. */
	function trayOf(): NativeNode {
		const tray = dockNode("omp.tray");
		if (!tray) throw new Error("no tray in the dock");
		return tray;
	}

	it("describes the activity row then the tray, with each card's role, props and children in wire order", async () => {
		const mode = await open();
		mode.setHookWidget("usage", ["usage: 42%"], { placement: "aboveEditor" });
		await seed();
		// An aboveEditor hook widget stays off the status row the tray hangs from, with no spacer row.
		const top = describeDock(mode);
		const holding = (test: (node: NativeNode) => boolean) => top.findIndex(entry => nodes(entry).some(test));
		const seat = holding(node => role(node) === "omp.hud.activity");
		const trayTop = holding(node => role(node) === "omp.tray");
		const widget = holding(node => JSON.stringify(node.p ?? {}).includes("usage: 42%"));
		const editor = holding(node => String(role(node)).startsWith("omp.editor"));
		expect(trayTop).toBeGreaterThanOrEqual(seat);
		expect(widget).toBeGreaterThanOrEqual(0);
		expect(widget).toBeLessThanOrEqual(seat);
		expect(editor).toBeGreaterThanOrEqual(trayTop);
		const between = top.slice(widget, editor + 1);
		expect(between.some(entry => nodes(entry).some(node => node.k === "spacer"))).toBe(false);

		const described = describeDock(mode).flatMap(nodes);
		const roles = described.map(node => role(node));
		const activity = roles.indexOf("omp.hud.activity");
		const trayAt = roles.indexOf("omp.tray");
		expect(trayAt).toBeGreaterThan(activity);
		// The pill gives way to the tray.
		expect(mode.hud.pills.trayHost()).toBe(true);
		// Idle main agent: the caption stands in for the status rows, with no counts.
		expect(children(described[activity]).map(node => node.p)).toEqual([
			expect.objectContaining({ role: "omp.tray.caption", text: "1 agent, 2 jobs in the background" }),
		]);

		const cards = children(described[trayAt]);
		expect(cards.map(card => `${card.p?.item}:${card.p?.ref}`)).toEqual([
			"agent:TrayScan",
			"job:bg_1",
			"job:bg_2",
			"agent:TrayReview",
			"done:done",
		]);
		const [scan, widgetJob, bareJob, review, done] = cards;

		expect(scan!.p).toMatchObject({
			role: "omp.tray.card",
			status: "running",
			tone: "accent",
			acted: callStart,
			aria: "TrayScan, m2, running, Read app.toml, 3 tools",
		});
		expect([scan, widgetJob, bareJob].map(outline)).toEqual([
			"card(head(dot name time tools(text icon)) doing(call) meta(model stats))",
			"card(head(dot name id time) glance(omp.hud.glance omp.hud.spark stage))",
			"card(head(dot name id time) out)",
		]);
		const [head, doing, meta] = children(scan);
		// Its own name, not its type; the tool count beside the clock.
		expect(children(head)[1]!.p).toMatchObject({ text: "TrayScan" });
		expect(children(head)[3]).toEqual({
			k: "row",
			p: { role: "omp.tray.tools", align: "center" },
			c: [
				{ k: "text", p: { spans: [{ t: "/", s: "dim" }, { t: "3" }], wrap: "none" }, key: "count" },
				{ k: "icon", p: { name: "gear", tone: "muted" }, key: "icon" },
			],
			key: "tools",
		});
		// The call's verb and file name, no intent; nothing changed yet.
		expect(children(doing)[0]!.p?.spans).toEqual([{ t: "Read", s: "strong" }, { t: " app.toml" }]);
		expect(children(meta).map(node => node.p?.text)).toEqual(["claude-sonnet-4-5 · low", "22%"]);

		expect(review!.p).toMatchObject({ status: "done", tone: "success" });
		expect(children(children(review)[1])[0]!.p).toMatchObject({ spans: [{ t: "Cross-check regressions" }] });
		expect(done!.p).toMatchObject({ status: "done" });
		expect(JSON.stringify(children(done)[1]!.p)).toContain("TrayOld");

		expect(children(bareJob)[1]!.p).toMatchObject({ text: "two\nthree", wrap: "none" });

		// Unchanged cards stay put, and `acted` moves only when a new call starts.
		const first = children(trayOf());
		const update = async (overrides: Partial<AgentProgress>) => {
			eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progress("TrayScan", overrides));
			await traySynced();
			return children(trayOf());
		};

		// Progress that starts no call keeps `acted`.
		const same = await update({
			currentTool: "read",
			currentToolIntent: "Reading the config",
			currentToolStartMs: callStart,
			toolCount: 3,
			contextTokens: 30_000,
			contextWindow: 100_000,
		});
		// The other cards are described exactly as before (same keys and props: the host changes
		// nothing), up to the clock their elapsed times read.
		const timeless = (cards: NativeNode[]) =>
			JSON.stringify(cards, (key, value) => (key === "age" ? undefined : value));
		expect(timeless(same.slice(1))).toBe(timeless(first.slice(1)));
		expect(same[0]!.p).toMatchObject({ acted: callStart });

		const moved = await update({
			currentTool: "grep",
			currentToolArgs: "TODO",
			currentToolStartMs: callStart + 4_000,
			toolCount: 4,
		});
		expect(moved[0]!.p).toMatchObject({ acted: callStart + 4_000 });
	});

	it("shows the closer look only for the card asked for, drops it on an empty peek, and opens a job's sheet", async () => {
		const mode = await open();
		await seed();
		trayAction("tray.peek", "TrayScan");
		const open_ = trayOf();
		expect(open_.p).toMatchObject({ peek: "TrayScan" });
		const look = children(open_).at(-1)!;
		expect(look.p).toMatchObject({ role: "omp.tray.peek", ref: "TrayScan" });
		const head = children(look)[0]!;
		// Dot, name, meta, then the free space (the meta takes it), then the clock and the buttons.
		expect(children(head).map(node => String(role(node) ?? node.k).replace("omp.tray.", ""))).toEqual([
			"dot",
			"name",
			"peek.meta",
			"time",
			"button",
			"button",
			"button",
		]);
		const line = { wrap: "none", truncate: "end", shrink: 1 };
		expect(children(head)[1]!.p).toEqual({ role: "omp.tray.name", text: "TrayScan", ...line });
		expect(children(head)[2]!.p).toEqual({
			role: "omp.tray.peek.meta",
			text: "m2 · claude-sonnet-4-5 · low · 3 tools · 22%",
			grow: 1,
			...line,
		});
		expect(
			nodes(head)
				.filter(node => node.k === "button")
				.map(node => node.p?.actions),
		).toEqual([{ click: "tray.open=TrayScan" }, { click: "tray.stop=TrayScan" }, { click: "tray.peek=" }]);
		const tail = children(look).find(node => role(node) === "omp.tray.tail");
		expect(children(tail).map(node => node.p?.state)).toEqual(["run"]);

		trayAction("tray.peek", "");
		const closed = trayOf();
		expect(closed.p?.peek).toBeUndefined();
		expect(nodes(closed).some(node => role(node) === "omp.tray.peek")).toBe(false);

		// Opening a job card shows the jobs sheet on it, taking the keyboard.
		spyOn(session, "getAsyncJobTree").mockImplementation(options => asyncJobTree(manager, undefined, options));
		const show = spyOn(mode, "showJobsSheet");
		trayAction("tray.open", "bg_2");
		expect(show).toHaveBeenLastCalledWith("bg_2");
		const sheet = mode.shell.overlays.top()!;
		const described = nodes(describeTree(sheet.node, staticEnvironment(currentTheme())) as NativeNode);
		expect(described.find(node => node.k === "list")?.p?.selected).toBe("bg_2");
		const focused = mode.shell.focused();
		expect(focused !== null && nodesOf(sheet.node).includes(focused)).toBe(true);
	});

	it("names the model a live agent's session runs on now, so a /switch shows on the next frame", async () => {
		await open();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const models = new ModelRegistry(authStorage);
		const agent = childSession(models, ThinkingLevel.Low);
		sub("TrayNext", { session: agent, status: "running" });
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("TrayNext", 0, "started", "Write the norm test"));
		// Its run so far was answered by the model it started on.
		eventBus.emit(
			TASK_SUBAGENT_PROGRESS_CHANNEL,
			progress("TrayNext", {
				currentTool: "edit",
				resolvedModel: "anthropic/claude-sonnet-4-5",
				resolvedThinkingLevel: ThinkingLevel.Low,
			}),
		);
		const label = async (): Promise<unknown> => {
			await traySynced();
			const card = children(trayOf()).find(node => node.p?.ref === "TrayNext");
			return nodes(card!).find(node => role(node) === "omp.tray.model")?.p?.text;
		};
		expect(await label()).toBe("claude-sonnet-4-5 · low");

		// The viewed agent switches before its new model has answered anything.
		await agent.setModelTemporary(model(models, "claude-sonnet-4-6"), ThinkingLevel.High);
		expect(await label()).toBe("claude-sonnet-4-6 · high");
	});

	it("names the viewed agent, its lineage and the way back in the composer's viewing header, which the host's tray reads", async () => {
		const mode = await open();
		/** The header as the host receives it: Tern marks the card whose `ref` its agent names, and goes back by its exit. */
		const part = (name: string): NativeNode | undefined => {
			const shown = dockNode("omp.composer.focus");
			return shown && nodes(shown).find(node => role(node) === name);
		};
		sub("TrayOld");
		sub("TrayNext", {
			parentId: "TrayOld",
			session: childSession(new ModelRegistry(authStorage)),
			status: "running",
		});
		// The main session shows no header: the tray's MAIN bar is where the user is.
		expect(dockNode("omp.composer.focus")).toBeUndefined();

		await mode.focusAgentSession("TrayNext");
		expect(part("omp.composer.agent")?.p).toMatchObject({ text: "TrayNext" });
		// The level between the agent and the main session is a link to it.
		expect(part("omp.composer.crumb")?.p).toMatchObject({ text: "TrayOld", actions: { click: "focus:TrayOld" } });
		expect(part("omp.composer.exit")?.p?.actions).toEqual({ click: "focus:Main" });

		// The exit's click, as the tray's MAIN bar runs it: back on the main session, the header goes.
		const unfocus = spyOn(SessionFocusController.prototype, "unfocus");
		hostAction(mode.composer.node, "focus:Main");
		await unfocus.mock.results[0]?.value;
		expect(mode.focusedAgentId).toBeUndefined();
		expect(dockNode("omp.composer.focus")).toBeUndefined();
	});

	it("sends no tray cards and keeps the pill and the hub off a native tray host; on one, the hub key focuses the tray", async () => {
		const mode = await open();
		native.set(false);
		await seed();
		const all = describeDock(mode).flatMap(nodes);
		expect(all.some(node => String(role(node)).startsWith("omp.tray.") && node.p?.hidden !== true)).toBe(false);
		expect(mode.hud.tray.items()).toEqual([]);
		expect(mode.hud.pills.trayHost()).toBe(false);
		const hub = spyOn(SelectorController.prototype, "showAgentHub").mockImplementation(() => {});
		mode.showAgentHub({ trayFirst: true });
		expect(hub).toHaveBeenCalledTimes(1);

		native.set(true);
		await traySynced();
		mode.showAgentHub({ trayFirst: true });
		expect(hub).toHaveBeenCalledTimes(1);
		expect(trayOf().p).toMatchObject({ focus: 1 });
	});

	it("turns the tray quiet and ungrouped once everything has finished, keeping its status row and the hub key", async () => {
		const mode = await open();
		const hub = spyOn(SelectorController.prototype, "showAgentHub").mockImplementation(() => {});
		const registry = AgentRegistry.global();
		// No cards: the tray hidden, no status row, the hub key inert.
		expect(trayOf().p).toMatchObject({ hidden: true });
		expect(dockNode("omp.hud.activity")).toBeUndefined();
		mode.showAgentHub({ trayFirst: true });
		expect(hub).not.toHaveBeenCalled();
		// Unless the tray's agents are turned off.
		cfgDisplayPinnedAgents.override(Settings.instance, "off");
		mode.showAgentHub({ trayFirst: true });
		expect(hub).toHaveBeenCalledTimes(1);
		cfgDisplayPinnedAgents.clearOverride(Settings.instance);

		sub("TrayScan", { displayName: "m2", status: "running" });
		sub("TrayOld", { displayName: "m2" });
		await traySynced();
		// Live: the agent's card and the done card.
		const live = children(trayOf());
		expect(live.map(card => card.p?.item)).toEqual(["agent", "done"]);
		expect(trayOf().p?.quiet).toBeUndefined();

		// It finishes without a background job: nothing live is left.
		registry.setStatus("TrayScan", "idle");
		await traySynced();
		const quiet = trayOf();
		expect(quiet.p).toEqual({ role: "omp.tray", quiet: true, main: "idle" });
		// Nothing grouped: each finished agent is its own card, in spawn order, no done card.
		const cards = children(quiet);
		expect(cards.map(card => `${card.p?.item}:${card.p?.ref}`)).toEqual(["agent:TrayScan", "agent:TrayOld"]);
		// The same agent keeps its card's key across the regrouping.
		expect(cards[0]!.key).toBe(live[0]!.key);
		// The idle status row stays, empty (no caption over a quiet tray): the host's seat for the tray.
		const idleRow = { k: "row", p: { role: "omp.hud.activity", align: "center", gap: "sm" } };
		expect(dockNode("omp.hud.activity")).toEqual(idleRow);
		// One row from working to idle and back: same kind and role, so the host keeps it.
		mode.ensureWorkingRow();
		expect(dockNode("omp.hud.activity")).toMatchObject({ k: "row", p: { role: "omp.hud.activity" } });
		mode.clearWorking();
		expect(dockNode("omp.hud.activity")).toEqual(idleRow);

		// The hub key asks Tern to show it: a focus bump, not the hub.
		mode.showAgentHub({ trayFirst: true });
		expect(hub).toHaveBeenCalledTimes(1);
		expect(trayOf().p).toMatchObject({ quiet: true, focus: 1 });

		// The next agent starting groups the finished ones into the done card again.
		sub("TrayNext", { displayName: "m2", status: "running" });
		await traySynced();
		const back = trayOf();
		expect(back.p?.quiet).toBeUndefined();
		// The new agent appends after the others' place; the done card is last.
		expect(children(back).map(card => card.p?.ref)).toEqual(["TrayNext", "done"]);
		trayAction("tray.peek", "done");
		const rows = children(children(children(trayOf()).at(-1))[1]);
		expect(rows.map(row => row.p?.ref)).toEqual(["TrayOld", "TrayScan"]);
	});

	it("keeps every card in place and the tray quiet while the user opens finished agents, reviving them to view", async () => {
		await open();
		const registry = AgentRegistry.global();
		sub("TrayOld", { displayName: "m2", sessionFile: transcript("TrayOld"), status: "parked", createdAt: 1_000 });
		sub("TrayScan", { displayName: "m2", sessionFile: transcript("TrayScan"), status: "aborted", createdAt: 2_000 });
		// Restored from the transcripts of a session `/resume` left: the process-global registry keeps it, the tray does not.
		const earlier = path.join(tempDir.path(), "earlier-session", "TrayNext.jsonl");
		sub("TrayNext", { displayName: "m2", sessionFile: earlier, status: "parked" });
		await traySynced();
		const shape = (): unknown => {
			const node = trayOf();
			return { quiet: node.p?.quiet, cards: children(node).map(card => `${card.p?.ref}:${card.p?.status}`) };
		};
		const before = shape();
		expect(before).toEqual({ quiet: true, cards: ["TrayOld:done", "TrayScan:stopped"] });

		// Viewing revives the agent: a killed one comes back `parked`, and every revival passes
		// through `running` before it settles `idle`, bumping its last activity each time.
		let during: unknown;
		spyOn(SessionFocusController.prototype, "focusAgent").mockImplementation(async (id: string) => {
			registry.setStatus(id, "parked");
			registry.setStatus(id, "running");
			await traySynced();
			during = shape();
			registry.setStatus(id, "idle");
		});
		for (const ref of ["TrayScan", "TrayOld"]) {
			trayAction("tray.peek", ref);
			trayAction("tray.open", ref);
			await traySynced();
			await traySynced();
			expect(during).toEqual(before);
			expect(shape()).toEqual(before);
		}

		// Real work wakes it: a message runs the agent again.
		registry.setStatus("TrayOld", "running");
		await traySynced();
		expect(shape()).toEqual({ quiet: undefined, cards: ["TrayOld:running", "done:done"] });
	});

	it("shows a parked agent's outcome, task, model and usage from its record once its observer row has left, on the next UI sync", async () => {
		// Regression: a parked agent's card and closer look keep its run's observer row for the whole session (its
		// last operations stay listed); or, once the row has left, they show no outcome line, task, model or usage; or
		// a park whose cost write scheduled a UI sync runs that whole sync in its own call stack, though no observer
		// row changed since the last sync.
		await open();
		const registry = AgentRegistry.global();
		const ref = sub("TrayScan", { displayName: "m2", sessionFile: transcript("TrayScan"), status: "running" });
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("TrayScan", 0, "started", "Scan the configs"));
		const last = progress("TrayScan", {
			status: "completed",
			description: "Scan the configs",
			recentTools: [{ tool: "read", args: "config/app.toml", argsKey: "path", endMs: 1_000 }],
			recentOutput: ["**3** configs set `debug`"],
			toolCount: 3,
			tokens: 9_000,
			contextTokens: 22_000,
			contextWindow: 100_000,
			cost: 0.25,
			resolvedModel: "anthropic/claude-sonnet-4-5",
		});
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, last);
		// The executor writes the run's record as the run ends, then reports the end.
		recordRunSummary(registry, ref, last.progress);
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("TrayScan", 0, "completed", "Scan the configs"));
		registry.setStatus("TrayScan", "idle");
		await traySynced();

		// The park writes the agent's cost to its record first, as `AgentLifecycleManager.park` does: that schedules a
		// UI sync, which runs on its timer, not in the park's call stack.
		const rebuild = vi.spyOn(mode.hud.subagents.entries, "set");
		registry.setHistory("TrayScan", { directCost: 0.25 });
		registry.setStatus("TrayScan", "parked");
		expect(rebuild).not.toHaveBeenCalled();
		await traySynced();
		expect(rebuild).toHaveBeenCalled();
		const card = children(trayOf()).find(node => node.p?.ref === "TrayScan");
		expect(card?.p).toMatchObject({ status: "done", aria: "TrayScan, m2, done, 3 configs set debug, 3 tools" });
		trayAction("tray.peek", "TrayScan");
		const look = children(trayOf()).at(-1);
		expect(look?.p).toMatchObject({ role: "omp.tray.peek", ref: "TrayScan" });
		expect(children(children(look)[0]).find(node => role(node) === "omp.tray.peek.meta")?.p?.text).toBe(
			"m2 · claude-sonnet-4-5 · 3 tools · 22% · $0.250",
		);
		// The task the agent was given; its last operations left with the row, as a restored agent has none.
		expect(children(look).map(node => [role(node), node.p?.text])).toEqual([
			["omp.tray.peek.head", undefined],
			["omp.tray.peek.task", "Scan the configs"],
		]);
	}, 15_000);

	it("sends the main agent working while the model streams, waiting from the wait call until another call starts, then idle", async () => {
		const seen: unknown[] = [];
		/** The session hands its events to subscribers asynchronously: let them through, then read the main state. */
		const observe = async () => {
			for (let i = 0; i < 20; i++) await Promise.resolve();
			seen.push(trayOf().p?.main);
		};
		const call = (name: string) => async (): Promise<MockResponse> => {
			await observe();
			return { content: [{ type: "toolCall", id: `call-${name}`, name, arguments: {} }] };
		};
		const tool = (name: string): AgentTool => ({
			name,
			label: name,
			description: name,
			parameters: type({}),
			execute: async () => {
				await observe();
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		});
		const mock = createMockModel({ responses: [call("wait"), call("bash"), { content: ["done"] }] });
		await authStorage.credentials.set(mock.model.provider, { type: "api_key", key: "test-key" });
		await open(
			new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: { model: mock.model, systemPrompt: [], tools: [tool("wait"), tool("bash")] },
					streamFn: mock.stream,
				}),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
				modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			}),
		);
		// A card, so the tray node is sent: a running agent only the registry knows.
		sub("TrayNext", { parentId: undefined, status: "running" });
		await traySynced();
		await observe();
		await session.prompt("go");
		await session.waitForIdle();
		await observe();
		// Streaming: working. From the wait call: waiting, at once (no coalesced rebuild), and still
		// while the model thinks after it, as it mostly waits again. Another kind of call ends it.
		expect(seen).toEqual(["idle", "working", "waiting", "waiting", "working", "idle"]);
	});
});

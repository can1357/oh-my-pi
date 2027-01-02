import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgDisplayPinnedAgents } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { asyncJobSnapshot, asyncJobTree } from "@oh-my-pi/pi-coding-agent/session/async-job-views";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createRoot, isUiNode, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { NATIVE_DOCK, NATIVE_TAIL } from "../src/ui/shell/dock";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { transcriptText } from "./helpers/transcript-text";
import { keyEvent } from "./helpers/input-harness";
import { nativeShell } from "./helpers/native-shell";
import { waitFor } from "./helpers/t-coding-agen-34";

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
function describeDock(mode: InteractiveMode, slots = NATIVE_DOCK): NativeNode[] {
	const env = staticEnvironment(currentTheme());
	return createRoot(dispose => {
		try {
			return slots.flatMap(name =>
				resolveChildren(mode.shell.dock.slot(name).view)().map(node => describeTree(node, env, 120) as NativeNode),
			);
		} finally {
			dispose();
		}
	});
}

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
	let originalProject: string;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let eventBus: EventBus;
	let manager: AsyncJobManager;
	let term: ModeTerminal;
	/** Whether the shell renders natively (on a tray host). */
	const native = signal(true);
	/** Whether the host advertises `tray` (Tern drops it while its Agents tray is off or an older Tern is attached). */
	const trayFeature = signal(true);
	const jobsFeature = signal(false);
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
		trayFeature.set(true);
		jobsFeature.set(false);
		tempDir = TempDir.createSync("pi-tray-");
		// The status line reads the project dir's repository: move it first, or the mode reads the checkout running the
		// tests.
		originalProject = getProjectDir();
		setProjectDir(tempDir.path());
		await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides: { "startup.quiet": true } });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		eventBus = new EventBus();
		manager = new AsyncJobManager({});
	});

	afterEach(async () => {
		// First: a failed teardown must not leave later test files in this process in the temp dir.
		setProjectDir(originalProject);
		for (const release of pending.splice(0)) release();
		for (const id of ["TrayScan", "TrayReview", "TrayOld", "TrayNext", "TrayOther"])
			AgentRegistry.global().unregister(id);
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
		vi.spyOn(term.frame.shell.host!, "feature").mockImplementation(
			name => (name === "tray" && trayFeature()) || (name === "jobs" && jobsFeature()),
		);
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
	 * still undelivered, a finished agent with no card of its own, and two
	 * background jobs (no cards).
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
			expect.objectContaining({ role: "omp.tray.caption", text: "1 agent in the background" }),
		]);

		const cards = children(described[trayAt]);
		// Agents only: the two background jobs have no cards.
		expect(cards.map(card => `${card.p?.item}:${card.p?.ref}`)).toEqual([
			"agent:TrayScan",
			"agent:TrayReview",
			"done:done",
		]);
		const [scan, review, done] = cards;

		expect(scan!.p).toMatchObject({
			role: "omp.tray.card",
			status: "running",
			tone: "accent",
			acted: callStart,
			aria: "TrayScan, m2, running, Read app.toml, 3 tools",
		});
		expect(outline(scan!)).toBe("card(head(dot name time tools(text icon)) doing(call) meta(model stats))");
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

		// Opening a job (it has no card: from its line or the Tape) shows the jobs sheet on it, taking the keyboard.
		spyOn(session, "getAsyncJobTree").mockImplementation(options => asyncJobTree(manager, undefined, options));
		const show = spyOn(mode, "showJobsSheet");
		trayAction("tray.open", "bg_2");
		expect(show).toHaveBeenLastCalledWith("bg_2");
		const sheet = mode.shell.overlays.top()!;
		const described = nodes(describeTree(sheet.node, staticEnvironment(currentTheme())) as NativeNode);
		expect(described.find(node => node.k === "tabs")?.p?.active).toBe("bg_2");
		const focused = mode.shell.focused();
		expect(focused !== null && nodesOf(sheet.node).includes(focused)).toBe(true);
	});

	it("opens the jobs sheet on a main job from the main session's tree while a subagent whose tree lacks it is viewed", async () => {
		const mode = await open();
		await seed();
		spyOn(session, "getAsyncJobTree").mockImplementation(options => asyncJobTree(manager, undefined, options));
		const subagent = { getAsyncJobTree: () => ({ running: [], recent: [], agents: [] }) };
		Object.defineProperty(mode, "viewSession", { get: () => subagent, configurable: true });
		try {
			mode.showJobsSheet("bg_2");
			const sheet = mode.shell.overlays.top()!;
			const listed = nodes(describeTree(sheet.node, staticEnvironment(currentTheme())) as NativeNode);
			expect(listed.find(node => node.k === "tabs")?.p?.active).toBe("bg_2");
		} finally {
			Reflect.deleteProperty(mode, "viewSession");
		}
	});

	it("switches the selected agents from one tray picker and refreshes their cards without changing the root", async () => {
		authStorage.keys.setRuntime("anthropic", "test-key");
		await open();
		const rootModel = session.model;
		const models = new ModelRegistry(authStorage);
		const agent = childSession(models, ThinkingLevel.Low);
		const other = childSession(models, ThinkingLevel.Low);
		sub("TrayNext", { session: agent, status: "running" });
		sub("TrayOther", { session: other, status: "running" });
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

		trayAction("tray.batch.model", JSON.stringify(["TrayNext", "TrayOther"]));
		const picker = nodesOf(mode.shell.overlays.top()!.node).find(node => node.kind === "picker")!;
		hostAction(picker, "level", ThinkingLevel.High);
		const item = "anthropic/claude-sonnet-4-6";
		picker.handlers.onActivate?.(item, { type: "activate", key: "", item });
		await waitFor(() => [agent, other].every(switched => switched.thinkingLevel === ThinkingLevel.High));

		// The cards reflect the switch before either agent has answered using its new model.
		expect(await label()).toBe("claude-sonnet-4-6 · high");
		expect(other.model?.id).toBe("claude-sonnet-4-6");
		expect(other.thinkingLevel).toBe(ThinkingLevel.High);
		expect(session.model).toBe(rootModel);
		expect(mode.focusedAgentId).toBeUndefined();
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

	it("keeps main's drawn receipts across a view of another agent, so a delivery arriving meanwhile draws no second row", async () => {
		const mode = await open();
		sub("TrayNext", { session: childSession(new ModelRegistry(authStorage)), status: "running" });
		const receipt = {
			ref: "TrayReview",
			kind: "agent",
			name: "TrayReview",
			status: "done",
			summary: "All gates passed.",
			report: "All gates passed.",
			run: "TrayReview@5000",
		};
		session.sessionManager.appendCustomMessageEntry(
			"fleet-receipt",
			"TrayReview done",
			true,
			receipt,
			"agent",
			1,
			true,
		);
		await mode.renderInitialMessages();
		expect(transcriptText(mode.shell)).toContain("All gates passed.");

		await mode.focusAgentSession("TrayNext");
		const delivery = {
			jobs: [{ jobId: "TrayReview", type: "task", status: "completed", durationMs: 1000, endTime: 5_000 }],
		};
		session.sessionManager.appendCustomMessageEntry("async-result", "", true, delivery, "agent", 2);
		await mode.unfocusSession();
		const text = transcriptText(mode.shell);
		expect(text).toContain("All gates passed.");
		expect(text).not.toContain("Background job completed");
	});

	it("hides a later delivery's row for a receipt drawn live while main is shown", async () => {
		const mode = await open();
		sub("TrayReview");
		const { promise, resolve } = Promise.withResolvers<string>();
		manager.register("task", "review", () => promise, { id: "TrayReview", agentId: "TrayReview" });
		await traySynced();
		resolve("All gates passed.");
		await manager.getJob("TrayReview")?.promise;
		await traySynced();
		expect(transcriptText(mode.shell)).toContain("All gates passed.");

		const endTime = manager.getJob("TrayReview")?.endTime;
		const delivery = { jobs: [{ jobId: "TrayReview", type: "task", status: "completed", durationMs: 1, endTime }] };
		mode.presentMessage({
			role: "custom",
			customType: "async-result",
			content: "",
			display: true,
			details: delivery,
			timestamp: Date.now(),
		});
		expect(transcriptText(mode.shell)).not.toContain("Background job completed");
	});

	it("draws a delivery's row again once a repaired main transcript no longer shows its receipt", async () => {
		const mode = await open();
		sub("TrayNext", { session: childSession(new ModelRegistry(authStorage)), status: "running" });
		const manager = session.sessionManager;
		const start = manager.appendCustomMessageEntry(
			"fleet-sent",
			"",
			true,
			{ ref: "TrayReview", text: "go" },
			"user",
			1,
		);
		const receipt = {
			ref: "TrayReview",
			kind: "agent",
			name: "TrayReview",
			status: "done",
			summary: "All gates passed.",
			report: "All gates passed.",
			run: "TrayReview@5000",
		};
		manager.appendCustomMessageEntry("fleet-receipt", "TrayReview done", true, receipt, "agent", 2, true);
		const delivery = {
			jobs: [{ jobId: "TrayReview", type: "task", status: "completed", durationMs: 1000, endTime: 5_000 }],
		};
		manager.appendCustomMessageEntry("async-result", "", true, delivery, "agent", 3);
		await mode.renderInitialMessages();
		expect(transcriptText(mode.shell)).not.toContain("Background job completed");

		// While another agent is viewed, main's history is rewritten without the receipt; the delivery stays.
		await mode.focusAgentSession("TrayNext");
		manager.branch(start);
		manager.appendCustomMessageEntry("async-result", "", true, delivery, "agent", 3);
		await mode.unfocusSession();
		const text = transcriptText(mode.shell);
		expect(text).not.toContain("All gates passed.");
		expect(text).toContain("Background job completed [task] TrayReview");
	});

	/** A session on `mock`'s provider, without compaction or retries. */
	const mockSession = async (
		mock: MockModel,
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
	): Promise<AgentSession> => {
		await authStorage.credentials.set(mock.model.provider, { type: "api_key", key: "test-key" });
		return new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: mock.model, systemPrompt: [], tools: [] },
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated({ "startup.quiet": true, "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
		});
	};

	/** A session for a mock provider's reply that comes only after the test: Stop ends it. */
	const working = async () => {
		const requested = Promise.withResolvers<void>();
		const reply = (): MockResponse => {
			requested.resolve();
			return { delayMs: 60_000, content: ["done"] };
		};
		const mock = createMockModel({ responses: [reply] });
		return { built: await mockSession(mock), mock, requested: requested.promise };
	};

	it("stops only the viewed subagent on the working row's Stop, clicked in Tern while the composer reads Skip & send", async () => {
		const main = await working();
		session = main.built;
		const child = await working();
		const agent = child.built;
		sessions.push(agent);
		term = createModeTerminal();
		await using ui = await nativeShell(term.frame.shell, {
			features: ["tray"],
			start: driver => term.frame.start({ resizeScrollback: "rebuild", native: true, driver }),
		});
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, eventBus, term.frame);
		await mode.init({ suppressWelcomeIntro: true });
		const turns = [session.prompt("main work"), agent.prompt("agent work")];
		await Promise.all([main.requested, child.requested]);
		sub("TrayNext", { session: agent, status: "running" });
		await agent.prompt("one more thing", { streamingBehavior: "steer" });

		// Main asks, then the user opens the running agent and types.
		const asked = new AbortController();
		const form = mode.getToolUIContext()?.formDialog?.("<form><input name='db'></form>", { signal: asked.signal });
		await mode.focusAgentSession("TrayNext");
		mode.composer.setText("half a thought");
		const stop = ui.node("row", "stop");
		const drawn = [...ui.tern.docs.values()].flatMap(doc => [...doc.nodes.values()].map(node => node.p.role));
		expect(drawn).toContain("omp.composer.skip");
		expect(drawn).not.toContain("omp.composer.stop");
		// Esc leaves the view, so the control names no key.
		expect(stop.p).toMatchObject({ role: "omp.working.stop", title: "Stop" });
		expect(ui.children(stop).map(child => child.k)).toEqual(["text"]);
		expect([session.isStreaming, agent.isStreaming]).toEqual([true, true]);

		const stopped = spyOn(agent, "abort");
		ui.click("row", "stop");
		await turns[1];
		await stopped.mock.results[0]?.value;
		// The queued steer comes back: left in the queue, it would start the agent again.
		await agent.waitForIdle();
		expect([session.isStreaming, agent.isStreaming]).toEqual([true, false]);
		expect(child.mock.calls).toHaveLength(1);
		expect(mode.composer.text()).toBe("one more thing\n\nhalf a thought");
		expect(mode.focusedAgentId).toBe("TrayNext");

		asked.abort();
		await form;
		await session.abort();
		await turns[0];
	});

	it.each([
		["an error", (mode: InteractiveMode) => mode.showError("main failed")],
		[
			"a prompt of the main session dropped with a reason",
			(mode: InteractiveMode) => mode.restoreDroppedPrompt({ text: "main work", reason: "cost cap reached" }),
		],
		[
			"a settled submission of the main session",
			(mode: InteractiveMode) => mode.finishPendingSubmission(mode.startPendingSubmission({ text: "main work" })),
		],
	] as const)("keeps a running subagent's Stop through %s", async (_name, fail) => {
		const mode = await open();
		const agent = childSession(new ModelRegistry(authStorage));
		Object.defineProperty(agent, "isStreaming", { configurable: true, get: () => true });
		sub("TrayNext", { session: agent, status: "running" });
		await mode.focusAgentSession("TrayNext");

		fail(mode);
		expect(dockNode("omp.working.stop")).toBeDefined();
		expect(dockNode("omp.composer.stop")?.p).toMatchObject({ title: "Stop TrayNext" });
	});

	it("takes a viewed subagent's row and Stop down when its own turn fails", async () => {
		const mode = await open();
		const requested = Promise.withResolvers<void>();
		const failing = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async (): Promise<MockResponse> => {
					requested.resolve();
					await failing.promise;
					return { throw: "invalid request" };
				},
			],
		});
		const agent = await mockSession(mock);
		sessions.push(agent);
		const turn = agent.prompt("agent work");
		await requested.promise;
		sub("TrayNext", { session: agent, status: "running" });
		await mode.focusAgentSession("TrayNext");
		expect(dockNode("omp.working.stop")).toBeDefined();

		failing.resolve();
		await turn;
		await agent.waitForIdle();
		// The view handles the end behind the events before it.
		await mode.eventController.runSerialized(async () => {});
		expect(mode.focusedAgentId).toBe("TrayNext");
		expect(dockNode("omp.working")).toBeUndefined();
		expect(dockNode("omp.composer.stop")).toBeUndefined();
	});

	/**
	 * Views an idle subagent, sends it "do the task" while a peer message is still held for it, and returns once
	 * the prompt's setup waits for the credential: the held message put the working row up, but no run is open yet.
	 */
	async function sendIntoSetup() {
		const mode = await open();
		const mock = createMockModel({ responses: [] });
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const waiting = Promise.withResolvers<void>();
		const credential = Promise.withResolvers<string | undefined>();
		spyOn(modelRegistry, "getApiKey").mockImplementation(() => {
			waiting.resolve();
			return credential.promise;
		});
		const agent = await mockSession(mock, modelRegistry);
		sessions.push(agent);
		pending.push(() => credential.resolve(undefined));
		sub("TrayNext", { session: agent, status: "running" });
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("TrayNext", 0, "started", "Write the norm test"));
		await traySynced();
		await mode.focusAgentSession("TrayNext");
		await agent.deliverIrcMessage({ id: "m1", from: "Peer", to: "TrayNext", body: "status?", ts: Date.now() });
		mode.composer.onSubmit?.("do the task", ["do the task"]);
		await waiting.promise;
		await mode.eventController.runSerialized(async () => {});
		expect(dockNode("omp.working.stop")).toBeDefined();
		expect(dockNode("omp.composer.stop")?.p).toMatchObject({ title: "Stop TrayNext" });
		return { mode, agent, credential, mock };
	}

	it("takes a viewed subagent's row and Stop down when its prompt fails before the run starts", async () => {
		const { mode, credential } = await sendIntoSetup();

		credential.resolve(undefined);
		await mode.waitForSubmissionDispatches();
		expect(mode.composer.text()).toBe("do the task");
		expect(dockNode("omp.working")).toBeUndefined();
		expect(dockNode("omp.composer.stop")).toBeUndefined();
	});

	it.each([
		["the view's Stop", (mode: InteractiveMode) => hostAction(mode.composer.node, "interrupt")],
		["the tray's Stop turn", () => trayAction("tray.stop", "TrayNext")],
	] as const)(
		"takes a viewed subagent's row down once %s ends a prompt before its run starts",
		async (_name, stop) => {
			const { mode, agent } = await sendIntoSetup();
			const aborted = spyOn(agent, "abort");

			stop(mode);
			await aborted.mock.results[0]?.value;
			await mode.eventController.runSerialized(async () => {});
			// The prompt's setup still waits for the credential, but the agent is idle.
			expect(agent.isStreaming).toBe(false);
			expect(dockNode("omp.working")).toBeUndefined();
			expect(dockNode("omp.composer.stop")).toBeUndefined();
		},
	);

	it("hands a message stopped before the viewed subagent's run starts back to the editor, ahead of a newer draft", async () => {
		const { mode, credential, mock } = await sendIntoSetup();
		const failed = spyOn(mode, "showError");
		mode.composer.setText("half a thought");

		hostAction(mode.composer.node, "interrupt");
		credential.resolve("test-key");
		await mode.waitForSubmissionDispatches();
		expect(mode.composer.text()).toBe("do the task\n\nhalf a thought");
		expect(mode.focusedAgentId).toBe("TrayNext");
		expect(failed).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(0);
	});

	it("keeps a message to a subagent stopped from the tray out of the main session's editor", async () => {
		const { mode, credential } = await sendIntoSetup();
		const warned = spyOn(mode, "showWarning");
		await mode.unfocusSession();

		trayAction("tray.stop", "TrayNext");
		credential.resolve("test-key");
		await mode.waitForSubmissionDispatches();
		expect(mode.composer.text()).toBe("");
		expect(warned.mock.calls.map(([message]) => message)).toEqual([expect.stringContaining("TrayNext")]);
	});

	it("keeps a message queued for a subagent stopped from the tray in the prompt history, not in the main session's editor", async () => {
		const mode = await open();
		const child = await working();
		const agent = child.built;
		sessions.push(agent);
		const turn = agent.prompt("agent work");
		await child.requested;
		sub("TrayNext", { session: agent, status: "running" });
		// Stop reads the tray's last build, which has to hold the agent.
		await traySynced();
		await agent.prompt("one more thing", { streamingBehavior: "steer" });
		const warned = spyOn(mode, "showWarning");
		const stopped = spyOn(agent, "abort");

		trayAction("tray.stop", "TrayNext");
		await turn;
		await stopped.mock.results[0]?.value;
		await agent.waitForIdle();
		expect(child.mock.calls).toHaveLength(1);
		expect(mode.composer.text()).toBe("");
		expect(warned.mock.calls.map(([message]) => message)).toEqual([expect.stringContaining("TrayNext")]);
		mode.composer.field.handlers.onKey?.(keyEvent("up"));
		expect(mode.composer.text()).toBe("one more thing");
	});

	it("offers no Stop on a maintenance row that names no key: nothing would stop it", async () => {
		const mode = await open();
		mode.showWorking("maintenance", { label: "Creating worktree…", startedAt: Date.now() });
		expect(dockNode("omp.working")).toBeDefined();
		expect(dockNode("omp.working.stop")).toBeUndefined();
	});

	it("shows no Stop over an idle subagent while the main session works", async () => {
		const mode = await open();
		sub("TrayOld", { session: childSession(new ModelRegistry(authStorage)) });
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
		await mode.focusAgentSession("TrayOld");
		expect(mode.focusedAgentId).toBe("TrayOld");
		expect(dockNode("omp.composer.stop")).toBeUndefined();
		expect(dockNode("omp.composer.send")).toBeDefined();
	});

	it("shows no Stop over an idle subagent for the main session's submission, skill prompt or maintenance", async () => {
		const mode = await open();
		sub("TrayOld", { session: childSession(new ModelRegistry(authStorage)) });
		await mode.focusAgentSession("TrayOld");

		const submission = mode.startPendingSubmission({ text: "check progress" });
		expect(dockNode("omp.composer.stop")).toBeUndefined();
		expect(dockNode("omp.working.stop")).toBeUndefined();
		mode.finishPendingSubmission(submission);

		mode.renderOptimisticSkillMessage({
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "run the skill",
			display: true,
			attribution: "user",
			details: { name: "test-skill", path: "/skills/test-skill/SKILL.md", lineCount: 12 },
			timestamp: 1,
		});
		expect(dockNode("omp.composer.stop")).toBeUndefined();
		expect(dockNode("omp.working.stop")).toBeUndefined();
		mode.clearOptimisticSkillMessage();

		mode.showWorking("maintenance", { label: "Running post-checkout hook…", startedAt: Date.now() });
		expect(dockNode("omp.working")).toBeDefined();
		expect(dockNode("omp.composer.stop")).toBeUndefined();
		expect(dockNode("omp.working.stop")).toBeUndefined();
	});

	it("never kills an agent that runs elsewhere when a host asks to stop its turn, and says why", async () => {
		const mode = await open();
		sub("TrayOther", { status: "running", runsElsewhere: true });
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle("TrayOther", 0, "started", "Remote work"));
		manager.register("task", "remote", hold, { id: "TrayOther", agentId: "TrayOther" });
		await traySynced();
		const warned = spyOn(mode, "showWarning");

		trayAction("tray.stop", "TrayOther");
		expect(warned.mock.calls[0]?.[0]).toContain("Use Kill to end it");
		expect(manager.getJob("TrayOther")?.status).toBe("running");
	});

	it("lists the main session's live background jobs as job lines, never a job that runs an agent, until they settle", async () => {
		const mode = await open();
		const { promise, resolve } = Promise.withResolvers<string>();
		manager.register("bash", "loadtest", () => promise, { id: "bg_1" });
		sub("TrayReview", { status: "running" });
		manager.register("task", "review", hold, { id: "TrayReview", agentId: "TrayReview" });
		await traySynced();
		expect(mode.hud.jobs.lines().map(line => [line.id, line.name])).toEqual([["bg_1", "loadtest"]]);
		jobsFeature.set(true);
		expect(dockNode("omp.tray.card")?.p?.ref).toBe("TrayReview");
		expect(dockNode("omp.hud.job")?.p?.ref).toBe("bg_1");
		trayFeature.set(false);
		expect(trayOf().p?.hidden).toBe(true);
		expect(dockNode("omp.tray.card")).toBeUndefined();
		expect(dockNode("omp.hud.job")?.p?.ref).toBe("bg_1");
		jobsFeature.set(false);
		expect(dockNode("omp.hud.jobs")).toBeUndefined();

		resolve("done");
		await manager.getJob("bg_1")?.promise;
		await traySynced();
		expect(mode.hud.jobs.lines()).toEqual([]);
	});

	it("opens the Tape for /hub, only on a tray host", async () => {
		const mode = await open();
		await seed();
		expect(mode.openFleetTape()).toBe(true);
		const sheet = mode.shell.overlays.top();
		const tape = sheet && nodes(describeTree(sheet.node, staticEnvironment(currentTheme())) as NativeNode);
		expect(tape?.[0]?.p).toMatchObject({ role: "omp.overlay.tape", size: "full" });
		const lanes = tape?.filter(node => role(node) === "omp.tape.lane").map(node => node.p?.ref);
		expect(lanes).toContain("TrayScan");
		// Esc on the Tape (Tern sends `fleet.tape=off` on its node) takes the sheet down.
		const tapeNode = nodesOf(sheet!.node).find(node => (node.props() as { role?: string }).role === "omp.tape")!;
		hostAction(tapeNode, "fleet.tape", "off");
		expect(mode.shell.overlays.top()).toBeUndefined();

		native.set(false);
		await traySynced();
		expect(mode.openFleetTape()).toBe(false);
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
		cfgDisplayPinnedAgents.override(mode.settings, "off");
		mode.showAgentHub({ trayFirst: true });
		expect(hub).toHaveBeenCalledTimes(1);
		cfgDisplayPinnedAgents.clearOverride(mode.settings);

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
		expect(quiet.p).toMatchObject({ quiet: true, main: "idle" });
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

	it("hides and restores existing cards when Pinned Agents changes without another agent event", async () => {
		const mode = await open();
		sub("TrayScan", { status: "running" });
		await traySynced();
		expect(dockNode("omp.tray.card")?.p?.ref).toBe("TrayScan");

		cfgDisplayPinnedAgents.override(mode.settings, "off");
		await Promise.resolve();
		expect(trayOf().p?.hidden).toBe(true);
		expect(children(trayOf())).toEqual([]);
		expect(dockNode("omp.hud.activity")).toBeUndefined();

		cfgDisplayPinnedAgents.clearOverride(mode.settings);
		await Promise.resolve();
		expect(dockNode("omp.tray.card")?.p?.ref).toBe("TrayScan");
	});

	it("retires a running tangent's note when it finishes with the tray turned off", async () => {
		const mode = await open();
		const { promise, resolve } = Promise.withResolvers<string>();
		manager.register("task", "scan", () => promise, { id: "tan_1", agentId: "TrayScan", request: "Scan configs" });
		await traySynced();
		const notes = () =>
			describeDock(mode, NATIVE_TAIL)
				.flatMap(nodes)
				.find(node => role(node) === "omp.tan.notes");
		trayFeature.set(false);
		expect(notes()).toBeDefined();
		resolve("done");
		await manager.getJob("tan_1")?.promise;
		await traySynced();
		expect(notes()).toBeUndefined();
	});

	it("brings a card that settled while Tern had dropped the tray up to date once it is back, with no view opened", async () => {
		await open();
		const registry = AgentRegistry.global();
		sub("TrayScan", { displayName: "m2", status: "running" });
		await traySynced();
		const status = () => children(trayOf()).map(card => `${card.p?.ref}:${card.p?.status}`);
		expect(status()).toEqual(["TrayScan:running"]);

		// Tern drops `tray`: the pills count the agents again, and the agent finishes meanwhile.
		trayFeature.set(false);
		expect(trayOf().p?.hidden).toBe(true);
		expect(children(trayOf())).toEqual([]);
		expect(dockNode("omp.hud.activity")).toBeUndefined();
		expect(dockNode("omp.hud")?.p?.hidden).toBeUndefined();
		// Closing the old view must not rebuild the withdrawn cards.
		trayAction("tray.peek", "");
		const agents = children(dockNode("omp.hud.pill")).find(seg => seg.key === "agents");
		expect(agents?.p?.aria).toMatch(/^1 agent/);
		registry.setStatus("TrayScan", "idle");
		await traySynced();
		expect(children(trayOf())).toEqual([]);

		// Back on a tray host, the card says how the agent ended without a Tape or a closer look asking.
		trayFeature.set(true);
		expect(dockNode("omp.hud")?.p?.hidden).toBe(true);
		expect(dockNode("omp.hud.pill")).toBeUndefined();
		await traySynced();
		expect(status()).toEqual(["TrayScan:done"]);
		expect(trayOf().p?.quiet).toBe(true);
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

/**
 * Contract: the anchored subagent HUD (rendered above the editor, next to the
 * Todos block) lists every running subagent — detached background spawns and
 * sync task calls alike — as numbered `N Id: description` jump-list rows and
 * yields no output once nothing qualifies, so the block self-clears.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	isSettingsInitialized,
	resetSettingsForTest,
	Settings,
	settings,
} from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgDisplayPinnedAgents, cfgDisplaySubagentLivePreview } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import {
	type ObservableSession,
	SessionObserverRegistry,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { cfgTaskShowResolvedModelBadge } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { cfgTasksTodoClearDelay } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { StatusHud, SubagentHud, SubagentHudModel, subagentEntries, subagentLayout, TodoHud } from "../src/ui/dock";
import { thinkingLevelGlyph } from "../src/ui/tools/agent-common";
import { setActiveTodoDescriptions } from "../src/ui/tools/todo";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, renderRows } from "./helpers/mode-terminal";

function makeProgress(overrides: Partial<AgentProgress> & { id: string }): AgentProgress {
	return {
		index: 0,
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: "",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		...overrides,
	};
}

/** A running detached subagent session `id`, its progress built from `progress` when given. */
function agent(
	id: string,
	progress?: Partial<AgentProgress>,
	extra: Partial<ObservableSession> = {},
): ObservableSession {
	return {
		kind: "subagent",
		label: id,
		status: "active",
		detached: true,
		lastUpdate: Date.now(),
		id,
		...(progress && { progress: makeProgress({ id, ...progress }) }),
		...extra,
	};
}

const described = (id: string, description: string, extra: Partial<ObservableSession> = {}) =>
	agent(id, undefined, { description, ...extra });

function makeLifecycle(id: string, index: number, description: string, detached?: boolean): SubagentLifecyclePayload {
	return {
		id,
		index,
		agent: "task",
		agentSource: "bundled",
		description,
		status: "started",
		parentToolCallId: "tool-call",
		detached,
	};
}

function makeProgressPayload(
	id: string,
	index: number,
	description: string,
	detached?: boolean,
): SubagentProgressPayload {
	return {
		index,
		agent: "task",
		agentSource: "bundled",
		task: description,
		parentToolCallId: "tool-call",
		detached,
		progress: makeProgress({ id, index, description, task: description }),
	};
}

/** A node as the native backend describes it. */
interface DescribedNode {
	readonly k: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly DescribedNode[];
}

function describeNode(node: () => UiNode | undefined): DescribedNode | undefined {
	return createRoot(dispose => {
		try {
			const built = node();
			return built ? (describeTree(built, staticEnvironment(currentTheme())) as DescribedNode) : undefined;
		} finally {
			dispose();
		}
	});
}

/** The active theme's glyph for `key`. */
const symbol = (key: string): string => currentTheme().symbols.symbol(key);

/** The HUD model the interactive mode feeds for `sessions` (resolved-model badges per `task.showResolvedModelBadge`). */
function hudModel(sessions: ObservableSession[], options: { livePreview?: boolean; expanded?: boolean } = {}) {
	const model = new SubagentHudModel();
	model.entries.set(subagentEntries(sessions, isSettingsInitialized() && cfgTaskShowResolvedModelBadge.get(settings)));
	model.livePreview.set(options.livePreview ?? false);
	model.expanded.set(options.expanded ?? false);
	return model;
}

/** The HUD on a test terminal `columns` wide, its clock at the wall clock. */
function hudTerminal(model: SubagentHudModel, columns = 120): TestTerminal {
	return createTestTerminal(() => ({ main: SubagentHud({ model }) }), {
		columns,
		rows: 200,
		theme: currentTheme(),
		now: Date.now(),
	});
}

function screenOf(model: SubagentHudModel, columns = 120): string[] {
	const term = hudTerminal(model, columns);
	try {
		return term.screen();
	} finally {
		term.dispose();
	}
}

/** The HUD's rows (escapes kept) for `sessions`. */
function renderRaw(sessions: ObservableSession[], columns = 120, livePreview = false): string[] {
	const term = hudTerminal(hudModel(sessions, { livePreview }), columns);
	try {
		const rows = [...term.rows()];
		while (rows.length > 0 && Bun.stripANSI(rows.at(-1)!).trim() === "") rows.pop();
		return rows;
	} finally {
		term.dispose();
	}
}

function render(sessions: ObservableSession[], columns = 120, livePreview = false): string {
	return renderRaw(sessions, columns, livePreview)
		.map(row => Bun.stripANSI(row).trimEnd())
		.join("\n");
}

/** One live-preview agent `Worker` with `progress`, its rows. */
const preview = (progress: Partial<AgentProgress>, columns = 120) =>
	render([agent("Worker", progress)], columns, true).split("\n");

function expectFits(rows: string[], columns: number): void {
	for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(columns);
}

/** Click each row of the HUD for `model` and record what it asks for: an agent id, `toggle`, or nothing. */
function clickTargets(model: SubagentHudModel, columns = 120): { rows: string[]; targets: (string | undefined)[] } {
	const term = hudTerminal(model, columns);
	try {
		const rows = term.screen();
		const targets = rows.map((_, row) => {
			let target: string | undefined;
			model.onFocus = id => {
				target = id;
			};
			model.onToggle = () => {
				target = "toggle";
			};
			term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
			term.mouse({ row, col: 2, button: "left", action: "release", mods: [] });
			return target;
		});
		return { rows, targets };
	} finally {
		term.dispose();
	}
}

function busRegistry() {
	const eventBus = new EventBus();
	const registry = new SessionObserverRegistry();
	registry.subscribeToEventBus(eventBus, eventBus);
	return { eventBus, registry };
}

beforeAll(() => {
	initTheme();
});

describe("subagent HUD lines", () => {
	describe("model badges", () => {
		beforeEach(async () => {
			resetSettingsForTest();
			await Settings.init({ inMemory: true, overrides: { "task.showResolvedModelBadge": true } });
		});

		afterEach(() => {
			resetSettingsForTest();
		});

		const badged = {
			resolvedModel: "openai/gpt-5:high",
			resolvedModelIdentity: "openai/gpt-5",
			resolvedThinkingLevel: ThinkingLevel.High,
			advisor: true,
		};

		it("places thinking, model and optional advisor before the detached agent name", () => {
			const session = agent("BadgeWorker", badged, { agent: "scout", description: "Inspect rendering" });
			const out = render([session]);
			expect(out).toContain(
				`${thinkingLevelGlyph(symbol, "high")} openai/gpt-5 ${symbol("icon.advisor")} BadgeWorker`,
			);
			expect(out).toContain(`BadgeWorker ${symbol("format.bracketLeft")}scout${symbol("format.bracketRight")}`);
			expect(out).toContain(": Inspect rendering");

			session.progress = makeProgress({ id: "BadgeWorker", ...badged, advisor: false });
			const withoutAdvisor = render([session]);
			expect(withoutAdvisor).toContain("openai/gpt-5 BadgeWorker");
			expect(withoutAdvisor).not.toContain(symbol("icon.advisor"));
		});

		it("keeps metadata hidden when disabled or settings have not initialized", () => {
			const sessions = [agent("HiddenBadge", badged, { description: "Inspect rendering" })];
			cfgTaskShowResolvedModelBadge.override(Settings.instance, false);
			const disabled = render(sessions);
			expect(disabled).toContain(`${symbol("status.running")} HiddenBadge: Inspect rendering`);
			expect(disabled).not.toContain("openai/gpt-5");
			expect(disabled).not.toContain(symbol("icon.advisor"));

			resetSettingsForTest();
			expect(render(sessions)).toBe(disabled);
		});

		it("preserves model identity and the agent name while fitting descriptions and task previews", () => {
			const metadata = {
				...badged,
				resolvedModel: `provider/${"shared-prefix-".repeat(8)}variant-z:high`,
				resolvedModelIdentity: `provider/${"shared-prefix-".repeat(8)}variant-z`,
			};
			const lines = render(
				[
					agent("Description", metadata, { description: "Inspect rendering ".repeat(20) }),
					agent("TaskPreview", { task: "Inspect rendering ".repeat(20), ...metadata }),
				],
				60,
			).split("\n");
			for (const id of ["Description", "TaskPreview"]) {
				const row = lines.find(line => line.includes(id))!;
				expect(row).toContain(`variant-z ${symbol("icon.advisor")} ${id}`);
				expect(row).not.toContain(":high");
			}
			expectFits(lines, 60);
		});

		it("reserves custom tree prefixes, outer indent and roles before optional details", () => {
			const symbols = currentTheme().symbols;
			const glyph = symbols.symbol.bind(symbols);
			const tree: Record<string, string> = { "tree.branch": "界├", "tree.last": "界界└", "tree.vertical": "界界│" };
			vi.spyOn(symbols, "symbol").mockImplementation(key => tree[key] ?? glyph(key));
			try {
				const sessions = [
					agent(`LongWorker${"界".repeat(30)}`, undefined, {
						agent: `custom-role-${"extended-".repeat(10)}`,
						description: "Every available column ".repeat(10),
						progress: makeProgress({ id: "LongWorker", resolvedModelIdentity: "provider/model", advisor: true }),
					}),
					described("ShortWorker", "Every available column ".repeat(10), { agent: "scout" }),
				];
				for (const enabled of [true, false]) {
					cfgTaskShowResolvedModelBadge.override(Settings.instance, enabled);
					for (const width of [40, 120]) {
						const rows = render(sessions, width).split("\n");
						expect(rows.find(row => row.includes("LongWorker"))).toStartWith("  界├ ");
						expect(rows.find(row => row.includes("ShortWorker"))).toStartWith("  界界└ ");
						expect(rows.find(row => row.includes("ShortWorker"))).toContain(
							`${glyph("format.bracketLeft")}scout${glyph("format.bracketRight")}`,
						);
						expectFits(rows, width);
					}
				}
			} finally {
				vi.restoreAllMocks();
			}
		});

		it("preserves a legacy selector without inventing a thinking glyph", () => {
			const out = render([agent("LegacyWorker", { resolvedModel: "custom/model:high" })]);
			expect(out).toContain(`${symbol("status.running")} custom/model:high LegacyWorker`);
			expect(out).not.toContain(thinkingLevelGlyph(symbol, "high"));
		});
	});

	it("counts running agents and previews the raw assignment, not the rendered prompt", () => {
		const assignment = "Run the 512-rule corpus against the native build and report every mismatch";
		const out = render([
			agent("Corpus", { task: `Complete assignment thoroughly:\n\n${assignment}`, assignment }),
			described("Bench", "Benchmark the shared build"),
		]);
		expect(out).toContain("Subagents · 2 running");
		expect(out).toContain(`Corpus ${assignment}`);
		expect(out).toContain("Bench: Benchmark the shared build");
		expect(out).not.toContain("Complete assignment thoroughly");
	});

	it("strips terminal control sequences from the assignment preview", () => {
		const assignment = "\x1b]0;pwned\x07\x1b[2JAudit the corpus";
		const raw = renderRaw([agent("Corpus", { task: assignment, assignment })]).join("\n");
		expect(Bun.stripANSI(raw)).toContain("Audit the corpus");
		expect(raw).not.toContain("\x1b]0;");
		expect(raw).not.toContain("\x1b[2J");
	});

	it.each([
		["AuthLoader", "scout", "Refactor the auth flow", true],
		["AuthLoader", "scout", "AuthLoader", false],
		["AuthLoader-3", "scout", "AuthLoader", false],
		["AuthLoader-3", "scout", "authloader", false],
	])("shows %s's %s badge, description %s shown: %p", (id, role, description, shown) => {
		const out = render([described(id, description, { agent: role })]);
		expect(out).toMatch(new RegExp(`${id}.*${role}`));
		expect(out.includes(`: ${description}`)).toBe(shown);
	});

	it("hides the default task role badge", () => {
		const out = render([described("SchemaMigrator", "Migrate users", { agent: "task" })]);
		expect(out).toContain("SchemaMigrator: Migrate users");
		expect(out).not.toMatch(/SchemaMigrator.*task/);
	});

	it("only shows active subagents and clears once everything finished", () => {
		const sessions: ObservableSession[] = [
			{ id: "main", kind: "main", label: "Main Session", status: "active", lastUpdate: Date.now() },
			...(["completed", "failed", "aborted"] as const).map(status =>
				described(`Done-${status}`, "old work", { status }),
			),
		];
		expect(render(sessions)).toBe("");

		const out = render([...sessions, described("StillRunning", "live work")]);
		expect(out).toContain("StillRunning: live work");
		expect(out).not.toContain("Done-");
		expect(out).not.toContain("Main Session");
	});

	it.each([
		[{ description: "From progress" }, undefined, "Worker: From progress"],
		[{ task: "Investigate flaky CI on macOS" }, undefined, "Worker Investigate flaky CI on macOS"],
		[
			{ task: "Complete assignment thoroughly:\n\n# Target\nFiles: src/foo.ts" },
			undefined,
			"Complete assignment thoroughly: ↵ # Tar",
		],
		[undefined, "First line\n\nSecond line", "Worker: First line ↵ Second line"],
	])("falls back to progress snapshots and flattens multi-line text %#", (progress, description, expected) => {
		const out = render([agent("Worker", progress, description ? { description } : {})]);
		expect(out).toContain(expected);
		expect(out.split("\n").filter(line => line.includes("Worker"))).toHaveLength(1);
	});

	it("lists sync and detached spawns alike", () => {
		// Sync task spawns and eval `agent()` spawns (no detached flag) join the pinned jump list.
		const sessions = [
			described("SyncSpawn", "inline task work", { detached: false }),
			described("EvalSpawn", "eval cell work", { detached: undefined }),
			described("BackgroundSpawn", "detached work"),
		];
		const out = render(sessions);
		expect(out).toContain("SyncSpawn: inline task work");
		expect(out).toContain("EvalSpawn: eval cell work");
		expect(clickTargets(hudModel(sessions)).targets.slice(2, 5)).toEqual([
			"SyncSpawn",
			"EvalSpawn",
			"BackgroundSpawn",
		]);
	});

	it("threads the detached flag from lifecycle and progress payloads", () => {
		const { eventBus, registry } = busRegistry();
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle("Detached", 0, "background work", true));
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle("Inline", 1, "sync work"));
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload("FromProgress", 2, "background work", true));

		const out = render(registry.getSessions());
		expect(out).toContain("Detached: background work");
		expect(out).toContain("FromProgress: background work");
		expect(out).toContain("Inline: sync work");
	});

	it("renders a nested id under its parent and truncates long descriptions to the viewport", () => {
		const out = render([described("Anna.Bob", `start ${"x".repeat(300)} end`)], 60);
		const rows = out.split("\n");
		const parent = rows.findIndex(row => row.includes("Anna"));
		expect(parent).toBeGreaterThan(-1);
		expect(rows[parent + 1]).toContain("Bob:");
		expect(out).not.toContain("Anna>Bob");
		expect(out).not.toContain("end");
		expectFits(out.split("\n"), 60);
	});

	it("dedupes frames dual-published on the session bus and the shared bus", () => {
		const { eventBus, registry } = busRegistry();
		const kinds: string[] = [];
		registry.onChange(kind => kinds.push(kind));
		const payload = makeLifecycle("DualPublished", 0, "dual-published frame");
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload);
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload);
		expect(kinds).toEqual(["lifecycle"]);
		expect(registry.getActiveSubagentCount()).toBe(1);
		registry.dispose();
	});

	it("keeps subagent registry order stable while progress arrives out of order", () => {
		const { eventBus, registry } = busRegistry();
		const activeIds = () =>
			registry
				.getSessions()
				.filter(session => session.kind === "subagent" && session.status === "active")
				.map(session => session.id);
		const order = ["SelectorSurfaces", "BlastRadius", "VariantsSurvey"];
		for (const index of [1, 0, 2])
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle(order[index]!, index, "job"));
		expect(activeIds()).toEqual(order);

		for (const index of [2, 1])
			eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload(order[index]!, index, "job"));
		expect(activeIds()).toEqual(order);
	});

	it("collapses to three rows with an expander by default and renders every agent when expanded", () => {
		const active = Array.from({ length: 10 }, (_, index) => described(`Worker${index}`, `job ${index}`));

		const collapsed = render(active);
		expect(collapsed).toContain("Worker2: job 2");
		expect(collapsed).not.toContain("Worker3: job 3");
		expect(collapsed).toContain("7 more — expand");

		const expanded = screenOf(hudModel(active, { expanded: true })).join("\n");
		for (const session of active) expect(expanded).toContain(`${session.id}: ${session.description}`);
		expect(expanded).not.toContain("more running");
		expect(expanded).toContain("show less");
	});

	it.each<[number, boolean, number, "expand" | "collapse" | undefined]>([
		[0, false, 0, undefined],
		[3, false, 3, undefined],
		[3, true, 3, undefined],
		[4, false, 3, "expand"],
		[10, false, 3, "expand"],
		[5, true, 5, "collapse"],
		[10, true, 10, "collapse"],
	])("lays out %i agents (expanded %p) as %i rows with toggle %s", (count, expanded, items, toggle) => {
		expect(subagentLayout(count, expanded)).toEqual({ items, toggle });
	});

	it("maps item rows to session ids, chrome rows nowhere and the expander to the toggle", () => {
		const { rows, targets } = clickTargets(hudModel([agent("Alpha"), agent("Beta")]));
		expect(rows[2]).toContain("Alpha");
		expect(targets).toEqual([undefined, undefined, "Alpha", "Beta"]);

		const more = clickTargets(hudModel(["A", "B", "C", "D"].map(id => agent(id))));
		const expander = more.rows.findIndex(row => row.includes("more — expand"));
		expect(more.targets.slice(expander - 1, expander + 1)).toEqual(["C", "toggle"]);
	});

	describe("live preview", () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		it("shows the current tool call only when enabled, else the most recent finished one", () => {
			const sessions = [
				agent(
					"AuthLoader",
					{ currentTool: "read", currentToolArgs: "src/auth.ts:50-100" },
					{ description: "Refactoring the auth flow" },
				),
			];
			expect(render(sessions)).not.toContain("read: src/auth.ts:50-100");
			const out = render(sessions, 120, true);
			expect(out).toContain("AuthLoader: Refactoring the auth flow");
			expect(out).toContain("read: src/auth.ts:50-100");

			expect(
				preview({ recentTools: [{ tool: "grep", args: "renderSubagentHudLines", endMs: Date.now() }] }).join("\n"),
			).toContain("grep: renderSubagentHudLines");
		});

		it("follows the call the model is still writing until it runs, over the last finished one", () => {
			const writing = { kind: "call", tool: "write", args: "tests/test_norm.py", argsKey: "path" } as const;
			const row = (overrides: Partial<AgentProgress>) =>
				preview({
					recentTools: [{ tool: "edit", args: "src/norm.py", argsKey: "path", endMs: 1 }],
					...overrides,
				}).at(-1);
			// Not yet run, so not marked with how it ended.
			expect(row({ streaming: writing })).toEndWith(`${symbol("tree.hook")} write: tests/test_norm.py`);
			expect(row({ streaming: { ...writing, intent: "Write the norm test" } })).toContain(
				"write: Write the norm test",
			);
			expect(row({ currentTool: "bash", currentToolArgs: "bun test", streaming: writing })).toContain(
				"bash: bun test",
			);
			// Reasoning and prose are not calls: the row keeps the last one.
			expect(row({ streaming: { kind: "thinking" } })).toContain(`${symbol("status.success")} edit: src/norm.py`);
		});

		it.each([
			["a long-running call", { currentTool: "bash", currentToolArgs: "npm test" }, 120, "bash: npm test"],
			["a long detail", { currentTool: "read", currentToolArgs: "x".repeat(300) }, 60, "read: xxxxxxxx"],
			[
				"a very long tool name",
				{ currentTool: `mcp__tool_${"x".repeat(120)}`, currentToolArgs: "some detail" },
				40,
				"mcp__tool_",
			],
		])("keeps the elapsed marker for %s within the viewport", (_name, progress, columns, shown) => {
			const rows = preview({ ...progress, currentToolStartMs: Date.now() - 10_000 }, columns);
			expect(rows.find(line => line.includes(shown))).toMatch(/\d+s$/);
			expectFits(rows, columns);
		});

		it("shortens home paths in details and by path key, but keeps a literal search pattern as written", () => {
			// A fixed home: the detail is capped at 40 columns, which would cut the pattern under a long HOME.
			vi.spyOn(os, "homedir").mockReturnValue(path.join(path.sep, "home", "tester"));
			const homeFile = `${os.homedir()}/.ssh/config`;
			const out = preview({ currentTool: "read", currentToolArgs: `cat ${homeFile}` }).join("\n");
			expect(out).toContain("cat ~/.ssh/config");
			expect(out).not.toContain(os.homedir());

			const keyed = (currentToolArgsKey: string) =>
				render(
					[agent("Reader", { currentTool: "grep", currentToolArgs: homeFile, currentToolArgsKey })],
					200,
					true,
				);
			expect(keyed("path")).toContain("~/.ssh/config");
			expect(keyed("path")).not.toContain(os.homedir());
			expect(keyed("pattern")).toContain(homeFile);
		});

		it("marks the last completed call with how it ended while idle between calls", () => {
			const rowFor = (isError: boolean) =>
				preview({
					recentTools: [{ tool: "read", args: "a.ts", argsKey: "path", isError, endMs: Date.now() }],
				}).find(line => line.includes("read: a.ts"));
			expect(rowFor(false)).toContain(`${symbol("status.success")} read: a.ts`);
			expect(rowFor(true)).toContain(`${symbol("status.error")} read: a.ts`);
			expect(rowFor(false)).not.toContain(symbol("status.error"));
		});

		it("routes clicks on a preview row to its agent and keeps later rows and the expander aligned", () => {
			const sessions = ["Alpha", "Beta", "Gamma", "Delta"].map(id =>
				agent(id, { currentTool: "read", currentToolArgs: `${id}.ts` }),
			);
			const { rows, targets } = clickTargets(hudModel(sessions, { livePreview: true }));
			const targetOf = (text: string) => targets[rows.findIndex(row => row.includes(text))];
			expect(targetOf("Alpha.ts")).toBe("Alpha");
			expect(targetOf("Beta")).toBe("Beta");
			expect(targetOf("Gamma.ts")).toBe("Gamma");
			expect(targetOf("more — expand")).toBe("toggle");
		});

		it("labels a call with its own intent, never an earlier call's", () => {
			const out = render(
				[
					agent("Worker", {
						lastIntent: "Reading auth config",
						currentTool: "mcp__db_query",
						currentToolArgs: "SELECT 1",
						recentTools: [{ tool: "read", args: "auth.ts", intent: "Reading auth config", endMs: 1 }],
					}),
					agent("Between", {
						lastIntent: "Reading auth config",
						recentTools: [{ tool: "mcp__db_query", args: "SELECT 2", endMs: 2 }],
					}),
					agent("Intentful", {
						currentTool: "read",
						currentToolArgs: "auth.ts",
						currentToolIntent: "Checking the session cookie",
					}),
				],
				120,
				true,
			);
			expect(out).toContain("mcp__db_query: SELECT 1");
			expect(out).toContain("mcp__db_query: SELECT 2");
			expect(out).toContain("read: Checking the session cookie");
			expect(out).not.toContain("Reading auth config");
		});

		it("keeps the header and agent rows within the padded HUD width", () => {
			const sessions = [described(`Worker${"W".repeat(80)}`, "Every available column ".repeat(10))];
			for (const columns of [40, 60]) {
				// No wrapping: exactly the blank row, the header and one agent row.
				const rows = renderRaw(sessions, columns, true).map(row => Bun.stripANSI(row));
				expect(rows).toHaveLength(3);
				expectFits(rows, columns);
			}
		});
	});
});

describe("InteractiveMode subagent observer UI sync", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let eventBus: EventBus;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-subagent-observer-");
		await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides: { "startup.quiet": true } });
		authStorage = await AuthStorage.create(":memory:");
		const modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5")!;
		eventBus = new EventBus();
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({ "startup.quiet": true }),
			modelRegistry,
		});
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			eventBus,
			createModeTerminal({ columns: 120, rows: 40 }).frame,
		);
	});

	afterEach(async () => {
		// The terminal hand-back waits on a real timer.
		vi.useRealTimers();
		mode?.stop();
		await mode?.shell.stop();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		setSystemTime();
		vi.restoreAllMocks();
		setActiveTodoDescriptions([]);
		resetSettingsForTest();
	});

	/** Init the mode with fake timers. */
	async function start(): Promise<void> {
		await mode.init({ suppressWelcomeIntro: true });
		vi.useFakeTimers();
	}

	/** Let the observer UI coalesce window elapse. */
	async function settle(): Promise<void> {
		await Promise.resolve();
		vi.advanceTimersByTime(100);
		await Promise.resolve();
	}

	async function emitProgress(payload: SubagentProgressPayload): Promise<void> {
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, payload);
		await settle();
	}

	/** The pinned subagents HUD as the terminal draws it, its clock at the wall clock. */
	const hudText = (): string => screenOf(mode.hud.subagents).join("\n");
	const todoText = (): string[] => renderRows(() => TodoHud({ model: mode.hud.todo }));
	const checklistItems = (tree: DescribedNode | undefined) => {
		const all = (node: DescribedNode): DescribedNode[] => [node, ...(node.c ?? []).flatMap(all)];
		const checklist = tree && all(tree).find(node => node.k === "checklist");
		const phases = checklist?.p?.phases as { items: { text: string; status: string }[] }[] | undefined;
		return phases?.flatMap(phase => phase.items) ?? [];
	};

	it("coalesces a burst of progress observer changes into one HUD rebuild", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		const rebuild = vi.spyOn(mode.hud.subagents.entries, "set");
		vi.useFakeTimers();

		for (let index = 0; index < 6; index++) {
			eventBus.emit(
				TASK_SUBAGENT_PROGRESS_CHANNEL,
				makeProgressPayload(`BurstAgent${index}`, index, `Burst job ${index}`, true),
			);
		}
		await settle();

		const hud = hudText();
		expect(hud).toContain("BurstAgent2: Burst job 2");
		expect(hud).not.toContain("BurstAgent3: Burst job 3");
		expect(hud).toContain("3 more — expand");
		expect(rebuild).toHaveBeenCalledTimes(1);
	});

	it("does not repaint unchanged background progress after the HUD settles", async () => {
		await start();
		const payload = makeProgressPayload("Background", 0, "Compile", true);
		await emitProgress(payload);
		const settled = mode.hud.subagents.entries();
		for (let index = 0; index < 20; index++) {
			await emitProgress({ ...payload, progress: { ...payload.progress, durationMs: index + 1 } });
		}
		// Unchanged facts keep the same entries: nothing the HUD draws repaints.
		expect(mode.hud.subagents.entries()).toEqual(settled);
		await emitProgress(makeProgressPayload("Background", 0, "Link", true));
		expect(hudText()).toContain("Link");
	});

	it("updates native checklist matches outside the terminal TODO window", async () => {
		cfgDisplayPinnedAgents.override(session.settings, "off");
		await mode.init({ suppressWelcomeIntro: true });
		const lastStatus = () =>
			checklistItems(describeNode(() => resolveChildren(StatusHud({ model: mode.hud.status }))()[0])).at(-1)?.status;
		const tasks = [
			"Inspect inputs",
			"Design interface",
			"Implement parser",
			"Check output",
			"Document settings",
			"Verify deployment",
		];
		mode.setTodos(
			tasks.map((content, index) => ({
				name: `Phase ${index + 1}`,
				tasks: [{ content, status: "pending" as const }],
			})),
		);
		expect(lastStatus()).toBe("pending");
		vi.useFakeTimers();
		await emitProgress(makeProgressPayload("Reviewer", 0, "Unrelated work", true));
		const terminalRows = todoText();
		expect(terminalRows.join("\n")).not.toContain("Verify deployment");

		await emitProgress(makeProgressPayload("Reviewer", 0, "Verify deployment", true));
		expect(todoText()).toEqual(terminalRows);
		expect(lastStatus()).toBe("active");
	});

	it("lights the transcript todo card's matching task after the sticky HUD auto-cleared", async () => {
		cfgDisplayPinnedAgents.override(session.settings, "off");
		cfgTasksTodoClearDelay.override(session.settings, 0);
		await start();
		const target = "Verify transcript repaint";
		const contents = [...Array.from({ length: 10 }, (_, index) => `Inspect module ${index}`), target];
		const phasesWith = (status: "pending" | "completed"): TodoPhase[] => [
			{ name: "Review", tasks: contents.map(content => ({ content, status })) },
		];
		const closedPhases = phasesWith("completed");
		session.sessionManager.appendCustomEntry("user_todo_edit", { phases: closedPhases });
		session.setTodoPhases(closedPhases);
		mode.setTodos(closedPhases);
		vi.advanceTimersByTime(0);
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
		expect(todoText()).toEqual([]);
		// The built-in todo tool draws the card (this session mounts no tools of its own).
		vi.spyOn(session, "hasBuiltInTool").mockImplementation(name => name === "todo");
		const card = mode.presentToolCall({
			name: "todo",
			args: { op: "init" },
			tool: undefined,
			id: "todo-1",
			cwd: "/",
		});
		card.setArgsComplete("todo-1");
		card.updateResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { op: "init", phases: phasesWith("pending"), storage: "session" },
			},
			false,
			"todo-1",
		);
		const targetStatus = () =>
			checklistItems(describeNode(() => card.block.node)).find(item => item.text === target)?.status;

		expect(targetStatus()).toBe("pending");
		await emitProgress(makeProgressPayload("Reviewer", 0, "Unrelated work", true));
		expect(targetStatus()).toBe("pending");
		await emitProgress(makeProgressPayload("Reviewer", 0, target, true));
		expect(targetStatus()).toBe("active");
		expect(todoText()).toEqual([]);
		expect(hudText()).toBe("");
		await emitProgress(makeProgressPayload("Reviewer", 0, "Unrelated work", true));
		expect(targetStatus()).toBe("pending");
	});

	it("applies the setting over a clicked expand override", async () => {
		await start();
		for (let index = 0; index < 5; index++) {
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle(`Override${index}`, index, `job ${index}`));
		}
		await settle();

		// A click on the expander row.
		mode.hud.subagents.onToggle?.();
		expect(hudText()).toContain("Override4");

		mode.applyPinnedAgentsSetting();
		expect(hudText()).not.toContain("Override4");
		expect(hudText()).toContain("more — expand");
	});

	it("hides a pinned agent's model badge without waiting for another progress update", async () => {
		cfgTaskShowResolvedModelBadge.override(session.settings, true);
		await start();
		const payload = makeProgressPayload("Reviewer", 0, "Review", true);
		await emitProgress({ ...payload, progress: { ...payload.progress, resolvedModelIdentity: "provider/model" } });
		expect(hudText()).toContain("provider/model");

		cfgTaskShowResolvedModelBadge.override(session.settings, false);
		await Promise.resolve();
		expect(hudText()).not.toContain("provider/model");
		expect(hudText()).toContain("Reviewer");
	});

	it("advances a quiet call's elapsed marker from the terminal clock and drops it for an identical new call", async () => {
		cfgDisplaySubagentLivePreview.override(session.settings, true);
		await start();
		setSystemTime(1_000_000);
		const payload = makeProgressPayload("Sleeper", 0, "Run sleep", true);
		const running = { ...payload.progress, currentTool: "bash", currentToolArgs: "sleep 40" };
		await emitProgress({ ...payload, progress: { ...running, currentToolStartMs: 1_000_000 - 20_000 } });
		const entries = mode.hud.subagents.entries();
		expect(hudText()).toContain("bash: sleep 40 · 20.1s");

		vi.advanceTimersByTime(1_000);
		// The clock alone moves the marker, without rebuilding the HUD.
		expect(mode.hud.subagents.entries()).toBe(entries);
		expect(hudText()).toContain("bash: sleep 40 · 21.1s");

		await emitProgress({ ...payload, progress: { ...running, currentToolStartMs: Date.now(), toolCount: 2 } });
		expect(hudText()).toContain("bash: sleep 40");
		expect(hudText()).not.toContain("bash: sleep 40 ·");
		vi.advanceTimersByTime(6_000);
		expect(hudText()).toContain("bash: sleep 40 ·");

		cfgDisplaySubagentLivePreview.override(session.settings, false);
		await Promise.resolve();
		expect(hudText()).not.toContain("bash: sleep 40");
		expect(hudText()).toContain("Sleeper");
	});
});

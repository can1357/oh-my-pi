/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Native trees of the dock HUDs against what the old interactive mode
 * described for the same inputs (`native-fixtures.json`, captured from the
 * pi-tui describers before their removal), and against the old shapes for
 * the HUDs whose describers were private to the interactive mode (todo,
 * pills), written out here.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRoot, type JSXNode, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree, firstDiff } from "@oh-my-pi/pi-tui/testing/corpus";
import { setKeyHintPlatform } from "@oh-my-pi/pi-tui/theme/keys";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import {
	BackgroundCompactionModel,
	type ConsoleLine,
	HudPills,
	HudPillsModel,
	type JobLine,
	JobLines,
	JobLinesModel,
	ModelCycleModel,
	ModelCycleTrack,
	ProgressHud,
	ProgressHudModel,
	QueuedMessages,
	QueueModel,
	RetryHint,
	StatusHud,
	StatusHudModel,
	TodoHud,
	TodoHudModel,
	Tray,
	type TrayAgentItem,
	type TrayDoneItem,
	TrayModel,
	trayKey,
	WorkingRow,
	workingMessage,
	type WorkingSpec,
} from "../../../src/ui/dock";
import fixtures from "./native-fixtures.json";

const NOW = 1_700_000_000_000;
const env = staticEnvironment(loadThemeSync("dark"));
const realNow = Date.now;

beforeAll(() => {
	Date.now = () => NOW;
});
afterAll(() => {
	Date.now = realNow;
});

// Key hints draw macOS modifier glyphs (`⌥↑`) here on every host; Linux spells them out (`Alt+↑`).
beforeAll(() => setKeyHintPlatform("darwin"));
afterAll(() => setKeyHintPlatform(undefined));

/** A described node in the corpus form. */
interface DescribedNode {
	readonly k: string;
	readonly key?: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly DescribedNode[];
}

/** Build `factory` in a root, describe its first node (or the node `pick` selects), dispose. */
function described(factory: () => JSXNode, pick?: (root: UiNode) => UiNode): DescribedNode {
	return createRoot(dispose => {
		try {
			const [root] = resolveChildren(factory())();
			if (!root) throw new Error("built nothing");
			// describeTree returns the `{ k, key?, p?, c? }` form.
			const tree = describeTree(pick ? pick(root) : root, env) as DescribedNode;
			return tree;
		} finally {
			dispose();
		}
	});
}

function expectTree(expected: unknown, actual: unknown): void {
	expect(firstDiff(expected, actual)).toBeNull();
}

const working: WorkingSpec = {
	label: "Working…",
	startedAt: NOW - 1500,
	interruptKey: "escape",
};

describe("working row", () => {
	test.each(["classic", "disabled"] as const)("a label with icons keeps its words (shimmer %s)", shimmer => {
		const label = () => ({
			shown: "Waiting for AG 1, bg 2",
			words: "Waiting for 1 agent and 2 jobs",
			drawn: ["Waiting for ", { icon: "users" as const }, "1, ", { icon: "job" as const }, "2"],
		});
		const row = described(() => <WorkingRow spec={{ ...working, shimmer, label }} now={() => NOW} />);
		expect(row.p?.aria).toBe("Waiting for 1 agent and 2 jobs");
		expect(row.c?.find(node => node.key === "label")?.p).toMatchObject({
			spans: [{ t: "Waiting for AG 1, bg 2", s: "muted" }],
			text: "Waiting for 1 agent and 2 jobs",
			title: "Waiting for 1 agent and 2 jobs",
		});
		expect(workingMessage({ ...working, label }, NOW, key => key)).toBe("Waiting for AG 1, bg 2");
	});
	const cases: [keyof typeof fixtures, () => JSXNode][] = [
		["working", () => <WorkingRow spec={working} now={() => NOW} />],
		[
			"workingAccent",
			() => <WorkingRow spec={{ ...working, accent: { main: "#00b4ff", dim: "#0082b3" } }} now={() => NOW} />,
		],
		[
			"compaction",
			() => (
				<WorkingRow
					spec={{
						label: "Compacting context…",
						startedAt: NOW - 3000,
						variant: { kind: "compaction" },
						interruptKey: "escape",
					}}
					now={() => NOW}
				/>
			),
		],
		[
			"retry",
			() => (
				<WorkingRow
					spec={{
						label: "",
						startedAt: NOW - 1000,
						variant: { kind: "retry", attempt: 1, max: 3, delayMs: 4000, reason: "529 Overloaded" },
						interruptKey: "escape",
					}}
					now={() => NOW}
				/>
			),
		],
		[
			"noInterrupt",
			() => (
				<WorkingRow
					spec={{ label: "Compacting context…", startedAt: NOW, variant: { kind: "compaction" } }}
					now={() => NOW}
				/>
			),
		],
		["retryHint", () => <RetryHint retryKey="f5" />],
	];
	test.each(cases)("%s", (fixture, factory) => expectTree(fixtures[fixture], described(factory)));
});

test.each([
	[
		"queue",
		[
			{ kind: "steering", messages: ["also update the README"] },
			{ kind: "follow-up", messages: ["then summarize\nthe diff"] },
		],
	],
	["queueOne", [{ kind: "steering", messages: ["one"] }]],
] as const)("queued messages: %s", (fixture, groups) => {
	const model = new QueueModel();
	model.groups.set(groups.map(group => ({ ...group, messages: [...group.messages] })));
	expectTree(
		fixtures[fixture],
		described(() => <QueuedMessages model={model} />),
	);
});

test("queued secret atoms render as styled chips without exposing their reference token", () => {
	const model = new QueueModel();
	model.groups.set([{ kind: "steering", messages: [["use ", { type: "secret", id: "", ref: "opaque-token" }]] }]);
	const tree = described(() => <QueuedMessages model={model} />);
	const text = tree.c?.[0]?.c?.find(child => child.key === "text");
	expect(text?.p?.spans).toEqual([{ t: "use " }, { t: expect.any(String), s: "warning strong" }]);
	expect(JSON.stringify(tree)).not.toContain("opaque-token");
});

test("model cycle track", () => {
	const model = new ModelCycleModel();
	model.track.set({ segments: ["smol", "default", "slow"], active: 2 });
	expectTree(
		fixtures.track,
		described(() => <ModelCycleTrack model={model} />),
	);
});

describe("progress HUDs", () => {
	test("judgment batches", () => {
		const model = new ProgressHudModel(new BackgroundCompactionModel(), () => false);
		model.judgments.update({
			id: "b1",
			intent: "Grade answers",
			done: 3,
			total: 10,
			failed: 1,
			cost: 0.0312,
			running: true,
		});
		model.judgments.update({
			id: "b2",
			intent: "Rank",
			done: 0,
			total: 4,
			failed: 0,
			cost: 0,
			running: false,
		});
		expectTree(
			fixtures.judge,
			described(
				() => <ProgressHud model={model} />,
				root => root.children()[0]!,
			),
		);
	});
	test("downloads", async () => {
		const model = new ProgressHudModel(new BackgroundCompactionModel(), () => false);
		const downloads = model.downloads;
		downloads.update(
			{
				id: 1,
				label: "SmolLM2-135M",
				detail: "model.safetensors",
				loaded: 1_000_000,
				total: 4_000_000,
				state: "running",
			},
			NOW,
		);
		downloads.update({ id: 2, label: "yt-dlp", state: "running", unit: "steps" }, NOW);
		downloads.update({ id: 3, label: "mlx", state: "running" }, NOW);
		downloads.update({ id: 3, label: "mlx", state: "failed", error: "network  down" }, NOW + 200);
		await Bun.sleep(200);
		expectTree(
			fixtures.downloads,
			described(
				() => <ProgressHud model={model} />,
				root => root.children()[1]!,
			),
		);
		downloads.dispose();
	});
	test("background compaction beside a turn", () => {
		const background = new BackgroundCompactionModel();
		background.run.set({
			label: "Compacting context in the background",
			startedAt: NOW - 2000,
			interruptKey: "escape",
		});
		const model = new ProgressHudModel(background, () => true);
		expectTree(
			fixtures.compactionBeside,
			described(
				() => <ProgressHud model={model} />,
				root => root.children()[2]!,
			),
		);
	});
});

const agent: TrayAgentItem = {
	item: "agent",
	key: "agent:Anna",
	ref: "Anna",
	name: "Anna",
	status: "running",
	why: "",
	aria: "Anna, running",
	look: true,
	acted: NOW - 100,
	waiting: false,
	unread: 2,
	tool: "Edit",
	text: "greet.ts",
	added: 42,
	removed: 12,
	callFailed: false,
	type: "explore",
	model: "opus-4.5",
	tools: 6,
	stats: "22%",
	start: NOW - 65_000,
	duration: undefined,
	openable: true,
};
const done: TrayDoneItem = {
	item: "done",
	key: "done",
	ref: "done",
	name: "2 done",
	status: "done",
	aria: "2 finished agents",
	look: true,
	count: 3,
	names: "Bob, Cy",
	entries: [
		{
			id: "Bob",
			name: "Bob",
			status: "done",
			meta: "opus · 4m",
			line: "All good",
			openable: true,
		},
		{
			id: "Cy",
			name: "Cy",
			status: "failed",
			meta: "",
			line: "",
			openable: false,
		},
	],
};

describe("tray", () => {
	const model = new TrayModel();
	model.items.set([agent, done]);
	const child = (index: number) => (root: UiNode) => root.children()[index]!;
	const tray = () => <Tray model={model} now={() => NOW} />;
	test("agent card", () => expectTree(fixtures.trayAgent, described(tray, child(0))));
	test("done card", () => expectTree(fixtures.trayDone, described(tray, child(1))));
	test("peek at an agent", () => {
		model.peek.set("Anna");
		model.peekDetail.set({
			task: "Audit callers",
			tail: [
				{ tool: "read", text: "src/a.ts", state: "ok", age: undefined },
				{ tool: "grep", text: "greet(", state: "run", age: 6200 },
			],
		});
		expectTree(fixtures.peekAgent, described(tray, child(2)));
	});
	test("peek at the done card", () => {
		model.peek.set("done");
		model.peekDetail.set(undefined);
		expectTree(fixtures.peekDone, described(tray, child(2)));
	});
	test("a waiting agent's card says so and its dot holds still", () => {
		const waiting = new TrayModel();
		waiting.items.set([{ ...agent, waiting: true }, agent]);
		const tree = () => <Tray model={waiting} now={() => NOW} />;
		const [card, working] = [0, 1].map(index => described(tree, child(index)));
		const dot = (node: DescribedNode | undefined): unknown => node?.c?.[0]?.c?.[0]?.p?.spans;
		expect(card?.p).toMatchObject({ status: "running", waiting: true });
		expect(working?.p?.waiting).toBeUndefined();
		expect(dot(card)).toEqual([{ t: "●", s: "accent" }]);
		expect(dot(working)).toEqual([{ t: "●", s: "accent", fx: "pulse" }]);
	});
	test("root props", () => {
		model.peek.set(undefined);
		model.main.set("working");
		model.quiet.set(false);
		expect(described(tray).p).toEqual({ batch: true, hub: true, main: "working", role: "omp.tray" });
		model.items.set([]);
		expect(described(tray).p).toEqual({ hidden: true, hub: true, role: "omp.tray" });
	});
});

describe("todo", () => {
	const todo = new TodoHudModel();
	todo.phases.set([
		{
			name: "Investigate",
			tasks: [
				{ content: "Read greet.ts", status: "completed" },
				{ content: "List callers", status: "in_progress", notes: ["n1", "n2"] },
			],
		},
		{ name: "Change", tasks: [{ content: "Rename", status: "pending" }] },
	]);
	test("activity line with the checklist pill", () => {
		const status = new StatusHudModel(todo);
		status.row.set({ kind: "working", spec: working });
		const tree = described(() => <StatusHud model={status} />);
		const children = tree.c ?? [];
		expect(tree.k).toBe("row");
		expect(tree.p).toEqual({
			align: "center",
			gap: "sm",
			role: "omp.hud.activity",
		});
		expect(children.map(child => `${child.k}:${child.key}`)).toEqual(["col:status", "checklist:todo"]);
		expect(children[1]?.p).toEqual({
			mode: "hud",
			role: "omp.hud.todo",
			phases: [
				{
					id: "0",
					title: "I. Investigate",
					items: [
						{ id: "0.0", text: "Read greet.ts", status: "done" },
						{ id: "0.1", text: "List callers", status: "active", note: "n2" },
					],
				},
				{
					id: "1",
					title: "II. Change",
					items: [{ id: "1.0", text: "Rename", status: "pending" }],
				},
			],
		});
	});
	test("idle without a todo is the line emptied, without its role, and the same node once it shows", () => {
		const model = new StatusHudModel();
		const root = createRoot(dispose => ({ dispose, node: resolveChildren(<StatusHud model={model} />)()[0]! }));
		try {
			expect(describeTree(root.node, env)).toEqual({ k: "row", p: { align: "center", gap: "sm" } });
			model.row.set({ kind: "working", spec: working });
			// The node built idle is the line: the host keeps one element, and what it drew into it, as the line comes and goes.
			expect(describeTree(root.node, env)).toMatchObject({ k: "row", p: { role: "omp.hud.activity" } });
		} finally {
			root.dispose();
		}
	});
	test("fallback tree and bar", () => {
		expectTree(
			{
				k: "col",
				key: "todo",
				p: { role: "omp.hud.todo" },
				c: [
					{
						k: "row",
						p: { align: "center", gap: "sm" },
						c: [
							{ k: "text", p: { spans: [{ s: "accent strong", t: "TODO" }] } },
							{ k: "progress", p: { label: "1/3", value: 1 / 3 } },
						],
					},
					{
						k: "tree",
						p: {
							nodes: [
								{
									id: "0",
									label: [
										{ s: "accent strong", t: "I. Investigate" },
										{ s: "dim", t: " · 1/2" },
									],
									open: true,
									children: [
										{
											id: "0.0",
											label: [{ s: "success del", t: "Read greet.ts" }],
											icon: "check",
										},
										{
											id: "0.1",
											label: [
												{ s: "accent", t: "List callers" },
												{ s: "dim em", t: " +2" },
											],
											icon: "circle",
										},
									],
								},
								{
									id: "1",
									label: [
										{ s: "muted", t: "II. Change" },
										{ s: "dim", t: " · 0/1" },
									],
									open: false,
								},
							],
						},
					},
				],
			},
			described(() => <TodoHud model={todo} />),
		);
	});
});

describe("job lines", () => {
	const line = (id: string, extra: Partial<JobLine> = {}): JobLine => ({
		id,
		generation: 1,
		live: () => true,
		name: `${id} name`,
		label: `${id} label`,
		tail: `${id} tail`,
		start: NOW - 47_300,
		queued: false,
		holds: true,
		...extra,
	});
	const row = (id: string, age: number) => ({
		k: "row",
		key: trayKey(id),
		p: {
			actions: {
				click: `jobs.open=${id}`,
				menu: [
					{ id: `jobs.open=${id}`, label: "Show job details" },
					{ id: `jobs.cancel=1:${id}`, label: "Cancel job", danger: true },
				],
			},
			align: "center",
			aria: `${id} name, ${id} tail`,
			gap: "xs",
			ref: id,
			role: "omp.hud.job",
			status: "running",
		},
		c: [
			{ k: "text", key: "hook", p: { role: "omp.hud.job.hook", spans: [] } },
			{ k: "text", key: "dot", p: { role: "omp.hud.job.dot", spans: [] } },
			{
				k: "text",
				key: "name",
				p: {
					role: "omp.hud.job.name",
					shrink: 1,
					text: `${id} name`,
					title: `${id} label`,
					truncate: "end",
					wrap: "none",
				},
			},
			{
				k: "text",
				key: "tail",
				p: {
					grow: 1,
					role: "omp.hud.job.tail",
					shrink: 1,
					spans: [{ s: "dim", t: `${id} tail` }],
					truncate: "end",
					wrap: "none",
				},
			},
			{ k: "elapsed", key: "time", p: { age, format: "short", role: "omp.hud.job.time" } },
		],
	});

	test("running jobs under a working row, the rest counted", () => {
		const model = new JobLinesModel(() => "working");
		model.lines.set([line("a"), line("b", { start: NOW - 2000 }), line("c", { holds: false })]);
		expectTree(
			{
				k: "col",
				p: { role: "omp.hud.jobs" },
				c: [
					row("a", 47_300),
					row("b", 2000),
					{
						k: "row",
						key: "more",
						p: { actions: { click: "jobs.open" }, align: "center", gap: "xs", role: "omp.hud.job.more" },
						c: [
							{ k: "text", key: "hook", p: { role: "omp.hud.job.hook", spans: [] } },
							{ k: "text", p: { spans: [{ s: "dim", t: "+1 more" }], wrap: "none" } },
						],
					},
				],
			},
			described(() => <JobLines model={model} now={() => NOW} />),
		);
	});

	test("a menu pick cancels its job even when another line now occupies its position", () => {
		const model = new JobLinesModel();
		model.lines.set([line("building"), line("queued", { queued: true })]);
		model.onCancel = id => model.lines.set(model.lines().filter(job => job.id !== id));
		createRoot(dispose => {
			const root = resolveChildren(<JobLines model={model} />)()[0]!;
			model.lines.set([line("queued", { queued: true }), line("building")]);
			root.handlers.onAction?.("jobs.cancel", {
				type: "action",
				key: "",
				act: "jobs.cancel",
				value: "1:queued",
				mods: [],
			});
			expect(model.lines().map(job => job.id)).toEqual(["building"]);
			dispose();
		});
	});

	test("a menu left open cancels neither a later job under its id nor one that ended since the lines were drawn", () => {
		const model = new JobLinesModel();
		let running = true;
		const cancelled: string[] = [];
		model.onCancel = id => cancelled.push(id);
		model.lines.set([line("pool", { live: () => running })]);
		createRoot(dispose => {
			const root = resolveChildren(<JobLines model={model} />)()[0]!;
			const menu = root.children()[0]!.props() as { actions: { menu: { id: string }[] } };
			const act = menu.actions.menu.find(entry => entry.id.startsWith("jobs.cancel"))!.id;
			const pick = () => root.handlers.onAction?.(act, { type: "action", key: "", act, mods: [] });
			running = false;
			pick();
			model.lines.set([line("pool", { generation: 2 })]);
			pick();
			expect(cancelled).toEqual([]);
			model.lines.set([line("pool")]);
			pick();
			expect(cancelled).toEqual(["pool"]);
			dispose();
		});
	});

	test("a host that cannot draw job lines gets none, and gets them back when it can", () => {
		const model = new JobLinesModel(() => "working");
		model.lines.set([line("a")]);
		const root = createRoot(dispose => ({
			dispose,
			nodes: resolveChildren(<JobLines model={model} now={() => NOW} />),
		}));
		model.hosted.set(false);
		expect(root.nodes()).toEqual([]);
		model.hosted.set(true);
		expect(root.nodes()).toHaveLength(1);
		root.dispose();
	});

	test("a queued job's dot has its own role, and with no working row above nothing branches to the line", () => {
		const model = new JobLinesModel(() => "none");
		model.lines.set([line("a", { queued: true })]);
		const [queued] = described(() => <JobLines model={model} now={() => NOW} />).c ?? [];
		expect(queued?.p?.status).toBe("queued");
		expect(queued?.c?.map(node => node.key)).toEqual(["dot", "name", "tail", "time"]);
		expect(queued?.c?.[0]?.p?.role).toBe("omp.hud.job.dot.queued");
	});

	test("a minimized console leads the lines; a click shows it and its menu force-kills it", () => {
		const calls: string[] = [];
		const entry: ConsoleLine = {
			id: "console-1",
			command: "bun run dev",
			state: () => ({ tone: "warning", text: "running" }),
			start: NOW - 5000,
			show: () => calls.push("show"),
			kill: () => calls.push("kill"),
		};
		const consoles = signal<readonly ConsoleLine[]>([entry]);
		const model = new JobLinesModel(() => "working", consoles);
		model.lines.set([line("a")]);
		const tree = described(() => <JobLines model={model} now={() => NOW} />);
		const [first, second] = tree.c ?? [];
		expect(first?.p?.actions).toEqual({
			click: "console.show=console-1",
			menu: [
				{ id: "console.show=console-1", label: "Show console" },
				{ id: "console.kill=console-1", label: "Force kill", danger: true },
				{ id: "copy", hidden: true },
			],
		});
		expect(first?.c?.map(node => [node.key, node.p?.role])).toEqual([
			["hook", "omp.hud.job.hook"],
			["icon", "omp.hud.job.icon"],
			["name", "omp.hud.job.name"],
			["tail", "omp.hud.job.tail"],
			["time", "omp.hud.job.time"],
		]);
		expect(first?.c?.[3]?.p?.spans).toEqual([{ s: "dim", t: "running" }]);
		expect(second?.p?.ref).toBe("a");
		createRoot(dispose => {
			const root = resolveChildren(<JobLines model={model} />)()[0]!;
			for (const act of ["console.show", "console.kill"]) {
				root.handlers.onAction?.(act, { type: "action", key: "", act, value: "console-1", mods: [] });
			}
			dispose();
		});
		expect(calls).toEqual(["show", "kill"]);
		model.lines.set([]);
		expect(model.occupied()).toBe(true);
		consoles.set([]);
		expect(model.occupied()).toBe(false);
	});
});

describe("HUD pills", () => {
	test("agents and jobs counters", () => {
		const model = new HudPillsModel();
		model.agentsRunning.set(2);
		model.agentsInSession.set(3);
		model.jobsRunning.set(1);
		const segment = (key: string, aria: string, hint: string, icon: string, tone: string, count: string) => ({
			k: "row",
			key,
			p: {
				actions: { click: `${key}.open` },
				align: "center",
				aria,
				gap: "xs",
				role: "omp.hud.seg",
				title: `${aria}  ${hint}`,
			},
			c: [
				{ k: "icon", key: "icon", p: { name: icon, tone } },
				{ k: "text", key: "count", p: { spans: [{ s: "num", t: count }], wrap: "none" } },
			],
		});
		expectTree(
			{
				k: "row",
				p: { justify: "end", role: "omp.hud" },
				c: [
					{
						k: "row",
						key: "running",
						p: { align: "center", role: "omp.hud.pill" },
						c: [
							segment("agents", "2 agents running", "←←", "users", "accent", "2"),
							segment("jobs", "1 job running", "/jobs", "job", "warning", "1"),
						],
					},
				],
			},
			described(() => <HudPills model={model} />),
		);
	});
	test("idle agents keep a muted icon; nothing running hides the row; a tray host hides it", () => {
		const model = new HudPillsModel();
		model.agentsInSession.set(3);
		const segment = described(() => <HudPills model={model} />).c?.[0]?.c?.[0];
		expect(segment?.p).toEqual({
			actions: { click: "agents.open" },
			align: "center",
			aria: "No agents running · 3 in this session",
			gap: "xs",
			role: "omp.hud.seg",
			title: "No agents running · 3 in this session  ←←",
		});
		expect(segment?.c).toEqual([{ k: "icon", key: "icon", p: { name: "users", tone: "muted" } }]);
		model.agentsInSession.set(0);
		expect(described(() => <HudPills model={model} />)).toEqual({
			k: "row",
			p: { hidden: true, justify: "end", role: "omp.hud" },
		});
		model.trayHost.set(true);
		model.agentsRunning.set(1);
		expect(described(() => <HudPills model={model} />)).toEqual({
			k: "row",
			p: { hidden: true, justify: "end", role: "omp.hud" },
		});
	});
});

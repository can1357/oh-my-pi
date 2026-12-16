/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	type JobsPanelDetail,
	JobsPanel,
	type JobsPanelJob,
	type JobsPanelSnapshot,
	type JobsPanelSource,
} from "../../../../src/ui/overlays/pickers/jobs-panel";
import type { JobWidgetView } from "../../../../src/tools/details/job-widget";
import type { ShellStream } from "../../../../src/tools/shell-steps";
import { type Driver, keyFromRaw, nodeAtKeypath, pickerSuite } from "./harness";

// The capture's own clock (its cases ran in order: `jobs` moved it 1.5s for the rest).
const NOW = 1_900_000_000_000;

const modelEval: JobWidgetView = {
	title: "eval · tests passed per model",
	headline: { text: "71/90", label: "passed" },
	blocks: [
		{
			kind: "bars",
			label: "tests passed",
			max: 30,
			items: [
				{ label: "opus-4.5", value: 26, text: "26/30", tone: "success" },
				{ label: "gpt-5.1", value: 24, text: "24/30" },
				{ label: "gemini-3-pro", value: 21, text: "21/30", tone: "warning" },
			],
		},
	],
	state: "live",
	updatedAt: 1_700_000_001_000,
};

const JOBS: JobsPanelSnapshot = {
	rootId: "root",
	running: [
		{
			id: "task-1",
			type: "task",
			status: "running",
			label: "Audit credits",
			agentId: "CreditAudit",
			startTime: NOW - 5_000,
			ownerId: "root",
			intent: "Audit the credit ledger for drift",
			caption: "Reads every ledger row and compares totals; ends when all match.",
		},
		{ id: "bash-1", type: "bash", status: "running", label: "cargo test --workspace", startTime: NOW - 2_000 },
		{
			id: "bash-sub",
			type: "bash",
			status: "running",
			label: "ls -la /very/long/path/ünïcödé",
			startTime: NOW - 2_000,
			ownerId: "CreditAudit",
		},
	],
	recent: [
		{ id: "bash-2", type: "bash", status: "failed", label: "bun lint", startTime: NOW - 9_000, endTime: NOW - 8_000 },
		{
			id: "bash-3",
			type: "bash",
			status: "completed",
			label: "echo hi",
			startTime: NOW - 99_000,
			endTime: NOW - 98_000,
		},
	],
	agents: [{ id: "CreditAudit", parentId: "root" }],
};

const GROUPED_JOBS: JobsPanelSnapshot = {
	rootId: "root",
	agents: [
		{ id: "Verify", parentId: "root" },
		{ id: "Audit", parentId: "root" },
	],
	running: [
		{ id: "main", type: "bash", status: "running", label: "run suite", startTime: NOW - 10_000, ownerId: "root" },
		{ id: "verify", type: "bash", status: "running", label: "check diff", startTime: NOW - 7_000, ownerId: "Verify" },
		{
			id: "audit-1",
			type: "bash",
			status: "running",
			label: "read ledger",
			startTime: NOW - 2_000,
			ownerId: "Audit",
		},
		{
			id: "audit-2",
			type: "bash",
			status: "running",
			label: "sort ledger",
			startTime: NOW - 1_000,
			ownerId: "Audit",
		},
	],
	recent: [],
};

const TABS_PATH = "bar/tabs";

function withGroupedJobs(check: (root: UiNode, list: () => UiNode, cancelled: string[]) => void): void {
	createRoot(dispose => {
		try {
			const cancelled: string[] = [];
			const source: JobsPanelSource = {
				load: () => GROUPED_JOBS,
				inspect: () => undefined,
				cancel: id => void cancelled.push(id),
				close() {},
			};
			const [root] = resolveChildren(<JobsPanel source={source} selected="audit-2" now={() => NOW} />)();
			if (!root) throw new Error("missing jobs panel");
			const tabs = (): UiNode => {
				const node = nodeAtKeypath(root, TABS_PATH);
				if (!node) throw new Error("missing jobs tabs");
				return node;
			};
			check(root, tabs, cancelled);
		} finally {
			dispose();
		}
	});
}

test("moves selection across a painted heading and cancels a tab without selecting it", () => {
	withGroupedJobs((root, tabs, cancelled) => {
		const theme = currentTheme();
		const env = staticEnvironment(theme);
		const last = theme.symbols.symbol("tree.last");
		const groupRows = () => paintNode(env, root, 80).rows.slice(3, 7);
		expect(groupRows()).toEqual([
			`> ${last} running  bash 1.0s  sort ledger`,
			"  Verify",
			`  ${last} running  bash 7.0s  check diff`,
			"  running  bash 10.0s  run suite",
		]);

		bubbleKey([root], keyFromRaw("\x1b[B"));
		expect(groupRows()).toEqual([
			`  ${last} running  bash 1.0s  sort ledger`,
			"  Verify",
			`> ${last} running  bash 7.0s  check diff`,
			"  running  bash 10.0s  run suite",
		]);

		const strip = pathTo([root], tabs());
		bubbleEvent(strip, { type: "action", key: TABS_PATH, act: "close-tab", value: "main", mods: [] });
		expect(cancelled).toEqual(["main"]);
		expect(groupRows()[2]).toBe(`> ${last} running  bash 7.0s  check diff`);
		expect(bubbleEvent(strip, { type: "select", key: TABS_PATH, item: "main" })).toBe(true);
		expect(groupRows()[3]).toBe("> running  bash 10.0s  run suite");
		bubbleKey([root], keyFromRaw("x"));
		expect(cancelled).toEqual(["main", "main"]);
	});
});

test("follows the log a running command redirects into until its own output takes over or the user picks it", () => {
	createRoot(dispose => {
		try {
			const clock = signal(NOW);
			let own = { text: "", modified: undefined as number | undefined };
			let logModified = NOW - 100;
			const job: JobsPanelJob = {
				id: "e2e",
				type: "bash",
				status: "running",
				label: "just e2e >/tmp/e2e.log 2>&1",
				startTime: NOW - 5_000,
			};
			const log = (): ShellStream => ({
				id: "file:1",
				kind: "file",
				producer: "just e2e >/tmp/e2e.log 2>&1",
				consumer: "/tmp/e2e.log",
				node: "1:0:15",
				bytes: 14,
				open: true,
				modified: logModified,
				tail: () => "e2e: 3 passed\n",
			});
			const source: JobsPanelSource = {
				load: () => ({ running: [job], recent: [] }),
				inspect: () => ({
					command: job.label,
					pids: [7],
					output: own.text,
					outputModified: own.modified,
					streams: [log()],
				}),
				close() {},
			};
			const [root] = resolveChildren(<JobsPanel source={source} refresh={clock} now={() => clock()} />)();
			if (!root) throw new Error("missing jobs panel");
			const env = staticEnvironment(currentTheme());
			const painted = () => paintNode(env, root, 80).rows.join("\n");

			expect(painted()).toContain("e2e: 3 passed");

			// The run's own output flows: it leads until the log is written after it.
			own = { text: "rebuilding\n", modified: NOW + 1_000 };
			clock.set(NOW + 1_200);
			expect(painted()).toContain("rebuilding");
			expect(painted()).not.toContain("e2e: 3 passed");

			logModified = NOW + 2_000;
			clock.set(NOW + 3_000);
			expect(painted()).toContain("e2e: 3 passed");

			// Picking Output from the source menu holds it while the log keeps flowing.
			bubbleEvent([root], { type: "action", key: "", act: "source:out", mods: [] });
			logModified = NOW + 4_000;
			clock.set(NOW + 4_500);
			expect(painted()).toContain("rebuilding");
			expect(painted()).not.toContain("e2e: 3 passed");
		} finally {
			dispose();
		}
	});
});

const LONG_COMMAND = Array.from({ length: 40 }, (_, i) => `echo step ${i} && sleep 1`).join("\n");
const DETAILS: Record<string, JobsPanelDetail> = {
	"task-1": { cwd: "/work", pids: [], widget: modelEval },
	"bash-1": {
		command: LONG_COMMAND,
		cwd: "/work",
		pids: [41, 42],
		output: `${Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")}\n\n`,
	},
	"bash-2": { command: "bun lint", cwd: "/work", pids: [], exitCode: 1, output: "1 error\n", artifactId: "77" },
	"bash-3": { command: "echo hi", pids: [], exitCode: 0, output: "" },
	"bash-sub": { command: "ls\t-la", pids: [], output: "\x1b[31mred\x1b[0m\n" },
};

pickerSuite({
	dir: "overlays/jobs-panel",
	mount(caseName) {
		const clock = signal(caseName === "jobs" ? NOW : NOW + 1_500);
		const refresh = signal(0);
		let evicted = false;
		const load = (): JobsPanelSnapshot =>
			caseName === "empty" ? { running: [], recent: [] } : evicted ? { ...JOBS, recent: [] } : JOBS;
		const source: JobsPanelSource = {
			load,
			inspect: id => DETAILS[id],
			...(caseName === "read-only-selected" ? {} : { cancel() {} }),
			close() {},
		};
		const selected =
			caseName === "read-only-selected" ? "bash-sub" : caseName === "evicted-held" ? "bash-2" : undefined;
		const action =
			(act: string, key = "") =>
			(d: Driver) =>
				void d.emit({ type: "action", key, act, mods: [] });
		return {
			view: () => <JobsPanel source={source} selected={selected} refresh={refresh} now={() => clock()} />,
			focus: d => d.root,
			steps: {
				"select bash-2": d => void d.emit({ type: "select", key: TABS_PATH, item: "bash-2" }),
				"time +1.5s": () => {
					clock.set(clock() + 1_500);
				},
				follow: action("follow"),
				"source pick": action("source:output"),
				"select bash-1": d => void d.emit({ type: "select", key: TABS_PATH, item: "bash-1" }),
				cancel: d => d.press("x"),
				"command event": action("view:steps"),
				evict: () => {
					evicted = true;
					refresh.set(refresh() + 1);
				},
				down: d => d.press("\x1b[B"),
			},
		};
	},
});

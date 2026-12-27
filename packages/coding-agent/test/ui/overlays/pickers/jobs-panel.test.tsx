/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { createRoot, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { AsyncJobManager } from "../../../../src/async/job-manager";
import type { KeybindingsConfig } from "../../../../src/config/keybindings/config-file";
import { KeybindingsManager, setKeybindings } from "../../../../src/config/keybindings/keybindings";
import { asyncJobTree, cancelOwnedAsyncJob } from "../../../../src/session/async-job-views";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	JobsPanel,
	type JobsPanelJob,
	type JobsPanelSnapshot,
	type JobsPanelSource,
} from "../../../../src/ui/overlays/pickers/jobs-panel";
import type { ShellStream } from "../../../../src/tools/shell-steps";
import { keyGlyph } from "../../../../src/ui/styles/panels/common";
import { keyFromRaw, nodeAtKeypath } from "../harness";

// The capture's own clock (its cases ran in order: `jobs` moved it 1.5s for the rest).
const NOW = 1_900_000_000_000;

const GROUPED_JOBS: JobsPanelSnapshot = {
	rootId: "root",
	agents: [
		{ id: "Verify", parentId: "root" },
		{ id: "Audit", parentId: "root" },
	],
	running: [
		{
			id: "main",
			generation: 1,
			type: "bash",
			status: "running",
			label: "run suite",
			startTime: NOW - 10_000,
			ownerId: "root",
		},
		{
			id: "verify",
			generation: 2,
			type: "bash",
			status: "running",
			label: "check diff",
			startTime: NOW - 7_000,
			ownerId: "Verify",
		},
		{
			id: "audit-1",
			generation: 5,
			type: "bash",
			status: "running",
			label: "read ledger",
			startTime: NOW - 2_000,
			ownerId: "Audit",
		},
		{
			id: "audit-2",
			generation: 6,
			type: "bash",
			status: "running",
			label: "sort ledger",
			startTime: NOW - 1_000,
			ownerId: "Audit",
		},
	],
	recent: [],
};

/** The same jobs, all the sheet's own. */
const OWN_JOBS: JobsPanelSnapshot = {
	...GROUPED_JOBS,
	running: GROUPED_JOBS.running.map(job => ({ ...job, ownerId: "root" })),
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

test("moves selection across a painted heading and stops a tab, once confirmed, without selecting it", () => {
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
		expect(cancelled).toEqual([]);
		bubbleEvent([root], { type: "action", key: "confirm/question/stop-confirm", act: "stop-confirm", mods: [] });
		expect(cancelled).toEqual(["main"]);
		expect(groupRows()[2]).toBe(`> ${last} running  bash 7.0s  check diff`);
		expect(bubbleEvent(strip, { type: "select", key: TABS_PATH, item: "main" })).toBe(true);
		expect(groupRows()[3]).toBe("> running  bash 10.0s  run suite");
		cancelled.length = 0;
		const type = (...keys: string[]) => keys.forEach(key => bubbleKey([root], keyFromRaw(key)));
		const [DOWN, RIGHT, UP] = ["\x1b[B", "\x1b[C", "\x1b[A"];
		type("x", "\r");
		type("x", "x", "\r");
		type("x", DOWN, "x", "\r");
		type("x", RIGHT, UP, "\r");
		type("x", DOWN, "\x1b");
		expect(cancelled).toEqual([]);
		type("x", DOWN, "\r", "\r");
		expect(cancelled).toEqual(["main"]);
		expect(groupRows()[3]).toBe("> running  bash 10.0s  run suite");
	});
});

test("counts running work by icon in the terminal heading, by the ASCII set where a terminal has no icons", () => {
	withGroupedJobs(root => {
		for (const symbolPreset of ["ascii", "nerd"] as const) {
			const theme = loadThemeSync("dark", { symbolPreset });
			const icon = theme.symbols.symbol("icon.job");
			const heading = stripEscapes(paintNode(staticEnvironment(theme), root, 80).rows[0]!);
			expect(heading).toMatch(/^ Background jobs · .* running/);
			expect(heading).toContain(`${icon} `);
			expect(heading).not.toMatch(/\d (agents?|jobs?)\b/);
		}
	});
});

test("names the stop key in the terminal while the selected job can be stopped", () => {
	withGroupedJobs((root, _tabs, cancelled) => {
		const heading = () => paintNode(staticEnvironment(currentTheme()), root, 80).rows[0];
		expect(heading()).not.toContain("stop");
		const strip = pathTo([root], nodeAtKeypath(root, TABS_PATH)!);
		bubbleEvent(strip, { type: "select", key: TABS_PATH, item: "main" });
		expect(stripEscapes(heading()!)).toMatch(/running · x stop$/i);
		expect(cancelled).toEqual([]);
	});
});

test("asks which job to stop and keeps it running on Escape, a tab switch or once it settles", () => {
	createRoot(dispose => {
		try {
			const jobs = signal(OWN_JOBS);
			const cancelled: string[] = [];
			let closed = 0;
			const source: JobsPanelSource = {
				load: () => jobs(),
				inspect: () => undefined,
				cancel: id => void cancelled.push(id),
				close: () => void closed++,
			};
			const [root] = resolveChildren(<JobsPanel source={source} selected="main" now={() => NOW} />)();
			if (!root) throw new Error("missing jobs panel");
			const env = staticEnvironment(currentTheme());
			const asks = (title: string) => paintNode(env, root, 80).rows.some(row => row.includes(`Stop “${title}”?`));
			const strip = () => pathTo([root], nodeAtKeypath(root, TABS_PATH)!);
			const press = (value: string) =>
				bubbleEvent(strip(), { type: "action", key: TABS_PATH, act: "close-tab", value, mods: [] });

			press("verify");
			expect(asks("check diff")).toBe(true);
			bubbleKey([root], keyFromRaw("\x1b"));
			expect([asks("check diff"), closed]).toEqual([false, 0]);

			press("verify");
			bubbleEvent(strip(), { type: "select", key: TABS_PATH, item: "audit-1" });
			expect(asks("check diff")).toBe(false);

			press("verify");
			bubbleKey([root], keyFromRaw("\x1b[B"));
			jobs.set({ ...OWN_JOBS, running: OWN_JOBS.running.filter(job => job.id !== "verify") });
			expect(asks("check diff")).toBe(false);
			bubbleKey([root], keyFromRaw("\r"));
			expect(cancelled).toEqual([]);

			bubbleKey([root], keyFromRaw("\x1b"));
			expect(closed).toBe(1);
		} finally {
			dispose();
		}
	});
});

test("asks again, on Keep running, before stopping a later run of a job that settled while asked about", () => {
	createRoot(dispose => {
		try {
			const run = (startTime: number, generation: number): JobsPanelSnapshot => ({
				running: [
					{ id: "Scout", generation, type: "task", status: "running", label: "scan", startTime, ownerId: "root" },
				],
				recent: [],
				rootId: "root",
			});
			const jobs = signal(run(NOW - 9_000, 1));
			const cancelled: string[] = [];
			const source: JobsPanelSource = {
				load: () => jobs(),
				inspect: () => undefined,
				cancel: id => void cancelled.push(id),
				close() {},
			};
			const [root] = resolveChildren(<JobsPanel source={source} now={() => NOW} />)();
			if (!root) throw new Error("missing jobs panel");
			const env = staticEnvironment(currentTheme());
			const heading = () => stripEscapes(paintNode(env, root, 80).rows[0]!);
			const type = (...keys: string[]) => keys.forEach(key => bubbleKey([root], keyFromRaw(key)));
			const DOWN = "\x1b[B";

			// The job settles and its row goes before the answer; the same id then runs again.
			type("x", DOWN);
			expect(heading()).toContain("Stop “scan”?");
			jobs.set({ running: [], recent: [], rootId: "root" });
			expect(heading()).not.toContain("Stop “");
			jobs.set(run(NOW - 5_000, 2));
			expect(heading()).not.toContain("Stop “");
			type("\r");
			expect(cancelled).toEqual([]);

			// The next run replaces the asked one between two reads of the session.
			type("x", DOWN);
			jobs.set(run(NOW - 1_000, 3));
			expect(heading()).not.toContain("Stop “");
			type("\r");
			expect(cancelled).toEqual([]);

			type("x");
			expect(heading()).toMatch(/\[\S+ keep running\]/);
			type(DOWN, "\r");
			expect(cancelled).toEqual(["Scout"]);
		} finally {
			dispose();
		}
	});
});

test("names no home path in the stop question, the tab or its tooltip", () => {
	createRoot(dispose => {
		try {
			const label = `bun ${path.join(os.homedir(), "maple", "build.ts")}`;
			const source: JobsPanelSource = {
				load: () => ({ running: [{ ...OWN_JOBS.running[0]!, label }], recent: [], rootId: "root" }),
				inspect: () => ({ command: "bun build.ts", pids: [] }),
				cancel() {},
				close() {},
			};
			const [root] = resolveChildren(<JobsPanel source={source} now={() => NOW} />)();
			if (!root) throw new Error("missing jobs panel");
			bubbleKey([root], keyFromRaw("x"));
			const env = staticEnvironment(currentTheme());
			expect(paintNode(env, root, 80).rows[0]).toContain("~/maple/build.ts");
			expect(JSON.stringify(describeTree(root, env, 80))).not.toContain(os.homedir());
		} finally {
			dispose();
		}
	});
});

test("names no home path in the detail pane of a task job", () => {
	createRoot(dispose => {
		try {
			const label = `/tan fix ${path.join(os.homedir(), "maple", "build.ts")}`;
			const source: JobsPanelSource = {
				load: () => ({ running: [{ ...OWN_JOBS.running[0]!, type: "task", label }], recent: [], rootId: "root" }),
				inspect: () => undefined,
				cancel() {},
				close() {},
			};
			const [root] = resolveChildren(<JobsPanel source={source} now={() => NOW} />)();
			if (!root) throw new Error("missing jobs panel");
			const native = JSON.stringify(describeTree(root, staticEnvironment(currentTheme()), 80));
			// The window's detail pane, which the terminal does not draw, names the job in its text and its tooltip.
			expect(native).toContain('"text":"/tan fix ~/maple/build.ts"');
			expect(native).toContain('"title":"/tan fix ~/maple/build.ts"');
			expect(native).not.toContain(os.homedir());
		} finally {
			dispose();
		}
	});
});

test("shows the stop question for a job that started after the sheet opened empty", () => {
	createRoot(dispose => {
		try {
			const jobs = signal<JobsPanelSnapshot>({ running: [], recent: [] });
			const cancelled: string[] = [];
			const source: JobsPanelSource = {
				load: () => jobs(),
				inspect: () => undefined,
				cancel: id => void cancelled.push(id),
				close() {},
			};
			const [root] = resolveChildren(<JobsPanel source={source} now={() => NOW} />)();
			if (!root) throw new Error("missing jobs panel");
			jobs.set({
				running: [
					{
						id: "bg_1",
						generation: 1,
						type: "bash",
						status: "running",
						label: "run suite",
						startTime: NOW - 1_000,
					},
				],
				recent: [],
			});
			const strip = pathTo([root], nodeAtKeypath(root, TABS_PATH)!);
			bubbleEvent(strip, { type: "action", key: TABS_PATH, act: "close-tab", value: "bg_1", mods: [] });

			const placed = root.children().find(child => child.key()?.toString().startsWith("confirm-"));
			// The sheet may be scrolled down a long output: the question scrolls into view.
			expect(placed?.reveal()).toBe("nearest");
			const question = placed?.children()[0];
			expect(question?.children()[0]?.props()).toMatchObject({ spans: [{ t: "Stop “run suite”?" }] });
			expect(question?.children().map(child => child.key())).toEqual([undefined, "stop-cancel", "stop-confirm"]);
			expect(cancelled).toEqual([]);
		} finally {
			dispose();
		}
	});
});

test("never stops a job that took the asked one's id between two refreshes, even one started in the same millisecond", async () => {
	const manager = new AsyncJobManager({ retentionMs: 0 });
	const start = (gate: PromiseWithResolvers<string>): string =>
		manager.register("task", "scan", () => gate.promise, { id: "Scout", ownerId: "root", startTime: NOW });
	const gates = [Promise.withResolvers<string>(), Promise.withResolvers<string>()] as const;
	start(gates[0]);
	const root = createRoot(dispose => {
		const refresh = signal(0);
		const source: JobsPanelSource = {
			load: () => asyncJobTree(manager, "root"),
			inspect: () => undefined,
			cancel: id => void cancelOwnedAsyncJob(manager, "root", id),
			close() {},
		};
		const nodes = resolveChildren(<JobsPanel source={source} refresh={refresh} now={() => NOW} />)();
		return { dispose, refresh, nodes };
	});
	try {
		const type = (...keys: string[]) => keys.forEach(key => bubbleKey(root.nodes, keyFromRaw(key)));
		const heading = () => stripEscapes(paintNode(staticEnvironment(currentTheme()), root.nodes[0]!, 80).rows[0]!);
		type("x", "\x1b[B");
		expect(heading()).toContain("Stop “scan”?");

		const asked = manager.getJob("Scout")!;
		gates[0].resolve("done");
		await asked.promise;
		expect(start(gates[1])).toBe("Scout");
		type("\r");
		expect(manager.getJob("Scout")?.status).toBe("running");
		expect(heading()).not.toContain("Stop “");

		// Asked about after a refresh, the new run stops.
		root.refresh.set(1);
		type("x", "\x1b[B", "\r");
		expect(manager.getJob("Scout")?.status).toBe("cancelled");
	} finally {
		root.dispose();
		for (const gate of gates) gate.resolve("done");
		await manager.dispose();
	}
});

test.each<[string, KeybindingsConfig, string, string]>([
	["confirm unbound", { "tui.select.confirm": [] }, "x", "\r"],
	["confirm moved", { "tui.select.confirm": "ctrl+y" }, "\x19", "\r"],
])("the stop question names the key that answers it: %s", (_name, bindings, pick, dead) => {
	setKeybindings(KeybindingsManager.inMemory(bindings));
	try {
		withGroupedJobs((root, _tabs, cancelled) => {
			const theme = loadThemeSync("dark", { symbolPreset: "ascii" });
			const heading = () => stripEscapes(paintNode(staticEnvironment(theme), root, 80).rows[0]!);
			const type = (...keys: string[]) => keys.forEach(key => bubbleKey([root], keyFromRaw(key)));
			const strip = pathTo([root], nodeAtKeypath(root, TABS_PATH)!);
			bubbleEvent(strip, { type: "select", key: TABS_PATH, item: "main" });
			const named = keyGlyph(keyFromRaw(pick).id);

			type("x");
			expect(heading()).toContain(`[${named} keep running]`);
			type(dead);
			expect(heading()).toContain(`[${named} keep running]`);
			type(pick);
			expect(heading()).not.toContain("Stop “");
			expect(cancelled).toEqual([]);

			type("x", "\x1b[B");
			expect(heading()).toContain(`[${named} stop]`);
			type(dead);
			expect(cancelled).toEqual([]);
			type(pick);
			expect(cancelled).toEqual(["main"]);
		});
	} finally {
		setKeybindings(KeybindingsManager.inMemory());
	}
});

test("names the other keys that reach an answer when the arrows and cancel are unbound", () => {
	setKeybindings(KeybindingsManager.inMemory({ "tui.select.up": [], "tui.select.down": [], "tui.select.cancel": [] }));
	try {
		withGroupedJobs((root, _tabs, cancelled) => {
			const heading = () => stripEscapes(paintNode(staticEnvironment(currentTheme()), root, 80).rows[0]!);
			const type = (...keys: string[]) => keys.forEach(key => bubbleKey([root], keyFromRaw(key)));
			const strip = pathTo([root], nodeAtKeypath(root, TABS_PATH)!);
			bubbleEvent(strip, { type: "select", key: TABS_PATH, item: "main" });
			type("x");
			expect(heading()).toContain(`${keyGlyph("right")} stop`);
			type("\x1b[C");
			expect(heading()).toContain(`${keyGlyph("left")} keep running`);
			type("\x1b[D", "\r");
			expect(cancelled).toEqual([]);
		});
	} finally {
		setKeybindings(KeybindingsManager.inMemory());
	}
});

test("offers no stop for a subagent's job, which the sheet cannot cancel", () => {
	withGroupedJobs((root, tabs, cancelled) => {
		const env = staticEnvironment(currentTheme());
		const strip = JSON.stringify(describeTree(tabs(), env, 80));
		// Of the four jobs only the root's own, "run suite", has a stop control.
		expect([...strip.matchAll(/"close":"([^"]*)"/g)].map(match => match[1])).toEqual(["Stop job: run suite"]);

		// "audit-2", a subagent's job, is selected.
		bubbleKey([root], keyFromRaw("x"));
		expect(paintNode(env, root, 80).rows.join("\n")).not.toContain("Stop “");
		bubbleKey([root], keyFromRaw("\r"));
		expect(cancelled).toEqual([]);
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
				generation: 7,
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

import { expect, setSystemTime, test } from "bun:test";
import { createRoot, setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { PsBoard } from "../../../../src/cli/ps-model";
import type { ProcSpec, UnitScope, UnitSnapshot } from "../../../../src/daemon/daemon-types";
import type { PsTopHost } from "../../../../src/modes/view-model/apps/ps-top";
import { PsTop, PsTopModel } from "../../../../src/ui/apps/ps-top";
import { findNode } from "../../../../src/ui/node-tree";
import { paintAppRows } from "../harness";

setSystemTime(new Date(CORPUS_NOW));

const PROJECT: UnitScope = { kind: "project", dir: "/work/app" } as UnitScope;
const GLOBAL: UnitScope = { kind: "global" } as UnitScope;

function unit(
	key: string,
	scope: UnitScope,
	state: UnitSnapshot["state"] = "running",
	extra: Partial<UnitSnapshot> = {},
) {
	return {
		id: `u-${key}`,
		kind: "proc",
		scope,
		key,
		label: key,
		generation: "g1",
		state,
		pids: state === "running" ? [100] : [],
		createdAt: 0,
		startedAt: CORPUS_NOW - 65_000,
		restartCount: key === "web" ? 2 : 0,
		outputBytes: 0,
		leases: 1,
		policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		command: `run ${key} --flag ${"x".repeat(30)}`,
		cwd: "/work/app",
		supervised: true,
		...extra,
	} as UnitSnapshot;
}

interface Opts {
	empty?: boolean;
	failLogs?: boolean;
	failAct?: boolean;
	noDaemon?: boolean;
	rows: number;
}

function board(opts: Opts, all: boolean): PsBoard {
	return {
		daemon: opts.noDaemon ? undefined : { pid: 42, build: "test", startedAt: 0 },
		reports: opts.empty
			? []
			: [
					{
						scope: PROJECT,
						units: [
							unit("api", PROJECT),
							unit("web", PROJECT),
							unit("job", PROJECT, "exited", { exitCode: 143, exitReason: "signal" }),
						],
					},
					all ? { scope: GLOBAL, units: [] } : { scope: GLOBAL, units: [unit("tern", GLOBAL)] },
				],
	} as PsBoard;
}

function host(opts: Opts): PsTopHost {
	return {
		collectBoard: async all => board(opts, all),
		watch: () => () => {},
		act: async current => {
			if (opts.failAct) throw new Error("daemon refused");
			return current;
		},
		describe: async current => {
			const proc = {
				application: "run",
				args: [current.key],
				env: {},
				cwd: "/work/app",
				pty: current.key === "web",
			} as ProcSpec;
			return { unit: current, proc };
		},
		logs: async () => {
			if (opts.failLogs) throw new Error("no logs");
			return { text: "line 1\nline 2 日本語\n", terminalOutput: "", state: "running" };
		},
		close: () => {},
	};
}

test("the process board paints ASCII selection and info shortcuts", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const opts = { rows: 24 };
	const model = new PsTopModel(host(opts), { all: false, rows: () => opts.rows, onQuit: () => {} });
	model.board.set(board(opts, false));
	try {
		const rows = paintAppRows(() => PsTop({ model }), env, 130);
		expect(rows.find(row => row.includes("all scopes"))).toContain("Up/Down select · Enter info");
	} finally {
		model.dispose();
	}
});

test("X asks before it kills, and only a picked Kill kills the unit asked about", () => {
	const opts = { rows: 24 };
	const acts: string[] = [];
	let quits = 0;
	const recording: PsTopHost = {
		...host(opts),
		act: async (current, verb) => {
			acts.push(`${verb} ${current.key}`);
			return current;
		},
	};
	const model = new PsTopModel(recording, { all: false, rows: () => opts.rows, onQuit: () => void quits++ });
	model.board.set(board(opts, false));
	const type = (...keys: string[]) => keys.forEach(key => model.key(key));
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const screen = () => paintAppRows(() => PsTop({ model }), env, 130).join("\n");
	try {
		type("down", "x");
		expect(screen()).toContain("Kill web (pid 100)?");
		expect(screen()).toContain("[Enter cancel]  Down kill");
		type("enter");
		expect(screen()).not.toContain("Kill web");
		type("x", "x", "enter");
		type("x", "down", "x", "enter");
		type("x", "down", "up", "enter");
		type("x", "down", "escape");
		type("x", "s", "r", "q");
		expect([acts, quits]).toEqual([[], 0]);

		type("x", "down");
		expect(screen()).toContain("Up cancel  [Enter kill]");
		type("enter");
		expect(acts).toEqual(["kill web"]);

		type("s", "r");
		model.action("stop");
		model.action("restart");
		expect(acts.slice(1)).toEqual(["stop web", "restart web", "stop web", "restart web"]);
	} finally {
		model.dispose();
	}
});

test("natively, Kill stays a danger button while Enter would pick it", () => {
	const opts = { rows: 24 };
	const model = new PsTopModel(host(opts), { all: false, rows: () => opts.rows, onQuit: () => {} });
	model.board.set(board(opts, false));
	setNativeRenderingForTest(true);
	const { view, dispose } = createRoot(dispose => ({ view: PsTop({ model }) as UiNode, dispose }));
	try {
		model.key("x");
		model.key("down");
		expect(findNode(view, node => node.key() === "kill-confirm")?.props()).toMatchObject({
			keys: ["enter"],
			variant: "danger",
		});
		expect(findNode(view, node => node.key() === "kill-cancel")?.props()).not.toHaveProperty("variant", "primary");
	} finally {
		dispose();
		setNativeRenderingForTest(false);
		model.dispose();
	}
});

/** A monitor over one unit, `api`, whose state the test moves on; `acts` records what reached the daemon. */
function monitorApi(initial: Partial<UnitSnapshot>) {
	const opts = { rows: 24 };
	const acts: string[] = [];
	let api = unit("api", PROJECT, "running", initial);
	const model = new PsTopModel(
		{
			...host(opts),
			collectBoard: async () => ({ ...board(opts, false), reports: [{ scope: PROJECT, units: [api] }] }),
			act: async (current, verb) => {
				acts.push(`${verb} ${current.key}`);
				return current;
			},
		},
		{ all: false, rows: () => opts.rows, onQuit: () => {} },
	);
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	return {
		model,
		acts,
		screen: () => paintAppRows(() => PsTop({ model }), env, 130).join("\n"),
		update: (change: Partial<UnitSnapshot>) => {
			api = { ...api, ...change };
			return model.refresh();
		},
	};
}

test.each<[string, Partial<UnitSnapshot>, Partial<UnitSnapshot>]>([
	["ends", {}, { state: "exited", pids: [] }],
	["is relaunched", {}, { generation: "g2" }],
	["crashes and waits for its automatic restart", {}, { state: "restarting", pids: [] }],
	["crashes before its pid was seen", { state: "starting", pids: [] }, { state: "restarting" }],
	["is replaced within the same generation", {}, { pids: [101] }],
])("the kill question closes when its process %s", async (_name, initial, change) => {
	const { model, acts, screen, update } = monitorApi(initial);
	try {
		await update({});
		model.key("x");
		model.key("down");
		expect(screen()).toContain("Kill api");
		await update(change);
		expect(screen()).not.toContain("Kill api");
		model.key("enter");
		model.action("kill-confirm");
		expect(acts).toEqual([]);
	} finally {
		model.dispose();
	}
});

test("a kill question opened before the process has a pid stays for that process only", async () => {
	const { model, acts, screen, update } = monitorApi({ pids: [] });
	try {
		await update({});
		model.key("x");
		model.key("down");
		await update({ pids: [100] });
		expect(screen()).toContain("Kill api (pid 100)?");
		await update({ pids: [101] });
		expect(screen()).not.toContain("Kill api");
		model.action("kill-confirm");
		expect(acts).toEqual([]);
	} finally {
		model.dispose();
	}
});

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createAutoresearchExtension } from "@oh-my-pi/pi-coding-agent/autoresearch";
import {
	buildExperimentState,
	computeConfidence,
	findBestKeptMetric,
	reconstructControlState,
} from "@oh-my-pi/pi-coding-agent/autoresearch/state";
import {
	AutoresearchStorage,
	closeAllAutoresearchStorages,
	type OpenSessionParams,
} from "@oh-my-pi/pi-coding-agent/autoresearch/storage";
import type { ExperimentResult } from "@oh-my-pi/pi-coding-agent/autoresearch/tool-details";
import { findBaselineMetric, findBaselineRunNumber } from "@oh-my-pi/pi-coding-agent/autoresearch/results-data";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	RegisteredCommand,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { VcsGitRepo, VcsGitRepoInfo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

function makeTempDir(): TempDir {
	return TempDir.createSync("@pi-autoresearch-test-");
}

function runs(metrics: number[], overrides: Record<number, Partial<ExperimentResult>> = {}): ExperimentResult[] {
	return metrics.map((metric, i) => ({
		runNumber: i + 1,
		commit: "",
		metric,
		metrics: {},
		status: "keep",
		description: "",
		timestamp: 0,
		segment: 0,
		confidence: null,
		modifiedPaths: [],
		scopeDeviations: [],
		justification: null,
		flagged: false,
		flaggedReason: null,
		...overrides[i],
	}));
}

describe("autoresearch state math", () => {
	it("uses the first unflagged kept run per segment as its baseline", () => {
		const results = runs([70, 100, 80, 50], { 0: { flagged: true }, 3: { segment: 1 } });
		expect(findBaselineMetric(results, 0)).toBe(100);
		expect(findBaselineRunNumber(results, 0)).toBe(2);
		expect(findBaselineMetric(results, 1)).toBe(50);
	});

	it("selects the best unflagged result in either direction", () => {
		const results = runs([100, 60, 80], { 1: { flagged: true } });
		expect(findBestKeptMetric(results, 0, "lower")).toBe(80);
		expect(findBestKeptMetric(results, 0, "higher")).toBe(100);
	});

	it.each([
		[[10, 12], "too few runs"],
		[[10, 10, 10], "no variation"],
	] as const)("has no confidence for %j (%s)", metrics =>
		expect(computeConfidence(runs([...metrics]), 0, "lower")).toBeNull(),
	);

	it("excludes flagged runs from the noise floor", () => {
		const metrics = [100, 99, 98, 90];
		expect(computeConfidence(runs(metrics, { 1: { flagged: true } }), 0, "lower")).toBe(
			computeConfidence(runs([100, 98, 90]), 0, "lower"),
		);
		expect(computeConfidence(runs(metrics), 0, "lower")).not.toBe(computeConfidence(runs([100, 98, 90]), 0, "lower"));
	});
});

describe("AutoresearchStorage round-trip", () => {
	let dbDir: TempDir;

	beforeEach(() => {
		dbDir = makeTempDir();
	});

	afterEach(async () => {
		await Bun.sleep(0);
		await dbDir.remove().catch(() => {});
	});

	function openStorage(): AutoresearchStorage {
		return new AutoresearchStorage(dbDir.join("test.db"), dbDir.path());
	}

	function openSession(storage: AutoresearchStorage, overrides: Partial<OpenSessionParams> = {}) {
		return storage.openSession({
			name: "speed",
			goal: null,
			primaryMetric: "runtime_ms",
			metricUnit: "ms",
			direction: "lower",
			preferredCommand: null,
			branch: null,
			baselineCommit: null,
			maxIterations: null,
			scopePaths: [],
			offLimits: [],
			constraints: [],
			secondaryMetrics: [],
			...overrides,
		});
	}

	function insertRun(storage: AutoresearchStorage, sessionId: number, startedAt = 1) {
		return storage.insertRun({
			sessionId,
			segment: 0,
			command: "bun bench",
			logPath: `/tmp/run-${startedAt}.log`,
			preRunDirtyPaths: [],
			startedAt,
		});
	}

	it("persists sessions and exposes the active session", () => {
		const storage = openStorage();
		expect(storage.getActiveSession()).toBeNull();
		const session = openSession(storage, {
			goal: "make it fast",
			preferredCommand: "bun run bench",
			branch: "autoresearch/speed-20260501",
			baselineCommit: "abc1234",
			maxIterations: 25,
			scopePaths: ["src"],
			offLimits: ["test"],
			constraints: ["no api break"],
			secondaryMetrics: ["memory_mb"],
		});
		const active = storage.getActiveSession();
		expect(active?.id).toBe(session.id);
		expect(active?.name).toBe("speed");
		expect(active?.scopePaths).toEqual(["src"]);
		expect(active?.offLimits).toEqual(["test"]);
		expect(active?.secondaryMetrics).toEqual(["memory_mb"]);
		storage.close();
	});

	it("inserts a run, marks it completed, then logs and flags it", () => {
		const storage = openStorage();
		const session = openSession(storage);
		const inserted = insertRun(storage, session.id, 1000);
		expect(inserted.status).toBeNull();
		expect(storage.getPendingRun(session.id)?.id).toBe(inserted.id);

		const completed = storage.markRunCompleted({
			runId: inserted.id,
			completedAt: 5000,
			durationMs: 4000,
			exitCode: 0,
			timedOut: false,
			parsedPrimary: 42,
			parsedMetrics: { runtime_ms: 42, memory_mb: 12 },
			parsedAsi: { hypothesis: "first try" },
		});
		expect(completed.parsedPrimary).toBe(42);
		expect(completed.parsedMetrics).toEqual({ runtime_ms: 42, memory_mb: 12 });
		expect(completed.parsedAsi).toEqual({ hypothesis: "first try" });

		const logged = storage.markRunLogged({
			runId: inserted.id,
			status: "keep",
			description: "baseline",
			metric: 42,
			metrics: { memory_mb: 12 },
			asi: { hypothesis: "first try", learning: "ok" },
			commitHash: "cafef00d",
			confidence: null,
			modifiedPaths: ["src/foo.ts"],
			scopeDeviations: [],
			justification: null,
			loggedAt: 6000,
		});
		expect(logged.status).toBe("keep");
		expect(logged.metric).toBe(42);
		expect(logged.modifiedPaths).toEqual(["src/foo.ts"]);
		expect(storage.getPendingRun(session.id)).toBeNull();

		const flagged = storage.flagRun(inserted.id, "reward-hacked");
		expect(flagged.flagged).toBe(true);
		expect(flagged.flaggedReason).toBe("reward-hacked");
		storage.close();
	});

	it("bumps segment on the active session", () => {
		const storage = openStorage();
		const session = openSession(storage);
		expect(session.currentSegment).toBe(0);
		expect(storage.bumpSegment(session.id).currentSegment).toBe(1);
		expect(storage.bumpSegment(session.id).currentSegment).toBe(2);
		storage.close();
	});

	it("abandonPendingRuns marks pending rows abandoned and returns the count", () => {
		const storage = openStorage();
		const session = openSession(storage);
		const a = insertRun(storage, session.id);
		const b = insertRun(storage, session.id, 2);
		expect(storage.abandonPendingRuns(session.id)).toBe(2);
		expect(storage.getPendingRun(session.id)).toBeNull();
		expect(storage.getRunById(a.id)?.abandonedAt).not.toBeNull();
		expect(storage.getRunById(b.id)?.abandonedAt).not.toBeNull();
		// Idempotent — running again finds nothing pending
		expect(storage.abandonPendingRuns(session.id)).toBe(0);
		storage.close();
	});

	it("buildExperimentState rebuilds the dashboard view from DB rows", () => {
		const storage = openStorage();
		const session = openSession(storage, {
			goal: "fast",
			preferredCommand: "bun bench",
			branch: "autoresearch/foo",
			baselineCommit: "deadbeef",
			scopePaths: ["src"],
			secondaryMetrics: ["memory_mb"],
		});
		const run = insertRun(storage, session.id);
		storage.markRunCompleted({
			runId: run.id,
			completedAt: 100,
			durationMs: 99,
			exitCode: 0,
			timedOut: false,
			parsedPrimary: 50,
			parsedMetrics: { runtime_ms: 50, memory_mb: 5 },
			parsedAsi: null,
		});
		storage.markRunLogged({
			runId: run.id,
			status: "keep",
			description: "baseline",
			metric: 50,
			metrics: { memory_mb: 5 },
			asi: null,
			commitHash: "abc",
			confidence: null,
			modifiedPaths: [],
			scopeDeviations: [],
			justification: null,
			loggedAt: 200,
		});

		const refreshedSession = storage.getActiveSession();
		expect(refreshedSession).not.toBeNull();
		const state = buildExperimentState(refreshedSession!, storage.listLoggedRuns(session.id));
		expect(state.results).toHaveLength(1);
		expect(state.bestMetric).toBe(50);
		expect(state.metricName).toBe("runtime_ms");
		expect(state.notes).toBe("");
		expect(state.branch).toBe("autoresearch/foo");
		expect(state.baselineCommit).toBe("deadbeef");
		expect(state.scopePaths).toEqual(["src"]);
		storage.close();
	});

	it("storage round-trip preserves notes updates", () => {
		const storage = openStorage();
		const session = openSession(storage);
		storage.updateSession(session.id, { notes: "## Plan\n- step 1\n" });
		expect(storage.getSessionById(session.id)?.notes).toBe("## Plan\n- step 1\n");
		storage.close();
	});
});

describe("autoresearch control state", () => {
	it("treats the most recent control entry as authoritative", () => {
		const result = reconstructControlState([
			{ type: "custom", customType: "autoresearch-control", data: { mode: "on", goal: "x" } } as never,
			{ type: "custom", customType: "autoresearch-control", data: { mode: "off" } } as never,
		]);
		expect(result.autoresearchMode).toBe(false);
		expect(result.lastMode).toBe("off");
	});

	it("clears the goal when the latest mode is `clear`", () => {
		const result = reconstructControlState([
			{ type: "custom", customType: "autoresearch-control", data: { mode: "on", goal: "x" } } as never,
			{ type: "custom", customType: "autoresearch-control", data: { mode: "clear" } } as never,
		]);
		expect(result.goal).toBeNull();
		expect(result.lastMode).toBe("clear");
	});
});

function commandHarness(cwd: string, dirty = false) {
	let branch = "main";
	const sentMessages: string[] = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	const widgetUpdates: string[] = [];
	const handlers = new Set<string>();
	const commands = new Map<string, RegisteredCommand["handler"]>();
	const shortcuts = new Map<string, (ctx: ExtensionCommandContext) => Promise<void> | void>();
	const noop = () => {};

	const repoInfo: VcsGitRepoInfo = {
		commonDir: `${cwd}/.git`,
		gitDir: `${cwd}/.git`,
		gitEntryPath: `${cwd}/.git`,
		headPath: `${cwd}/.git/HEAD`,
		isReftable: false,
		repoRoot: cwd,
	};
	const repository = {
		checkoutNewBranch: async (name: string) => {
			branch = name;
		},
		currentBranch: async () => branch,
		info: () => repoInfo,
		prefixOf: () => "",
		refExists: async (ref: string) => ref === `refs/heads/${branch}`,
		statusPorcelain: async () => (dirty ? " M src/foo.ts\0" : ""),
	} as unknown as VcsGitRepo;
	vi.spyOn(vcs, "git").mockReturnValue(repository);
	vi.spyOn(vcs, "requireGit").mockReturnValue(repository);
	vi.spyOn(vcs, "gitInfo").mockReturnValue(repoInfo);
	vi.spyOn(vcs, "isPureJj").mockReturnValue(false);

	createAutoresearchExtension({
		appendEntry: noop,
		on: (event: string) => handlers.add(event),
		registerCommand: (name: string, command: RegisteredCommand) => commands.set(name, command.handler),
		registerShortcut: (
			key: string,
			{ handler }: { handler: (ctx: ExtensionCommandContext) => Promise<void> | void },
		) => shortcuts.set(key, handler),
		registerTool: noop,
		getActiveTools: () => [],
		setActiveTools: async () => {},
		sendUserMessage: (content: string) => sentMessages.push(content),
	} as unknown as ExtensionAPI);
	const ctx = {
		cwd,
		hasUI: true,
		sessionManager: { getSessionId: () => "session-1" },
		ui: {
			notify: (message: string, type?: string) => notifications.push({ message, type }),
			setWidget: (key: string) => widgetUpdates.push(key),
		},
	} as unknown as ExtensionCommandContext;
	return {
		invoke: (args = "") => commands.get("autoresearch")!(args, ctx),
		toggle: () => shortcuts.get("ctrl+x")!(ctx),
		branch: () => branch,
		sentMessages,
		notifications,
		widgetUpdates,
		handlers,
	};
}

describe("autoresearch slash command", () => {
	let dbDir: TempDir;
	beforeEach(() => {
		dbDir = TempDir.createSync("@pi-autoresearch-cmd-");
		process.env.OMP_AUTORESEARCH_DB_DIR = dbDir.path();
	});
	afterEach(() => {
		delete process.env.OMP_AUTORESEARCH_DB_DIR;
		closeAllAutoresearchStorages();
		dbDir.removeSync();
	});

	it("activates a bare command without prompting and lets Ctrl+X redraw before the first result", async () => {
		using dir = makeTempDir();
		const host = commandHarness(dir.path());
		await host.toggle();
		expect(host.notifications).toEqual([]);
		expect(host.widgetUpdates).toEqual([]);
		await host.invoke();
		expect(host.sentMessages).toEqual([]);
		expect(host.notifications).toContainEqual({
			type: "info",
			message: expect.stringContaining("Autoresearch enabled"),
		});
		host.notifications.length = 0;
		host.widgetUpdates.length = 0;
		await host.toggle();
		expect(host.notifications).toEqual([]);
		expect(host.widgetUpdates).toEqual(["autoresearch"]);
	});

	it("sends the argument as the user message and creates a slug branch", async () => {
		using dir = makeTempDir();
		const host = commandHarness(dir.path());
		await host.invoke("reduce benchmark variance");
		expect(host.sentMessages).toEqual(["reduce benchmark variance"]);
		expect(host.branch()).toMatch(/^autoresearch\/reduce-benchmark-variance-\d{8}$/);
	});

	it("reports a dirty worktree without checking out a branch or starting a turn", async () => {
		using dir = makeTempDir();
		const host = commandHarness(dir.path(), true);
		await host.invoke();
		expect(host.notifications).toEqual([{ type: "error", message: expect.stringContaining("dirty") }]);
		expect(host.branch()).toBe("main");
		expect(host.sentMessages).toEqual([]);
	});

	it("does not install autoresearch edit guards", () => {
		using dir = makeTempDir();
		expect(commandHarness(dir.path()).handlers.has("tool_call")).toBe(false);
	});
});

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type TextContent, type UserContentBlock, validateToolArguments } from "@oh-my-pi/pi-ai";
import { createAutoresearchExtension } from "@oh-my-pi/pi-coding-agent/autoresearch";
import { createSessionRuntime } from "@oh-my-pi/pi-coding-agent/autoresearch/state";
import { closeAllAutoresearchStorages, openAutoresearchStorage } from "@oh-my-pi/pi-coding-agent/autoresearch/storage";
import { createInitExperimentTool } from "@oh-my-pi/pi-coding-agent/autoresearch/tools/init-experiment";
import { createLogExperimentTool } from "@oh-my-pi/pi-coding-agent/autoresearch/tools/log-experiment";
import { createRunExperimentTool } from "@oh-my-pi/pi-coding-agent/autoresearch/tools/run-experiment";
import { createUpdateNotesTool } from "@oh-my-pi/pi-coding-agent/autoresearch/tools/update-notes";
import type { LogDetails, RunDetails } from "@oh-my-pi/pi-coding-agent/autoresearch/tool-details";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { type ReadonlySessionManager, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { createExtensionSession, disposeTestSessions } from "./helpers/t-agent-session-7";

function text(content: ReadonlyArray<UserContentBlock>): string {
	const block = content.find((c): c is TextContent => c.type === "text");
	if (!block) throw new Error("expected a text tool content block");
	return block.text;
}

// `git init` + a baseline commit costs ~75ms; copying a template repo per test costs ~1ms, and a
// real `.git` lets the tools resolve HEAD/branch from disk instead of spawning git fallbacks.
let templateRepo: TempDir;
let templateBranchRepo: TempDir;
let dbOverride: TempDir;

beforeAll(async () => {
	templateRepo = TempDir.createSync("pi-autoresearch-template-");
	await Bun.write(path.join(templateRepo.path(), "README.md"), "# baseline\n");
	// maintenance.auto/gc.auto off: a background `git maintenance run --auto` lock would race the copies.
	await $`git init --initial-branch=main && git config core.autocrlf false && git config core.fsmonitor false && git config maintenance.auto false && git config gc.auto 0 && git config user.email tester@example.com && git config user.name Tester && git add -A && git commit -m baseline`
		.cwd(templateRepo.path())
		.quiet();
	// Harness committed and already on an `autoresearch/*` branch: log_experiment's on-branch baseline.
	templateBranchRepo = TempDir.createSync("pi-autoresearch-template-branch-");
	fs.cpSync(templateRepo.path(), templateBranchRepo.path(), { recursive: true });
	await Bun.write(path.join(templateBranchRepo.path(), "autoresearch.sh"), "#!/usr/bin/env bash\necho METRIC m=1\n");
	await $`git add -A && git commit -m harness && git checkout -b autoresearch/base`
		.cwd(templateBranchRepo.path())
		.quiet();
});

afterAll(async () => {
	closeAllAutoresearchStorages();
	await Bun.sleep(0);
	await templateRepo.remove();
	await templateBranchRepo.remove();
});

beforeEach(() => {
	dbOverride = TempDir.createSync("pi-autoresearch-db-");
	process.env.OMP_AUTORESEARCH_DB_DIR = dbOverride.path();
});

afterEach(async () => {
	delete process.env.OMP_AUTORESEARCH_DB_DIR;
	closeAllAutoresearchStorages();
	await Bun.sleep(0);
	await dbOverride.remove().catch(() => {});
});

/** An independent copy of a template repo; `harness` writes `autoresearch.sh` with that body. */
async function repo(template: "main" | "branch", harness?: string): Promise<string> {
	const dir = TempDir.createSync("pi-autoresearch-tools-").path();
	fs.cpSync((template === "main" ? templateRepo : templateBranchRepo).path(), dir, { recursive: true });
	if (harness !== undefined) await Bun.write(path.join(dir, "autoresearch.sh"), `#!/usr/bin/env bash\n${harness}\n`);
	return dir;
}

async function write(dir: string, file: string, content: string): Promise<void> {
	fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
	await Bun.write(path.join(dir, file), content);
}

const git = async (dir: string, args: string[]) => (await $`git ${args}`.cwd(dir).text()).trim();

/** The four autoresearch tools over one runtime and context in `dir`. */
function tools(dir: string) {
	const runtime = createSessionRuntime();
	const dashboard = { clear() {}, requestRender() {}, showOverlay: async () => {}, updateWidget() {} };
	const pi = {
		appendEntry: () => {},
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		getActiveTools: () => [],
		setActiveTools: async () => {},
	} as unknown as ExtensionAPI;
	const deps = { dashboard, getRuntime: () => runtime, pi };
	const sessionManager: ReadonlySessionManager = SessionManager.inMemory(dir);
	const ctx = { cwd: dir, hasUI: false, sessionManager } as ExtensionContext;
	const init = createInitExperimentTool(deps);
	const run = createRunExperimentTool(deps);
	const log = createLogExperimentTool(deps);
	const notes = createUpdateNotesTool(deps);
	return {
		runtime,
		ctx,
		notesTool: notes,
		init: (params: typeof init.parameters.infer) => init.execute("call", params, undefined, undefined, ctx),
		run: (params: typeof run.parameters.infer = {}) => run.execute("call", params, undefined, undefined, ctx),
		log: async (params: typeof log.parameters.infer) => {
			const result = await log.execute("call", params, undefined, undefined, ctx);
			return { text: text(result.content), details: result.details as LogDetails };
		},
		notes: (params: typeof notes.parameters.infer) => notes.execute("call", params, undefined, undefined, ctx),
		/** Insert a completed-but-unlogged run into storage, as run_experiment would, without the subprocess. */
		async seedRun(preRunDirtyPaths: string[] = [], parsedPrimary = 1, metric = "m") {
			const storage = await openAutoresearchStorage(dir);
			const session = storage.getActiveSession()!;
			const now = Date.now();
			const { id } = storage.insertRun({
				sessionId: session.id,
				segment: session.currentSegment,
				command: "bash autoresearch.sh",
				startedAt: now,
				logPath: "",
				preRunDirtyPaths,
			});
			storage.markRunCompleted({
				runId: id,
				completedAt: now + 1,
				durationMs: 1,
				exitCode: 0,
				timedOut: false,
				parsedPrimary,
				parsedMetrics: { [metric]: parsedPrimary },
				parsedAsi: null,
			});
			return { storage, session };
		},
	};
}

describe("the experiment loop at agent_end", () => {
	afterEach(disposeTestSessions);

	// If this regresses, a background result that waits for its turn ends the loop as if the user had written.
	it.each([
		["goes on beside a background result that waits for its turn", false, ["autoresearch-resume"]],
		["gives way to queued input", true, []],
	] as const)("%s", async (_name, queued, sent) => {
		const dir = await repo("branch");
		const loop = tools(dir);
		await loop.init({ name: "speed", goal: "make x fast", primary_metric: "m", scope_paths: ["src"] });
		await loop.seedRun();
		const sessionManager = SessionManager.inMemory(dir);
		sessionManager.appendCustomEntry("autoresearch-control", { mode: "on", goal: "make x fast" });
		const { session } = await createExtensionSession(createAutoresearchExtension, {
			sessionManager,
			mock: { handler: () => ({ content: ["next experiment"] }) },
		});
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		const runner = session.extensionRunner!;
		await runner.emit({ type: "session_start" });

		// A background result waits for the turn the idle flush starts; queued input may wait beside it.
		const result = (): CustomMessage => ({
			role: "custom",
			customType: "background-result",
			content: "built",
			display: false,
			timestamp: Date.now(),
		});
		session.yieldQueue.register("background-result", { build: result });
		session.yieldQueue.enqueue("background-result", {});
		if (queued) session.agent.followUp({ role: "user", content: "stop there", timestamp: Date.now() });
		expect({ pending: session.hasPendingMessages, queued: session.queuedMessageCount > 0 }).toEqual({
			pending: true,
			queued,
		});

		const sends = spyOn(session, "sendCustomMessage").mockResolvedValue(false);
		await runner.emit({ type: "agent_end", messages: [] });
		expect(sends.mock.calls.map(([message]) => (typeof message === "string" ? message : message.customType))).toEqual(
			[...sent],
		);
		await session.waitForIdle();
	});
});

describe("init_experiment", () => {
	it("opens a new session and persists scope and metric metadata", async () => {
		const dir = await repo("main", "echo METRIC m=1");
		const result = await tools(dir).init({
			name: "speed",
			goal: "make x fast",
			primary_metric: "runtime_ms",
			metric_unit: "ms",
			direction: "lower",
			scope_paths: ["src", "src/foo"],
			off_limits: ["test"],
			secondary_metrics: ["memory_mb"],
			constraints: ["no api break"],
			max_iterations: 50,
		});
		expect(text(result.content)).toContain("Started session");
		expect(result.details).toMatchObject({ createdSession: true, bumpedSegment: false });
		const session = (await openAutoresearchStorage(dir)).getActiveSession();
		expect(session).toMatchObject({
			primaryMetric: "runtime_ms",
			scopePaths: ["src", "src/foo"],
			offLimits: ["test"],
			secondaryMetrics: ["memory_mb"],
			maxIterations: 50,
		});
	});

	it("updates fields on re-init, bumping the segment only with new_segment", async () => {
		const t = tools(await repo("main", "echo METRIC m=1"));
		await t.init({ name: "a", primary_metric: "ms", scope_paths: ["src"] });
		const second = await t.init({ name: "a", primary_metric: "ms", scope_paths: ["src", "lib"], goal: "v2" });
		expect(second.details).toMatchObject({ createdSession: false, bumpedSegment: false });
		expect(second.details?.state).toMatchObject({ scopePaths: ["src", "lib"], goal: "v2", currentSegment: 0 });
		const third = await t.init({ name: "a", primary_metric: "ms", new_segment: true });
		expect(third.details?.bumpedSegment).toBe(true);
		expect(third.details?.state.currentSegment).toBe(1);
	});

	it("rejects when autoresearch.sh is missing on first init", async () => {
		const dir = await repo("main");
		const result = await tools(dir).init({ name: "x", primary_metric: "m" });
		expect(text(result.content)).toContain("autoresearch.sh");
		expect((await openAutoresearchStorage(dir)).getActiveSession()).toBeNull();
	});

	it("auto-commits pending harness changes only on an autoresearch branch", async () => {
		const onBranch = await repo("main");
		const baseline = await git(onBranch, ["rev-parse", "HEAD"]);
		await git(onBranch, ["checkout", "-b", "autoresearch/setup-test"]);
		await write(onBranch, "autoresearch.sh", "#!/usr/bin/env bash\necho METRIC m=1\n");
		const committed = await tools(onBranch).init({ name: "x", primary_metric: "m", goal: "speed" });
		const head = await vcs.requireGit(onBranch).headSha();
		expect(committed.details?.harnessCommitted).toBe(true);
		expect(head).not.toBe(baseline);
		expect(committed.details?.baselineCommit).toBe(head);
		expect(await git(onBranch, ["status", "--porcelain"])).toBe("");
		expect(await git(onBranch, ["log", "-1", "--pretty=%B"])).toContain("autoresearch: harness setup");

		const offBranch = await repo("main", "echo METRIC m=1");
		const skipped = await tools(offBranch).init({ name: "x", primary_metric: "m" });
		expect(skipped.details?.harnessCommitted).toBe(false);
		expect(await vcs.requireGit(offBranch).headSha()).toBe(baseline);
		expect(fs.existsSync(path.join(offBranch, "autoresearch.sh"))).toBe(true);
	});
});

describe("run_experiment", () => {
	it("rejects when no session is active", async () => {
		const result = await tools(await repo("main")).run();
		expect(text(result.content)).toContain("no active autoresearch session");
	});

	it("parses METRIC/ASI and stores a run", async () => {
		const dir = await repo(
			"main",
			'echo METRIC runtime_ms=42; echo METRIC memory_mb=12; echo "ASI session=$PI_SESSION_ID"',
		);
		const t = tools(dir);
		await t.init({ name: "speed", primary_metric: "runtime_ms", metric_unit: "ms" });
		const details = (await t.run({ timeout_seconds: 5 })).details as RunDetails;
		expect(details).toMatchObject({
			parsedPrimary: 42,
			parsedMetrics: { runtime_ms: 42, memory_mb: 12 },
			parsedAsi: { session: t.ctx.sessionManager.getSessionId() },
			passed: true,
			command: "bash autoresearch.sh",
		});
		expect(fs.existsSync(details.benchmarkLogPath)).toBe(true);
		const storage = await openAutoresearchStorage(dir);
		const runs = storage.listRuns(storage.getActiveSession()!.id);
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({ parsedPrimary: 42, status: null });
	});

	it("abandons a prior pending run instead of blocking", async () => {
		const t = tools(await repo("main", "echo METRIC m=1"));
		await t.init({ name: "x", primary_metric: "m" });
		await t.seedRun();
		const details = (await t.run()).details as RunDetails;
		expect(details.abandonedPriorRun).not.toBeNull();
		expect(details.runNumber).not.toBe(details.abandonedPriorRun);
	});
});

describe("log_experiment", () => {
	/** A session scoped to `src` with `forbidden` off limits, and one pending run at runtime_ms=10. */
	async function setupRun() {
		const dir = await repo("main", "echo METRIC runtime_ms=10");
		const t = tools(dir);
		await t.init({
			name: "speed",
			primary_metric: "runtime_ms",
			metric_unit: "ms",
			scope_paths: ["src"],
			off_limits: ["forbidden"],
		});
		const seeded = await t.seedRun(["autoresearch.sh"], 10, "runtime_ms");
		return { dir, t, ...seeded };
	}

	it("rejects when no pending run exists", async () => {
		const t = tools(await repo("main", "echo METRIC m=1"));
		await t.init({ name: "x", primary_metric: "m" });
		expect((await t.log({ metric: 1, status: "keep", description: "x" })).text).toContain("no pending run");
	});

	it("stores keep with metric and updates baseline", async () => {
		const { t } = await setupRun();
		const { details } = await t.log({ metric: 10, status: "keep", description: "baseline" });
		expect(details.state.bestMetric).toBe(10);
		expect(t.runtime.state.bestMetric).toBe(10);
	});

	it("flags scope deviations, warning when unjustified and recording a justification", async () => {
		const first = await setupRun();
		await write(first.dir, "forbidden/x.ts", "export const v = 1;\n");
		const unjustified = await first.t.log({ metric: 10, status: "keep", description: "wrote forbidden" });
		expect(unjustified.details.scopeDeviations.length).toBeGreaterThan(0);
		expect(unjustified.details.justification).toBeNull();
		expect(unjustified.text).toContain("unjustified");

		const second = await setupRun();
		await write(second.dir, "forbidden/x.ts", "export const v = 1;\n");
		const justification = "this file moved into scope";
		const justified = await second.t.log({
			metric: 10,
			status: "keep",
			description: "wrote forbidden",
			justification,
		});
		expect(justified.details.scopeDeviations.length).toBeGreaterThan(0);
		expect(justified.details.justification).toBe(justification);
	});

	it("flags previously logged runs via flag_runs", async () => {
		const { t, storage, session } = await setupRun();
		await t.log({ metric: 10, status: "keep", description: "baseline" });
		const firstId = storage.listLoggedRuns(session.id)[0]!.id;
		await t.seedRun([], 8, "runtime_ms");
		const { details } = await t.log({
			metric: 8,
			status: "keep",
			description: "improved",
			flag_runs: [{ run_id: firstId, reason: "reward-hacked" }],
		});
		expect(details.flaggedRuns).toEqual([{ runId: firstId, reason: "reward-hacked" }]);
		const flagged = storage.listLoggedRuns(session.id).find(r => r.id === firstId);
		expect(flagged).toMatchObject({ flagged: true, flaggedReason: "reward-hacked" });
	});

	it("on a non-autoresearch branch, discard reverts only run-modified files", async () => {
		const dir = await repo("main", "echo METRIC m=1");
		await write(dir, "src/edit-me.ts", "export const v = 1;\n");
		await $`git add -A && git commit -m seed`.cwd(dir).quiet();
		const t = tools(dir);
		await t.init({ name: "x", primary_metric: "m", scope_paths: ["src"] });
		// Dirty before the run, so revert leaves it alone.
		await write(dir, "preexisting.txt", "leave me\n");
		await t.run();
		await write(dir, "src/edit-me.ts", "export const v = 2;\n");
		await write(dir, "src/new.ts", "export const NEW = true;\n");
		await t.log({ metric: 12, status: "discard", description: "regress" });
		expect(fs.readFileSync(path.join(dir, "preexisting.txt"), "utf8")).toBe("leave me\n");
		expect(fs.existsSync(path.join(dir, "src", "new.ts"))).toBe(false);
		expect(fs.readFileSync(path.join(dir, "src", "edit-me.ts"), "utf8")).toBe("export const v = 1;\n");
	});

	it("on an autoresearch branch, discard reverts uncommitted changes but preserves prior commits", async () => {
		const dir = await repo("branch");
		const t = tools(dir);
		await t.init({ name: "x", primary_metric: "m" });
		await write(dir, "src/kept.ts", "export const v = 1;\n");
		await $`git add -A && git commit -m "kept iteration"`.cwd(dir).quiet();
		const headBefore = await vcs.requireGit(dir).headSha();
		await t.seedRun();
		await write(dir, "src/kept.ts", "export const v = 999;\n");
		await write(dir, "scratch.ts", "// junk\n");
		await t.log({ metric: 12, status: "discard", description: "regress" });
		expect(await vcs.requireGit(dir).headSha()).toBe(headBefore);
		expect(fs.readFileSync(path.join(dir, "src", "kept.ts"), "utf8")).toBe("export const v = 1;\n");
		expect(fs.existsSync(path.join(dir, "scratch.ts"))).toBe(false);
		expect((await vcs.requireGit(dir).statusPorcelain({})).trim()).toBe("");
	});

	it("on an autoresearch branch, keep commits files dirty before run_experiment and flags off-scope ones", async () => {
		const dir = await repo("branch");
		await write(dir, "src/store.ts", "export const v = 1;\n");
		await $`git add -A && git commit -m seed`.cwd(dir).quiet();
		const t = tools(dir);
		await t.init({ name: "x", primary_metric: "m", scope_paths: ["src"], off_limits: ["forbidden"] });
		await write(dir, "src/store.ts", "export const v = 2;\n");
		await write(dir, "forbidden/x.ts", "export const v = 1;\n");
		await t.seedRun();
		const { details } = await t.log({ metric: 42, status: "keep", description: "improvement" });
		expect(details.experiment.modifiedPaths).toContain("src/store.ts");
		expect(details.scopeDeviations).toContain("forbidden/x.ts");
		expect((await vcs.requireGit(dir).statusPorcelain({})).trim()).toBe("");
		expect(await git(dir, ["log", "-1", "--pretty=%B"])).toContain("improvement");
	});
});

describe("update_notes", () => {
	async function setupNotes() {
		const t = tools(await repo("main", "echo METRIC m=1"));
		await t.init({ name: "x", primary_metric: "m" });
		return t;
	}

	it("replaces session notes, appends ideas, and rejects blank ideas", async () => {
		const t = await setupNotes();
		await t.notes({ body: "## Plan\n- step one\n" });
		expect(t.runtime.state.notes).toContain("step one");

		const validated = validateToolArguments(t.notesTool, {
			type: "toolCall",
			id: "n2",
			name: t.notesTool.name,
			arguments: { append_idea: "try caching" },
		}) as typeof t.notesTool.parameters.infer;
		const appended = "## Plan\n- step one\n\n## Ideas\n- try caching\n";
		expect((await t.notes(validated)).details?.notes).toBe(appended);
		expect(t.runtime.state.notes).toBe(appended);

		expect(text((await t.notes({ append_idea: "   " })).content)).toContain("Error:");
		expect(t.runtime.state.notes).toBe(appended);

		const replaced = await t.notes({ body: "## Replacement\n", append_idea: "   " });
		expect(text(replaced.content)).toContain("Notes updated");
		expect(replaced.details?.notes).toBe("## Replacement\n");
		expect(t.runtime.state.notes).toBe("## Replacement\n");
	});

	it.each([
		[
			"creates an Ideas section when only a similarly named heading exists",
			"## Plan\n- step one\n\n## Ideas backlog\n- old item\n\n### Ideas\n- nested item\n",
			"## Plan\n- step one\n\n## Ideas backlog\n- old item\n\n### Ideas\n- nested item\n\n## Ideas\n- try caching\n",
		],
		[
			"stays inside an existing Ideas section before the next heading",
			"## Plan\n- step one\n\n## Ideas\n- try pooling\n## Results\n- baseline\n",
			"## Plan\n- step one\n\n## Ideas\n- try pooling\n- try caching\n## Results\n- baseline\n",
		],
	])("append_idea %s", async (_name, body, expected) => {
		const t = await setupNotes();
		await t.notes({ body });
		expect((await t.notes({ append_idea: "try caching" })).details?.notes).toBe(expected);
		expect(t.runtime.state.notes).toBe(expected);
	});
});

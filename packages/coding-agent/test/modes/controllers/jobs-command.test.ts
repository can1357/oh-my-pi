import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager, type AsyncJobType } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createModeTerminal, type ModeTerminal } from "../../helpers/mode-terminal";

/** Whether `node` is `root` or inside it. */
function within(root: UiNode, node: UiNode | null): boolean {
	return node !== null && (root === node || root.children().some(child => within(child, node)));
}

describe("/jobs in the native terminal", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let manager: AsyncJobManager;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	/** Whether the shell reports a native (Tern) surface: `/jobs` opens the live sheet there. */
	let native: boolean;
	const gates: PromiseWithResolvers<string>[] = [];
	/** Registers a job that runs until the test ends. */
	function job(command: string, ownerId = "main", type: AsyncJobType = "bash", agentId?: string): string {
		const gate = Promise.withResolvers<string>();
		gates.push(gate);
		return manager.register(type, command, () => gate.promise, { ownerId, agentId });
	}

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-jobs-native-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 test model");
		manager = new AsyncJobManager({ maxRunningJobs: 40 });
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
			asyncJobManager: manager,
			agentId: "main",
		});
		// The sheet and reports run on the shell: keys reach them through the terminal.
		term = createModeTerminal({ columns: 120, rows: 40 });
		await term.start();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		mode.isInitialized = true;
		native = true;
		vi.spyOn(mode.shell, "native").mockImplementation(() => native);
	});

	afterEach(async () => {
		for (const gate of gates.splice(0)) gate.resolve("done");
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		HistoryStorage.close();
		vi.restoreAllMocks();
		manager.cancelAll();
		await manager.dispose({ timeoutMs: 1_000 });
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	it("opens the live jobs sheet listing the running job, leaves the transcript alone, and Esc closes it", async () => {
		job("cargo test --workspace");
		const transcript = [...mode.shell.transcript.blocks()];

		await mode.handleJobsCommand();

		expect(within(mode.shell.overlays.top()!.node, mode.shell.focused())).toBe(true);
		await term.waitFor(screen => screen.join("\n").includes("cargo test --workspace"));
		expect(mode.shell.transcript.blocks()).toEqual(transcript);

		term.press("escape");
		await term.waitFor(() => !mode.shell.overlays.open());
		expect(mode.shell.transcript.blocks()).toEqual(transcript);
	});

	it.each([
		["a list taller than the terminal", 24, 24],
		["a very low terminal", 3, 3],
		["one row", 1, 1],
		["a terminal cut below the list while the question is open", 40, 10],
	])("shows which job a stop asks about and keeps it until Stop is picked: %s", async (_name, rows, resized) => {
		native = false;
		for (let i = 0; i < 29; i++) job(`background task ${i}`);
		const target = job("build the search index");
		term.resize(120, rows);
		await term.settle();
		mode.showJobsSheet(target);
		await term.settle();
		expect(term.text()).not.toContain("Stop “");

		term.press("x");
		await term.settle();
		term.resize(120, resized);
		await term.settle();
		const question = term.screen().find(row => row.includes("Stop “build the search index”?"));
		expect(question).toMatch(/\[\S+ keep running\]  \S+ stop/);
		term.press("enter");
		await term.settle();
		expect(manager.getJob(target)?.status).toBe("running");
		expect(term.screen().join("\n")).not.toContain("Stop “");

		term.press("x");
		term.press("down");
		await term.settle();
		expect(term.screen().join("\n")).toMatch(/\S+ keep running  \[\S+ stop\]/);
		term.press("enter");
		await term.settle();
		expect(manager.getJob(target)?.status).toBe("cancelled");
		expect(term.screen().join("\n")).not.toContain("Stop “");
	});

	it.each([
		["asked while too narrow", 20, 24, 20, 24],
		["narrowed while the question is open", 120, 24, 20, 24],
		["narrowed and flattened together", 120, 24, 5, 2],
	])(
		"Enter stops nothing where the question does not fit: %s",
		async (_name, columns, rows, nextColumns, nextRows) => {
			native = false;
			const target = job("build the search index");
			term.resize(columns, rows);
			await term.settle();
			mode.showJobsSheet(target);
			await term.settle();
			term.press("x");
			await term.settle();
			term.resize(nextColumns, nextRows);
			await term.settle();
			expect(term.screen().join("\n")).not.toContain("Stop");

			term.press("enter");
			await term.settle();
			expect(manager.getJob(target)?.status).toBe("running");
		},
	);

	it("names the job and what Enter does on the narrowest and lowest terminal that asks", async () => {
		native = false;
		const target = job("build the search index");
		term.resize(29, 1);
		await term.settle();
		mode.showJobsSheet(target);
		await term.settle();
		term.press("x");
		await term.settle();
		expect(term.screen()[0]).toMatch(/Stop “build the s…”\?.* keep$/);
		term.press("down");
		await term.settle();
		expect(term.screen()[0]).toMatch(/Stop “build the s…”\?.* stop$/);
		term.press("enter");
		await term.settle();
		expect(manager.getJob(target)?.status).toBe("cancelled");
	});

	it("`/jobs kill <id>` cancels the running job through the TUI dispatcher", async () => {
		const id = job("sleep 999");
		const showStatus = vi.spyOn(mode, "showStatus");

		expect(await executeBuiltinSlashCommand(`/jobs kill ${id}`, { ctx: mode })).toBe(true);
		expect(manager.getJob(id)?.status).toBe("cancelled");
		expect(session.getAsyncJobSnapshot()?.running).toEqual([]);
		expect(showStatus).toHaveBeenCalledWith(`Cancelled background job ${id}.`);
	});

	it("`/jobs kill all` cancels every job this session owns and leaves another session's running", async () => {
		const owned = [job("job-0"), job("job-1")];
		const foreign = job("theirs", "other");

		expect(await executeBuiltinSlashCommand("/jobs kill all", { ctx: mode })).toBe(true);
		for (const id of owned) expect(manager.getJob(id)?.status).toBe("cancelled");
		expect(manager.getJob(foreign)?.status).toBe("running");
		expect(session.getAsyncJobSnapshot()?.running).toEqual([]);
	});

	it.each([
		["an unknown id", () => "nope"],
		["a job owned by another session", () => job("theirs", "other")],
	])("`/jobs kill` refuses %s", async (_name, target) => {
		const mine = job("sleep 999");
		const id = target();
		const showStatus = vi.spyOn(mode, "showStatus");

		await executeBuiltinSlashCommand(`/jobs kill ${id}`, { ctx: mode });
		expect(manager.getJob(mine)?.status).toBe("running");
		expect(manager.getJob(id)?.status ?? "running").toBe("running");
		expect(showStatus).toHaveBeenCalledWith(`No running background job with id "${id}".`);
	});

	// #14814: a subagent's jobs are owned by it, so main's owner-scoped snapshot never lists them.
	it("a focused subagent view lists that agent's jobs, not main's, and offers no way to cancel them", async () => {
		const worker = new AgentSession({
			agent: new Agent({ initialState: { model: session.model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry: session.modelRegistry,
			asyncJobManager: manager,
			agentId: "Worker",
		});
		job("main-only build");
		const workerJob = job("worker cargo test", "Worker");
		Object.defineProperty(mode, "viewSession", { get: () => worker, configurable: true });
		Object.defineProperty(mode, "focusedAgentId", { get: () => "Worker", configurable: true });
		try {
			await mode.handleJobsCommand();
			expect(mode.shell.overlays.open()).toBe(true);
			await term.waitFor(screen => screen.join("\n").includes("worker cargo test"));
			expect(term.screen().join("\n")).not.toContain("main-only build");
			// The cancel key does nothing: a focused subagent's sheet has no cancel action.
			term.press("x");
			await term.settle();
			expect(manager.getJob(workerJob)?.status).toBe("running");
			term.press("escape");
			await term.waitFor(() => !mode.shell.overlays.open());

			native = false;
			await mode.handleJobsCommand({ full: true });
			await term.waitFor(screen => screen.join("\n").includes("Background Jobs"));
			const report = term.screen().join("\n");
			expect(report).toContain("worker cargo test");
			expect(report).not.toContain("main-only build");
		} finally {
			await worker.dispose();
		}
	});

	it("lists subagents' jobs under the task job that runs them, the deepest branch first", async () => {
		const registry = AgentRegistry.global();
		const refs = [
			registry.register({ id: "Worker", displayName: "task", kind: "sub", parentId: "main", session: null }),
			registry.register({ id: "Deep", displayName: "task", kind: "sub", parentId: "Worker", session: null }),
		];
		job("main lint");
		job("audit the worker", "main", "task", "Worker");
		job("worker build", "Worker");
		const deepId = job("deep probe", "Deep");
		try {
			native = false;
			await mode.handleJobsCommand({ full: true });
			await term.waitFor(screen => screen.join("\n").includes("Background Jobs"));
			const report = term
				.screen()
				.map(line => line.replace(/^│ ?|\s*│$/g, "").trimEnd())
				.filter(line => /\S/.test(line));
			const at = (text: string) => report.findIndex(line => line.includes(text));
			// Worker's branch (Deep's header and job, then its own job) leads; main's own leaf trails.
			expect(report[at("audit the worker") - 1]).toMatch(/^\S+ \[task\] running \(.*\) Worker$/);
			expect(report[at("Deep")]).toBe("├─ Deep");
			expect(report[at("deep probe")]).toMatch(/^│ {7}deep probe$/);
			expect(report[at("worker build")]).toMatch(/^ {5}worker build$/);
			expect(at("audit the worker")).toBeLessThan(at("Deep"));
			expect(at("deep probe")).toBeLessThan(at("worker build"));
			expect(at("worker build")).toBeLessThan(at("main lint"));

			// The sheet steps past Deep's header to its job, which main can inspect.
			expect(mode.dismissCommandReport()).toBe(true);
			native = true;
			await mode.handleJobsCommand();
			await term.waitFor(screen => screen.join("\n").includes("deep probe"));
			term.press("down");
			await term.settle();
			expect(term.screen().join("\n")).toMatch(/> .*running {2}bash .* deep probe/);
			expect(session.inspectAsyncJob(deepId)).toMatchObject({ pids: [] });
			term.press("escape");
		} finally {
			for (const ref of refs) registry.unregister(ref.id, ref);
		}
	});
});

import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import type { EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { createRoot, isUiNode, type JSXNode, jsx, type UiNode } from "@oh-my-pi/pi-tui";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellGrid } from "@oh-my-pi/pi-tui/testing/cells";
import { startProcessDriver } from "@oh-my-pi/pi-tui/testing/process-driver";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { runExperimentPresenter } from "../../src/ui/tools/autoresearch";
import { bashPresenter, type BashTerm } from "../../src/ui/tools/bash";
import { editToolPresenter, type EditTerm } from "../../src/ui/tools/edit";
import { evalPresenter, type EvalTerm } from "../../src/ui/tools/eval";
import { findPresenter } from "../../src/ui/tools/find";
import { githubPresenter, type GithubTerm } from "../../src/ui/tools/github";
import { gitlabPresenter } from "../../src/ui/tools/gitlab";
import { legacyParts, type LegacyRenderOptions } from "../../src/ui/tools/legacy";
import { taskPresenter, type TaskTerm } from "../../src/ui/tools/task";
import { vibeSendPresenter, vibeWaitPresenter } from "../../src/ui/tools/vibe";
import { waitPresenter } from "../../src/ui/tools/wait";
import { writePresenter } from "../../src/ui/tools/write";
import { runningMs } from "../../src/ui/styles/tools/frame";
import "../../src/ui/styles/tools";
import { initTheme } from "../../src/ui/theme/service";
import { ToolCall } from "../../src/ui/transcript/tool-block";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";

initTheme();

afterEach(() => vi.restoreAllMocks());

function nodePropsOf(node: JSXNode): Record<string, unknown> | undefined {
	if (node == null || typeof node !== "object" || Array.isArray(node)) return undefined;
	if (isUiNode(node)) return (node as UiNode).props() as Record<string, unknown>;
	const maybe = node as { props?: Record<string, unknown> };
	return maybe.props;
}

function collectKinds(node: JSXNode, kinds: string[] = []): string[] {
	if (node == null || typeof node !== "object") return kinds;
	if (Array.isArray(node)) {
		for (const item of node) collectKinds(item, kinds);
		return kinds;
	}
	const maybe = node as { kind?: unknown };
	if (typeof maybe.kind === "string") kinds.push(maybe.kind);
	const props = nodePropsOf(node);
	if (isUiNode(node)) {
		for (const child of (node as UiNode).children()) collectKinds(child, kinds);
	} else if (props?.children !== undefined) {
		collectKinds(props.children as JSXNode, kinds);
	}
	return kinds;
}

function findNodes(node: JSXNode, kind: string, out: Array<{ kind: string; props: Record<string, unknown> }> = []) {
	if (node == null || typeof node !== "object") return out;
	if (Array.isArray(node)) {
		for (const item of node) findNodes(item, kind, out);
		return out;
	}
	const maybe = node as { kind?: unknown };
	const props = nodePropsOf(node) ?? {};
	if (maybe.kind === kind) out.push({ kind, props });
	if (isUiNode(node)) {
		for (const child of (node as UiNode).children()) findNodes(child, kind, out);
	} else if (props.children !== undefined) {
		findNodes(props.children as JSXNode, kind, out);
	}
	return out;
}

describe("PR 3: tool-card spinners, clocks, and historical replay", () => {
	it("guards runningMs when status is not active so cancelled/settled cards do not poll cx.now()", () => {
		let nowCalls = 0;
		const env = staticEnvironment(loadThemeSync("dark"));
		const baseCx = {
			...env,
			width: 80,
			now: () => {
				nowCalls++;
				return 9999;
			},
			paint: () => ({ rows: [] }),
			hovered: () => undefined,
			spinnerInterval: 80,
			reduceMotion: false,
		};
		expect(
			runningMs(
				{ name: "bash", status: "cancelled", took: 4200, term: { startedAt: 100 } } as never,
				baseCx as never,
			),
		).toBe(4200);
		expect(nowCalls).toBe(0);
	});

	it("keeps a running write spinner in the inherited foreground even when Ghostty can draw images", async () => {
		const { driver } = await startProcessDriver({ env: { TERM_PROGRAM: "ghostty" } }, "\x1b[6;34;16t");
		try {
			const dark = loadThemeSync("dark").json;
			const theme = createTheme({
				...dark,
				colors: { ...dark.colors, text: "#ff0000" },
				symbols: { spinnerFrames: ["⠁", "⠂"] },
			});
			const env = staticEnvironment(theme, { images: driverImages(driver.images, () => driver.capabilities) });
			createRoot(dispose => {
				try {
					const node = jsx("tool", {
						role: "omp.tool.write",
						name: "write",
						status: "running",
						term: { path: "file.ts" },
					});
					if (!isUiNode(node)) throw new Error("expected node");
					const cells = cellGrid(paintNode(env, node, 80).rows).flat();
					expect(cells.find(cell => cell.ch === "⠁")?.fg).toBe("");
				} finally {
					dispose();
				}
			});
		} finally {
			await driver.stop();
		}
	});

	it("stops spinners, streaming footers, shimmers, and live clocks across cancelled tool presenters and looks", () => {
		const cancelledState = {
			expanded: false,
			isPartial: true,
			argsComplete: false,
			executionStarted: true,
			cancelled: true,
			elapsedMs: 1200,
		};

		// edit call + settled multi-file edit
		const editCall = editToolPresenter.call!(
			{ path: "a.ts", op: "update", diff: "@@ -1 +1 @@\n-a\n+b" },
			cancelledState,
		)!;
		const editTerm = editCall.term as { spinning?: boolean; edit: EditTerm };
		expect(editTerm.spinning).toBe(false);
		expect(editTerm.edit.cards[0]!.icon).toBe("pending");
		expect(editTerm.edit.cards[0]!.footer).toBeUndefined();

		const multiEditResult = editToolPresenter.result!(
			{
				content: [],
				details: {
					perFileResults: [{ path: "a.ts", diff: "", isError: false }],
				} as never,
			},
			{ expanded: false, isPartial: false, argsComplete: true, executionStarted: true },
			{ edits: [{ path: "a.ts" }, { path: "b.ts" }] },
		)!;
		expect(collectKinds(multiEditResult.body)).not.toContain("spinner");

		// write call + write terminal head
		const writeCall = writePresenter.call!({ path: "diagram.mmd", content: "graph TD\nA-->B" }, cancelledState)!;
		const writeTerm = writeCall.term as { streaming?: boolean; spinning?: boolean };
		expect(writeTerm.streaming).toBe(false);
		expect(writeTerm.spinning).toBe(false);
		const env = staticEnvironment(loadThemeSync("dark"));
		const writeRows = createRoot(dispose => {
			try {
				const node = jsx("tool", {
					name: "write",
					status: "cancelled",
					term: { ...(writeCall.term as object), path: "diagram.mmd" },
				});
				if (!isUiNode(node)) throw new Error("expected node");
				return paintNode(env, node, 80).rows.join("\n");
			} finally {
				dispose();
			}
		});
		expect(writeRows).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);

		// eval call (terminal look) & settled background result
		const evalNodeRows = createRoot(dispose => {
			try {
				const node = jsx("tool", {
					name: "eval",
					status: "cancelled",
					term: { look: "eval", phase: "call", cells: [{ language: "python", code: "1+1" }] },
				});
				if (!isUiNode(node)) throw new Error("expected node");
				return paintNode(env, node, 80).rows.join("\n");
			} finally {
				dispose();
			}
		});
		expect(evalNodeRows).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);

		const evalReplay = evalPresenter.result!(
			{
				content: [{ type: "text", text: "running" }],
				details: {
					async: { state: "running", jobId: "eval-1", type: "eval" },
					cells: [
						{
							index: 0,
							code: "sleep(10)",
							language: "python",
							output: "",
							status: "running",
						},
					],
				},
			},
			{
				expanded: false,
				isPartial: false,
				argsComplete: true,
				executionStarted: true,
				renderContext: { frozen: true },
			},
		)!;
		const evalTerm = evalReplay.term as unknown as EvalTerm;
		expect(evalTerm.jobId).toBeUndefined();
		expect(evalTerm.cells[0]!.status).toBe("complete");
		expect(evalReplay.head?.badges?.some(badge => badge.text === "background")).toBe(false);
		expect(collectKinds(evalReplay.body)).not.toContain("spinner");

		// bash settled background replay
		const bashReplay = bashPresenter.result!(
			{
				content: [{ type: "text", text: "still going" }],
				details: { async: { state: "running", jobId: "bash-1" } },
			},
			{ expanded: false, isPartial: false, argsComplete: true, executionStarted: true },
			{ command: "sleep 10" },
		)!;
		const bashTerm = bashReplay.term as unknown as BashTerm;
		expect(bashTerm.liveClock).toBe(false);
		expect(bashTerm.outcome).not.toBe("running");
		expect(JSON.stringify(bashReplay.body)).not.toContain("In background");

		// wait cancelled
		const waitView = waitPresenter.result!(
			{
				content: [{ type: "text", text: "waiting" }],
				details: {
					op: "wait",
					jobs: [{ id: "j1", type: "bash", status: "running", label: "j1", durationMs: 1000 }],
					agents: [{ id: "A1", status: "running", durationMs: 1000 } as never],
				},
			},
			cancelledState,
		)!;
		const waitTerm = waitView.term as { spinning?: boolean };
		expect(waitTerm.spinning).toBe(false);
		expect(waitView.folded).toBeUndefined();

		// vibe cancelled call + cancelled result
		const vibeCall = vibeSendPresenter.call!({ name: "Worker", message: "hi" }, cancelledState)!;
		expect(collectKinds(vibeCall.body)).not.toContain("spinner");
		const vibeWait = vibeWaitPresenter.result!(
			{
				content: [],
				details: {
					screens: [{ id: "w1", cli: "omp", state: "running", turns: 1, queued: 0, trace: [], outputTail: [] }],
					wait: { waiting: true, settled: [], timedOut: false },
				} as never,
			},
			cancelledState,
		)!;
		expect(collectKinds(vibeWait.body)).not.toContain("shimmer");

		// find cancelled progress
		const findLiveView = findPresenter.result!(
			{ content: [{ type: "text", text: "searching…" }] },
			{ expanded: false, isPartial: true, argsComplete: true, executionStarted: true },
			{ query: "foo" },
		)!;
		expect(
			findLiveView.head?.meta?.some(
				line =>
					Array.isArray(line) &&
					line.some(span => typeof span === "object" && span !== null && span.fx === "shimmer"),
			),
		).toBe(true);

		const findView = findPresenter.result!({ content: [{ type: "text", text: "searching…" }] }, cancelledState, {
			query: "foo",
		})!;
		expect(
			findView.head?.meta?.some(
				line =>
					Array.isArray(line) &&
					line.some(span => typeof span === "object" && span !== null && span.fx === "shimmer"),
			),
		).toBe(false);

		// autoresearch cancelled / non-partial running phase
		const autoView = runExperimentPresenter.result!(
			{ content: [{ type: "text", text: "running" }], details: { phase: "running", elapsed: "5s" } as never },
			cancelledState,
		)!;
		expect(collectKinds(autoView.body)).not.toContain("spinner");
		const autoTerm = autoView.term as { running?: unknown };
		expect(autoTerm.running).toBeUndefined();

		// github + gitlab cancelled / non-partial watch
		const ghView = githubPresenter.result!(
			{
				content: [],
				details: {
					watch: { mode: "run", repo: "org/repo", run: { id: 12, workflowName: "CI", jobs: [] } },
				} as never,
			},
			cancelledState,
		)!;
		const ghTerm = ghView.term as GithubTerm;
		expect(ghTerm.subject).not.toContain("watching");

		const glView = gitlabPresenter.result!(
			{
				content: [],
				details: {
					watch: { state: "watching", repo: "org/repo", pipelineId: 42, jobs: [] },
				} as never,
			},
			cancelledState,
		)!;
		const glTexts = findNodes(glView.body, "text").flatMap(n =>
			((n.props.spans ?? []) as Array<{ t: string }>).map(s => s.t),
		);
		expect(glTexts.join(" ")).not.toContain("waiting for pipeline jobs");

		// legacy cancelled
		let seenOpts: LegacyRenderOptions | undefined;
		legacyParts(
			{
				renderResult: (_res, opts) => {
					seenOpts = opts;
					return undefined;
				},
			},
			{},
			cancelledState,
			{ content: [] },
		);
		expect(seenOpts).toMatchObject({ isPartial: false, cancelled: true });
	});

	it("marks running cells as error when a background EvalTool run fails", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		try {
			const gate = Promise.withResolvers<void>();
			vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation((async (
				_code: string,
				options: { onChunk?: (chunk: string) => void },
			) => {
				options.onChunk?.("starting\n");
				await gate.promise;
				throw new Error("kernel crashed");
			}) as never);

			const tool = new EvalTool({
				cwd: "/tmp/eval-test",
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				settings: Settings.isolated(),
				asyncJobManager: manager,
			} satisfies ToolSession);

			const frames: EvalToolDetails[] = [];
			const result = await tool.execute(
				"eval-fail-1",
				{ language: "js", code: "console.log('hi')", timeout: 1.05 },
				undefined,
				update => {
					if (update.details) frames.push(update.details);
				},
			);
			const jobId = result.details!.async!.jobId;
			const job = manager.getJob(jobId);
			gate.resolve();
			await job?.promise;
			await manager.waitForAll();

			const lastFrame = frames.at(-1);
			expect(lastFrame?.cells?.[0]?.status).toBe("error");
		} finally {
			await manager.dispose();
		}
	});

	it("freezes historical task cards without settledJobs and keeps multi-spawn task live when any child runs", () => {
		// 1. ToolCall.#buildRenderContext sets frozen on settled/sealed task cards -> progressAgent emits static "done"
		const call = new ToolCall({
			id: "task-hist",
			name: "task",
			presenter: taskPresenter,
			args: { tasks: [{ name: "Worker", agent: "task", task: "Do work" }] },
		});
		call.updateResult(
			{
				content: [{ type: "text", text: "Spawned" }],
				details: {
					projectAgentsDir: null,
					results: [],
					totalDurationMs: 1200,
					async: { state: "running", jobId: "job-gone", type: "task" },
					progress: [
						{
							index: 0,
							id: "Worker",
							agent: "task",
							agentSource: "bundled",
							status: "running",
							task: "Do work",
							currentTool: "bash",
							recentTools: [],
							recentOutput: [],
							toolCount: 1,
							requests: 1,
							tokens: 100,
							cost: 0,
							durationMs: 1200,
						},
					],
				},
			},
			false,
		);
		const view = call.view();
		const agents = findNodes(view?.body, "agent");
		expect(agents).toHaveLength(1);
		expect(agents[0]!.props.status).toBe("running");
		expect(agents[0]!.props.tool).toBeNull();
		const stats = agents[0]!.props.stats as { took?: number; age?: number };
		expect(stats.took).toBe(1200);
		expect(stats.age).toBeUndefined();
		expect(view).toBeDefined();
		const taskTerm = (view!.term as { task: TaskTerm }).task;
		expect(taskTerm.frozen).toBe(true);

		// 2. Multi-spawn task batch in UiHelpers.renderSessionContext stays live when secondary jobId is running
		const ctx = createInteractiveModeContext({
			session: {
				getAsyncJobSnapshot: () => ({
					running: [{ id: "job-2", type: "task", status: "running", label: "Worker-2", startTime: 0 }],
					recent: [],
					delivery: { queued: 0, delivering: false, pendingJobIds: [] },
				}),
			},
		});
		const uiHelpers = new UiHelpers(ctx);
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "task-multi",
					name: "task",
					arguments: {
						tasks: [
							{ name: "Worker1", task: "one" },
							{ name: "Worker2", task: "two" },
						],
					},
				},
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 1,
		};
		const toolRes: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "task-multi",
			toolName: "task",
			content: [{ type: "text", text: "Spawned 2" }],
			details: {
				projectAgentsDir: null,
				results: [],
				totalDurationMs: 500,
				async: { state: "running", jobId: "job-1", jobIds: ["job-1", "job-2"], type: "task" },
				progress: [
					{
						index: 0,
						id: "Worker-1",
						agent: "task",
						agentSource: "bundled",
						status: "completed",
						task: "First task",
						recentTools: [],
						recentOutput: [],
						toolCount: 1,
						requests: 1,
						tokens: 50,
						cost: 0,
						durationMs: 400,
					},
					{
						index: 1,
						id: "Worker-2",
						agent: "task",
						agentSource: "bundled",
						status: "running",
						task: "Second task",
						currentTool: "read",
						recentTools: [],
						recentOutput: [],
						toolCount: 1,
						requests: 1,
						tokens: 50,
						cost: 0,
						durationMs: 500,
					},
				],
			},
			isError: false,
			timestamp: 2,
		};
		uiHelpers.renderSessionContext({
			messages: [assistant as AgentMessage, toolRes as AgentMessage],
			thinkingLevel: "off",
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		});
		expect(ctx.pendingTools.has("task-multi")).toBe(true);
		const pendingCall = ctx.pendingTools.get("task-multi")!;
		const beforeAgents = findNodes(pendingCall.call?.view()?.body, "agent");
		expect(beforeAgents).toHaveLength(2);
		expect(beforeAgents[1]!.props.status).toBe("running");
		pendingCall.updateResult(
			{
				content: [{ type: "text", text: "Done" }],
				details: {
					projectAgentsDir: null,
					results: [],
					totalDurationMs: 900,
					async: { state: "completed", jobId: "job-1", jobIds: ["job-1", "job-2"], type: "task" },
					progress: [
						{
							index: 0,
							id: "Worker-1",
							agent: "task",
							agentSource: "bundled",
							status: "completed",
							task: "First task",
							recentTools: [],
							recentOutput: [],
							toolCount: 1,
							requests: 1,
							tokens: 50,
							cost: 0,
							durationMs: 400,
						},
						{
							index: 1,
							id: "Worker-2",
							agent: "task",
							agentSource: "bundled",
							status: "completed",
							task: "Second task",
							recentTools: [],
							recentOutput: [],
							toolCount: 2,
							requests: 2,
							tokens: 120,
							cost: 0,
							durationMs: 900,
						},
					],
				},
			},
			false,
			"task-multi",
		);
		const afterAgents = findNodes(pendingCall.call?.view()?.body, "agent");
		expect(afterAgents).toHaveLength(2);
		expect(afterAgents[1]!.props.status).toBe("done");
	});

	it("does not throw when extension tool details have non-array progress or async.jobIds", () => {
		const ctx = createInteractiveModeContext({});
		const uiHelpers = new UiHelpers(ctx);
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "ext-1", name: "custom_ext_tool", arguments: {} }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 1,
		};
		const toolRes: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "ext-1",
			toolName: "custom_ext_tool",
			content: [{ type: "text", text: "Halfway" }],
			details: {
				async: { state: "running", jobId: "job-1", jobIds: "not-an-array" },
				progress: 0.5,
			},
			isError: false,
			timestamp: 2,
		};
		uiHelpers.renderSessionContext({
			messages: [assistant as AgentMessage, toolRes as AgentMessage],
			thinkingLevel: "off",
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		});
		expect(ctx.pendingTools.has("ext-1")).toBe(false);
	});

	it("stops RunFoot elapsed clock in wait JobConsole when cancelled while a job is running", () => {
		const view = waitPresenter.result!(
			{
				content: [{ type: "text", text: "Waiting" }],
				details: {
					op: "wait",
					jobs: [
						{ id: "job-1", type: "bash", label: "sleep 10", status: "running", durationMs: 2500 },
						{ id: "job-2", type: "eval", label: "Check results", status: "completed", durationMs: 1000 },
					],
				},
			},
			{
				argsComplete: true,
				executionStarted: true,
				isPartial: true,
				cancelled: true,
				expanded: true,
				elapsedMs: 2500,
				renderContext: {
					openJob: "job-1",
					fleet: {
						job: () => ({
							status: "running",
							durationMs: 2500,
							output: "working...",
						}),
					},
				},
			},
		);
		const elapsed = findNodes(view?.body, "elapsed");
		expect(elapsed.length).toBeGreaterThan(0);
		for (const node of elapsed) {
			expect(node.props.stopped).toBeDefined();
		}
	});
});

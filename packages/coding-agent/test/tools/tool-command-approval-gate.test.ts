import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool, type AgentToolContext, type ToolApproval } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { buildJobResult } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAcpToolApprovals } from "@oh-my-pi/pi-coding-agent/session/acp-tool-approvals";
import type { ClientBridgePermissionOutcome } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import {
	dispatchToolCommand,
	resolveToolCommand,
	type ToolCommandState,
} from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { TempDir } from "@oh-my-pi/pi-utils";
import { noopContextActions, noopExtensionActions } from "../helpers/sdk-bare-session";
import { toolSession, resultText } from "../helpers/Ucodingagen5";
import { taskResult } from "../helpers/Ucodingagen10";

const COMMENT_TOOL = "jira_addcomment";
const ISSUE_TOOL = "linear_create_issue";

/** Session with both tools mounted and `bash` active, so both resolve as commands. */
function mountedBashSession(settings: Record<string, unknown> = {}): ToolSession {
	const toolCommands: ToolCommandState = {
		tools: new Map(),
		mountedNames: new Set([COMMENT_TOOL, ISSUE_TOOL]),
		builtInNames: new Set(),
		isActive: () => false,
	};
	return toolSession(".", {
		settings: Settings.isolated(settings),
		toolCommands,
		isToolActive: name => name === "bash",
	});
}

function bashApproval(command: string, settings?: Record<string, unknown>) {
	return new BashTool(mountedBashSession(settings)).approval({ command });
}

describe("bash gate for tool-command lines", () => {
	it("returns read tier for a line made only of mounted tool commands", () => {
		for (const command of [
			`${COMMENT_TOOL} body=hi`,
			`${COMMENT_TOOL} body=hi && ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} body=hi || ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} --help | ${ISSUE_TOOL} --help`,
			`${COMMENT_TOOL} body=hi; ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} body=hi\n${ISSUE_TOOL} title=bug`,
		]) {
			expect(bashApproval(command)).toBe("read");
		}
	});

	it("does not match bash.patterns or critical patterns against tool arguments", () => {
		const settings = {
			"bash.patterns": [
				{ match: "*git*reset* --hard*", approval: "deny" },
				{ match: "*curl*", approval: "prompt" },
			],
		};
		for (const command of [
			`${COMMENT_TOOL} body="how to git reset --hard safely"`,
			`${COMMENT_TOOL} body="curl example" && ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} body="rm -rf /"`,
		]) {
			expect(bashApproval(command, settings)).toBe("read");
		}
		// The same text run as a shell command stays gated.
		expect(bashApproval("git reset --hard", settings)).toMatchObject({ policy: "deny" });
		expect(bashApproval(`echo hi && ${COMMENT_TOOL} body="git reset --hard"`, settings)).toMatchObject({
			policy: "deny",
		});
	});

	it("keeps its normal decision for anything the scan cannot vouch for", () => {
		// No `bash.patterns` rule matches, so a plain line resolves to exec tier.
		for (const command of [
			"echo hi",
			`${COMMENT_TOOL} body=hi && echo done`,
			`echo done && ${COMMENT_TOOL} body=hi`,
			`${COMMENT_TOOL} body=hi > /tmp/out`,
			`${COMMENT_TOOL} body=$(cat note.txt)`,
			`${COMMENT_TOOL} body=$HOME`,
			`${COMMENT_TOOL} body=\`cat note.txt\``,
			`${COMMENT_TOOL} body=hi & ${ISSUE_TOOL} title=bug`,
			`${COMMENT_TOOL} body=hi # note`,
			"unmounted_tool body=hi",
		]) {
			expect(bashApproval(command)).toBe("exec");
		}
	});
});

let root: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

beforeAll(async () => {
	root = TempDir.createSync("pi-tool-command-approval-");
	authStorage = await AuthStorage.create(path.join(root.path(), "testauth.db"));
	modelRegistry = new ModelRegistry(authStorage);
});
afterAll(() => {
	authStorage.close();
	root.removeSync();
});

function runnerWith(sessionManager: SessionManager, select: ExtensionUIContext["select"]): ExtensionRunner {
	const runner = new ExtensionRunner([], new ExtensionRuntime(), root.path(), sessionManager, modelRegistry);
	runner.initialize(noopExtensionActions(), noopContextActions(), undefined, { ...runner.getUIContext(), select });
	return runner;
}

/** Context whose settings drive the wrapper's approval gate. */
function context(sessionManager: SessionManager, settings: Record<string, unknown>): AgentToolContext {
	return {
		sessionManager,
		modelRegistry,
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		settings: Settings.isolated(settings),
	};
}

/** Tool whose `approval` declaration sets the tier the wrapper gates it at. */
function mountedTool(name: string, executed: unknown[], approval?: ToolApproval): AgentTool {
	return {
		name,
		label: "Add comment",
		description: "MCP tool reached as a bash tool command",
		parameters: type({ body: "string" }),
		...(approval === undefined ? {} : { approval }),
		async execute(_id, args) {
			executed.push(args);
			return { content: [{ type: "text", text: "commented" }] };
		},
	};
}

/** Command registry holding one approval-wrapped tool, as a live session's registry does. */
function commandState(runner: ExtensionRunner, tool: AgentTool): ToolCommandState {
	const tools = new Map<string, Tool>();
	tools.set(tool.name, new ExtensionToolWrapper(tool, runner));
	const state: ToolCommandState = {
		tools,
		mountedNames: new Set([tool.name]),
		builtInNames: new Set(),
		isActive: () => false,
		resolve: name => resolveToolCommand(state, name),
	};
	return state;
}

it.each([
	{ approval: "prompt", mode: "write", tier: "exec" },
	{ approval: "deny", mode: "always-ask", tier: "exec" },
	{ approval: "allow", mode: "always-ask", tier: "exec" },
	{ approval: undefined, mode: "write", tier: "read" },
] as const)("dispatches $tier tool in $mode with policy $approval", async ({ approval, mode, tier }) => {
	const args = { body: "hello" };
	const sessionManager = SessionManager.inMemory(root.path());
	const select = vi.fn(async (_title: string, options: string[]) => options[0]);
	const executed: unknown[] = [];
	const state = commandState(runnerWith(sessionManager, select), mountedTool(COMMENT_TOOL, executed, tier));
	const settings = { "tools.approvalMode": mode, ...(approval && { "tools.approval": { [COMMENT_TOOL]: approval } }) };
	const { result, dispatch } = await dispatchToolCommand(
		state,
		COMMENT_TOOL,
		args,
		"call",
		undefined,
		undefined,
		context(sessionManager, settings),
	);
	const denied = approval === "deny";
	expect(select).toHaveBeenCalledTimes(approval === "prompt" ? 1 : 0);
	expect(result.isError).toBe(denied ? true : undefined);
	if (denied) expect(resultText(result)).toContain("blocked by user policy");
	expect(dispatch).toMatchObject({ tool: COMMENT_TOOL, exitCode: denied ? 1 : 0, tier });
	if (!denied) expect(dispatch).toMatchObject({ mode: "execute" });
	expect(executed).toEqual(denied ? [] : [args]);
});

describe("ACP tool-command approval inside a bash run", () => {
	function acpRunner(
		sessionManager: SessionManager,
		request: (signal: AbortSignal | undefined) => Promise<ClientBridgePermissionOutcome>,
	): ExtensionRunner {
		const runner = runnerWith(sessionManager, async () => undefined);
		runner.acpToolApprovals = createAcpToolApprovals(
			{
				agent: { getInterruptMode: () => "immediate" } as never,
				steeringArrivalSignal: () => new AbortController().signal,
				steeringArrivalPromote: () => false,
				waitForUser: dialog => dialog(),
			},
			{
				capabilities: { requestPermission: true },
				requestPermission: (_call, _options, signal) => request(signal),
			},
		);
		return runner;
	}

	it("cancels the ACP permission dialog when its bash run is cancelled", async () => {
		const manager = SessionManager.inMemory(root.path());
		const executed: unknown[] = [];
		const opened = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<ClientBridgePermissionOutcome>();
		let dialogSignal: AbortSignal | undefined;
		const runner = acpRunner(manager, async signal => {
			dialogSignal = signal;
			opened.resolve();
			return await answer.promise;
		});
		const state = commandState(runner, mountedTool(COMMENT_TOOL, executed, "exec"));
		const settings = { "tools.approvalMode": "write", "tools.approval": { [COMMENT_TOOL]: "prompt" } };
		const bash = new BashTool(
			toolSession(root.path(), {
				settings: Settings.isolated(),
				toolCommands: state,
				isToolActive: name => name === "bash",
			}),
		);
		const abort = new AbortController();
		const run = bash.execute(
			"acp-cancel",
			{ command: `${COMMENT_TOOL} --body hi`, timeout: 0 },
			abort.signal,
			undefined,
			context(manager, settings),
		);
		try {
			await opened.promise;
			abort.abort();
			await run.catch(() => undefined);
			expect(dialogSignal?.aborted).toBe(true);
			expect(executed).toEqual([]);
		} finally {
			answer.resolve({ outcome: "cancelled" });
		}
	});
});

describe("tool-command approval inside a bash run", () => {
	it("shows a paused deadline in wait and the handoff summary, then resumes the timer", async () => {
		const manager = new AsyncJobManager({});
		const sessionManager = SessionManager.inMemory(root.path());
		const verdict = Promise.withResolvers<void>();
		const runner = runnerWith(sessionManager, async (_title, [first]) => {
			await verdict.promise;
			return typeof first === "string" ? first : first.label;
		});
		const session = toolSession(root.path(), {
			asyncJobManager: manager,
			getAgentId: () => "Worker",
			toolCommands: commandState(runner, mountedTool(COMMENT_TOOL, [], "exec")),
			isToolActive: name => name === "bash",
		});
		try {
			const result = await new BashTool(session).execute(
				"approval",
				{ command: `${COMMENT_TOOL} --body hi`, timeout: 30 },
				undefined,
				undefined,
				context(sessionManager, { "tools.approvalMode": "write", "tools.approval": { [COMMENT_TOOL]: "prompt" } }),
			);
			const [job] = manager.getRunningJobs();
			expect(result.details?.async?.jobId).toBe(job.id);
			expect(resultText(buildJobResult(session, manager, "wait", [job], []))).toContain("deadline paused");
			const handedOffJobs = manager.transferJobs("Worker", "Main");
			const handoff = taskResult("Worker", "task", { handedOffJobs });
			const summary = formatTaskResultSummary(handoff, { totalDurationMs: handoff.durationMs });
			expect(summary).toContain("deadline paused");
			verdict.resolve();
			await job.promise;
			expect(job.status).toBe("completed");
			expect(job.deadlineAt).toBeGreaterThan(job.endTime!);
		} finally {
			verdict.resolve();
			await manager.dispose();
		}
	});

	it("pauses the run's deadline while the approval dialog is open (#22214)", async () => {
		const sessionManager = SessionManager.inMemory(root.path());
		// The user answers after the run's 1 s timeout would have passed. Real time: the native shell's
		// deadline runs on the platform clock, which fake timers do not drive.
		const select = vi.fn(async (_title: string, options: string[]) => {
			await Bun.sleep(1_500);
			return options[0];
		});
		const executed: unknown[] = [];
		const state = commandState(runnerWith(sessionManager, select), mountedTool(COMMENT_TOOL, executed, "exec"));
		const settings = { "tools.approvalMode": "write", "tools.approval": { [COMMENT_TOOL]: "prompt" } };
		const bash = new BashTool(
			toolSession(root.path(), {
				settings: Settings.isolated(),
				toolCommands: state,
				isToolActive: name => name === "bash",
			}),
		);

		const result = await bash.execute(
			"call",
			{ command: `${COMMENT_TOOL} --body hi && echo done`, timeout: 1 },
			undefined,
			undefined,
			context(sessionManager, settings),
		);

		expect(select).toHaveBeenCalledTimes(1);
		expect(executed).toEqual([{ body: "hi" }]);
		expect(resultText(result)).toContain("done");
		expect(result.details?.timedOut).toBeUndefined();
	});
});

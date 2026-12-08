import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool, type AgentToolContext, type ToolApproval } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
function context(
	sessionManager: SessionManager,
	settings: Record<string, unknown>,
): AgentToolContext & { settings: Settings } {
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

function approvalBash(select: ExtensionUIContext["select"]) {
	const manager = new AsyncJobManager({});
	const sessionManager = SessionManager.inMemory(root.path());
	const ctx = context(sessionManager, {
		"bash.autoBackground.thresholdMs": 1_000,
		"tools.approval": { [COMMENT_TOOL]: "prompt" },
	});
	const runner = runnerWith(sessionManager, select);
	const executed: unknown[] = [];
	const tool = new BashTool(
		toolSession(root.path(), {
			settings: ctx.settings,
			asyncJobManager: manager,
			toolCommands: commandState(runner, mountedTool(COMMENT_TOOL, executed, "write")),
			isToolActive: name => name === "bash",
		}),
	);
	return { manager, ctx, runner, tool, executed };
}

it.skipIf(process.platform === "win32")("keeps a bash job alive while its approval box is open", async () => {
	const asked = Promise.withResolvers<string>();
	const answer = Promise.withResolvers<string>();
	const { manager, tool, ctx, executed } = approvalBash(async (_title, [approve]) => {
		if (typeof approve !== "string") throw new Error("expected an approval choice label");
		asked.resolve(approve);
		return answer.promise;
	});
	try {
		const result = await tool.execute(
			"slow-approval",
			{ command: `${COMMENT_TOOL} hello`, timeout: 2 },
			undefined,
			undefined,
			ctx,
		);
		expect(resultText(result)).toContain("awaiting approval");
		const approve = await asked.promise;
		const id = result.details?.async?.jobId;
		const job = id && manager.getJob(id);
		if (!job) throw new Error("expected a background job");
		// Native shell deadlines use the platform clock.
		await Bun.sleep(2_100);
		const statusBeforeAnswer = job.status;
		answer.resolve(approve);
		await job.promise;
		expect({ status: statusBeforeAnswer, error: job.errorText }).toEqual({ status: "running", error: undefined });
		expect(job.resultText).toContain("commented");
		expect(executed).toEqual([{ body: "hello" }]);
	} finally {
		answer.resolve("Deny");
		await manager.dispose();
	}
});

it.skipIf(process.platform === "win32")("closes a pending approval when its bash job fails", async () => {
	const readyPath = path.join(root.path(), "approval-open");
	const asked = Promise.withResolvers<AbortSignal>();
	const answer = Promise.withResolvers<string>();
	const { manager, tool, ctx, runner } = approvalBash(async (_title, _choices, options) => {
		if (!options?.signal) throw new Error("expected a dismissible dialog");
		asked.resolve(options.signal);
		return answer.promise;
	});
	try {
		const result = await tool.execute(
			"failing-approval",
			{
				command: [
					`${COMMENT_TOOL} hello >/dev/null 2>&1 &`,
					`while [[ ! -e ${JSON.stringify(readyPath)} ]]; do sleep 0.02; done`,
					'kill "$!"; exit 7',
				].join("\n"),
				async: true,
			},
			undefined,
			undefined,
			ctx,
		);
		const id = result.details?.async?.jobId;
		const job = id && manager.getJob(id);
		if (!job) throw new Error("expected a background job");
		const signal = await asked.promise;
		const [pending] = runner.approvalBroker.list();
		if (!pending) throw new Error("expected an open approval");
		await Bun.write(readyPath, "");
		await job.promise;
		expect(job.status).toBe("failed");
		expect(signal.aborted).toBe(true);
		expect(runner.approvalBroker.resolve(pending.approvalId, "once")).toBe(false);
	} finally {
		answer.resolve("Deny");
		await manager.dispose();
	}
});

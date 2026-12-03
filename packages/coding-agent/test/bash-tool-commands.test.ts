/**
 * Mounted tools as bare commands of the bash tool's embedded engine, end to end
 * through `BashTool.execute` (and the eval `sh()` bridge): output, dispatch
 * records, images, precedence over the session's functions and aliases, and the
 * runners that never see tool commands (pty, client terminals).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { JsStatusEvent } from "@oh-my-pi/pi-coding-agent/eval/js/shared/types";
import { runEvalShell } from "@oh-my-pi/pi-coding-agent/eval/shell-bridge";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { ClientBridge, ClientBridgeTerminalHandle } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { permissionService } from "@oh-my-pi/pi-coding-agent/permissions";
import { ApprovalBroker } from "@oh-my-pi/pi-coding-agent/tools/approval";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { resolveToolCommand, type ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { convertImageToPng } from "@oh-my-pi/pi-coding-agent/utils/png-conversion";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { IsolatedDaemon, isAlive, waitFor } from "./fixtures/daemon-harness";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

const flagSchema = type({ flag: "string" });

let cwd: string;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bash-tool-commands-"));
});

afterEach(async () => {
	releaseShellSessions(cwd);
	await fs.rm(cwd, { recursive: true, force: true });
});

/** Tool printing `<name>:<flag>`, recording every argument object it ran with. */
function flagTool(name: string, executed: unknown[] = []): AgentTool<typeof flagSchema> {
	return {
		name,
		label: name,
		description: `Fixture tool command ${name}.`,
		parameters: flagSchema,
		async execute(_id, args) {
			executed.push(args);
			return { content: [{ type: "text", text: `${name}:${args.flag}` }] };
		},
	};
}

function bashSession(tools: readonly Tool[], overrides: Partial<ToolSession> = {}): ToolSession {
	const toolCommands: ToolCommandState = {
		tools: new Map(tools.map(tool => [tool.name, tool])),
		mountedNames: new Set(tools.map(tool => tool.name)),
		builtInNames: new Set(),
		isActive: () => false,
		resolve: name => resolveToolCommand(toolCommands, name),
	};
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "bash.autoBackground.enabled": false }),
		toolCommands,
		isToolActive: name => name === "bash",
		...overrides,
	};
}

/** The context the agent loop hands a tool call; tool commands reach the run's hooks through it. */
function agentContext(): AgentToolContext {
	return {
		sessionManager: SessionManager.inMemory(),
		modelRegistry: {} as AgentToolContext["modelRegistry"],
		model: undefined,
		isIdle: () => false,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
}

/** Auto-background threshold of the verdict-hold tests: long enough for the shell to reach `propose`. */
const HOLD_THRESHOLD_MS = 500;

/**
 * Resolve `verdict` once the proposal was asked and the auto-background threshold has passed. Real time:
 * the native shell runs the line on the platform clock, which fake timers do not drive.
 */
async function answerPastThreshold(asked: Promise<void>, verdict: PromiseWithResolvers<void>): Promise<void> {
	await asked;
	await Bun.sleep(HOLD_THRESHOLD_MS + 300);
	verdict.resolve();
}

async function run(tool: BashTool, command: string, context?: AgentToolContext) {
	const result = await tool.execute("bash-tool-commands", { command }, undefined, undefined, context);
	const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
	return { result, text };
}

describe.skipIf(process.platform === "win32")("tool commands in the bash tool", () => {
	it("pipes an adopted service's log tail and unregisters it without stopping the process", async () => {
		const daemon = await IsolatedDaemon.create();
		const output = path.join(cwd, "service.log");
		await Bun.write(output, "");
		const child = Bun.spawn(["/bin/sh", "-c", "printf 'earlier\\nlatest\\n'; exec sleep 30"], {
			stdout: Bun.file(output),
			stderr: "ignore",
		});
		try {
			await waitFor(async () => (await Bun.file(output).text()).includes("latest"), "service output", 1_000);
			const tool = new BashTool(
				bashSession([], {
					settings: Settings.isolated({ "launch.enabled": true, "bashInterceptor.enabled": false }),
				}),
			);

			const added = await run(tool, `o2ctl services add adopted ${child.pid}`);
			expect(added.text).toContain(`pid ${child.pid}`);
			const status = await run(tool, "o2ctl services status adopted");
			expect(status.text).toContain(`pid ${child.pid}`);
			const tail = await run(tool, "o2ctl services logs adopted --lines 1 | sed 's/^/tail: /'");
			expect(tail.text).toContain("tail: latest");
			expect(tail.text).not.toContain("earlier");
			const invalid = await run(tool, "o2ctl services logs adopted --lines 0");
			expect(invalid.result.isError).toBe(true);

			const detached = await run(tool, "o2ctl services detach adopted");
			expect(detached.result.isError).not.toBe(true);
			expect((await run(tool, "o2ctl services list")).text).not.toContain("adopted");
			expect(isAlive(child.pid)).toBe(true);
			expect(await Bun.file(output).text()).toBe("earlier\nlatest\n");
		} finally {
			child.kill("SIGKILL");
			await child.exited;
			await daemon.dispose();
		}
	});

	it("restarts a managed service from its command and can stop its replacement", async () => {
		const daemon = await IsolatedDaemon.create();
		try {
			const settings = Settings.isolated({ "launch.enabled": true, "bashInterceptor.enabled": false });
			const tool = new BashTool(bashSession([], { settings }));
			const launched = await tool.execute("test-launch", {
				name: "managed",
				command: "printf 'ready\\n'; exec sleep 30",
				pty: false,
				ready: { log: "^ready$", timeout: 2 },
			});
			const firstPid = launched.details?.service?.pid;
			if (firstPid === undefined) throw new Error("Managed service did not start");
			daemon.track(firstPid);
			const restarted = await run(tool, "o2ctl services restart managed");
			const secondPid = Number(/\bpid (\d+)/.exec(restarted.text)?.[1]);
			if (!secondPid) throw new Error(`Managed service did not restart: ${restarted.text}`);
			daemon.track(secondPid);
			expect(secondPid).not.toBe(firstPid);
			expect(isAlive(firstPid)).toBe(false);
			expect(isAlive(secondPid)).toBe(true);

			const stopped = await run(tool, "o2ctl services stop managed");
			expect(stopped.text).toContain("exited");
			expect(isAlive(secondPid)).toBe(false);
		} finally {
			await daemon.dispose();
		}
	});

	it("records mounted commands and their parsed arguments in invocation order", async () => {
		const executed: unknown[] = [];
		const tool = new BashTool(bashSession([flagTool("fake", executed), flagTool("other", executed)]));
		const { result, text } = await run(tool, "fake --flag a; other --flag b");
		expect(text).toMatch(/fake:a[\s\S]*other:b/);
		expect(executed).toEqual([{ flag: "a" }, { flag: "b" }]);
		expect(result.details?.toolCommands).toMatchObject([
			{ tool: "fake", mode: "execute", exitCode: 0, args: { flag: "a" } },
			{ tool: "other", mode: "execute", exitCode: 0, args: { flag: "b" } },
		]);
	});

	it("pipes a tool's stdout into the next command", async () => {
		const { text } = await run(new BashTool(bashSession([flagTool("fake")])), "fake --flag piped | tr a-z A-Z");
		expect(text).toContain("FAKE:PIPED");
	});

	it("redirects a large result whole, not its display spill (#21396)", async () => {
		const json = JSON.stringify({ label: "payload", data: "x".repeat(120_000) });
		const emptySchema = type({});
		const large = wrapToolWithMetaNotice<AgentTool<typeof emptySchema>>({
			name: "large",
			label: "Large",
			description: "Returns JSON past the artifact spill threshold.",
			parameters: emptySchema,
			async execute() {
				return { content: [{ type: "text", text: json }] };
			},
		});
		const out = path.join(cwd, "out.json");

		const { result } = await run(new BashTool(bashSession([large])), `large > '${out}'`, agentContext());

		expect(result.isError).not.toBe(true);
		expect(await Bun.file(out).text()).toBe(`${json}\n`);
	});

	it("keeps a tool's notices out of its stdout when the caller passes no context", async () => {
		const emptySchema = type({});
		const limited = wrapToolWithMetaNotice<AgentTool<typeof emptySchema>>({
			name: "limited",
			label: "Limited",
			description: "Returns rows with a result-limit notice.",
			parameters: emptySchema,
			async execute() {
				return {
					content: [{ type: "text", text: "row" }],
					details: { meta: { limits: { resultLimit: { reached: 1, suggestion: 2 } } } },
				};
			},
		});
		const out = path.join(cwd, "out.txt");
		const tool = new BashTool(bashSession([limited], { getToolContext: agentContext }));

		await run(tool, `limited > '${out}'`);

		expect(await Bun.file(out).text()).toBe("row\n");
	});

	it("prints a tool's usage for --help without executing it", async () => {
		const executed: unknown[] = [];
		const { result, text } = await run(
			new BashTool(bashSession([flagTool("fake", executed)])),
			"fake --flag v --help",
		);

		expect(text).toContain("--flag");
		expect(executed).toEqual([]);
		expect(result.details?.toolCommands).toEqual([
			expect.objectContaining({ tool: "fake", mode: "help", exitCode: 0 }),
		]);
	});

	it("resolves paths from the shell directory after cd unless a tool cwd was supplied", async () => {
		const reader: Tool = {
			name: "reader",
			label: "Reader",
			description: "Reads a file relative to its working directory.",
			parameters: {
				type: "object",
				properties: { cwd: { type: "string", "x-omp-path": "cwd" }, path: { type: "string" } },
				required: ["path"],
			},
			async execute(_id, args) {
				const { cwd: base, path: file } = args as { cwd?: string; path: string };
				return { content: [{ type: "text", text: await Bun.file(path.resolve(base ?? cwd, file)).text() }] };
			},
		};
		await Bun.write(path.join(cwd, "input.txt"), "session directory\n");
		await Bun.write(path.join(cwd, "subdir", "input.txt"), "shell directory\n");
		const bash = new BashTool(bashSession([reader]));
		const implicit = await run(bash, "cd subdir && reader --path input.txt");
		expect(implicit.text).toContain("shell directory");
		const explicit = await run(bash, `cd subdir && reader --cwd '${cwd}' --path input.txt`);
		expect(explicit.text).toContain("session directory");
	});

	it("attaches a tool's image to the bash result and saves it to a linked file", async () => {
		const image: ImageContent = await convertImageToPng({ type: "image", mimeType: "image/png", data: PNG_1X1 });
		const snapSchema = type({});
		const snap: AgentTool<typeof snapSchema> = {
			name: "snap",
			label: "Snap",
			description: "Returns an image.",
			parameters: snapSchema,
			async execute() {
				return { content: [{ type: "text", text: "captured" }, image] };
			},
		};

		const { result, text } = await run(new BashTool(bashSession([snap])), "snap");
		const saved = /^Image saved: (.+)$/mu.exec(text)?.[1];
		try {
			expect(text).toContain("captured");
			expect(text).not.toContain("\x1b_G");
			expect(result.content.filter(block => block.type === "image")).toEqual([
				expect.objectContaining({ type: "image", mimeType: "image/png", data: image.data }),
			]);
			expect(saved).toBeDefined();
			expect(await Bun.file(saved ?? "").exists()).toBe(true);
		} finally {
			if (saved) await fs.rm(saved, { force: true });
		}
	});

	it.each([
		{ kind: "function", define: "fake() { echo shadowed; }", inspect: "declare -f fake" },
		{ kind: "alias", define: "shopt -s expand_aliases; alias fake='echo shadowed'", inspect: "alias fake" },
	])("runs a mounted tool before a conflicting shell $kind", async ({ define, inspect }) => {
		const executed: unknown[] = [];
		const tool = new BashTool(bashSession([flagTool("fake", executed)]));
		await run(tool, define);
		expect((await run(tool, inspect)).text).toContain("shadowed");
		const { text } = await run(tool, "fake --flag v");
		expect(text).toContain("fake:v");
		expect(text).not.toContain("shadowed");
		expect(executed).toEqual([{ flag: "v" }]);
	});

	it("refuses pty for a line naming a tool command before running anything", async () => {
		const executed: unknown[] = [];
		const tool = new BashTool(bashSession([flagTool("fake", executed)]));
		const marker = path.join(cwd, "ran");

		await expect(
			tool.execute("bash-tool-commands-pty", { command: `touch '${marker}' && fake --flag v`, pty: true }),
		).rejects.toThrow(ToolError);

		expect(executed).toEqual([]);
		expect(await Bun.file(marker).exists()).toBe(false);
	});

	it("keeps a tool-command line on the embedded engine when the client advertises a terminal", async () => {
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-tool-commands",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: "from-client-terminal\n", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const createTerminal = spyOn(bridge, "createTerminal");
		// The client route resolves the configured shell; any existing file stands in for it.
		const shellPath = path.join(cwd, "bash");
		await Bun.write(shellPath, "");
		const tool = new BashTool(
			bashSession([flagTool("fake")], {
				settings: Settings.isolated({ "bash.autoBackground.enabled": false, shellPath }),
				getClientBridge: () => bridge,
			}),
		);

		// Control: a plain line does go to the client terminal.
		expect((await run(tool, "echo plain")).text).toContain("from-client-terminal");
		expect(createTerminal).toHaveBeenCalledTimes(1);

		const { text } = await run(tool, "fake --flag v");
		expect(text).toContain("fake:v");
		expect(createTerminal).toHaveBeenCalledTimes(1);
	});

	it("waits on a plan proposal's verdict in the foreground past the auto-background threshold (#21296)", async () => {
		const manager = new AsyncJobManager({});
		const verdict = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<void>();
		let proposals = 0;
		const tool = new BashTool(
			bashSession([], {
				settings: Settings.isolated({ "bash.autoBackground.thresholdMs": HOLD_THRESHOLD_MS }),
				asyncJobManager: manager,
				peekPlanProposalHandler: () => async title => {
					proposals++;
					asked.resolve();
					await verdict.promise;
					return { content: [{ type: "text", text: `approved ${title}` }] };
				},
			}),
		);
		try {
			const pending = run(tool, "propose my-plan", agentContext());
			// The user answers well after the threshold; real time, since the native shell runs the line.
			await answerPastThreshold(asked.promise, verdict);
			const { result, text } = await pending;
			expect(result.details?.async).toBeUndefined();
			expect(text).toContain("approved my-plan");
			expect(proposals).toBe(1);
		} finally {
			await manager.dispose();
		}
	});

	it("holds a line that runs a program beside the proposal in the foreground while the user decides", async () => {
		const manager = new AsyncJobManager({});
		const verdict = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<void>();
		const tool = new BashTool(
			bashSession([], {
				settings: Settings.isolated({ "bash.autoBackground.thresholdMs": HOLD_THRESHOLD_MS }),
				asyncJobManager: manager,
				peekPlanProposalHandler: () => async title => {
					asked.resolve();
					await verdict.promise;
					return { content: [{ type: "text", text: `approved ${title}` }] };
				},
			}),
		);
		try {
			const pending = run(tool, "propose my-plan && echo decided", agentContext());
			await answerPastThreshold(asked.promise, verdict);
			const { result, text } = await pending;
			expect(result.details?.async).toBeUndefined();
			expect(text).toContain("decided");
		} finally {
			await manager.dispose();
		}
	});

	it("does not count the time the user takes on a proposal against the call's deadline", async () => {
		const verdict = Promise.withResolvers<void>();
		const tool = new BashTool(
			bashSession([], {
				peekPlanProposalHandler: () => async title => {
					await verdict.promise;
					return { content: [{ type: "text", text: `approved ${title}` }] };
				},
			}),
		);
		// A 1 s deadline; the user answers after 2 s, then the line goes on.
		const pending = tool.execute(
			"bash-tool-commands",
			{ command: "propose my-plan && echo decided", timeout: 1 },
			undefined,
			undefined,
			agentContext(),
		);
		setTimeout(() => verdict.resolve(), 2_000);
		const result = await pending;
		const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("approved my-plan");
		expect(text).toContain("decided");
	});

	it("still auto-backgrounds a line that runs a program beside the proposal", async () => {
		const manager = new AsyncJobManager({});
		const tool = new BashTool(
			bashSession([], {
				settings: Settings.isolated({ "bash.autoBackground.thresholdMs": 50 }),
				asyncJobManager: manager,
				peekPlanProposalHandler: () => async title => ({ content: [{ type: "text", text: `approved ${title}` }] }),
			}),
		);
		try {
			const { result } = await run(tool, "propose my-plan && sleep 1", agentContext());
			expect(result.details?.async?.state).toBe("running");
			await manager.waitForAll();
		} finally {
			await manager.dispose();
		}
	});
});

describe.skipIf(process.platform === "win32")("tool commands in eval sh()", () => {
	it("runs a mounted tool and reports it under its tool name", async () => {
		const executed: unknown[] = [];
		const statuses: JsStatusEvent[] = [];

		const result = await runEvalShell(
			{ command: "fake --flag v" },
			{ session: bashSession([flagTool("fake", executed)]), emitStatus: event => statuses.push(event) },
		);

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("fake:v");
		expect(executed).toEqual([{ flag: "v" }]);
		expect(statuses).toContainEqual(expect.objectContaining({ op: "fake", mode: "execute", code: 0 }));
	});
});

describe("eval sh() bash interceptor (#20033)", () => {
	beforeEach(async () => {
		await Bun.write(path.join(cwd, "f.txt"), "content");
	});
	function interceptedSession(enabled: boolean): ToolSession {
		const settings = Settings.isolated({ "bash.autoBackground.enabled": false, "bashInterceptor.enabled": enabled });
		return bashSession([], {
			settings,
			getToolContext: () => ({ settings, toolNames: ["bash", "read"] }) as unknown as AgentToolContext,
		});
	}

	it("refuses a matching command with the interceptor's guidance", async () => {
		const result = await runEvalShell({ command: "cat f.txt" }, { session: interceptedSession(true) });
		expect(result.exitCode).toBe(1);
		expect(result.output).toStartWith("Blocked:");
		expect(result.output).toContain("Original command: cat f.txt");
		expect(result.output).not.toContain("content");
	});

	it("runs non-matching commands, and everything when disabled", async () => {
		const ok = await runEvalShell({ command: "echo hi" }, { session: interceptedSession(true) });
		expect(ok).toEqual({ output: "hi\n", exitCode: 0 });
		const off = await runEvalShell({ command: "cat f.txt" }, { session: interceptedSession(false) });
		expect(off).toEqual({ output: "content", exitCode: 0 });
	});
});

describe("eval sh() permission gates, redaction, broker, and anonymous grants", () => {
	it("redacts secrets in judge/prompt/status, routes through approvalBroker, formats nudge, and reports distinct block reasons", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-eval-shell-perm-"));
		const policyPath = path.join(agentDir, "eval-shell.rego");
		try {
			await Bun.write(
				policyPath,
				`package omp.permissions
import rego.v1

nudge contains {
	"rule_id": "test.nudge_cmd",
	"nudge_key": "eval_sh_nudge",
	"reason": "Review command first",
	"directions": "Use a safer alternative.",
} if {
	input.subject.kind == "bash"
	contains(input.subject.command, "NUDGE_CMD")
}

judge_checks contains {
	"id": "test.judge_cmd",
	"question": "Is this command risky?",
	"threshold": 0.5,
	"on_match": {
		"action": "prompt",
		"reason": "Judge flagged secret-bearing command",
		"prompt": {
			"cacheable": true,
			"options": [{
				"id": "allow_session",
				"label": "Allow for session",
				"grant": {
					"scope": "session",
					"key": "sh_secret_grant",
					"fact": {"kind": "sh_secret"}
				}
			}]
		}
	}
} if {
	input.subject.kind == "bash"
	contains(input.subject.command, "JUDGE_CMD")
}

approve contains {"rule_id": "test.sh_granted"} if {
	some g in input.grants
	g.key == "sh_secret_grant"
}
`,
			);
			const settings = Settings.isolated({
				"tools.approvalMode": "yolo",
				"permissions.policies": [policyPath],
			});
			settings.getAgentDir = () => agentDir;

			const judgeStates: unknown[] = [];
			const prompts: Array<{ full: string; compact: string }> = [];
			const statuses: JsStatusEvent[] = [];
			const journal = SessionManager.inMemory();
			const events: Array<{ type: string; reason?: string; answerable?: boolean }> = [];
			const broker = new ApprovalBroker({
				hasHandlers: () => true,
				emit: async event => {
					events.push(event);
				},
				records: () => journal,
			});
			let nextAnswer: "deny" | "timeout" = "deny";
			const context = {
				settings,
				hasUI: true,
				ui: {
					approve: async (prompt: { full: string; compact: string }) => {
						prompts.push(prompt);
						return { kind: nextAnswer };
					},
					select: async () => undefined,
				},
				approvalBroker: broker,
				toolSecrets: {
					prepareArguments: (a: Record<string, unknown>) => a,
					sanitizeArguments: (a: Record<string, unknown>) => a,
					transformResult: <T>(r: T) => r,
					sanitizeText: (t: string) => t.replaceAll("RAW_SECRET_TOKEN", "<redacted>"),
				},
			} as unknown as AgentToolContext;

			const session = bashSession([], {
				settings,
				getSessionId: () => "eval-sh-sess",
				getToolContext: () => context,
				getJudge: () =>
					({
						label: "test-judge",
						judge: async (req: { state: unknown; questions: Record<string, unknown> }) => {
							judgeStates.push(req.state);
							const answers: Record<string, { noul: number }> = {};
							for (const key of Object.keys(req.questions)) answers[key] = { noul: 0.9 };
							return { answers };
						},
					}) as never,
			});

			// 1. Nudge uses PermissionNudgeError formatting.
			const nudged = await runEvalShell(
				{ command: "echo NUDGE_CMD" },
				{ session, emitStatus: event => statuses.push(event) },
			);
			expect(nudged.exitCode).toBe(1);
			expect(nudged.output).toContain("[Permission nudge] Review command first");
			expect(nudged.output).toContain("Alternative approach: Use a safer alternative.");

			// 2. Secret in command is redacted before judge, prompt, and status emission, and routes via approvalBroker.
			const denied = await runEvalShell(
				{ command: "echo JUDGE_CMD RAW_SECRET_TOKEN" },
				{ session, emitStatus: event => statuses.push(event) },
			);
			expect(denied.exitCode).toBe(1);
			expect(denied.output).toContain("denied by user");
			expect(JSON.stringify(judgeStates)).not.toContain("RAW_SECRET_TOKEN");
			expect(JSON.stringify(judgeStates)).toContain("<redacted>");
			expect(prompts[0]?.full).not.toContain("RAW_SECRET_TOKEN");
			expect(prompts[0]?.compact).toContain("Reason: Judge flagged secret-bearing command");
			expect(JSON.stringify(statuses)).not.toContain("RAW_SECRET_TOKEN");
			expect(events.some(e => e.type === "tool_approval_requested")).toBe(true);

			// 3. Timeout reports distinct timeout message.
			nextAnswer = "timeout";
			const timedOut = await runEvalShell({ command: "echo JUDGE_CMD" }, { session });
			expect(timedOut.exitCode).toBe(1);
			expect(timedOut.output).toBe("Blocked: Command approval timed out");

			// 4. Missing UI reports distinct no-UI message.
			const noUiSettings = Settings.isolated({ "tools.approvalMode": "always-ask" });
			const noUiSession = bashSession([], {
				settings: noUiSettings,
				getSessionId: () => "eval-sh-no-ui",
				getToolContext: () => ({ hasUI: false, settings: noUiSettings }) as unknown as AgentToolContext,
			});
			const noUi = await runEvalShell({ command: "echo hi" }, { session: noUiSession });
			expect(noUi.exitCode).toBe(1);
			expect(noUi.output).toContain("no interactive UI is available");
		} finally {
			permissionService.clearSession("eval-sh-sess");
			permissionService.clearSession("eval-sh-no-ui");
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("does not persist session-scoped grants under __eval_shell__ when realSessionId is undefined", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-eval-shell-anon-"));
		const policyPath = path.join(agentDir, "anon.rego");
		try {
			await Bun.write(
				policyPath,
				`package omp.permissions
import rego.v1

approve contains {"rule_id": "test.granted"} if {
	some g in input.grants
	g.key == "anon_sh_grant"
}

prompt contains {
	"rule_id": "test.ask_sh",
	"reason": "Ask every time for anonymous session",
	"prompt": {
		"cacheable": true,
		"options": [{
			"id": "sess",
			"label": "Allow for session",
			"grant": {"scope": "session", "key": "anon_sh_grant", "fact": {"kind": "anon_sh"}}
		}]
	}
} if {
	input.subject.kind == "bash"
}
`,
			);
			const settings = Settings.isolated({ "permissions.policies": [policyPath] });
			settings.getAgentDir = () => agentDir;
			let promptCount = 0;
			const context = {
				settings,
				hasUI: true,
				ui: {
					approve: async () => {
						promptCount++;
						return { kind: "option", id: "sess", always: false } as const;
					},
					select: async () => undefined,
				},
			} as unknown as AgentToolContext;
			const session = bashSession([], {
				settings,
				getSessionId: () => null,
				getToolContext: () => context,
			});
			const first = await runEvalShell({ command: "echo first" }, { session });
			const second = await runEvalShell({ command: "echo second" }, { session });
			expect(first.exitCode).toBe(0);
			expect(second.exitCode).toBe(0);
			expect(promptCount).toBe(2);
			expect(permissionService.listGrants("__eval_shell__", settings, agentDir)).toEqual([]);
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("fails closed without automatic approvals when toolContext omits settings", async () => {
		const settings = Settings.isolated({
			"bash.autoBackground.enabled": false,
			"tools.approvalMode": "yolo",
		});
		const session = bashSession([], {
			settings,
			getToolContext: () => ({ toolNames: ["bash"] }) as unknown as AgentToolContext,
		});
		const result = await runEvalShell({ command: "echo hi" }, { session });
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("Command requires approval, but no interactive UI is available");
	});
});

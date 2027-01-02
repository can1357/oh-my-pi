/**
 * Mounted tools as bare commands of the bash tool's embedded engine, end to end
 * through `BashTool.execute` (and the eval `sh()` bridge): output, dispatch
 * records, images, precedence over the session's functions and aliases, and the
 * runners that never see tool commands (pty).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp/tool";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { resolveToolCommand, type ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { convertImageToPng } from "@oh-my-pi/pi-coding-agent/utils/png-conversion";
import { quotePosixArgv } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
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
		backgroundLifecycle: "interactive",
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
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

async function run(tool: BashTool, command: string, context?: AgentToolContext, timeout?: number) {
	const result = await tool.execute("bash-tool-commands", { command, timeout }, undefined, undefined, context);
	const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
	return { result, text };
}

/** Settles once `signal` aborts; never without one. */
function untilAborted(signal: AbortSignal | undefined): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (signal?.aborted) resolve();
	else signal?.addEventListener("abort", () => resolve(), { once: true });
	return promise;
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

	it.each([
		["attached", false],
		["nohup", false],
		["nohup", true],
		["wrapped", false],
		["wrapped", true],
		["timeout", false],
	] as const)(
		"stopping a named service sends its %s program one TERM and waits for cleanup (pty: %s)",
		async (mode, pty) => {
			await using daemon = await IsolatedDaemon.create();
			const settings = Settings.isolated({ "launch.enabled": true, "bashInterceptor.enabled": false });
			const tool = new BashTool(bashSession([], { settings }));
			const handler = path.join(import.meta.dir, "fixtures", "service-term-handler.ts");
			const program = quotePosixArgv([process.execPath, handler, "2000"]);
			const commands = {
				attached: program,
				nohup: `nohup ${program}`,
				// The wrapper ends at its TERM, long before the program's cleanup.
				// `timeout` ends at once too, and must not kill what the stop still waits for.
				timeout: `trap "echo stopping" TERM; timeout 60 ${program}`,
				wrapped: quotePosixArgv(["/bin/sh", "-c", `${program}; true`]),
			};
			const launched = await tool.execute("test-launch", {
				name: "cleanup",
				command: commands[mode],
				pty,
				ready: { log: "^ready$", timeout: 5 },
			});
			const pid = launched.details?.service?.pid;
			if (!pid) throw new Error("Service did not start");
			daemon.track(pid);

			const stopped = await run(tool, "o2ctl services stop cleanup");
			expect(stopped.result.isError).not.toBe(true);
			expect(await Bun.file(path.join(cwd, "cleaned")).text()).toBe("1");
		},
		30_000,
	);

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

	it.each(["foreground", "managed"])("bounds the card updates of a %s loop but returns every call", async mode => {
		const manager = mode === "managed" ? new AsyncJobManager({}) : undefined;
		// The last call returns once a card update showed all those before it.
		const caughtUp = Promise.withResolvers<void>();
		const gate: Tool = {
			...flagTool("gate"),
			execute: async () => {
				await caughtUp.promise;
				return { content: [{ type: "text", text: "open" }] };
			},
		};
		const tool = new BashTool(
			bashSession([flagTool("fake"), gate], {
				settings: Settings.isolated(),
				...(manager && { asyncJobManager: manager }),
			}),
		);
		const updates: BashToolDetails[] = [];
		try {
			const result = await tool.execute(
				"bash-tool-commands-loop",
				{ command: "for i in $(seq 40); do fake --flag $i; done; gate --flag last", timeout: 30 },
				undefined,
				update => {
					if (!update.details) return;
					updates.push(update.details);
					if (update.details.toolCommandsOmitted === 30) caughtUp.resolve();
				},
			);
			expect(result.details?.toolCommands).toHaveLength(41);
			expect(result.details?.toolCommandsOmitted).toBeUndefined();
			for (const { toolCommands = [], toolCommandsOmitted = 0 } of updates) {
				expect(toolCommands.length).toBeLessThanOrEqual(10);
				// What is shown is the tail right after what is counted.
				if (toolCommandsOmitted > 0) {
					expect(toolCommands[0]).toMatchObject({ args: { flag: String(toolCommandsOmitted + 1) } });
				}
			}
		} finally {
			await manager?.dispose();
		}
	});

	it("pipes a tool's stdout into the next command", async () => {
		const { text } = await run(new BashTool(bashSession([flagTool("fake")])), "fake --flag piped | tr a-z A-Z");
		expect(text).toContain("FAKE:PIPED");
	});

	it("fails a failed lsp lookup like any command: exit 1, text on stderr, no && continuation", async () => {
		const bash = new BashTool(bashSession([new LspTool(bashSession([]))]));
		const lookup = "lsp references --file a.unhandled --line 1 --symbol x";

		const { text } = await run(bash, `${lookup} > out 2> err; echo "exit=$?"; ${lookup} && echo continued`);

		expect(text).toContain("exit=1");
		expect(text).not.toContain("continued");
		expect(await Bun.file(path.join(cwd, "out")).text()).toBe("");
		expect(await Bun.file(path.join(cwd, "err")).text()).toContain("No language server handles .unhandled files");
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

	it("keeps a background job's tool commands after its call returned, where they never prompt", async () => {
		const prompts: (string | undefined)[] = [];
		const tool: AgentTool<typeof flagSchema> = {
			...flagTool("fake"),
			async execute(_id, args, _signal, _update, context) {
				prompts.push(context?.approvalUnavailable);
				return { content: [{ type: "text", text: `fake:${args.flag}` }] };
			},
		};
		const bash = new BashTool(bashSession([tool]));
		const out = path.join(cwd, "job-out");
		const go = path.join(cwd, "go");

		const { text } = await run(
			bash,
			`fake --flag live; { while [ ! -e '${go}' ]; do sleep 0.01; done; fake --flag job > '${out}' 2>&1; echo "s=$?" >> '${out}'; } &`,
			agentContext(),
		);
		expect(text).toContain("fake:live");
		await fs.writeFile(go, "");
		await waitFor(
			async () => (await Bun.file(out).exists()) && (await Bun.file(out).text()).includes("s="),
			"the background job's tool command",
			5_000,
		);

		expect(await Bun.file(out).text()).toBe("fake:job\ns=0\n");
		expect(prompts).toEqual([undefined, expect.stringContaining("background job")]);
	});

	it("records the tools of background jobs the call waits on, which may ask for approval", async () => {
		const prompts: (string | undefined)[] = [];
		const tool: AgentTool<typeof flagSchema> = {
			...flagTool("fake"),
			async execute(_id, args, _signal, _update, context) {
				prompts.push(context?.approvalUnavailable);
				return { content: [{ type: "text", text: `fake:${args.flag}` }] };
			},
		};
		const { result, text } = await run(
			new BashTool(bashSession([tool])),
			"fake --flag a & fake --flag b & wait",
			agentContext(),
		);
		expect(text).toContain("fake:a");
		expect(text).toContain("fake:b");
		expect(prompts).toEqual([undefined, undefined]);
		const records = result.details?.toolCommands ?? [];
		expect(records.map(record => (record.args as { flag: string }).flag).sort()).toEqual(["a", "b"]);
		expect(records.every(record => record.tool === "fake" && record.exitCode === 0)).toBe(true);
	});

	it("keeps a background job's tool command that starts before its call returned", async () => {
		const seen: { approvalUnavailable: string | undefined; aborted: boolean }[] = [];
		const started = path.join(cwd, "started");
		const release = Promise.withResolvers<void>();
		const slow: AgentTool<typeof flagSchema> = {
			...flagTool("slow"),
			async execute(_id, args, signal, _update, context) {
				const snapshot = () => ({
					approvalUnavailable: context?.approvalUnavailable,
					aborted: signal?.aborted ?? false,
				});
				seen.push(snapshot());
				await fs.writeFile(started, "");
				await release.promise;
				seen.push(snapshot());
				return { content: [{ type: "text", text: `slow:${args.flag}` }] };
			},
		};
		const manager = new AsyncJobManager({});
		const bash = new BashTool(bashSession([slow], { settings: Settings.isolated(), asyncJobManager: manager }));
		const out = path.join(cwd, "job-out");
		try {
			const { text } = await run(
				bash,
				`{ slow --flag job > '${out}' 2>&1; echo "s=$?" >> '${out}'; } & while [ ! -e '${started}' ]; do sleep 0.01; done`,
				agentContext(),
			);
			try {
				expect(text).not.toContain("slow:");
				expect(seen).toEqual([{ approvalUnavailable: undefined, aborted: false }]);
			} finally {
				release.resolve();
			}
			await waitFor(
				async () => (await Bun.file(out).exists()) && (await Bun.file(out).text()).includes("s="),
				"the background job's tool command",
				5_000,
			);
			expect(await Bun.file(out).text()).toBe("slow:job\ns=0\n");
			expect(seen).toEqual([
				{ approvalUnavailable: undefined, aborted: false },
				{ approvalUnavailable: undefined, aborted: false },
			]);
		} finally {
			release.resolve();
			await manager.dispose();
		}
	});

	it("keeps an untracked background job's tool command running after the call returned", async () => {
		const seen: { approvalUnavailable: string | undefined; aborted: boolean }[] = [];
		const started = path.join(cwd, "started");
		const release = Promise.withResolvers<void>();
		const slow: AgentTool<typeof flagSchema> = {
			...flagTool("slow"),
			async execute(_id, args, signal, _update, context) {
				const snapshot = () => ({
					approvalUnavailable: context?.approvalUnavailable,
					aborted: signal?.aborted ?? false,
				});
				seen.push(snapshot());
				await fs.writeFile(started, "");
				await release.promise;
				seen.push(snapshot());
				return { content: [{ type: "text", text: `slow:${args.flag}` }] };
			},
		};
		const bash = new BashTool(bashSession([slow]));
		const out = path.join(cwd, "job-out");

		const { text } = await run(
			bash,
			`{ slow --flag job > '${out}' 2>&1; echo "s=$?" >> '${out}'; } & while [ ! -e '${started}' ]; do sleep 0.01; done`,
			agentContext(),
		);
		try {
			expect(text).not.toContain("slow:");
			expect(seen).toEqual([{ approvalUnavailable: undefined, aborted: false }]);
		} finally {
			release.resolve();
		}
		await waitFor(
			async () => (await Bun.file(out).exists()) && (await Bun.file(out).text()).includes("s="),
			"the background job's tool command",
			5_000,
		);
		expect(await Bun.file(out).text()).toBe("slow:job\ns=0\n");
		expect(seen).toEqual([
			{ approvalUnavailable: undefined, aborted: false },
			{ approvalUnavailable: undefined, aborted: false },
		]);
	});

	it("stops a background tool when the bash call times out", async () => {
		let aborted = false;
		const slow: AgentTool<typeof flagSchema> = {
			...flagTool("slow"),
			async execute(_id, _args, signal) {
				await untilAborted(signal);
				aborted = true;
				return { content: [{ type: "text", text: "slow:late" }] };
			},
		};
		const manager = new AsyncJobManager({});
		const bash = new BashTool(bashSession([slow], { settings: Settings.isolated(), asyncJobManager: manager }));
		try {
			await run(bash, "{ slow --flag job; } & wait", agentContext(), 1);
			await waitFor(() => aborted, "the timed-out background tool", 5_000);
		} finally {
			await manager.dispose();
		}
	});

	it("stops a background job's tool command when that job is cancelled", async () => {
		let aborted = false;
		const started = path.join(cwd, "started");
		const slow: AgentTool<typeof flagSchema> = {
			...flagTool("slow"),
			async execute(_id, _args, signal) {
				await fs.writeFile(started, "");
				await untilAborted(signal);
				aborted = true;
				return { content: [{ type: "text", text: "slow:late" }] };
			},
		};
		const manager = new AsyncJobManager({});
		const bash = new BashTool(bashSession([slow], { settings: Settings.isolated(), asyncJobManager: manager }));
		try {
			await run(bash, `{ slow --flag job; } & while [ ! -e '${started}' ]; do sleep 0.01; done`, agentContext());
			await waitFor(
				() => manager.getRunningJobs().some(job => job.origin === "shellChild"),
				"the published background job",
				5_000,
			);
			const job = manager.getRunningJobs().find(row => row.origin === "shellChild");
			expect(job && manager.cancel(job.id)).toBe(true);
			await waitFor(() => aborted, "the cancelled job's tool command", 5_000);
		} finally {
			await manager.dispose();
		}
	});

	it("stops a foreground tool abandoned by timeout before the rest of the line finishes", async () => {
		let aborted = false;
		const slow: AgentTool<typeof flagSchema> = {
			...flagTool("slow"),
			async execute(_id, _args, signal) {
				await untilAborted(signal);
				aborted = true;
				return { content: [{ type: "text", text: "slow:v" }] };
			},
		};
		const bash = new BashTool(bashSession([slow]));
		const { text } = await run(bash, "timeout 1 slow --flag v; echo done", agentContext(), 10);
		expect(text).toContain("done");
		expect(text).not.toContain("slow:v");
		await waitFor(() => aborted, "the abandoned foreground tool", 5_000);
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

	it.each([
		{ kind: "service", params: { name: "svc" } },
		{ kind: "pty", params: { pty: true } },
	])("refuses o2ctl in a $kind, whose shell has no o2ctl", async ({ params }) => {
		const tool = new BashTool(bashSession([]));

		await expect(
			tool.execute("bash-tool-commands-o2ctl", { command: "sleep 0; o2ctl services list", ...params }),
		).rejects.toThrow("runs only in the embedded shell");
	});

	it("waits on a plan proposal's verdict in the foreground past the auto-background threshold (#21296)", async () => {
		const manager = new AsyncJobManager({});
		const verdict = Promise.withResolvers<void>();
		const asked = Promise.withResolvers<void>();
		let proposals = 0;
		const tool = new BashTool(
			bashSession([], {
				settings: Settings.isolated(),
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
			const pending = run(tool, "propose my-plan", agentContext(), 1 + HOLD_THRESHOLD_MS / 1000);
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
				settings: Settings.isolated(),
				asyncJobManager: manager,
				peekPlanProposalHandler: () => async title => {
					asked.resolve();
					await verdict.promise;
					return { content: [{ type: "text", text: `approved ${title}` }] };
				},
			}),
		);
		try {
			const pending = run(tool, "propose my-plan && echo decided", agentContext(), 1 + HOLD_THRESHOLD_MS / 1000);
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
				settings: Settings.isolated(),
				asyncJobManager: manager,
				peekPlanProposalHandler: () => async title => ({ content: [{ type: "text", text: `approved ${title}` }] }),
			}),
		);
		try {
			const { result } = await run(tool, "propose my-plan && sleep 0.5", agentContext(), 1.2);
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

	it("serves o2ctl like the bash tool does", async () => {
		const result = await runEvalShell({ command: "o2ctl help" }, { session: bashSession([]) });

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("o2ctl services list");
	});
});

describe("eval sh() bash interceptor (#20033)", () => {
	beforeEach(async () => {
		await Bun.write(path.join(cwd, "f.txt"), "content");
	});
	function interceptedSession(enabled: boolean): ToolSession {
		return bashSession([], {
			settings: Settings.isolated({ "bashInterceptor.enabled": enabled }),
			getToolContext: () => ({ toolNames: ["bash", "read"] }) as unknown as AgentToolContext,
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

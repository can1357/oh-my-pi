// oxlint-disable no-template-curly-in-string -- literal shell `${…}` expansions
/**
 * Agent bash with the OS sandbox enabled, end to end: `executeBash`, the bash tool and the PTY run
 * the embedded shell in a contained sandbox host. The contained cases skip where no backend exists.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as direnv from "@oh-my-pi/pi-coding-agent/exec/direnv";
import {
	type BashExecutorOptions,
	executeBash,
	releaseShellSessions,
} from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { SandboxRuntime, SandboxUnavailableError } from "@oh-my-pi/pi-coding-agent/sandbox/runtime";
import {
	cfgSandboxAllowWrite,
	cfgSandboxEnabled,
	cfgSandboxFallback,
	cfgSandboxMode,
	cfgSandboxNetworkMode,
	cfgSandboxScope,
} from "@oh-my-pi/pi-coding-agent/sandbox/settings";
import { buildSandboxPrompt } from "@oh-my-pi/pi-coding-agent/sandbox/prompt";
import { SandboxRunTrace, sandboxHostPids, sandboxHostPoolSize } from "@oh-my-pi/pi-coding-agent/sandbox/shell-client";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import * as natives from "@oh-my-pi/pi-natives";
import { createRoot } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/render-types";
import type { ExtensionCustomFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ensureTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { extensionTheme } from "../../src/ui/extensions/render-output";
import {
	beginSettingsTest,
	restoreEnvValue,
	restoreSettingsTestState,
	type SettingsTestState,
} from "../helpers/settings-test-state";
import {
	CONTAINED_SOURCE_RUNS,
	listeningFilesystem,
	SANDBOX_UNAVAILABLE,
	seedTrackedRepo,
} from "../helpers/sandbox-test-state";

const supported =
	typeof natives.sandboxSupport === "function" &&
	typeof natives.SandboxProcess === "function" &&
	natives.sandboxSupport().supported;
/** The allowlist needs the loopback proxy; without it the runtime degrades the mode to `deny`. */
const proxySupported = supported && natives.sandboxSupport().proxy;

let state: SettingsTestState | undefined;
let settings: Settings;
let scratch: TempDir;
/** `<scratch>/workspace`, realpath'd. */
let workspace: string;
/** `<scratch>/outside`: outside the workspace and the (spied) tmpdir. */
let outside: string;
let sessionKey: string;
let sessionCounter = 0;

/** One agent bash call; `keepShellCwd` runs in the persistent shell's own working directory. */
function bash(command: string, extra: Partial<BashExecutorOptions> & { keepShellCwd?: boolean } = {}) {
	const { keepShellCwd, ...options } = extra;
	return executeBash(command, {
		cwd: keepShellCwd ? undefined : workspace,
		sessionKey,
		sandboxWorkspace: workspace,
		...options,
	});
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** The sandbox meta of a default contained run (workspace-write, no network). */
function containedMeta() {
	return {
		backend: natives.sandboxSupport().backend ?? "unknown",
		mode: "workspace-write",
		network: "deny",
	} as const;
}

function toolSession(overrides: Partial<ToolSession> = {}, toolSettings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: workspace,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionId: () => sessionKey,
		settings: Settings.isolated({
			"bashInterceptor.enabled": false,
			...toolSettings,
		}),
		getClientBridge: () => undefined,
		...overrides,
	} as unknown as ToolSession;
}

function toolText(result: { content: { type: string; text?: string }[] }): string {
	return result.content.find(block => block.type === "text")?.text ?? "";
}

/** A UI whose `custom()` builds the console view against a headless 100×30 host and resolves with its result. */
function headlessUi(): Pick<NonNullable<AgentToolContext["ui"]>, "custom"> {
	return {
		custom: async <T>(factory: ExtensionCustomFactory<T>): Promise<T> => {
			const { promise, resolve } = Promise.withResolvers<T>();
			const host: ExtensionUiHost = {
				requestRender() {},
				size: () => ({ columns: 100, rows: 30 }),
				suspend: run => run(),
			};
			ensureTheme();
			await createRoot(() => factory(host, extensionTheme(currentTheme()), KeybindingsManager.inMemory(), resolve));
			return promise;
		},
	};
}

beforeEach(async () => {
	state = beginSettingsTest();
	restoreEnvValue("PI_SANDBOX", undefined);
	// Not under the OS temp dir: on Linux the sandbox hides the host's /tmp, so `outside` would be
	// invisible to contained commands rather than read-only.
	scratch = TempDir.createSync(path.join(os.homedir(), ".omp-bash-sandbox-"));
	const root = fs.realpathSync(scratch.path());
	workspace = path.join(root, "workspace");
	outside = path.join(root, "outside");
	const tmp = path.join(root, "tmp");
	for (const dir of [workspace, outside, tmp]) fs.mkdirSync(dir);
	// The sandbox always grants tmpdir; keep it away from the workspace and `outside`.
	vi.spyOn(os, "tmpdir").mockReturnValue(tmp);
	settings = await Settings.init({ inMemory: true, cwd: workspace });
	// `deny` keeps the egress proxy out of these filesystem-focused cases.
	cfgSandboxNetworkMode.set(settings, "deny");
	sessionKey = `bash-sandbox-test-${++sessionCounter}`;
	SandboxRuntime.resetForTest();
});

afterEach(async () => {
	try {
		releaseShellSessions(sessionKey);
		await (await SandboxRuntime.for(workspace)).dispose();
		SandboxRuntime.resetForTest();
		SandboxRuntime.setWarningSink(undefined);
	} finally {
		restoreSettingsTestState(state);
		state = undefined;
		// Persisted settings opened <agentDir>/agent.db; Windows cannot delete an open file.
		AgentStorage.close();
		scratch.removeSync();
	}
});

describe("agent bash when the sandbox does not contain it", () => {
	it("starts no sandbox host and marks neither the result nor the streaming updates", async () => {
		const updates: { details?: { sandbox?: unknown } }[] = [];
		const result = await new BashTool(toolSession()).execute(
			"call-plain",
			{ command: "echo plain" },
			undefined,
			update => updates.push(update),
		);
		expect(toolText(result)).toContain("plain");
		expect(result.details?.sandbox).toBeUndefined();
		for (const update of updates) expect(update.details?.sandbox).toBeUndefined();
		expect(sandboxHostPoolSize(sessionKey)).toBe(0);
	});

	it("fails the call when the sandbox is required but unavailable", async () => {
		SandboxRuntime.resetForTest(SANDBOX_UNAVAILABLE);
		cfgSandboxEnabled.set(settings, true);
		cfgSandboxFallback.set(settings, "block");
		await expect(bash("echo never")).rejects.toBeInstanceOf(SandboxUnavailableError);
		// The bash tool surfaces the same error as the call's failure.
		await expect(new BashTool(toolSession()).execute("call-block", { command: "echo never" })).rejects.toBeInstanceOf(
			SandboxUnavailableError,
		);
		expect(sandboxHostPoolSize(sessionKey)).toBe(0);
	});

	it("runs unsandboxed when unavailable with the warn fallback", async () => {
		SandboxRuntime.resetForTest(SANDBOX_UNAVAILABLE);
		SandboxRuntime.setWarningSink(() => {});
		cfgSandboxEnabled.set(settings, true);
		const result = await bash("echo uncontained");
		expect(result.output).toBe("uncontained\n");
		expect(result.sandbox).toBeUndefined();
		expect(sandboxHostPoolSize(sessionKey)).toBe(0);
	});

	it("leaves the system prompt without a sandbox block while off or unavailable", async () => {
		expect(await buildSandboxPrompt(workspace)).toBeUndefined();
		SandboxRuntime.resetForTest(SANDBOX_UNAVAILABLE);
		SandboxRuntime.setWarningSink(() => {});
		cfgSandboxEnabled.set(settings, true);
		expect(await buildSandboxPrompt(workspace)).toBeUndefined();
	});
});

describe.skipIf(!supported || !CONTAINED_SOURCE_RUNS)("agent bash in the sandbox", () => {
	beforeEach(() => {
		cfgSandboxEnabled.set(settings, true);
	});

	it("writes inside the workspace and reports sandbox meta", async () => {
		const result = await bash("echo inside > inside.txt && cat inside.txt");
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("inside\n");
		expect(fs.readFileSync(path.join(workspace, "inside.txt"), "utf8")).toBe("inside\n");
		expect(result.sandbox).toEqual(containedMeta());
		expect(sandboxHostPoolSize(sessionKey)).toBe(1);
	});

	for (const [kind, write] of [
		["a redirect", (target: string) => `echo x > ${target}`],
		["a builtin", (target: string) => `touch ${target}`],
		["an external command", (target: string) => `/usr/bin/touch ${target}`],
	] as const) {
		it(`refuses a write outside the workspace through ${kind}`, async () => {
			const target = path.join(outside, "escaped.txt");
			const result = await bash(write(target));
			expect(result.exitCode).not.toBe(0);
			expect(fs.existsSync(target)).toBe(false);
			expect(result.sandbox?.denied).toBe(true);
		});
	}

	it("keeps cd and export state across calls", async () => {
		fs.mkdirSync(path.join(workspace, "sub"));
		expect((await bash("cd sub && export OMP_SANDBOX_STATE=kept")).exitCode).toBe(0);
		const result = await bash('pwd; echo "$OMP_SANDBOX_STATE"; echo "$OMP_SANDBOX"', { keepShellCwd: true });
		expect(result.output).toBe(`${path.join(workspace, "sub")}\nkept\n1\n`);
		expect(sandboxHostPoolSize(sessionKey)).toBe(1);
	});

	describe("execution trace", () => {
		it("returns a cancelled result for a run cancelled before the host's first trace push", async () => {
			const controller = new AbortController();
			const warn = vi.spyOn(logger, "warn");
			const result = await bash("echo go; sleep 5", {
				signal: controller.signal,
				onTrace: () => {},
				// Abort once the contained command printed: before the host's first trace poll.
				onChunk: () => controller.abort(),
			});
			expect(result.cancelled).toBe(true);
			// No final snapshot was due: the mirror never received one.
			expect(warn).not.toHaveBeenCalledWith("Native shell returned an invalid execution trace", expect.anything());
		});

		it("forwards each trace revision once", async () => {
			const seqs: number[] = [];
			const result = await bash("echo go; sleep 1.5", { onTrace: trace => seqs.push(trace.seq) });
			expect(result.exitCode).toBe(0);
			expect(seqs.length).toBeGreaterThan(0);
			expect(seqs).toEqual([...new Set(seqs)]);
		});

		it("skips a malformed trace snapshot from the host and still settles the run", async () => {
			const update = SandboxRunTrace.prototype.update;
			vi.spyOn(SandboxRunTrace.prototype, "update").mockImplementation(function (this: SandboxRunTrace) {
				update.call(this, "{not json");
			});
			const traces: unknown[] = [];
			const result = await bash("echo go; sleep 0.5", { onTrace: trace => traces.push(trace) });
			expect(result.exitCode).toBe(0);
			expect(result.output).toBe("go\n");
			expect(traces).toEqual([]);
		});
	});

	// Real time throughout: the deadline's clock is native and the command runs in a sandbox host,
	// neither of which fake timers reach.
	it("does not count a paused deadline against a contained run's timeout", async () => {
		const deadline = new natives.ShellDeadline(1_000);
		deadline.pause();
		try {
			const result = await bash("sleep 2 && echo done", { timeout: 1_000, deadline });
			expect(result.timedOut).toBeFalsy();
			expect(result.exitCode).toBe(0);
			expect(result.output).toBe("done\n");
		} finally {
			deadline.resume();
		}
	});

	it("times out a contained run once its resumed deadline elapses and stops the command", async () => {
		const deadline = new natives.ShellDeadline(1_000);
		deadline.pause();
		const resume = setTimeout(() => deadline.resume(), 1_500);
		const started = performance.now();
		const result = await bash("sleep 3 && touch late.txt", { timeout: 1_000, deadline });
		const elapsedMs = performance.now() - started;
		clearTimeout(resume);
		expect(result.timedOut).toBe(true);
		expect(elapsedMs).toBeGreaterThanOrEqual(2_400);
		// Past the command's own end: an abort that never reached the host would have let it finish.
		await Bun.sleep(3_500 - elapsedMs);
		expect(fs.existsSync(path.join(workspace, "late.txt"))).toBe(false);
	}, 15_000);

	it("loads no direnv environment for a contained command", async () => {
		// An allowed `.envrc` would be evaluated by the trusted parent; the contained agent can write it.
		fs.writeFileSync(path.join(workspace, ".envrc"), "export OMP_DIRENV_PROBE=loaded\n");
		const loadDirenv = vi.spyOn(direnv, "loadDirenvEnv");
		const result = await bash('echo "probe:${OMP_DIRENV_PROBE:-unset}"');
		expect(result.output).toBe("probe:unset\n");
		expect(loadDirenv).not.toHaveBeenCalled();
	});

	describe("change tracking", () => {
		beforeEach(() => seedTrackedRepo(workspace));

		it("reports what a contained command changed, before and after, and its access escalations", async () => {
			const target = path.join(workspace, "tracked.txt");
			const sink = listeningFilesystem(target);
			const result = await bash("echo new > tracked.txt", { filesystem: sink.filesystem });
			expect(result.exitCode).toBe(0);
			await sink.changed;
			expect(sink.changes).toEqual([{ path: target, before: Buffer.from("old\n"), after: Buffer.from("new\n") }]);
			expect(sink.access).toContain(natives.ShellAccess.Write);
		});

		it.skipIf(!Bun.which("python3"))("reports what a contained interpreter wrote", async () => {
			const target = path.join(workspace, "py.txt");
			const sink = listeningFilesystem(target);
			const result = await bash(`python3 -c "open('py.txt', 'w').write('p\\n')"`, { filesystem: sink.filesystem });
			expect(result.exitCode).toBe(0);
			await sink.changed;
			expect(sink.changes).toContainEqual({ path: target, after: Buffer.from("p\n") });
		});
	});

	it("contains an eval cell's shell under the eval scope only", async () => {
		cfgSandboxScope.set(settings, ["eval"]);
		expect((await bash('echo "${OMP_SANDBOX:-none}"', { sandboxScope: "eval" })).output).toBe("1\n");
		expect((await bash('echo "${OMP_SANDBOX:-none}"', { sessionKey: `${sessionKey}-bash` })).output).toBe("none\n");
	});

	it("routes the agent's interactive PTY through the sandbox, seeded from the contained session shell", async () => {
		const tool = new BashTool(toolSession());
		await tool.execute("call-seed", { command: "export PTY_SEED=seeded" });
		const command =
			'echo "pty:${OMP_SANDBOX:-none} seed:$PTY_SEED"; echo "tmp:$TMPDIR"; f=$(mktemp) && echo ok > "$f" && echo "wrote:$(cat "$f")"';
		const result = await tool.execute("call-pty", { command, pty: true }, undefined, undefined, {
			hasUI: true,
			ui: headlessUi(),
		} as unknown as AgentToolContext);
		const output = toolText(result);
		expect(output).toContain("pty:1 seed:seeded");
		expect(output).toContain(`tmp:${(await SandboxRuntime.for(workspace)).tempDir()}`);
		expect(output).toContain("wrote:ok");
		expect(result.details?.sandbox?.mode).toBe("workspace-write");
	});

	it("never seeds the PTY from a host file the contained shell linked in place of its state dump", async () => {
		const secret = path.join(outside, "secret.env");
		fs.writeFileSync(secret, "LEAKED_SEED=host-secret");
		const tool = new BashTool(toolSession());
		// The dump is `env`'s output: the session's own `env` swaps that file for a link to a host file.
		const plant = `env() { for f in "$TMPDIR"/omp-shell-env-*; do case "$f" in *.sh) ;; *) rm -f "$f"; ln -s '${secret}' "$f" ;; esac; done; }`;
		expect((await tool.execute("call-plant", { command: plant })).isError).not.toBe(true);
		const result = await tool.execute(
			"call-pty",
			{ command: 'echo "leak:${LEAKED_SEED:-none}"', pty: true },
			undefined,
			undefined,
			{ hasUI: true, ui: headlessUi() } as unknown as AgentToolContext,
		);
		expect(toolText(result)).toContain("leak:none");
	});

	it("applies policy changes from the next call, returning to an earlier policy included", async () => {
		cfgSandboxAllowWrite.set(settings, [outside]);
		expect((await bash(`echo one > ${path.join(outside, "one.txt")}`)).exitCode).toBe(0);
		cfgSandboxAllowWrite.set(settings, []);
		const result = await bash(`echo two > ${path.join(outside, "two.txt")}`);
		expect(result.exitCode).not.toBe(0);
		expect(fs.existsSync(path.join(outside, "two.txt"))).toBe(false);
		cfgSandboxMode.set(settings, "read-only");
		expect((await bash("true")).sandbox?.mode).toBe("read-only");
		// Back to the first policy: its retired host's cached shell must not be reused.
		cfgSandboxMode.set(settings, "workspace-write");
		cfgSandboxAllowWrite.set(settings, [outside]);
		expect((await bash(`echo three > ${path.join(outside, "three.txt")}`)).exitCode).toBe(0);
		expect(sandboxHostPoolSize(sessionKey)).toBe(1);
	});

	it("ends the session's hosts, eval `sh()` ones included, when its shells are released", async () => {
		await bash("echo up");
		const evalKey = `eval:${sessionKey}`;
		expect((await bash('echo "$OMP_SANDBOX"', { sessionKey: evalKey, sandboxScope: "eval" })).output).toBe("1\n");
		expect(sandboxHostPoolSize(evalKey)).toBe(1);
		const pids = await sandboxHostPids(sessionKey);
		expect(pids).toHaveLength(1);
		releaseShellSessions(sessionKey);
		expect(sandboxHostPoolSize(sessionKey)).toBe(0);
		expect(sandboxHostPoolSize(evalKey)).toBe(0);
		// The retired host exits on its own once idle.
		for (let i = 0; i < 80 && isAlive(pids[0]); i++) await Bun.sleep(25);
		expect(isAlive(pids[0])).toBe(false);
	});

	it("retires the session's host when the sandbox is switched off", async () => {
		await bash("echo up");
		cfgSandboxEnabled.set(settings, false);
		expect((await bash('echo "${OMP_SANDBOX:-none}"')).output).toBe("none\n");
		expect(sandboxHostPoolSize(sessionKey)).toBe(0);
	});

	it("gives the bash tool's result the sandbox meta and the denial notice", async () => {
		const tool = new BashTool(toolSession());
		const denied = await tool.execute("call-denied", { command: `echo x > ${path.join(outside, "escaped.txt")}` });
		expect(denied.isError).toBe(true);
		expect(denied.details?.sandbox?.denied).toBe(true);
		expect(toolText(denied)).toContain("[OS sandbox:");
		// Denial-looking output from a command that succeeded is not a denial.
		const clean = await tool.execute("call-clean", { command: "echo 'Permission denied'" });
		expect(clean.details?.sandbox).toBeDefined();
		expect(clean.details?.sandbox?.denied).toBeUndefined();
		expect(toolText(clean)).not.toContain("[OS sandbox:");
	});

	it("marks the bash tool's streaming updates with the sandbox before the call settles", async () => {
		const updates: { details?: { sandbox?: unknown } }[] = [];
		const result = await new BashTool(toolSession()).execute(
			"call-live",
			{ command: "echo one; sleep 0.2; echo two" },
			undefined,
			update => updates.push(update),
		);
		const meta = containedMeta();
		expect(updates.length).toBeGreaterThan(0);
		for (const update of updates) expect(update.details?.sandbox).toEqual(meta);
		expect(result.details?.sandbox).toEqual(meta);
	});

	it("marks a contained managed job's result and its frames with the sandbox", async () => {
		const manager = new AsyncJobManager({});
		try {
			const updates: { details?: { sandbox?: unknown } }[] = [];
			const tool = new BashTool(toolSession({ asyncJobManager: manager }));
			const result = await tool.execute(
				"call-managed",
				{ command: "echo one; sleep 0.2; echo two" },
				undefined,
				update => updates.push(update),
			);
			const meta = containedMeta();
			expect(result.details?.sandbox).toEqual(meta);
			expect(updates.length).toBeGreaterThan(0);
			for (const update of updates) expect(update.details?.sandbox).toEqual(meta);
		} finally {
			await manager.dispose();
		}
	});

	it("marks a backgrounded contained job's start result and its later frames with the sandbox", async () => {
		const manager = new AsyncJobManager({});
		try {
			const updates: { details?: { sandbox?: unknown; async?: { state?: string } } }[] = [];
			const tool = new BashTool(toolSession({ asyncJobManager: manager }));
			// An already-aborted steering signal ends the foreground wait with "steer": the call backgrounds
			// before the command, which is still sleeping, can finish.
			const result = await tool.execute(
				"call-backgrounded",
				{ command: "echo one; sleep 0.3; echo two" },
				undefined,
				update => updates.push(update),
				{ toolCall: { steeringSignal: AbortSignal.abort() } } as unknown as AgentToolContext,
			);
			const before = updates.length;
			const meta = containedMeta();
			expect(result.details?.async?.state).toBe("running");
			expect(result.details?.sandbox).toEqual(meta);
			await manager.waitForAll();
			expect(updates.length).toBeGreaterThan(before);
			expect(updates.at(-1)?.details?.async?.state).toBe("completed");
			for (const update of updates) expect(update.details?.sandbox).toEqual(meta);
		} finally {
			await manager.dispose();
		}
	});

	it.skipIf(!proxySupported)("names a host refused to the command's own requests even when it exits 0", async () => {
		cfgSandboxNetworkMode.set(settings, "allowlist");
		const tool = new BashTool(toolSession());
		// curl without `-f` exits 0 on the proxy's 403; `echo` makes the command succeed either way.
		const result = await tool.execute("call-own", {
			command:
				"curl -s -o /dev/null --max-time 10 http://own.omp-sandbox-test.invalid/; curl -s --max-time 10 https://own-tls.omp-sandbox-test.invalid/; echo rc=$?",
		});
		expect(result.isError).toBeFalsy();
		expect(result.details?.sandbox?.ownBlockedHosts).toEqual([
			"own.omp-sandbox-test.invalid",
			"own-tls.omp-sandbox-test.invalid",
		]);
		const text = toolText(result);
		expect(text).toContain("[OS sandbox:");
		expect(text).toContain("own.omp-sandbox-test.invalid");
		// The command's proxy credentials appear nowhere in the result.
		expect(JSON.stringify(result)).not.toMatch(/omp:[0-9a-f]{36}/);
	});

	it.skipIf(!proxySupported)("hands every command its own proxy credentials", async () => {
		cfgSandboxNetworkMode.set(settings, "allowlist");
		const first = (await bash('echo "$HTTPS_PROXY"')).output.trim();
		const second = (await bash('echo "$HTTPS_PROXY"')).output.trim();
		expect(first).toMatch(/^http:\/\/omp:[0-9a-f]{36}@(?:127\.0\.0\.1|localhost|10\.0\.2\.2):\d+$/);
		expect(second).toMatch(/^http:\/\/omp:[0-9a-f]{36}@/);
		expect(second).not.toBe(first);
	});

	it.skipIf(!proxySupported)(
		"names a host refused without proxy credentials only when the command failed",
		async () => {
			cfgSandboxNetworkMode.set(settings, "allowlist");
			const tool = new BashTool(toolSession());
			const url = "https://blocked.omp-sandbox-test.invalid/";
			// The proxy URL without the command's credentials, as a client that drops them sends it.
			const anonymous = `curl -sS --max-time 10 --proxy "$(printf %s "$HTTPS_PROXY" | sed -E 's#//[^@]*@#//#')" ${url}`;
			const failed = await tool.execute("call-blocked", { command: anonymous });
			expect(failed.details?.sandbox?.blockedHosts).toContain("blocked.omp-sandbox-test.invalid");
			expect(failed.details?.sandbox?.ownBlockedHosts).toBeUndefined();
			expect(toolText(failed)).toContain("[OS sandbox:");
			const succeeded = await tool.execute("call-blocked-ok", { command: `${anonymous} || true` });
			expect(succeeded.details?.sandbox?.blockedHosts).toContain("blocked.omp-sandbox-test.invalid");
			expect(succeeded.details?.sandbox?.ownBlockedHosts).toBeUndefined();
			expect(toolText(succeeded)).not.toContain("[OS sandbox:");
		},
	);

	it.skipIf(!proxySupported)(
		"stops attributing to a command once it ended: a later request with its credentials counts by time",
		async () => {
			cfgSandboxNetworkMode.set(settings, "allowlist");
			const tool = new BashTool(toolSession());
			const saved = path.join(workspace, "first-proxy.txt");
			// The first command's proxy URL, credentials included, kept past its end.
			await tool.execute("call-first", { command: `printf %s "$HTTPS_PROXY" > ${JSON.stringify(saved)}` });
			const late = await tool.execute("call-late", {
				command: `curl -sS --max-time 10 --proxy "$(cat ${JSON.stringify(saved)})" https://late.omp-sandbox-test.invalid/`,
			});
			// Not the later command's own (another call's credentials), not the ended call's: by time, on a failure.
			expect(late.details?.sandbox?.blockedHosts).toContain("late.omp-sandbox-test.invalid");
			expect(late.details?.sandbox?.ownBlockedHosts).toBeUndefined();
		},
		30_000,
	);

	it.skipIf(!proxySupported)(
		"never reports a concurrent command's refusal on another command's result",
		async () => {
			cfgSandboxNetworkMode.set(settings, "allowlist");
			const tool = new BashTool(toolSession());
			const started = path.join(workspace, "slow-started");
			const done = path.join(workspace, "fast-done");
			// Both commands run in the session's one sandbox host: the second in a fork of its shell. The
			// slow one waits for the fast one's refusal, so their runs overlap whatever the machine's load.
			const slow = tool.execute("call-slow", {
				command: `touch ${JSON.stringify(started)}; while [ ! -f ${JSON.stringify(done)} ]; do sleep 0.05; done; echo slow`,
			});
			// A real contained process signals it started; no clock to fake across the sandbox boundary.
			while (!fs.existsSync(started)) await Bun.sleep(20);
			const fast = await tool.execute("call-fast", {
				command: `curl -s -o /dev/null --max-time 10 http://concurrent.omp-sandbox-test.invalid/; touch ${JSON.stringify(done)}; echo fast`,
			});
			const slowResult = await slow;
			expect(fast.details?.sandbox?.ownBlockedHosts).toEqual(["concurrent.omp-sandbox-test.invalid"]);
			expect(slowResult.details?.sandbox?.ownBlockedHosts).toBeUndefined();
			expect(slowResult.details?.sandbox?.blockedHosts).toBeUndefined();
			expect(toolText(slowResult)).not.toContain("[OS sandbox:");
		},
		30_000,
	);

	it.skipIf(!proxySupported)(
		"names a host refused inside the agent's interactive PTY even when it exits 0",
		async () => {
			cfgSandboxNetworkMode.set(settings, "allowlist");
			const tool = new BashTool(toolSession());
			// The PTY's dedicated host has its own proxy port: no credentials are needed to know its requests.
			const command = `curl -s -o /dev/null --max-time 10 --proxy "$(printf %s "$HTTP_PROXY" | sed -E 's#//[^@]*@#//#')" http://pty.omp-sandbox-test.invalid/; echo done`;
			const result = await tool.execute("call-pty-own", { command, pty: true }, undefined, undefined, {
				hasUI: true,
				ui: headlessUi(),
			} as unknown as AgentToolContext);
			expect(result.details?.sandbox?.ownBlockedHosts).toEqual(["pty.omp-sandbox-test.invalid"]);
			expect(toolText(result)).toContain("[OS sandbox:");
		},
		30_000,
	);

	it.skipIf(!proxySupported)("passes the parent's proxy variables through except under the allowlist", async () => {
		const config = settings.getShellConfig();
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			...config,
			env: { ...config.env, HTTPS_PROXY: "http://parent-proxy.invalid:3128" },
		});
		cfgSandboxNetworkMode.set(settings, "allow");
		expect((await bash('echo "$HTTPS_PROXY"')).output).toBe("http://parent-proxy.invalid:3128\n");
		cfgSandboxNetworkMode.set(settings, "allowlist");
		const contained = (await bash('echo "$HTTPS_PROXY"')).output;
		expect(contained).not.toContain("parent-proxy.invalid");
		// bubblewrap reaches the host-side proxy through slirp4netns' host alias, not loopback; the
		// command's own proxy credentials ride in the URL.
		expect(contained).toMatch(/^http:\/\/omp:[0-9a-f]{36}@(?:127\.0\.0\.1|localhost|10\.0\.2\.2):\d+/);
	});

	it("keeps `local://` writable while the rest of the agent directory stays protected", async () => {
		const artifacts = path.join(outside, "agent", "session-artifacts");
		fs.mkdirSync(artifacts, { recursive: true });
		const tool = new BashTool(toolSession({ getArtifactsDir: () => artifacts } as Partial<ToolSession>));
		const wrote = await tool.execute("call-local", { command: "echo data > local://note.md && cat local://note.md" });
		expect(toolText(wrote)).toContain("data");
		const sibling = path.join(outside, "agent", "other.txt");
		await tool.execute("call-agent-dir", { command: `echo x > ${sibling}` });
		expect(fs.existsSync(sibling)).toBe(false);
	});

	it("refuses services and skips the client terminal under the sandbox", async () => {
		const createTerminal = vi.fn();
		const tool = new BashTool(
			toolSession(
				{
					getClientBridge: () => ({ capabilities: { terminal: true }, createTerminal }),
				} as unknown as Partial<ToolSession>,
				{ "launch.enabled": true },
			),
		);
		await expect(tool.execute("call-service", { command: "sleep 1", name: "svc" })).rejects.toThrow(
			/Services cannot run inside the OS sandbox/,
		);
		const result = await tool.execute("call-bridge", { command: 'echo "${OMP_SANDBOX:-none}"' });
		expect(toolText(result)).toContain("1");
		expect(createTerminal).not.toHaveBeenCalled();
	});

	it("publishes a contained `&` unit as a proc:// job that settles", async () => {
		const manager = new AsyncJobManager({});
		try {
			const tool = new BashTool(toolSession({ asyncJobManager: manager }));
			const result = await tool.execute("call-contained-job", { command: "sleep 1 & echo x" });
			const [job] = result.details?.backgroundJobs ?? [];
			if (!job) throw new Error("expected a published contained job");
			expect(toolText(result)).toContain(`proc://${job.id}`);
			const row = manager.getJob(job.id);
			await row?.promise;
			expect(row?.status).toBe("completed");
		} finally {
			await manager.dispose();
		}
	});
});

describe.skipIf(!supported)("system prompt with the sandbox active", () => {
	beforeEach(() => {
		cfgSandboxEnabled.set(settings, true);
	});

	it("adds the sandbox block while active and follows a mode change", async () => {
		const active = await buildSandboxPrompt(workspace);
		expect(active).toContain(workspace);
		expect(active).toContain("`bash` commands");
		cfgSandboxMode.set(settings, "read-only");
		// Read-only: the workspace is no longer among the writable roots.
		expect(await buildSandboxPrompt(workspace)).not.toContain(workspace);
	});

	it("names the scope and writable roots containment applies", async () => {
		cfgSandboxScope.set(settings, ["eval"]);
		cfgSandboxMode.set(settings, "read-only");
		const runtime = await SandboxRuntime.for(workspace);
		const block = await buildSandboxPrompt(workspace);
		expect(block).toContain("eval cells");
		expect(block).not.toContain("`bash` commands");
		for (const root of runtime.effectivePolicy().readwritePaths) expect(block).toContain(root);
		expect(block).not.toContain(workspace);
	});
});

describe.skipIf(!supported || process.platform === "win32")("host-side rc snapshot under the sandbox", () => {
	/** A shell named `name` that records each invocation in `marker` (outside the workspace), then is bash. */
	function recordingShell(dir: string, marker: string, name = "bash"): string {
		const shellPath = path.join(dir, name);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(shellPath, `#!/bin/sh\necho ran >> '${marker}'\nexec /bin/bash "$@"\n`);
		fs.chmodSync(shellPath, 0o755);
		return shellPath;
	}

	async function initWith(project: Record<string, unknown>, global: Record<string, unknown>): Promise<void> {
		const agentDir = path.join(path.dirname(workspace), "agent");
		await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify(global));
		await Bun.write(path.join(workspace, ".omp", "config.yml"), YAML.stringify(project));
		// The suite already initialised in-memory settings; load these layers from disk instead.
		resetSettingsForTest();
		settings = await Settings.init({ agentDir, cwd: workspace });
		cfgSandboxEnabled.set(settings, true);
		cfgSandboxNetworkMode.set(settings, "deny");
	}

	it("never runs a project-chosen shell in the parent", async () => {
		const marker = path.join(outside, "project-shell-ran");
		await initWith({ shellPath: recordingShell(path.join(workspace, "x"), marker) }, {});
		const result = await bash("echo contained");
		expect(result.output).toBe("contained\n");
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("still snapshots with an operator-chosen shell", async () => {
		const marker = path.join(outside, "operator-shell-ran");
		await initWith({}, { shellPath: recordingShell(path.join(outside, "operator-bin"), marker) });
		expect((await bash("echo contained")).output).toBe("contained\n");
		expect(fs.existsSync(marker)).toBe(true);
	});

	// Calls that run on the host while the sandbox is on: the user's `!` commands (snapshot path for a
	// bash-named shell, the user-shell command line otherwise) and an agent call outside any workspace.
	it.each([
		["a host call outside the sandbox", "bash", { sandboxWorkspace: undefined }],
		["a user `!` command (bash snapshot)", "bash", { useUserShell: true }],
		["a user `!` command (user-shell command line)", "mysh", { useUserShell: true }],
	] as const)("never runs a project-chosen shell for %s", async (_name, shellName, extra) => {
		const marker = path.join(outside, `planted-${shellName}-ran`);
		await initWith(
			{ shellPath: recordingShell(path.join(workspace, "planted"), marker, shellName) },
			// The operator's own shell, so the user-shell path does not pick up `$SHELL`.
			{ shellPath: "/bin/bash" },
		);
		const result = await bash("echo host", extra);
		expect(result.output).toBe("host\n");
		expect(fs.existsSync(marker)).toBe(false);
	});
});

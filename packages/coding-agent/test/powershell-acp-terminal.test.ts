import { describe, expect, it, type Mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { POWERSHELL_ACP_LAUNCH_ARG } from "@oh-my-pi/pi-coding-agent/exec/powershell-acp-launch";
import { executePowerShellAcpTerminal } from "@oh-my-pi/pi-coding-agent/exec/powershell-acp-terminal";
import type { PowerShellLaunch } from "@oh-my-pi/pi-coding-agent/exec/powershell-executor";
import type {
	ClientBridge,
	ClientBridgeCreateTerminalParams,
	ClientBridgeTerminalExitStatus,
	ClientBridgeTerminalHandle,
} from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { PowerShellTool } from "@oh-my-pi/pi-coding-agent/tools/powershell";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resolveWindowsPowerShell } from "@oh-my-pi/pi-utils/procmgr";
import { resultText, toolSession } from "./helpers/Ucodingagen5";

type Exit = { exitCode: number | null; signal: string | null };

describe.skipIf(process.platform !== "win32")("PowerShell model ACP terminal", () => {
	for (const edition of ["7", "5.1"] as const) {
		it.skipIf(!resolveWindowsPowerShell(edition))(
			`runs PowerShell ${edition} with a private session environment`,
			async () => {
				await using dir = await TempDir.create("omp ACP native tool test ");
				const childDir = dir.join("approved folder");
				await fs.mkdir(childDir);
				const calls: ClientBridgeCreateTerminalParams[] = [];
				const active = new Set<Bun.Subprocess>();
				const bridge: ClientBridge = {
					capabilities: { terminal: true, sharedWindowsFilesystem: true },
					async createTerminal(params) {
						calls.push(params);
						const child = Bun.spawn([params.command, ...(params.args ?? [])], {
							cwd: params.cwd,
							env: { ...process.env, OMP_ACP_PARENT_ONLY: "client sentinel" },
							stdout: "pipe",
							stderr: "pipe",
							timeout: 15_000,
						});
						active.add(child);
						let output = "";
						let exitStatus: ClientBridgeTerminalExitStatus | null = null;
						const finished = Promise.all([
							child.exited,
							new Response(child.stdout).text(),
							new Response(child.stderr).text(),
						]).then(([exitCode, stdout, stderr]) => {
							active.delete(child);
							output = stdout + stderr;
							exitStatus = { exitCode, signal: null };
							return exitStatus;
						});
						return {
							terminalId: `native-${calls.length}`,
							currentOutput: async () => ({ output, truncated: false, exitStatus }),
							waitForExit: () => finished,
							kill: async () => {
								if (child.exitCode === null) child.kill();
								await finished;
							},
							release: async () => {},
						};
					},
				};
				const tool = new PowerShellTool(
					toolSession(dir.path(), {
						settings: Settings.isolated({ "shell.powerShell.edition": edition }),
						getClientBridge: () => bridge,
					}),
				);
				try {
					const setup = await tool.execute("acp-setup", {
						command:
							"Set-OmpEnvironment -Name OMP_ACP_TEST_SECRET -Value 'ภาษาไทย'; Set-Location -LiteralPath 'approved folder'",
						timeout: 12,
					});
					expect(setup.isError ?? false, resultText(setup)).toBe(false);
					const result = await tool.execute("acp-verify", {
						command:
							"if ($env:OMP_ACP_PARENT_ONLY) { exit 99 }; [Console]::WriteLine($env:OMP_ACP_TEST_SECRET); [Console]::WriteLine((Get-Location).Path); [Console]::WriteLine($PSVersionTable.PSVersion.Major); exit 37",
						timeout: 12,
					});
					const output = resultText(result).replaceAll("\r\n", "\n");
					expect(result.details?.exitCode, output).toBe(37);
					expect(output.toLowerCase()).toContain(`ภาษาไทย\n${childDir.toLowerCase()}\n${edition[0]}`);
					expect(calls).toHaveLength(2);
					for (const params of calls) {
						expect(params.args).toContain(POWERSHELL_ACP_LAUNCH_ARG);
						expect(params.env).toBeUndefined();
						expect(JSON.stringify(params)).not.toContain("ภาษาไทย");
					}
				} finally {
					await Promise.all(
						[...active].map(async child => {
							if (child.exitCode === null) child.kill();
							await child.exited;
						}),
					);
				}
			},
			35_000,
		);
	}
});

let launchCounter = 0;

function makeLaunch(metadataPath?: string): { launch: PowerShellLaunch; disposeCalls: () => number } {
	let disposeCalls = 0;
	const launch: PowerShellLaunch = {
		argv: [
			"pwsh",
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-File",
			"C:\\omp launch\\bootstrap.ps1",
			"-ScriptPath",
			"C:\\omp launch\\command.ps1data",
			"-MetadataPath",
			"C:\\omp launch\\control.json",
		],
		cwd: "C:\\work tree",
		env: {
			OMP_POWERSHELL_ENV_JOURNAL: "C:\\private\\environment.jsonl",
			OMP_ACP_TEST_SECRET: "host-only-secret",
		},
		metadataPath:
			metadataPath ?? path.join(os.tmpdir(), `omp-powershell-acp-missing-${process.pid}-${++launchCounter}.json`),
		dispose: async () => {
			disposeCalls++;
		},
		[Symbol.asyncDispose]: async () => {
			disposeCalls++;
		},
	};
	return { launch, disposeCalls: () => disposeCalls };
}

function acpTerminal(overrides: Partial<ClientBridgeTerminalHandle> = {}): {
	handle: ClientBridgeTerminalHandle;
	bridge: ClientBridge;
	createParams: ClientBridgeCreateTerminalParams[];
	killSpy: Mock<() => Promise<void>>;
	releaseSpy: Mock<() => Promise<void>>;
} {
	const handle: ClientBridgeTerminalHandle = {
		terminalId: "term-powershell-1",
		waitForExit: async () => ({ exitCode: 0, signal: null }),
		currentOutput: async () => ({ output: "", truncated: false }),
		kill: async () => {},
		release: async () => {},
		...overrides,
	};
	const createParams: ClientBridgeCreateTerminalParams[] = [];
	const bridge: ClientBridge = {
		capabilities: { terminal: true },
		createTerminal: async params => {
			createParams.push(params);
			return handle;
		},
	};
	return {
		handle,
		bridge,
		createParams,
		killSpy: spyOn(handle, "kill"),
		releaseSpy: spyOn(handle, "release"),
	};
}

async function waitFor(condition: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (condition()) return;
		await Bun.sleep(1);
	}
	expect(condition()).toBe(true);
}

describe("executePowerShellAcpTerminal", () => {
	it("passes argv and cwd intact, omits the launch environment, and reports exit plus control metadata", async () => {
		await using tempDir = await TempDir.create("omp-powershell-acp-terminal-");
		const metadataPath = tempDir.join("control.json");
		const finalWorkingDir = "C:\\work tree\\nested";
		await Bun.write(
			metadataPath,
			JSON.stringify({
				protocolVersion: 1,
				initialWorkingDir: "C:\\work tree",
				finalWorkingDir,
				movedCwd: true,
				lastExitCode: null,
				success: true,
				errorCount: 0,
				psVersion: "7.5.0",
				psEdition: "Core",
			}),
		);
		const { launch, disposeCalls } = makeLaunch(metadataPath);
		const { bridge, createParams, killSpy, releaseSpy } = acpTerminal({
			waitForExit: async () => ({ exitCode: 7, signal: null }),
			currentOutput: async () => ({ output: "done ไทย\n", truncated: false }),
		});

		const result = await executePowerShellAcpTerminal(launch, {
			clientBridge: bridge,
			outputByteLimit: 4_096,
			pollIntervalMs: 1,
		});

		expect(createParams).toHaveLength(1);
		const request = createParams[0]!;
		expect(request.command).toBe(launch.argv[0]);
		expect(request.args).toEqual(launch.argv.slice(1));
		expect(request.cwd).toBe(launch.cwd);
		expect(request.outputByteLimit).toBe(4_096);
		expect(Object.hasOwn(request, "env")).toBe(false);
		expect(result.output).toBe("done ไทย\n");
		expect(result.exitCode).toBe(7);
		expect(result.cancelled).toBe(false);
		expect(result.timedOut).toBe(false);
		expect(result.control?.success).toBe(true);
		expect(result.workingDir).toBe(finalWorkingDir);
		expect(result.movedCwd).toBe(true);
		expect(killSpy).not.toHaveBeenCalled();
		expect(releaseSpy).toHaveBeenCalledTimes(1);
		expect(disposeCalls()).toBe(0);
	});

	it("streams live cumulative snapshots as deltas without duplicating output", async () => {
		const pendingExit = Promise.withResolvers<Exit>();
		const snapshots = ["", "first\n", "first\nsecond\n"];
		let snapshotIndex = 0;
		const { bridge, releaseSpy } = acpTerminal({
			waitForExit: () => pendingExit.promise,
			currentOutput: async () => {
				const output = snapshots[Math.min(snapshotIndex, snapshots.length - 1)]!;
				snapshotIndex++;
				return { output, truncated: false };
			},
		});
		const firstPreview = Promise.withResolvers<string>();
		let previewResolved = false;
		const { launch } = makeLaunch();

		const running = executePowerShellAcpTerminal(launch, {
			clientBridge: bridge,
			pollIntervalMs: 1,
			chunkThrottleMs: 0,
			onPreview: preview => {
				if (!previewResolved && preview.includes("first")) {
					previewResolved = true;
					firstPreview.resolve(preview);
				}
			},
		});

		const preview = await firstPreview.promise;
		expect(preview).toContain("first");
		expect(preview).not.toContain("second");
		pendingExit.resolve({ exitCode: 0, signal: null });
		const result = await running;

		expect(result.output).toBe("first\nsecond\n");
		expect(result.output.indexOf("first")).toBe(result.output.lastIndexOf("first"));
		expect(result.exitCode).toBe(0);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("stitches overlapping rolling terminal snapshots instead of replaying their overlap", async () => {
		const pendingExit = Promise.withResolvers<Exit>();
		let outputCalls = 0;
		const { bridge } = acpTerminal({
			waitForExit: () => pendingExit.promise,
			currentOutput: async () => {
				outputCalls++;
				if (outputCalls === 1) return { output: "abcdef", truncated: false };
				pendingExit.resolve({ exitCode: 0, signal: null });
				return { output: "cdefgh", truncated: true };
			},
		});
		const { launch } = makeLaunch();

		const result = await executePowerShellAcpTerminal(launch, {
			clientBridge: bridge,
			pollIntervalMs: 1,
		});

		expect(result.output).toBe("abcdefgh");
		expect(result.outputIncomplete).toBeUndefined();
		expect(result.exitCode).toBe(0);
	});

	it("kills and releases the remote terminal while returning a cancelled result", async () => {
		const controller = new AbortController();
		const pendingExit = Promise.withResolvers<Exit>();
		const { bridge, killSpy, releaseSpy } = acpTerminal({
			waitForExit: () => pendingExit.promise,
			currentOutput: async () => {
				controller.abort();
				return { output: "partial\n", truncated: false };
			},
		});
		const { launch, disposeCalls } = makeLaunch();

		const result = await executePowerShellAcpTerminal(launch, {
			clientBridge: bridge,
			signal: controller.signal,
			pollIntervalMs: 1,
		});

		expect(result.cancelled).toBe(true);
		expect(result.timedOut).toBe(false);
		expect(result.exitCode).toBeUndefined();
		expect(result.output).toContain("partial");
		expect(result.output).toContain("cancelled");
		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
		expect(disposeCalls()).toBe(0);
	});

	it("kills and releases the remote terminal while returning a timed-out result", async () => {
		const pendingExit = Promise.withResolvers<Exit>();
		const { bridge, killSpy, releaseSpy } = acpTerminal({
			waitForExit: () => pendingExit.promise,
			currentOutput: async () => ({ output: "timeout output\n", truncated: false }),
		});
		const { launch } = makeLaunch();

		const result = await executePowerShellAcpTerminal(launch, {
			clientBridge: bridge,
			timeout: 20,
			pollIntervalMs: 1,
		});

		expect(result.timedOut).toBe(true);
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBeUndefined();
		expect(result.output).toContain("timeout output");
		expect(result.output).toContain("timed out");
		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("does not allocate when already aborted", async () => {
		const { bridge, createParams } = acpTerminal();
		const { launch } = makeLaunch();

		const result = await executePowerShellAcpTerminal(launch, {
			clientBridge: bridge,
			signal: AbortSignal.abort(),
		});

		expect(result.output).toBe("[cancelled]\n");
		expect(result.cancelled).toBe(true);
		expect(result.timedOut).toBe(false);
		expect(createParams).toHaveLength(0);
	});

	it("kills and releases a terminal whose create resolves after cancellation", async () => {
		const create = Promise.withResolvers<ClientBridgeTerminalHandle>();
		const { handle, killSpy, releaseSpy } = acpTerminal();
		let createCalled = false;
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: () => {
				createCalled = true;
				return create.promise;
			},
		};
		const controller = new AbortController();
		const { launch, disposeCalls } = makeLaunch();

		const running = executePowerShellAcpTerminal(launch, {
			clientBridge: bridge,
			signal: controller.signal,
			pollIntervalMs: 1,
		});
		expect(createCalled).toBe(true);
		controller.abort();
		const result = await running;

		expect(result.cancelled).toBe(true);
		expect(result.exitCode).toBeUndefined();
		expect(killSpy).not.toHaveBeenCalled();
		expect(releaseSpy).not.toHaveBeenCalled();

		create.resolve(handle);
		await waitFor(() => releaseSpy.mock.calls.length > 0);
		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
		expect(disposeCalls()).toBe(0);
	});
});

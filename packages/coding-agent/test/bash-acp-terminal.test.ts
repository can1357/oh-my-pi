import { afterAll, afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as direnvModule from "@oh-my-pi/pi-coding-agent/exec/direnv";
import type { ClientBridge, ClientBridgeTerminalHandle } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { encodeTerminalImage } from "@oh-my-pi/pi-coding-agent/utils/terminal-graphics";
import { TempDir } from "@oh-my-pi/pi-utils";

// `getShellConfig()` validates that `shellPath` exists (`/bin/bash` does not on Windows);
// the ACP route only forwards the path to the stubbed client terminal.
const stubShellDir = TempDir.createSync("@omp-acp-shell-");
const STUB_BASH = stubShellDir.join(process.platform === "win32" ? "bash.exe" : "bash");
fs.writeFileSync(STUB_BASH, "");
afterAll(() => stubShellDir.removeSync());

type Exit = { exitCode: number | null; signal: string | null };

function makeSession(bridge: ClientBridge): ToolSession {
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		// A fixed bash shell keeps the wrap assertions cross-platform: ACP must reuse the
		// resolved shell instead of collapsing to `cmd.exe`.
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bash.autoBackground.thresholdMs": 60_000,
			"bashInterceptor.enabled": false,
			"astGrep.enabled": false,
			"astEdit.enabled": false,
			"grep.enabled": false,
			"glob.enabled": false,
			shellPath: STUB_BASH,
		}),
		getClientBridge: () => bridge,
	} as unknown as ToolSession;
}

function acpTerminal(overrides: Partial<ClientBridgeTerminalHandle> = {}) {
	const handle: ClientBridgeTerminalHandle = {
		terminalId: "term-1",
		waitForExit: async () => ({ exitCode: 0, signal: null }),
		currentOutput: async () => ({ output: "", truncated: false }),
		kill: async () => {},
		release: async () => {},
		...overrides,
	};
	const bridge: ClientBridge = { capabilities: { terminal: true }, createTerminal: async () => handle };
	return {
		handle,
		bridge,
		tool: new BashTool(makeSession(bridge)),
		createSpy: spyOn(bridge, "createTerminal"),
		killSpy: spyOn(handle, "kill"),
		releaseSpy: spyOn(handle, "release"),
	};
}

const textOf = (result: AgentToolResult<unknown>) => result.content.find(block => block.type === "text")?.text;

// Keep real promise/race behavior while compressing ACP's wall-clock deadline and cleanup grace periods.
function shortenAcpWaits(): void {
	const realSetTimeout = globalThis.setTimeout;
	spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...args: unknown[]) =>
		realSetTimeout(
			handler,
			typeof ms === "number" && ms >= 1000 ? 50 : ms,
			...args,
		)) as typeof globalThis.setTimeout);
	const realSleep = Bun.sleep.bind(Bun);
	spyOn(Bun, "sleep").mockImplementation((duration?: number | Date) => {
		if (duration === 250) return realSleep(1);
		if (typeof duration === "number" && duration >= 1000) return realSleep(5);
		return realSleep(duration ?? 0);
	});
}

afterEach(() => {
	mock.restore();
});

describe("BashTool ACP terminal routing", () => {
	it("emits a live terminal update but releases it before the completed result", async () => {
		const { tool, createSpy, releaseSpy } = acpTerminal({
			terminalId: "term-xyz",
			currentOutput: async () => ({ output: "hello from terminal\n", truncated: false }),
		});
		const updates: Array<{ details?: { terminalId?: string } }> = [];
		const result = await tool.execute("call-1", { command: "echo hi" }, undefined, update => {
			updates.push(update as { details?: { terminalId?: string } });
		});

		// The resolved bash + `-l -c <line>` keeps bash semantics for clients that spawn `command` directly.
		expect(createSpy).toHaveBeenCalledTimes(1);
		expect(createSpy.mock.calls[0]![0]).toMatchObject({ command: STUB_BASH, args: ["-l", "-c", "echo hi"] });
		expect(updates[0]?.details?.terminalId).toBe("term-xyz");
		expect(textOf(result)).toContain("hello from terminal");
		// Completed tool updates must not refer clients to the released terminal.
		expect(result.details?.terminalId).toBeUndefined();
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("tells the model a timed-out direnv load ran the client terminal command without its environment", async () => {
		spyOn(direnvModule, "loadDirenvEnv").mockResolvedValue({
			type: "timeout",
			envrc: "/repo/.envrc",
			timeoutMs: 30_000,
		});
		const { tool } = acpTerminal({ currentOutput: async () => ({ output: "ran\n", truncated: false }) });
		const result = await tool.execute("call-direnv", { command: "echo ran" });
		const text = textOf(result);
		expect(text).toContain("/repo/.envrc");
		expect(text).toContain("30s");
		expect(text).toMatch(/timed out/);
		expect(text).toMatch(/without its environment/);
	});

	it("shows an .envrc under the home directory with a tilde, not the absolute home", async () => {
		const envrc = path.join(os.homedir(), "proj", ".envrc");
		spyOn(direnvModule, "loadDirenvEnv").mockResolvedValue({ type: "failed", envrc });
		const { tool } = acpTerminal({ currentOutput: async () => ({ output: "ran\n", truncated: false }) });
		const text = textOf(await tool.execute("call-direnv-home", { command: "echo ran" }));
		expect(text).toContain(path.join("~", "proj", ".envrc").replaceAll("\\", "/"));
		expect(text).not.toContain(os.homedir());
	});

	it("strips terminal control bytes from the .envrc path in the direnv notice", async () => {
		const envrc = "/repo\r\x1b[2Kevil/.envrc";
		spyOn(direnvModule, "loadDirenvEnv").mockResolvedValue({ type: "failed", envrc });
		const { tool } = acpTerminal({ currentOutput: async () => ({ output: "ran\n", truncated: false }) });
		const text = textOf(await tool.execute("call-direnv-ctrl", { command: "echo ran" }));
		expect(text).not.toContain("\r");
		expect(text).not.toContain("\x1b");
		expect(text).toContain("evil/.envrc");
	});

	it("passes the live session identity on every run and blanks the file once unpersisted", async () => {
		const { bridge, createSpy } = acpTerminal();
		let sessionId = "session-a";
		const fileA = path.join(os.tmpdir(), "sessions", "a.jsonl");
		let sessionFile: string | null = fileA;
		const tool = new BashTool({
			...makeSession(bridge),
			getSessionFile: () => sessionFile,
			// Advisors key tool state as `<id>-advisor`; the env must carry the owning session.
			getSessionId: () => `${sessionId}-advisor`,
			sessionManager: { getSessionId: () => sessionId },
		} as unknown as ToolSession);
		const sessionEnvOf = (call: number) =>
			Object.fromEntries(
				(createSpy.mock.calls[call]![0].env ?? [])
					.filter(({ name }) => name.startsWith("PI_SESSION_") || name === "PI_TOOL_CALL_ID")
					.map(({ name, value }) => [name, value]),
			);

		await tool.execute("call-env-a", { command: "true" });
		sessionId = "session-b";
		sessionFile = null;
		await tool.execute("call-env-b", { command: "true" });

		expect(sessionEnvOf(0)).toEqual({
			PI_SESSION_ID: "session-a",
			PI_SESSION_FILE: fileA,
			PI_TOOL_CALL_ID: "call-env-a",
		});
		// Empty, not absent: an env overlay cannot unset a stale value inherited from a parent omp.
		expect(sessionEnvOf(1)).toEqual({
			PI_SESSION_ID: "session-b",
			PI_SESSION_FILE: "",
			PI_TOOL_CALL_ID: "call-env-b",
		});
	});

	it("extracts graphics from cumulative terminal snapshots without leaking escapes", async () => {
		const frame = await encodeTerminalImage({
			type: "image",
			mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
		});
		const { tool } = acpTerminal({
			waitForExit: async () => ({ exitCode: 7, signal: null }),
			currentOutput: async () => ({ output: `before${frame}after`, truncated: false }),
		});
		const result = await tool.execute("call-image", { command: "remote-image" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("beforeafter");
		expect(textOf(result)).not.toContain("\x1b_G");
		expect(result.content.filter(block => block.type === "image")).toEqual([
			expect.objectContaining({ type: "image", mimeType: "image/png" }),
		]);
	});

	it("does not allocate a client terminal when the signal is already aborted", async () => {
		const { tool, createSpy } = acpTerminal();
		await expect(tool.execute("call-pre-abort", { command: "echo hi" }, AbortSignal.abort())).rejects.toThrow(
			/\[aborted\]/,
		);
		expect(createSpy).toHaveBeenCalledTimes(0);
	});

	it("resolves using the last polled output when final output retrieval fails", async () => {
		shortenAcpWaits();
		const pendingExit = Promise.withResolvers<Exit>();
		let currentOutputCalls = 0;
		const { tool, releaseSpy } = acpTerminal({
			waitForExit: () => pendingExit.promise,
			currentOutput: async () => {
				if (++currentOutputCalls > 1) throw new Error("client output unavailable");
				setTimeout(() => pendingExit.resolve({ exitCode: 0, signal: null }), 0);
				return { output: "polled text", truncated: false };
			},
		});
		const result = await tool.execute("call-output-failure", { command: "echo hi" });
		expect(textOf(result)).toContain("polled text");
		expect(result.isError).toBeUndefined();
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("releases the client terminal when waiting for exit fails", async () => {
		const { tool, releaseSpy } = acpTerminal({
			waitForExit: async () => {
				throw new Error("client wait unavailable");
			},
		});
		await expect(tool.execute("call-exit-failure", { command: "echo hi" })).rejects.toThrow(
			/client wait unavailable/,
		);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("kills and releases the client terminal when the caller aborts", async () => {
		shortenAcpWaits();
		const controller = new AbortController();
		const { tool, killSpy, releaseSpy } = acpTerminal({
			waitForExit: () => Promise.withResolvers<Exit>().promise,
			currentOutput: async () => {
				// Abort during the poll loop, after the handle is assigned.
				controller.abort();
				return { output: "partial", truncated: false };
			},
		});
		await expect(tool.execute("call-abort", { command: "sleep 60" }, controller.signal)).rejects.toThrow(
			/\[aborted\]/,
		);
		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ label: "the command times out", hungPoll: false },
		// A never-settling output RPC exercises the real race against the compressed deadline.
		{ label: "a poll-tick output read hangs", hungPoll: true },
	])(
		"kills and releases the client terminal when $label",
		async ({ hungPoll }) => {
			shortenAcpWaits();
			let killed = false;
			let currentOutputAfterKill = 0;
			const { tool, killSpy, releaseSpy } = acpTerminal({
				waitForExit: () => Promise.withResolvers<Exit>().promise,
				currentOutput: hungPoll
					? () => new Promise(() => {})
					: async () => {
							if (killed) currentOutputAfterKill++;
							return { output: "timeout output", truncated: false };
						},
				kill: async () => {
					killed = true;
				},
			});
			const result = await tool.execute("call-timeout", { command: "sleep 60", timeout: 1 });

			expect(result.isError).toBe(true);
			expect(result.details?.timedOut).toBe(true);
			expect(textOf(result)).toContain("[timed out after 1s]");
			expect(killSpy).toHaveBeenCalledTimes(1);
			expect(releaseSpy).toHaveBeenCalledTimes(1);
			if (!hungPoll) expect(currentOutputAfterKill).toBeGreaterThan(0);
		},
		8000,
	);

	it("returns even when terminal release hangs", async () => {
		// release() truly never settles; only the production grace sleep is compressed.
		shortenAcpWaits();
		const { tool } = acpTerminal({
			currentOutput: async () => ({ output: "done\n", truncated: false }),
			release: () => new Promise<void>(() => {}),
		});
		expect(textOf(await tool.execute("call-hung-release", { command: "echo done" }))).toContain("done");
	}, 8000);

	it.each([
		{ signal: "SIGTERM", exitCode: 143 },
		{ signal: "SIGUNKNOWN", exitCode: 128 },
	])("reports a terminal killed by $signal as exit code $exitCode", async ({ signal, exitCode }) => {
		const { tool } = acpTerminal({ waitForExit: async () => ({ exitCode: null, signal }) });
		const result = await tool.execute("call-signal", { command: "sleep 60" });
		expect(result.isError).toBe(true);
		expect(result.details?.exitCode).toBe(exitCode);
		expect(textOf(result)).toContain(`[exit code ${exitCode}]`);
	});
});

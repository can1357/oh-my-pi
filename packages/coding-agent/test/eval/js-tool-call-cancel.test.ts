import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { toolSession } from "../helpers/ucodingagen7";

afterAll(async () => {
	await disposeAllVmContexts();
});

function sessionWith(cwd: string, tools: Record<string, unknown>): ToolSession {
	return toolSession(cwd, {
		settings: Settings.isolated({
			"bash.direnv": "off",
			"bashInterceptor.enabled": false,
		}),
		getToolByName: name => tools[name] as never,
	});
}

const run = (session: ToolSession, code: string) =>
	executeJs(code, { cwd: session.cwd, sessionId: `tool-cancel-${crypto.randomUUID()}`, session, timeoutMs: 30_000 });

const textTool = (
	name: string,
	execute: (params: Record<string, unknown>, signal?: AbortSignal) => Promise<string>,
) => ({
	name,
	label: name,
	description: name,
	parameters: { type: "object", properties: {} },
	async execute(_id: string, params: Record<string, unknown>, signal?: AbortSignal) {
		return { content: [{ type: "text", text: await execute(params, signal) }] };
	},
});

describe("a JS cell's per-call abort signal", () => {
	it("aborts only the call it was passed to, leaving the cell and its other calls running", async () => {
		const started = Promise.withResolvers<void>();
		const abortSeen = Promise.withResolvers<void>();
		const observed = { slowAborted: false, peerAborted: false };
		const tools = {
			// Runs until its own signal aborts.
			slow: textTool("slow", async (_params, signal) => {
				started.resolve();
				const stopped = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
				await stopped.promise;
				observed.slowAborted = signal?.aborted ?? false;
				abortSeen.resolve();
				return "slow stopped";
			}),
			// Runs until the other call has observed its abort, so it is in flight when that abort lands.
			peer: textTool("peer", async (_params, signal) => {
				await abortSeen.promise;
				observed.peerAborted = signal?.aborted ?? false;
				return "peer finished";
			}),
			started: textTool("started", async () => {
				await started.promise;
				return "started";
			}),
		};
		const result = await run(
			sessionWith(process.cwd(), tools),
			`const ac = new AbortController();
			const a = tool.slow({}, { signal: ac.signal });
			const b = tool.peer({});
			await tool.started({});
			ac.abort(new Error("stop slow"));
			const settled = await a.then(() => "resolved", error => error.message);
			print(settled + "," + (await b));`,
		);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("stop slow,peer finished");
		expect(observed).toEqual({ slowAborted: true, peerAborted: false });
	});

	it("rejects with the signal's reason even when the tool ignores its cancel", async () => {
		const release = Promise.withResolvers<void>();
		let outcome: unknown;
		let sawCancel: boolean | undefined;
		const tools = {
			// Never looks at its signal; it ends only once the cell has moved past its call.
			stubborn: textTool("stubborn", async (_params, signal) => {
				await release.promise;
				sawCancel = signal?.aborted;
				return "too late";
			}),
			settled: textTool("settled", async params => {
				outcome = params.outcome;
				release.resolve();
				return "";
			}),
		};
		const result = await run(
			sessionWith(process.cwd(), tools),
			`const ac = new AbortController();
			const call = tool.stubborn({}, { signal: ac.signal });
			const reason = new Error("gave up");
			ac.abort(reason);
			const outcome = await call.then(() => "resolved", error => (error === reason ? "same reason" : String(error)));
			await tool.settled({ outcome });`,
		);
		expect(result.exitCode).toBe(0);
		expect(outcome).toBe("same reason");
		// The host call was still cancelled.
		expect(sawCancel).toBe(true);
	});

	it("rejects without starting the call when the signal is already aborted", async () => {
		let started = false;
		const tools = {
			never: textTool("never", async () => {
				started = true;
				return "ran";
			}),
		};
		const result = await run(
			sessionWith(process.cwd(), tools),
			`const ac = new AbortController(); ac.abort();
			try { await tool.never({}, { signal: ac.signal }); print("resolved"); } catch (e) { print("rejected"); }`,
		);
		expect(result.output).toContain("rejected");
		expect(started).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"kills the process of a running bash command when its call is aborted",
		async () => {
			const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tool-cancel-")));
			try {
				const pidFile = path.join(dir, "pid");
				const bash = new BashTool(sessionWith(dir, {}));
				// A real process, not an embedded-shell builtin: `exec` replaces the shell, so the pid it writes is the
				// pid of the program that would otherwise run for 30 s.
				const command = `/bin/sh -c 'echo $$ > ${pidFile}; exec /bin/sleep 30'`;
				const result = await run(
					sessionWith(dir, { bash }),
					`const ac = new AbortController();
				const call = tool.bash({ command: ${JSON.stringify(command)} }, { signal: ac.signal });
				let pid = "";
				while (!pid) {
					await Bun.sleep(5);
					pid = (await Bun.file(${JSON.stringify(pidFile)}).text().catch(() => "")).trim();
				}
				const liveBefore = (() => { try { process.kill(Number(pid), 0); return true; } catch { return false; } })();
				ac.abort();
				await call.catch(() => {});
				// The call settles at the abort; the host kills the command right behind it.
				const live = () => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
				while (live()) await Bun.sleep(5);
				print(JSON.stringify({ pid: Number(pid), liveBefore }));`,
				);
				expect(result.exitCode).toBe(0);
				const { pid, liveBefore } = JSON.parse(result.output.trim()) as { pid: number; liveBefore: boolean };
				expect(pid).toBeGreaterThan(1);
				// The command was running when the call was aborted, and the cancel killed it.
				expect(liveBefore).toBe(true);
				expect(() => process.kill(pid, 0)).toThrow();
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);
});

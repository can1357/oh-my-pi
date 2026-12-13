import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { isRecord, removeWithRetries } from "@oh-my-pi/pi-utils";

interface WireResponse {
	id?: string;
	type: "response";
	command: string;
	success: boolean;
	data?: unknown;
	error?: string;
	code?: string;
}

/**
 * Minimal raw-protocol peer for verifying the JSONL response and rejection
 * contracts independently of the typed client.
 */
function spawnRawRpcPeer(cwd: string) {
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "bash-rpc-agent.ts")], {
		cwd,
		env: { ...process.env, PI_CODING_AGENT_DIR: cwd, PI_NO_TITLE: "1" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const pending = new Map<
		string,
		{ resolve: (response: WireResponse) => void; reject: (error: Error) => void; timer: Timer }
	>();
	let stderrTail = "";
	const stderrDecoder = new TextDecoder();
	const stderrReader = child.stderr.getReader();
	const stderrDone = (async () => {
		try {
			while (true) {
				const { done, value } = await stderrReader.read();
				if (done) return;
				stderrTail = (stderrTail + stderrDecoder.decode(value, { stream: true })).slice(-4096);
			}
		} finally {
			stderrReader.releaseLock();
		}
	})();
	stderrDone.catch(() => {});

	let lineBuffer = "";
	const stdoutDecoder = new TextDecoder();
	const stdoutReader = child.stdout.getReader();
	const failPending = (message: string) => {
		for (const waiter of pending.values()) {
			clearTimeout(waiter.timer);
			waiter.reject(new Error(message));
		}
		pending.clear();
	};
	const readDone = (async () => {
		try {
			while (true) {
				const { done, value } = await stdoutReader.read();
				if (done) break;
				lineBuffer += stdoutDecoder.decode(value, { stream: true });
				for (;;) {
					const newline = lineBuffer.indexOf("\n");
					if (newline === -1) break;
					const line = lineBuffer.slice(0, newline);
					lineBuffer = lineBuffer.slice(newline + 1);
					if (line.trim().length === 0) continue;
					let frame: unknown;
					try {
						frame = JSON.parse(line);
					} catch {
						continue;
					}
					if (!isRecord(frame) || frame.type !== "response" || typeof frame.id !== "string") continue;
					const waiter = pending.get(frame.id);
					if (!waiter) continue;
					pending.delete(frame.id);
					clearTimeout(waiter.timer);
					waiter.resolve(frame as unknown as WireResponse);
				}
			}
		} finally {
			stdoutReader.releaseLock();
			failPending(`RPC process closed stdout before answering; stderr tail: ${stderrTail}`);
		}
	})();
	readDone.catch(() => {});

	let nextId = 0;
	return {
		/** Send one command frame and await its correlated response frame. */
		async command(type: string, params: Record<string, unknown> = {}): Promise<WireResponse> {
			const id = `cmd-${++nextId}`;
			const { promise, resolve, reject } = Promise.withResolvers<WireResponse>();
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`Timed out waiting 15s for "${type}" response; stderr tail: ${stderrTail}`));
			}, 15_000);
			pending.set(id, { resolve, reject, timer });
			child.stdin.write(`${JSON.stringify({ id, type, ...params })}\n`);
			await child.stdin.flush();
			return promise;
		},
		async stop(): Promise<void> {
			child.kill();
			await child.exited.catch(() => {});
			await readDone.catch(() => {});
			await stderrDone.catch(() => {});
		},
	};
}

describe.skipIf(process.platform !== "win32")("RPC powershell command", () => {
	let peer: ReturnType<typeof spawnRawRpcPeer>;
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-powershell-"));
		peer = spawnRawRpcPeer(directory);
	});

	afterEach(async () => {
		await peer.stop();
		await removeWithRetries(directory);
	});

	test("runs a PowerShell command and returns its output", async () => {
		const response = await peer.command("powershell", { command: "Write-Output shared-marker" });
		expect(response.success).toBe(true);
		const data = response.data as { output: string; cancelled: boolean };
		expect(data.output).toContain("shared-marker");
		expect(data.cancelled).toBe(false);
	}, 30_000);

	test("keeps excluded output out of model context while recording it", async () => {
		const shared = await peer.command("powershell", { command: "Write-Output shared-marker" });
		expect(shared.success).toBe(true);
		const priv = await peer.command("powershell", {
			command: "Write-Output private-marker",
			excludeFromContext: true,
		});
		expect(priv.success).toBe(true);

		const messagesResponse = await peer.command("get_messages");
		expect(messagesResponse.success).toBe(true);
		const messages = (messagesResponse.data as { messages: AgentMessage[] }).messages;
		const executions = messages.filter(message => message.role === "bashExecution");
		expect(executions.length).toBe(2);
		const modelContext = JSON.stringify(convertToLlm(messages));
		expect(modelContext).toContain("shared-marker");
		expect(modelContext).not.toContain("private-marker");
	}, 30_000);

	test("rejects a non-boolean excludeFromContext before running the command", async () => {
		const response = await peer.command("powershell", {
			command: "Set-Content -Path refused.txt -Value leaked",
			excludeFromContext: "true",
		});
		expect(response.success).toBe(false);
		expect(response.error).toContain("excludeFromContext must be a boolean");
		expect(await Bun.file(path.join(directory, "refused.txt")).exists()).toBe(false);
		const messagesResponse = await peer.command("get_messages");
		expect((messagesResponse.data as { messages: AgentMessage[] }).messages).toEqual([]);
	}, 30_000);

	test("abort_powershell cancels a running command", async () => {
		const runPromise = peer.command("powershell", {
			command: "Start-Sleep -Seconds 30; Write-Output done",
		});
		// Give the background-dispatched command a beat to register its abort controller.
		await Bun.sleep(1_000);
		const abortResponse = await peer.command("abort_powershell");
		expect(abortResponse.success).toBe(true);
		const runResponse = await runPromise;
		expect(runResponse.success).toBe(true);
		const data = runResponse.data as { cancelled: boolean; output: string };
		expect(data.cancelled).toBe(true);
		expect(data.output).not.toContain("done");
	}, 30_000);

	test("bash and abort_bash still answer alongside the new commands", async () => {
		const response = await peer.command("bash", { command: "printf bash-marker" });
		expect(response.success).toBe(true);
		expect((response.data as { output: string }).output).toContain("bash-marker");
		const abortResponse = await peer.command("abort_bash");
		expect(abortResponse.success).toBe(true);
	}, 30_000);
});

describe.skipIf(process.platform === "win32")("RPC powershell command off Windows", () => {
	let peer: ReturnType<typeof spawnRawRpcPeer>;
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-powershell-"));
		peer = spawnRawRpcPeer(directory);
	});

	afterEach(async () => {
		await peer.stop();
		await removeWithRetries(directory);
	});

	test("fails through the PowerShell runner's Windows gate as an error response", async () => {
		const response = await peer.command("powershell", { command: "Write-Output unreachable" });
		expect(response.success).toBe(false);
		expect(response.error).toContain("The PowerShell tool is supported only on Windows");
		const abortResponse = await peer.command("abort_powershell");
		expect(abortResponse.success).toBe(true);
	}, 30_000);
});

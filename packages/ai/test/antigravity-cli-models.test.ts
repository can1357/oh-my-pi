import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { listAntigravityCliModels } from "@oh-my-pi/pi-ai/providers/antigravity-cli/acp";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import { AgyHost, type AgyConnection, type AgyTransport } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { SessionConfigOption, SessionNotification } from "@oh-my-pi/pi-utils/acp";

const cleanupDirs: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const dir of cleanupDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	cleanupDirs.push(dir);
	return dir;
}

async function probeWorkDirs(): Promise<string[]> {
	return (await fs.readdir(os.tmpdir())).filter(name => name.startsWith("omp-agy-models-")).sort();
}

function agyApiKey(): string {
	return JSON.stringify({
		token: "test-token",
		refreshToken: "test-refresh",
		expiresAt: Date.now() + 3_600_000,
		email: "user@example.test",
	});
}

function hostHarness(
	advertised: readonly string[] | undefined,
	model: Model = getBundledModel("antigravity-cli", "gemini-4-hydrogen"),
) {
	const configOptions: SessionConfigOption[] = advertised
		? [
				{
					id: "model",
					name: "Model",
					type: "select",
					currentValue: advertised[0] ?? "",
					options: advertised.map(value => ({ value, name: value })),
				},
			]
		: [];
	const setModelCalls: string[] = [];
	let promptCalls = 0;
	const closed = Promise.withResolvers<number>();
	let closeOnce = false;

	let onUpdate: ((notification: SessionNotification) => void) | undefined;
	const connection: AgyConnection = {
		signal: new AbortController().signal,
		initialize: async () => ({ protocolVersion: 1 }),
		newSession: async () => ({ sessionId: crypto.randomUUID(), configOptions }),
		loadSession: async () => ({ configOptions }),
		closeSession: async () => ({}),
		setSessionConfigOption: async params => {
			if (params.configId === "model") setModelCalls.push(String(params.value));
			return { configOptions };
		},
		prompt: async params => {
			promptCalls++;
			onUpdate?.({
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
			});
			return { stopReason: "end_turn" };
		},
		cancel: async () => {},
	};
	const transport: AgyTransport = {
		connection,
		exited: closed.promise,
		close: () => {
			if (closeOnce) return;
			closeOnce = true;
			closed.resolve(0);
		},
	};
	return {
		setModelCalls,
		promptCount: () => promptCalls,
		async run(reasoning?: string, geminiDir?: string): Promise<void> {
			const dir = geminiDir ?? (await tempDir("agy-roster-host-"));
			const host = new AgyHost({
				resolveBinary: async () => "/fake/agy",
				startTransport: async options => {
					onUpdate = options.onUpdate;
					return transport;
				},
				startupTimeoutMs: 5_000,
			});
			try {
				await host.step(
					model,
					{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
					{ geminiDir: dir, reasoning },
					new StepWriter(model, new AssistantMessageEventStream()),
				);
			} finally {
				await host.dispose();
			}
		},
	};
}

/** In-memory ACP agent driven through the real ClientSideConnection framing. */
function stubAcpBinary(
	respond: (method: string) => Record<string, unknown> | undefined,
	state?: { spawned: number; killed: number },
): void {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const spawnImpl = () => {
		if (state) state.spawned++;
		let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
		let ended = false;
		let buffer = "";
		const exited = Promise.withResolvers<number>();
		const close = () => {
			if (ended) return;
			ended = true;
			if (state) state.killed++;
			try {
				controller?.close();
			} catch {
				// Stream already closed.
			}
			exited.resolve(0);
		};
		const send = (message: Record<string, unknown>) => {
			if (ended || !controller) return;
			controller.enqueue(encoder.encode(`${JSON.stringify(message)}\n`));
		};
		const stdout = new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
		});
		return {
			stdout,
			stdin: {
				write(chunk: Uint8Array) {
					buffer += decoder.decode(chunk, { stream: true });
					for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
						const line = buffer.slice(0, newline);
						buffer = buffer.slice(newline + 1);
						if (!line.trim()) continue;
						const message: unknown = JSON.parse(line);
						if (typeof message !== "object" || message === null) continue;
						const id = Reflect.get(message, "id");
						const method = Reflect.get(message, "method");
						if (id === undefined || typeof method !== "string") continue;
						const result = respond(method);
						if (result !== undefined) send({ jsonrpc: "2.0", id, result });
					}
				},
				flush: () => Promise.resolve(),
				end: () => {
					close();
					return Promise.resolve();
				},
			},
			exited: exited.promise,
			kill: close,
		};
	};
	vi.spyOn(Bun, "spawn").mockImplementation(spawnImpl as unknown as typeof Bun.spawn);
}

it("maps an advertised effort alias to the exact ACP option value in chat", async () => {
	const harness = hostHarness(["gemini-4-hydrogen-extra-high"]);
	await harness.run("xhigh");
	expect(harness.setModelCalls).toEqual(["gemini-4-hydrogen-extra-high"]);
	expect(harness.promptCount()).toBe(1);
});

it("rejects a requested effort the roster does not offer instead of silently downgrading it", async () => {
	const harness = hostHarness(["gemini-4-hydrogen-medium"]);
	await expect(harness.run("high")).rejects.toThrow(/Unknown model ID: gemini-4-hydrogen/);
	expect(harness.setModelCalls).toEqual([]);
	expect(harness.promptCount()).toBe(0);
});

it("still sends the bare model id when the session reports no model roster", async () => {
	const harness = hostHarness(undefined);
	await harness.run("high");
	expect(harness.setModelCalls).toEqual(["gemini-4-hydrogen"]);
	expect(harness.promptCount()).toBe(1);
});

it("lists the exact ACP model option values over a stand-in session and cleans up", async () => {
	const dir = await tempDir("agy-probe-");
	vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(path.join(dir, "gemini"));
	vi.stubEnv("PI_AGY_PATH", "/fake/agy");
	const state = { spawned: 0, killed: 0 };
	const advertised = [
		"gemini-4-hydrogen-low",
		"gemini-4-hydrogen-high",
		"gemini-4-carbon-disabled",
		"gpt-oss-120b-medium",
	];
	stubAcpBinary(method => {
		if (method === "initialize") return { protocolVersion: 1 };
		if (method === "session/new") {
			return {
				sessionId: crypto.randomUUID(),
				configOptions: [
					{
						id: "model",
						name: "Model",
						type: "select",
						currentValue: advertised[0],
						options: advertised.map(value => ({ value, name: value })),
					},
				],
			};
		}
		return undefined;
	}, state);

	const before = await probeWorkDirs();
	expect(await listAntigravityCliModels(agyApiKey())).toEqual(advertised);
	expect(await probeWorkDirs()).toEqual(before);
	expect(state.spawned).toBe(1);
	expect(state.killed).toBe(1);
});

it("removes its temp work directory when spawning agy fails", async () => {
	const dir = await tempDir("agy-probe-spawn-fail-");
	vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(path.join(dir, "gemini"));
	vi.stubEnv("PI_AGY_PATH", path.join(dir, "missing-agy"));
	vi.spyOn(Bun, "spawn").mockImplementation(() => {
		throw new Error("spawn ENOENT");
	});

	const before = await probeWorkDirs();
	await expect(listAntigravityCliModels(agyApiKey())).rejects.toThrow("spawn ENOENT");
	expect(await probeWorkDirs()).toEqual(before);
});

it("honors an abort that fires during temp directory creation without spawning or leaking", async () => {
	const dir = await tempDir("agy-probe-abort-");
	vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(path.join(dir, "gemini"));
	vi.stubEnv("PI_AGY_PATH", "/fake/agy");
	const controller = new AbortController();
	const realMkdtemp = fs.mkdtemp;
	const mkdtempImpl = async (prefix: string) => {
		const created = await realMkdtemp(prefix);
		if (prefix.includes("omp-agy-models-")) controller.abort(new Error("discovery deadline"));
		return created;
	};
	vi.spyOn(fs, "mkdtemp").mockImplementation(mkdtempImpl as typeof fs.mkdtemp);
	const state = { spawned: 0, killed: 0 };
	stubAcpBinary(method => {
		if (method === "initialize") return { protocolVersion: 1 };
		if (method === "session/new") return { sessionId: crypto.randomUUID(), configOptions: [] };
		return undefined;
	}, state);

	const before = await probeWorkDirs();
	await expect(listAntigravityCliModels(agyApiKey(), controller.signal)).rejects.toThrow("discovery deadline");
	expect(state.spawned).toBe(0);
	expect(await probeWorkDirs()).toEqual(before);
});

it("aborts a stalled ACP initialize promptly, kills the child, and removes its temp directory", async () => {
	const dir = await tempDir("agy-probe-stall-");
	vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(path.join(dir, "gemini"));
	vi.stubEnv("PI_AGY_PATH", "/fake/agy");
	const state = { spawned: 0, killed: 0 };
	// Never answer initialize: the child stays open until killed.
	stubAcpBinary(() => undefined, state);
	const controller = new AbortController();

	const before = await probeWorkDirs();
	const pending = listAntigravityCliModels(agyApiKey(), controller.signal);
	const outcome = pending.then(
		() => new Error("discovery resolved unexpectedly"),
		error => error,
	);
	const abortTimer = setTimeout(() => controller.abort(new Error("listing cancelled")), 50);
	const timeoutRejecter = Promise.withResolvers<never>();
	const timeout = setTimeout(() => timeoutRejecter.reject(new Error("discovery did not reject after abort")), 5_000);
	try {
		const error: unknown = await Promise.race([outcome, timeoutRejecter.promise]);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe("listing cancelled");
		expect(state.killed).toBe(1);
		expect(await probeWorkDirs()).toEqual(before);
	} finally {
		clearTimeout(abortTimer);
		clearTimeout(timeout);
	}
});

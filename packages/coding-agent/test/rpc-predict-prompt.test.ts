import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ComposerPredictionController } from "@oh-my-pi/pi-coding-agent/modes/controllers/composer-prediction-controller";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import {
	RPC_PROMPT_PREDICTION_MAX_TIMEOUT_MS,
	resolveRpcPromptPredictionTimeoutMs,
	RpcPromptPredictor,
	type RpcPromptPredictionSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-prediction";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, readJsonl, removeWithRetries } from "@oh-my-pi/pi-utils";
import { Composer } from "../src/ui/composer/composer";
import { assistantMessage, useSessionHarness, userMessage } from "./helpers/agent-session-8";
import { emptyUsage } from "./helpers/retry-fallback-harness";

const command = [process.execPath, path.join(import.meta.dir, "fixtures", "predict-prompt-rpc-agent.ts")];

interface EphemeralCallRecord {
	minimizeEffort?: boolean;
	hasTools: boolean;
	hasOnUsage?: boolean;
	hasPurpose?: boolean;
}

const at = (value: unknown, ...keys: string[]): unknown =>
	keys.reduce<unknown>((current, key) => (isRecord(current) ? current[key] : undefined), value);

async function existsIn(dir: string, name: string): Promise<boolean> {
	return fs
		.access(path.join(dir, name))
		.then(() => true)
		.catch(() => false);
}

async function waitForFileIn(dir: string, name: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!(await existsIn(dir, name))) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${name}`);
		await Bun.sleep(10);
	}
}

async function readCallsIn(dir: string): Promise<EphemeralCallRecord[]> {
	const text = await fs.readFile(path.join(dir, "ephemeral-calls.jsonl"), "utf8").catch(() => "");
	return text
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as EphemeralCallRecord);
}

describe("RPC predict_prompt", () => {
	let client: RpcClient | undefined;
	let childProcess: ReturnType<typeof Bun.spawn> | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (childProcess) {
			try {
				childProcess.kill();
			} catch {
				// Process may already have exited.
			}
			await childProcess.exited.catch(() => {});
			childProcess = undefined;
		}
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	async function start() {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-predict-prompt-"));
		const dir = directory;
		const rpc = new RpcClient({
			command,
			cwd: dir,
			env: { PI_CODING_AGENT_DIR: dir, PI_NO_TITLE: "1" },
		});
		client = rpc;
		await rpc.start();
		return {
			dir,
			rpc,
			readCalls: () => readCallsIn(dir),
			exists: (name: string) => existsIn(dir, name),
			waitForFile: (name: string) => waitForFileIn(dir, name),
		};
	}

	async function spawnRaw() {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-predict-prompt-"));
		const dir = directory;
		const child = Bun.spawn(command, {
			cwd: dir,
			env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		childProcess = child;
		const frames: unknown[] = [];
		let waiter: (() => void) | undefined;
		let ended = false;
		const wake = () => {
			const current = waiter;
			waiter = undefined;
			current?.();
		};
		const reading = (async () => {
			try {
				for await (const parsed of readJsonl<unknown>(child.stdout)) {
					frames.push(parsed);
					wake();
				}
			} finally {
				ended = true;
				wake();
			}
		})();
		const waitForFrame = async (match: (frame: unknown) => boolean): Promise<unknown> => {
			for (;;) {
				const found = frames.find(match);
				if (found !== undefined) return found;
				if (ended) throw new Error("RPC stdout ended before the expected frame");
				const { promise, resolve } = Promise.withResolvers<void>();
				waiter = resolve;
				await promise;
			}
		};
		const send = (frame: Record<string, unknown>) => {
			child.stdin.write(`${JSON.stringify(frame)}\n`);
			child.stdin.flush();
		};
		return {
			dir,
			child,
			frames,
			reading,
			waitForFrame,
			send,
			readCalls: () => readCallsIn(dir),
			exists: (name: string) => existsIn(dir, name),
			waitForFile: (name: string) => waitForFileIn(dir, name),
		};
	}

	test("returns empty list on empty session without invoking ephemeral turn", async () => {
		const { rpc, readCalls } = await start();
		expect(await rpc.predictPrompt()).toEqual([]);
		expect(await readCalls()).toEqual([]);
	}, 30_000);

	test("returns single and multiple suggestions with cache-preserving options and honors skip", async () => {
		const { rpc, readCalls } = await start();
		await rpc.promptAndWait("hello");
		expect(await rpc.predictPrompt()).toEqual(["Run the test suite"]);

		const calls = await readCalls();
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ minimizeEffort: true, hasTools: false, hasOnUsage: true, hasPurpose: false });

		await rpc.promptAndWait("trigger-multi");
		expect(await rpc.predictPrompt({ alternatives: true })).toEqual(["First guess", "Second guess", "Third guess"]);

		await rpc.promptAndWait("trigger-skip");
		expect(await rpc.predictPrompt()).toEqual([]);
	}, 30_000);

	test("honors expectedLeafId staleness guard", async () => {
		const { rpc, readCalls } = await start();
		await rpc.promptAndWait("hello");
		const entries = await rpc.getEntries();
		expect(entries.leafId).toBeTruthy();

		expect(await rpc.predictPrompt({ expectedLeafId: "stale-leaf" })).toEqual([]);
		expect(await readCalls()).toEqual([]);

		expect(await rpc.predictPrompt({ expectedLeafId: entries.leafId! })).toEqual(["Run the test suite"]);
		expect(await readCalls()).toHaveLength(1);
	}, 30_000);

	test("supersedes an earlier slow in-flight prediction", async () => {
		const { rpc, exists, waitForFile } = await start();
		await rpc.promptAndWait("trigger-slow");
		const first = rpc.predictPrompt();
		await waitForFile("prediction-started");
		const second = rpc.predictPrompt();
		expect(await first).toEqual([]);
		expect(await second).toEqual(["Second winner"]);
		expect(await exists("prediction-aborted")).toBe(true);
	}, 30_000);

	test("cancels an in-flight prediction immediately when a new prompt arrives", async () => {
		const { rpc, exists, waitForFile } = await start();
		await rpc.promptAndWait("trigger-slow");
		const pending = rpc.predictPrompt();
		await waitForFile("prediction-started");
		await rpc.promptAndWait("follow up");
		expect(await pending).toEqual([]);
		expect(await exists("prediction-aborted")).toBe(true);
	}, 30_000);

	test("cancels an in-flight prediction on new_session", async () => {
		const { rpc, exists, waitForFile } = await start();
		await rpc.promptAndWait("trigger-slow");
		const pending = rpc.predictPrompt();
		await waitForFile("prediction-started");
		await rpc.newSession();
		expect(await pending).toEqual([]);
		expect(await exists("prediction-aborted")).toBe(true);
	}, 30_000);

	test("does not start a prediction while switch_session is paused in session_before_switch", async () => {
		const { dir, rpc, readCalls, waitForFile } = await start();
		await rpc.promptAndWait("first");
		const session1File = (await rpc.getState()).sessionFile!;
		await rpc.newSession();
		await rpc.promptAndWait("second");
		const entries = await rpc.getEntries();
		expect(entries.leafId).toBeTruthy();

		await fs.writeFile(path.join(dir, "hold-switch"), "");
		const switching = rpc.switchSession({ sessionPath: session1File });
		await waitForFile("switch-held");

		expect(await rpc.predictPrompt({ expectedLeafId: entries.leafId! })).toEqual([]);
		expect(await readCalls()).toEqual([]);

		await rpc.abortBranchSummary();
		expect((await switching).cancelled).toBe(false);
	}, 30_000);

	test("cancels an in-flight prediction and blocks new ones while branch is paused in session_before_branch", async () => {
		const { dir, rpc, readCalls, exists, waitForFile } = await start();
		await rpc.promptAndWait("trigger-slow");
		const messages = await rpc.getBranchMessages();
		expect(messages.length).toBeGreaterThan(0);
		const pending = rpc.predictPrompt();
		await waitForFile("prediction-started");

		await fs.writeFile(path.join(dir, "hold-branch"), "");
		const branching = rpc.branch(messages[0]!.entryId);
		await waitForFile("branch-held");

		expect(await pending).toEqual([]);
		expect(await exists("prediction-aborted")).toBe(true);
		expect(await rpc.predictPrompt()).toEqual([]);
		expect(await readCalls()).toHaveLength(1);

		await rpc.abortBranchSummary();
		expect((await branching).cancelled).toBe(false);
	}, 30_000);

	test("cancels an in-flight prediction on stdin EOF and settles it as empty before exit", async () => {
		const { child, reading, waitForFrame, send, exists, waitForFile } = await spawnRaw();
		send({ id: "p0", type: "prompt", message: "trigger-slow" });
		await waitForFrame(f => at(f, "type") === "prompt_result" && at(f, "id") === "p0");

		send({ id: "p_eof", type: "predict_prompt" });
		await waitForFile("prediction-started");

		child.stdin.end();
		const exitCode = await child.exited;
		await reading;

		expect(exitCode).toBe(0);
		expect(await exists("prediction-aborted")).toBe(true);
		const response = await waitForFrame(f => at(f, "type") === "response" && at(f, "id") === "p_eof");
		expect(response).toMatchObject({
			id: "p_eof",
			type: "response",
			command: "predict_prompt",
			success: true,
			data: { suggestions: [] },
		});
	}, 30_000);

	test("cancels an in-flight prediction and skips new ones when pi.shutdown() is requested", async () => {
		const { child, reading, waitForFrame, send, readCalls, exists, waitForFile } = await spawnRaw();
		send({ id: "keep", type: "prompt", message: "/keep-context" });
		await waitForFrame(f => at(f, "type") === "response" && at(f, "id") === "keep");

		send({ id: "p0", type: "prompt", message: "trigger-slow" });
		await waitForFrame(f => at(f, "type") === "prompt_result" && at(f, "id") === "p0");

		// Keep shutdownCoordinator.drain() open so pred2 runs while shutdownState.requested is true.
		send({ id: "b1", type: "bash", command: "touch bash-started && sleep 30" });
		await waitForFile("bash-started");

		send({ id: "pred1", type: "predict_prompt" });
		await waitForFile("prediction-started");

		// abort_branch_summary is a background command excluded from PROMPT_PREDICTION_CANCEL_COMMANDS,
		// so this verifies onShutdown() itself cancels pred1.
		send({ id: "shut", type: "abort_branch_summary" });
		await waitForFrame(f => at(f, "type") === "response" && at(f, "id") === "shut");

		const pred1 = await waitForFrame(f => at(f, "type") === "response" && at(f, "id") === "pred1");
		expect(pred1).toMatchObject({
			id: "pred1",
			type: "response",
			command: "predict_prompt",
			success: true,
			data: { suggestions: [] },
		});
		expect(await exists("prediction-aborted")).toBe(true);

		send({ id: "pred2", type: "predict_prompt" });
		const pred2 = await waitForFrame(f => at(f, "type") === "response" && at(f, "id") === "pred2");
		expect(pred2).toMatchObject({
			id: "pred2",
			type: "response",
			command: "predict_prompt",
			success: true,
			data: { suggestions: [] },
		});
		expect(await readCalls()).toHaveLength(1);

		send({ id: "ab1", type: "abort_bash" });
		const exitCode = await child.exited;
		await reading;
		expect(exitCode).toBe(0);
	}, 30_000);

	test("rejects malformed parameter types at the wire boundary with field-specific errors", async () => {
		const { waitForFrame, send } = await spawnRaw();

		send({ id: "bad-alt", type: "predict_prompt", alternatives: "yes" });
		const badAlt = await waitForFrame(f => at(f, "type") === "response" && at(f, "id") === "bad-alt");
		expect(badAlt).toMatchObject({
			id: "bad-alt",
			type: "response",
			command: "predict_prompt",
			success: false,
		});
		expect(String(at(badAlt, "error"))).toContain("alternatives must be a boolean");

		send({ id: "bad-leaf", type: "predict_prompt", expectedLeafId: 123 });
		const badLeaf = await waitForFrame(f => at(f, "type") === "response" && at(f, "id") === "bad-leaf");
		expect(badLeaf).toMatchObject({
			id: "bad-leaf",
			type: "response",
			command: "predict_prompt",
			success: false,
		});
		expect(String(at(badLeaf, "error"))).toContain("expectedLeafId must be a string");
	}, 30_000);
});

describe("RpcPromptPredictor unit guards", () => {
	test("caps composer.predictionTimeoutMs at the RPC ceiling", () => {
		expect(resolveRpcPromptPredictionTimeoutMs(Settings.isolated({ "composer.predictionTimeoutMs": 15_000 }))).toBe(
			15_000,
		);
		expect(resolveRpcPromptPredictionTimeoutMs(Settings.isolated({ "composer.predictionTimeoutMs": 60_000 }))).toBe(
			60_000,
		);
		expect(resolveRpcPromptPredictionTimeoutMs(Settings.isolated({ "composer.predictionTimeoutMs": 120_000 }))).toBe(
			RPC_PROMPT_PREDICTION_MAX_TIMEOUT_MS,
		);
	});

	test("skips prediction without calling the model when sideTurnCache is never", async () => {
		let calls = 0;
		const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5")!, sideTurnCache: "never" as const };
		const session: RpcPromptPredictionSession = {
			model,
			thinkingLevel: undefined,
			messages: [assistantMessage("Done.")],
			isStreaming: false,
			isCompacting: false,
			settings: Settings.isolated({}),
			sessionManager: SessionManager.inMemory(),
			ephemeralMaxTokensPreservesRequest: () => true,
			runEphemeralTurn: async () => {
				calls++;
				throw new Error("should not be called");
			},
		};
		const predictor = new RpcPromptPredictor(session);
		expect(await predictor.predict()).toEqual([]);
		expect(calls).toBe(0);
	});

	test("drops a prediction when canPredict turns false while in flight", async () => {
		let allowed = true;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const sessionManager = SessionManager.inMemory();
		const msg = assistantMessage("Done.");
		sessionManager.appendMessage(msg);
		const session: RpcPromptPredictionSession = {
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			thinkingLevel: undefined,
			messages: [msg],
			isStreaming: false,
			isCompacting: false,
			settings: Settings.isolated({}),
			sessionManager,
			ephemeralMaxTokensPreservesRequest: () => true,
			runEphemeralTurn: async () => {
				started.resolve();
				await release.promise;
				return { replyText: "Run tests", assistantMessage: assistantMessage("Run tests"), messages: [] };
			},
		};
		const predictor = new RpcPromptPredictor(session, { canPredict: () => allowed });
		const pending = predictor.predict();
		await started.promise;
		allowed = false;
		release.resolve();
		expect(await pending).toEqual([]);
	});
});

describe("RpcPromptPredictor usage journaling isolation", () => {
	const harness = useSessionHarness();

	function scriptedSideStream(onStart: (stream: AssistantMessageEventStream, model: Model) => void): StreamFn {
		return model => {
			const stream = new AssistantMessageEventStream();
			onStart(stream, model);
			return stream;
		};
	}

	function finishReply(stream: AssistantMessageEventStream, model: Model, text: string): void {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...emptyUsage(), input: 12, output: 4, totalTokens: 16 },
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
		stream.push({ type: "done", reason: "stop", message });
	}

	test("journals spend with usageOnly so neither normal nor late cancelled RPC replies restore in the TUI", async () => {
		const sideDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-predict-usage-"));
		try {
			const manager = SessionManager.create(sideDir, sideDir);
			manager.appendMessage(userMessage("hello"));
			const replyMessage = assistantMessage("Done.");
			manager.appendMessage(replyMessage);
			const file = manager.getSessionFile()!;

			const streamStarted: Array<{ stream: AssistantMessageEventStream; model: Model }> = [];
			let onStreamStart: (() => void) | undefined;
			const { session } = harness.create({
				sessionManager: manager,
				messages: manager.buildSessionContext().messages,
				config: {
					sideStreamFn: scriptedSideStream((stream, model) => {
						streamStarted.push({ stream, model });
						onStreamStart?.();
					}),
				},
			});
			const predictor = new RpcPromptPredictor(session);

			// Case 1: Normal completion returns suggestion and journals usage without completion payload.
			const firstReady = Promise.withResolvers<void>();
			onStreamStart = firstReady.resolve;
			const first = predictor.predict();
			await firstReady.promise;
			finishReply(streamStarted[0]!.stream, streamStarted[0]!.model, "Run the test suite");
			expect(await first).toEqual(["Run the test suite"]);

			const usageAfterFirst = manager.getEntries().filter(entry => entry.type === "model_usage");
			expect(usageAfterFirst).toHaveLength(1);
			expect(usageAfterFirst[0]).toMatchObject({
				purpose: "composer-prediction",
				stopReason: "stop",
				usage: { input: 12, output: 4, totalTokens: 16 },
			});
			expect(usageAfterFirst[0]!.completion).toBeUndefined();

			// Case 2: Provider finishes with stopReason "stop" after cancel() while leaf is unchanged.
			const secondReady = Promise.withResolvers<void>();
			onStreamStart = secondReady.resolve;
			const second = predictor.predict();
			await secondReady.promise;
			predictor.cancel();
			finishReply(streamStarted[1]!.stream, streamStarted[1]!.model, "Late cancelled reply");
			expect(await second).toEqual([]);

			const usageAfterSecond = manager.getEntries().filter(entry => entry.type === "model_usage");
			expect(usageAfterSecond).toHaveLength(2);
			expect(usageAfterSecond[1]).toMatchObject({
				purpose: "composer-prediction",
				stopReason: "stop",
				usage: { input: 12, output: 4, totalTokens: 16 },
			});
			expect(usageAfterSecond[1]!.completion).toBeUndefined();

			await manager.close();

			const reopened = await SessionManager.open(file);
			try {
				const tuiSession = {
					model: session.model,
					thinkingLevel: session.thinkingLevel,
					sessionId: reopened.getSessionId(),
					isStreaming: false,
					isCompacting: false,
					messages: reopened.buildSessionContext().messages,
					sessionManager: reopened,
					ephemeralMaxTokensPreservesRequest: () => true,
					runEphemeralTurn: async () => {
						throw new Error("restore must not call runEphemeralTurn");
					},
				};
				const controller = new ComposerPredictionController({
					settings: Settings.isolated({ "composer.predictions": true }),
					viewSession: tuiSession,
					focusedAgentId: undefined,
					composer: new Composer(),
				} as unknown as ConstructorParameters<typeof ComposerPredictionController>[0]);
				controller.restore();
				expect(controller.choices).toBeUndefined();
			} finally {
				await reopened.close();
			}
		} finally {
			await removeWithRetries(sideDir);
		}
	});
});

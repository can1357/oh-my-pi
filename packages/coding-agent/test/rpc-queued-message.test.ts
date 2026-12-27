import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import {
	fitAbortAndRestoreQueueResponse,
	fitRemoveQueuedMessageResponse,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type {
	RpcPromptResultFrame,
	RpcPromptSource,
	RpcResponse,
	RpcSessionState,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { isRecord, readJsonl, removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

describe("RPC queued-message editing", () => {
	let client: RpcClient;
	let directory: string;

	/** Selects the fixture's first model call (QUEUED_RPC_SCRIPT). */
	type FirstCallScript =
		| "hold"
		| "slow-revoke"
		| "hold-then-fail"
		| "hold-delivery"
		| "hold-prepare"
		| "fail-prepare"
		| "fail-prepare-twice"
		| "until-steer"
		| "internal-steer"
		| "live-steer"
		| "paused-job"
		| "until-aside"
		| "fail-on-aside"
		| "agent-run"
		| "setup-hold"
		| "setup-no-key"
		| "setup-until-aside"
		| "no-key-after-aside";
	function createClient(script?: FirstCallScript): RpcClient {
		return new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "queued-message-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", QUEUED_RPC_SCRIPT: script ?? "" },
		});
	}

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-queued-"));
		client = createClient();
	});

	afterEach(async () => {
		await client?.stop();
		await removeWithRetries(directory);
	});

	/** Wait past the loop's initial steering poll so edits target an in-flight turn. */
	async function startStreamingTurn(script: FirstCallScript = "hold"): Promise<string> {
		client = createClient(script);
		await client.start();
		const turnStarted = Promise.withResolvers<void>();
		const unsubscribe = client.onEvent(event => {
			if (event.type === "turn_start") turnStarted.resolve();
		});
		try {
			const id = await client.prompt("start a long turn");
			await withTimeout(turnStarted.promise, 10_000, "First turn never started streaming");
			return id;
		} finally {
			unsubscribe();
		}
	}

	function userTexts(messages: AgentMessage[]): unknown[] {
		return messages.filter(message => message.role === "user").map(message => message.content);
	}
	/** Expected `userTexts`: one text-only user turn per string. */
	const turns = (...texts: string[]) => texts.map(text => [{ type: "text", text }]);
	const abortedReply = (messages: AgentMessage[]) =>
		messages.find(message => message.role === "assistant" && message.stopReason === "aborted");
	const EMPTY_QUEUE = { steering: [], followUp: [], liveSteered: 0 };

	test("validates removal and delivers only the surviving queued request", async () => {
		await startStreamingTurn("until-steer");
		await client.followUp("cancel this");
		await client.followUp("keep this");
		for (const [text, queue] of [
			[null, "followUp"],
			["cancel this", "steer"],
			["cancel this", undefined],
		]) {
			expect(
				await rejectionOf(client.removeQueuedMessage(text as unknown as string, queue as unknown as "steering")),
			).toMatchObject({ command: "remove_queued_message" });
		}
		expect(await client.removeQueuedMessage("cancel this", "steering")).toEqual({ removed: false });
		expect(await client.removeQueuedMessage("absent", "followUp")).toEqual({ removed: false });
		expect((await client.getState()).queuedMessageCount).toBe(2);

		expect(await client.removeQueuedMessage("cancel this", "followUp")).toEqual({ removed: true });
		expect(await client.removeQueuedMessage("cancel this", "followUp")).toEqual({ removed: false });
		expect((await client.getState()).queuedMessageCount).toBe(1);

		// Release the model call; the loop delivers steering first, then the surviving follow-up.
		await client.steer("resume");
		await client.waitForSettled(10_000);

		expect(await client.removeQueuedMessage("keep this", "followUp")).toEqual({ removed: false });
		expect((await client.getState()).queuedMessageCount).toBe(0);
		expect(userTexts(await client.getMessages())).toEqual(turns("start a long turn", "resume", "keep this"));
	}, 30_000);

	test("a busy clear leaves earlier queued input intact", async () => {
		await startStreamingTurn();
		const [, error] = await Promise.all([client.followUp("keep this"), rejectionOf(client.clearContext())]);
		expect(error).toMatchObject({ command: "clear_context", code: "session_busy" });
		expect((await client.getState()).queuedMessages.followUp).toEqual(["keep this"]);
	}, 30_000);

	test("clear publishes settlement when a background job was holding a paused run open", async () => {
		client = createClient("paused-job");
		await client.start();
		await client.promptAndWait("finish this turn");
		expect((await client.getState()).isSettled).toBe(false);
		const settled = Promise.withResolvers<void>();
		const unsubscribe = client.onSessionSettled(settled.resolve);
		try {
			await client.clearContext();
			await withTimeout(settled.promise, 10_000, "clear did not settle the paused run");
			expect((await client.getState()).isSettled).toBe(true);
		} finally {
			unsubscribe();
		}
	}, 30_000);

	test("returns the removed message's images so the client can restore its draft", async () => {
		await startStreamingTurn();
		const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
		await client.followUp("with image", [image]);
		expect(await client.removeQueuedMessage("with image", "followUp")).toEqual({ removed: true, images: [image] });
		expect((await client.getState()).queuedMessageCount).toBe(0);
	}, 30_000);

	test("drops a removed message's images over the transport limit but still reports the removal", () => {
		const removed = { text: "draft", images: [{ type: "image" as const, mimeType: "image/png", data: "AAAA" }] };
		const full = fitRemoveQueuedMessageResponse("rm", removed, Number.MAX_SAFE_INTEGER);
		const fullBytes = Buffer.byteLength(JSON.stringify(full));
		// Exactly the size of the full response still admits the images.
		expect(fitRemoveQueuedMessageResponse("rm", removed, fullBytes)).toEqual(full);
		expect(fitRemoveQueuedMessageResponse("rm", removed, fullBytes - 1)).toEqual({
			id: "rm",
			type: "response",
			command: "remove_queued_message",
			success: true,
			data: { removed: true, imagesDropped: true },
		});
	});

	test("queue_update mirrors get_state.queuedMessages, matches the removal invariant, and never repeats", async () => {
		await startStreamingTurn("until-steer");

		const updates: Array<{ steering: string[]; followUp: string[]; liveSteered: number }> = [];
		const unsubscribe = client.onSessionEvent(event => {
			if (event.type === "queue_update")
				updates.push({ steering: event.steering, followUp: event.followUp, liveSteered: event.liveSteered });
		});

		try {
			await client.followUp("first");
			await client.followUp("second");
			expect(updates.map(update => update.followUp)).toEqual([["first"], ["first", "second"]]);
			expect(updates.every(update => update.steering.length === 0)).toBe(true);

			expect(await client.removeQueuedMessage("first", "followUp")).toEqual({ removed: true });
			expect(updates.at(-1)?.followUp).toEqual(["second"]);
			expect((await client.getState()).queuedMessages).toEqual(updates.at(-1)!);

			// Snapshot-string-removal invariant: every chip string in a snapshot, passed back
			// verbatim to remove_queued_message with its queue, removes that message.
			const snapshot = (await client.getState()).queuedMessages;
			for (const queue of ["steering", "followUp"] as const) {
				for (const text of snapshot[queue]) {
					expect(await client.removeQueuedMessage(text, queue)).toEqual({ removed: true });
				}
			}
			expect(updates.at(-1)).toEqual(EMPTY_QUEUE);
			expect((await client.getState()).queuedMessages).toEqual(EMPTY_QUEUE);

			// Requeue and let delivery (the next turn dequeuing it) drain the queue.
			await client.followUp("delivered");
			expect(updates.at(-1)?.followUp).toEqual(["delivered"]);

			await client.steer("go");
			await client.waitForSettled(10_000);
			expect(userTexts(await client.getMessages()).at(-1)).toEqual([{ type: "text", text: "delivered" }]);
			expect(updates.at(-1)).toEqual(EMPTY_QUEUE);
			expect((await client.getState()).queuedMessages).toEqual(EMPTY_QUEUE);

			// No duplicate identical consecutive events.
			for (let i = 1; i < updates.length; i++) {
				expect(updates[i]).not.toEqual(updates[i - 1]);
			}
		} finally {
			unsubscribe();
		}
	}, 30_000);

	test("rejects malformed promotion, preserves missing targets, and promotes without duplicate delivery", async () => {
		await startStreamingTurn("until-steer");
		await client.followUp("queued request");
		expect(await rejectionOf(client.promoteQueuedMessage(null as unknown as string))).toMatchObject({
			command: "promote_queued_message",
		});
		expect(await client.promoteQueuedMessage("missing")).toEqual({ promoted: false });
		expect((await client.getState()).queuedMessageCount).toBe(1);

		expect(await client.promoteQueuedMessage("queued request")).toEqual({ promoted: true });
		await client.waitForSettled(10_000);

		expect(await client.promoteQueuedMessage("queued request")).toEqual({ promoted: false });
		expect((await client.getState()).queuedMessageCount).toBe(0);
		expect(userTexts(await client.getMessages())).toEqual(turns("start a long turn", "queued request"));
	}, 30_000);

	test("acknowledges a queued streaming prompt only once it is admitted, so an immediate promote succeeds", async () => {
		// 1x1 PNG below resizeImage's 200px minimum: normalizeImagesForModel does real native
		// resize/encode work, the async gap between the old immediate ack and queue admission.
		const image = {
			type: "image" as const,
			mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
		};

		// The first turn streams until the promoted steer is queued.
		const firstId = await startStreamingTurn("until-steer");
		const results: RpcPromptResultFrame[] = [];
		const bothReported = Promise.withResolvers<void>();
		const unsubscribeResults = client.onPromptResult(result => {
			results.push(result);
			if (results.length === 2) bothReported.resolve();
		});
		try {
			const queuedId = await client.prompt("queued with image", [image], "followUp");
			expect(await client.promoteQueuedMessage("queued with image")).toEqual({ promoted: true });

			// Admission-gated acknowledgement does not change completion: each accepted
			// prompt still gets exactly one prompt_result under its own id.
			await withTimeout(bothReported.promise, 10_000, "Prompts never reported their results");
			await client.getState();
			expect(results.map(result => result.id).sort()).toEqual([firstId, queuedId].sort());
			for (const result of results) {
				expect(result).toMatchObject({ type: "prompt_result", agentInvoked: true, status: "completed" });
			}
		} finally {
			unsubscribeResults();
		}
	}, 30_000);

	describe("prompt from an agent source", () => {
		const supervisor: RpcPromptSource = { kind: "agent", from: "supervisor" };
		const fromSupervisor = (message: string) => ({
			role: "custom",
			customType: "irc:incoming",
			attribution: "agent",
			details: { from: "supervisor", message },
		});

		/** Sends a prompt and waits for its own `prompt_result`. */
		async function promptResultOf(send: () => Promise<string>): Promise<RpcPromptResultFrame> {
			const results: RpcPromptResultFrame[] = [];
			const reported = Promise.withResolvers<void>();
			let id: string | undefined;
			const unsubscribe = client.onPromptResult(result => {
				results.push(result);
				if (result.id === id) reported.resolve();
			});
			try {
				id = await send();
				if (!results.some(result => result.id === id)) {
					await withTimeout(reported.promise, 10_000, "The prompt never reported its result");
				}
				return results.find(result => result.id === id)!;
			} finally {
				unsubscribe();
			}
		}

		test("an aside joins the running turn at its next step boundary as that agent's message", async () => {
			// The first model call answers only once an aside is queued: a steer or follow-up never ends it.
			const firstId = await startStreamingTurn("until-aside");
			const results: RpcPromptResultFrame[] = [];
			const bothReported = Promise.withResolvers<void>();
			const unsubscribe = client.onPromptResult(result => {
				results.push(result);
				if (results.length === 2) bothReported.resolve();
			});
			try {
				const asideId = await client.prompt("check the build", undefined, "aside", supervisor);
				await withTimeout(bothReported.promise, 10_000, "Prompts never reported their results");
				expect(results.map(result => result.id).sort()).toEqual([firstId, asideId].sort());
				for (const result of results) expect(result).toMatchObject({ agentInvoked: true, status: "completed" });
			} finally {
				unsubscribe();
			}
			const messages = await client.getMessages();
			expect(messages.map(message => message.role)).toEqual(["user", "assistant", "custom", "assistant"]);
			expect(messages[2]).toMatchObject(fromSupervisor("check the build"));
		}, 30_000);

		test.each([
			["an agent's", supervisor],
			["the user's", undefined],
		])(
			"%s aside a failed run never read reports the turn that answers it",
			async (_label, source) => {
				const firstId = await startStreamingTurn("fail-on-aside");
				const results: RpcPromptResultFrame[] = [];
				const bothReported = Promise.withResolvers<void>();
				const unsubscribe = client.onPromptResult(result => {
					results.push(result);
					if (results.length === 2) bothReported.resolve();
				});
				try {
					const asideId = await client.prompt("check the build", undefined, "aside", source);
					await withTimeout(bothReported.promise, 10_000, "Prompts never reported their results");
					expect(results).toMatchObject([
						{ id: firstId, status: "error" },
						{ id: asideId, status: "completed" },
					]);
				} finally {
					unsubscribe();
				}
				const messages = await client.getMessages();
				expect(messages.map(message => message.role)).toEqual([
					"user",
					"assistant",
					source ? "custom" : "user",
					"assistant",
				]);
			},
			30_000,
		);

		test.each([
			["the next prompt's turn when that prompt takes it along", "prompt", "completed"],
			["aborted when a host abort records it", "abort", "aborted"],
		] as const)(
			"an aside a failed run never read reports %s",
			async (_label, next, status) => {
				await startStreamingTurn("fail-on-aside");
				const failed = Promise.withResolvers<void>();
				const unsubscribe = client.onEvent(event => {
					if (event.type === "turn_end") failed.resolve();
				});
				try {
					const result = await promptResultOf(async () => {
						const id = await client.prompt("check the build", undefined, "aside", supervisor);
						await withTimeout(failed.promise, 10_000, "The first turn never failed");
						// Still inside the idle delivery window, so no wake turn has taken the aside yet.
						if (next === "abort") await client.abort();
						else await client.prompt("carry on", undefined, "followUp");
						return id;
					});
					expect(result).toMatchObject({ agentInvoked: true, status });
				} finally {
					unsubscribe();
				}
			},
			30_000,
		);

		test.each([
			["an abort drops that prompt", "setup-hold", "abort", "aborted", "aborted", ["custom"]],
			["abort_and_restore_queue drops that prompt", "setup-hold", "restore", "aborted", "aborted", ["custom"]],
			["that prompt's setup fails", "setup-no-key", undefined, "error", "aborted", ["custom"]],
			[
				"that prompt's run reads it",
				"setup-until-aside",
				undefined,
				"completed",
				"completed",
				["custom", "user", "assistant"],
			],
		] as const)(
			"an aside sent while another prompt is in turn setup reports once when %s",
			async (_label, script, stop, promptStatus, asideStatus, roles) => {
				client = createClient(script);
				await client.start();
				const results: RpcPromptResultFrame[] = [];
				const bothReported = Promise.withResolvers<void>();
				const unsubscribe = client.onPromptResult(result => {
					results.push(result);
					if (results.length === 2) bothReported.resolve();
				});
				try {
					const promptId = await client.prompt("start a turn");
					const asideId = await client.prompt("check the build", undefined, "aside", supervisor);
					if (stop === "abort") await client.abort();
					else if (stop === "restore") await client.abortAndRestoreQueue();
					await withTimeout(bothReported.promise, 10_000, "Prompts never reported their results");
					await client.waitForSettled(10_000);
					const byId = (a: RpcPromptResultFrame, b: RpcPromptResultFrame) =>
						String(a.id).localeCompare(String(b.id), "en", { numeric: true });
					expect(results.toSorted(byId)).toMatchObject([
						{ id: promptId, status: promptStatus },
						{ id: asideId, status: asideStatus, agentInvoked: true },
					]);
				} finally {
					unsubscribe();
				}
				expect((await client.getMessages()).map(message => message.role)).toEqual([...roles]);
			},
			30_000,
		);

		test("an aside sent while another prompt is in turn setup reports the run of the prompt that replaces it", async () => {
			client = createClient("setup-hold");
			await client.start();
			const results: RpcPromptResultFrame[] = [];
			const unsubscribe = client.onPromptResult(result => results.push(result));
			let asideId: string | undefined;
			try {
				await client.prompt("start a turn");
				const result = await promptResultOf(async () => {
					asideId = await client.prompt("check the build", undefined, "aside", supervisor);
					await client.abortAndPrompt("do this instead");
					return asideId;
				});
				expect(result).toMatchObject({ agentInvoked: true, status: "completed" });
				await client.waitForSettled(10_000);
			} finally {
				unsubscribe();
			}
			expect(results.filter(result => result.id === asideId)).toHaveLength(1);
			expect((await client.getMessages()).map(message => message.role)).toEqual(["custom", "user", "assistant"]);
		}, 30_000);

		test.each([
			["another prompt's failed setup recorded", "setup-no-key"],
			["clear_context dropped", "fail-on-aside"],
		] as const)(
			"a waiting loop gives back an aside that %s, and takes the next prompt",
			async (_label, script) => {
				client = createClient(script);
				await client.start();
				const failed = Promise.withResolvers<void>();
				client.onEvent(event => {
					if (event.type === "turn_end") failed.resolve();
				});
				const loops: unknown[] = [];
				const ended = Promise.withResolvers<void>();
				client.onLoopUpdated(loop => {
					loops.push(loop?.state ?? null);
					if (loop === null) ended.resolve();
				});
				await client.promptAndWait("/loop 1");
				await client.prompt("check the build", undefined, undefined, supervisor);
				const result = await promptResultOf(async () => {
					const id = await client.prompt("task", undefined, "aside");
					if (script === "fail-on-aside") {
						await withTimeout(failed.promise, 10_000, "The first turn never failed");
						// Still inside the idle delivery window, so no wake turn has taken the aside yet.
						await client.clearContext();
					}
					return id;
				});
				expect(result).toMatchObject({ agentInvoked: true, status: "aborted" });
				expect((await client.getState()).loop).toMatchObject({ state: "waiting" });
				expect(loops).toEqual(["waiting", "running", "waiting"]);

				await client.prompt("other");
				await withTimeout(ended.promise, 10_000, "The loop never ended");
				await client.waitForSettled(10_000);
				const recorded = script === "setup-no-key" ? ["task"] : [];
				expect(userTexts(await client.getMessages())).toEqual(turns(...recorded, "other", "other"));
			},
			30_000,
		);

		test("on an idle session it starts a turn with that agent's message and never runs it as a command", async () => {
			await client.start();
			const result = await promptResultOf(() =>
				client.prompt("/skill:reviewer check the build", undefined, "aside", supervisor),
			);
			expect(result).toMatchObject({ agentInvoked: true, status: "completed" });
			const messages = await client.getMessages();
			expect(messages.map(message => message.role)).toEqual(["custom", "assistant"]);
			expect(messages[0]).toMatchObject(fromSupervisor("/skill:reviewer check the build"));
		}, 30_000);

		test("on an idle session it does not read a file the agent's text mentions into context", async () => {
			await Bun.write(path.join(directory, "notes.txt"), "NOTES_FILE_BODY");
			await client.start();
			const result = await promptResultOf(() =>
				client.prompt("compare with @notes.txt", undefined, undefined, supervisor),
			);
			expect(result).toMatchObject({ agentInvoked: true, status: "completed" });
			const messages = await client.getMessages();
			expect(messages.map(message => message.role)).toEqual(["custom", "assistant"]);
			expect(JSON.stringify(messages)).not.toContain("NOTES_FILE_BODY");
		}, 30_000);

		test("on an idle session its image is resized before it enters the transcript", async () => {
			const seed = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
				"base64",
			);
			const large = await new Bun.Image(seed).resize(3840, 2160, { filter: "nearest" }).png().bytes();
			await client.start();
			const result = await promptResultOf(() =>
				client.prompt(
					"look at this",
					[{ type: "image", mimeType: "image/png", data: Buffer.from(large).toBase64() }],
					undefined,
					supervisor,
				),
			);
			expect(result).toMatchObject({ agentInvoked: true, status: "completed" });
			const [message] = await client.getMessages();
			const content = message && "content" in message && Array.isArray(message.content) ? message.content : [];
			const stored = content.find(part => part.type === "image");
			if (!stored) throw new Error("The prompt's image never reached the transcript");
			const { width, height } = await new Bun.Image(Buffer.from(stored.data, "base64")).metadata();
			expect(Math.max(width, height)).toBe(1568);
		}, 30_000);

		test("without a streamingBehavior it waits out a run the agent started on its own and takes the next turn", async () => {
			client = createClient("agent-run");
			await client.start();
			await withTimeout(
				(async () => {
					while (!(await client.getState()).isStreaming);
				})(),
				10_000,
				"The agent-started run never streamed",
			);
			const result = await promptResultOf(() => client.prompt("check the build", undefined, undefined, supervisor));
			expect(result).toMatchObject({ agentInvoked: true, status: "completed" });
			const messages = await client.getMessages();
			expect(messages.map(message => message.role)).toEqual(["user", "assistant", "custom", "assistant"]);
			expect(messages[2]).toMatchObject(fromSupervisor("check the build"));
		}, 30_000);

		test("while its turn runs, a prompt without a streamingBehavior fails busy and a steer still reaches it", async () => {
			client = createClient("until-steer");
			await client.start();
			const turnStarted = Promise.withResolvers<void>();
			const unsubscribe = client.onEvent(event => {
				if (event.type === "turn_start") turnStarted.resolve();
			});
			try {
				await client.prompt("check the build", undefined, undefined, supervisor);
				await withTimeout(turnStarted.promise, 10_000, "The agent-source turn never started streaming");
			} finally {
				unsubscribe();
			}
			const refused = rejectionOf(client.prompt("too early"));
			expect(await withTimeout(refused, 5_000, "The second prompt was held instead of refused")).toMatchObject({
				command: "prompt",
			});
			await client.steer("redirect");
			await client.waitForSettled(10_000);
			const messages = await client.getMessages();
			expect(messages.map(message => message.role)).toEqual(["custom", "assistant", "user", "assistant"]);
			expect(userTexts(messages)).toEqual(turns("redirect"));
		}, 30_000);

		test("a host abort records an undelivered aside without starting a turn for it", async () => {
			await startStreamingTurn();
			const result = await promptResultOf(async () => {
				const id = await client.prompt("check the build", undefined, "aside", supervisor);
				await client.abort();
				return id;
			});
			expect(result).toMatchObject({ agentInvoked: true, status: "aborted" });
			await client.waitForSettled(10_000);
			const messages = await client.getMessages();
			expect(messages.map(message => message.role)).toEqual(["user", "assistant", "custom"]);
			expect(messages[2]).toMatchObject(fromSupervisor("check the build"));
		}, 30_000);

		test.each([
			["starts its own turn", false, "completed", ["custom", "assistant"]],
			["is recorded without a turn by a host abort", true, "aborted", ["custom"]],
		] as const)(
			"an aside left waiting by a prompt that failed keeps the session unsettled until it %s",
			async (_label, abort, status, roles) => {
				client = createClient("no-key-after-aside");
				await client.start();
				const frames: unknown[] = [];
				const failed = Promise.withResolvers<void>();
				const settled = Promise.withResolvers<void>();
				const unsubscribes = [
					client.onPromptResult(result => {
						frames.push({ id: result.id, status: result.status, sessionSettled: result.sessionSettled });
						failed.resolve();
					}),
					client.onSessionSettled(() => {
						frames.push("session_settled");
						settled.resolve();
					}),
				];
				try {
					const promptId = await client.prompt("start a turn");
					const asideId = await client.prompt("check the build", undefined, "aside", supervisor);
					await withTimeout(failed.promise, 10_000, "The first prompt never failed");
					// Inside the idle delivery window: no run is open, and the aside's turn has not started.
					if (abort) await client.abort();
					else expect((await client.getState()).isSettled).toBe(false);
					await withTimeout(settled.promise, 10_000, "The session never settled");
					expect(frames).toEqual([
						{ id: promptId, status: "error", sessionSettled: false },
						{ id: asideId, status, sessionSettled: true },
						"session_settled",
					]);
				} finally {
					for (const unsubscribe of unsubscribes) unsubscribe();
				}
				const messages = await client.getMessages();
				expect(messages.map(message => message.role)).toEqual([...roles]);
				expect(messages[0]).toMatchObject(fromSupervisor("check the build"));
			},
			30_000,
		);

		test("a host abort records an aside its run took while a user follow-up behind it was being prepared", async () => {
			await startStreamingTurn("hold-prepare");
			const held = Promise.withResolvers<void>();
			client.onSessionEvent(event => {
				if (event.type === "notice" && event.message === "preparation held") held.resolve();
			});
			await client.prompt("then run the tests", undefined, "followUp");
			const result = await promptResultOf(async () => {
				const id = await client.prompt("check the build", undefined, "aside", supervisor);
				await withTimeout(held.promise, 10_000, "The follow-up was never prepared");
				await client.abort();
				return id;
			});
			expect(result).toMatchObject({ agentInvoked: true, status: "aborted" });
			const state = await client.getState();
			expect(state).toMatchObject({ isStreaming: false, queuedMessageCount: 1 });
			const messages = await client.getMessages();
			expect(messages.at(-1)).toMatchObject(fromSupervisor("check the build"));
			expect(userTexts(messages)).toEqual(turns("start a long turn"));
		}, 30_000);

		test.each([
			["once, so the follow-up's next run reads it", "fail-prepare", ["then run the tests", "check the build"]],
			["again, so it starts its own turn", "fail-prepare-twice", ["check the build", "then run the tests"]],
		] as const)(
			"an aside its run took reports the run that reads it when preparing the follow-up behind it fails %s",
			async (_label, script, order) => {
				await startStreamingTurn(script);
				await client.prompt("then run the tests", undefined, "followUp");
				const result = await promptResultOf(() => client.prompt("check the build", undefined, "aside", supervisor));
				expect(result).toMatchObject({ agentInvoked: true, status: "completed" });
				await client.waitForSettled(10_000);
				const messages = await client.getMessages();
				const delivered = messages.flatMap(message => {
					const text = JSON.stringify("content" in message ? message.content : "");
					return order.filter(prompt => text.includes(prompt));
				});
				expect(delivered).toEqual([...order]);
			},
			30_000,
		);

		test("a follow-up an abort holds reports aborted when abort_and_restore_queue records it", async () => {
			await startStreamingTurn();
			const result = await promptResultOf(async () => {
				const id = await client.prompt("check the build", undefined, "followUp", supervisor);
				await client.abort();
				expect((await client.getState()).queuedMessageCount).toBe(1);
				expect(await client.abortAndRestoreQueue()).toEqual({ steering: [], followUp: [] });
				return id;
			});
			expect(result).toMatchObject({ agentInvoked: true, status: "aborted" });
			const messages = await client.getMessages();
			expect(messages.map(message => message.role)).toEqual(["user", "assistant", "custom"]);
			expect(messages[2]).toMatchObject(fromSupervisor("check the build"));
		}, 30_000);

		test("a held follow-up reports before session_settled when the abort that records it takes long to unwind", async () => {
			await startStreamingTurn("slow-revoke");
			const frames: unknown[] = [];
			const settled = Promise.withResolvers<void>();
			const id = await client.prompt("check the build", undefined, "followUp", supervisor);
			await client.abort();
			expect((await client.getState()).queuedMessageCount).toBe(1);
			const unsubscribes = [
				client.onPromptResult(result => frames.push({ id: result.id, status: result.status })),
				client.onSessionSettled(() => {
					frames.push("session_settled");
					settled.resolve();
				}),
			];
			try {
				await client.abortAndRestoreQueue();
				await withTimeout(settled.promise, 10_000, "The session never settled");
				expect(frames).toEqual([{ id, status: "aborted" }, "session_settled"]);
			} finally {
				for (const unsubscribe of unsubscribes) unsubscribe();
			}
		}, 30_000);

		test("after a host abort, a follow-up its failed run never read still takes the next turn", async () => {
			await startStreamingTurn("hold-then-fail");
			await client.abort();
			await client.prompt("check the build", undefined, undefined, supervisor);
			await promptResultOf(() => client.prompt("then run the tests", undefined, "followUp", supervisor));
			await client.waitForSettled(10_000);
			const messages = await client.getMessages();
			expect(messages.map(message => message.role)).toEqual([
				"user",
				"assistant",
				"custom",
				"assistant",
				"custom",
				"assistant",
			]);
			expect(messages[4]).toMatchObject(fromSupervisor("then run the tests"));
			expect(messages[5]).toMatchObject({ stopReason: "stop" });
		}, 30_000);

		test.each([
			["abort_and_deliver_queue", async () => expect(await client.abortAndDeliverQueue()).toBe(true)],
			["resume", () => client.resume()],
		] as const)(
			"%s continues the interrupted run with a queued follow-up",
			async (_command, interrupt) => {
				await startStreamingTurn();
				const result = await promptResultOf(async () => {
					const id = await client.prompt("check the build", undefined, "followUp", supervisor);
					await interrupt();
					return id;
				});
				expect(result).toMatchObject({ agentInvoked: true, status: "completed" });
				const messages = await client.getMessages();
				expect(messages.map(message => message.role)).toEqual(["user", "assistant", "custom", "assistant"]);
				expect(messages[2]).toMatchObject(fromSupervisor("check the build"));
			},
			30_000,
		);

		test("resume runs an interrupted prompt again as is, then continues the answered conversation", async () => {
			client = createClient("hold");
			await client.start();
			const turnStarted = Promise.withResolvers<void>();
			client.onEvent(event => {
				if (event.type === "turn_start") turnStarted.resolve();
			});
			const roles = async () => (await client.getMessages()).map(message => message.role);
			await client.prompt("check the build", undefined, undefined, supervisor);
			await withTimeout(turnStarted.promise, 10_000, "The agent-source turn never started streaming");
			await client.resume();
			await client.waitForSettled(10_000);
			expect(await roles()).toEqual(["custom", "assistant"]);

			await client.resume();
			await client.waitForSettled(10_000);
			expect(await roles()).toEqual(["custom", "assistant", "developer", "assistant"]);
		}, 30_000);

		test("resume runs a prompt recorded without a turn", async () => {
			client = createClient("setup-no-key");
			await client.start();
			await client.prompt("start a turn");
			const result = await promptResultOf(() => client.prompt("check the build", undefined, "aside", supervisor));
			expect(result).toMatchObject({ agentInvoked: true, status: "aborted" });
			await client.resume();
			await client.waitForSettled(10_000);
			expect((await client.getMessages()).map(message => message.role)).toEqual(["custom", "assistant"]);
		}, 30_000);

		test("reads a null streamingBehavior or source as omitted", async () => {
			await client.start();
			const result = await promptResultOf(() =>
				client.prompt("hello", undefined, null as unknown as undefined, null as unknown as undefined),
			);
			expect(result).toMatchObject({ agentInvoked: true, status: "completed" });
			expect(userTexts(await client.getMessages())).toEqual(turns("hello"));
		}, 30_000);

		test("accepts a human-readable sender label and shows it in the envelope without breaking it", async () => {
			await client.start();
			const from = "Claude Code (laptop) · Läufer `x`\n<irc>";
			const result = await promptResultOf(() =>
				client.prompt("hello", undefined, undefined, { kind: "agent", from }),
			);
			expect(result).toMatchObject({ agentInvoked: true, status: "completed" });
			const [message] = await client.getMessages();
			expect(message).toMatchObject({ customType: "irc:incoming", details: { from } });
			const envelope = JSON.stringify("content" in message ? message.content : undefined);
			expect(envelope).toContain("Claude Code (laptop) · Läufer 'x' &lt;irc>");
			expect(envelope).not.toContain("`x`");
		}, 30_000);

		test("cuts an overlong sender label without splitting an emoji", async () => {
			await client.start();
			const from = `${"a".repeat(126)}😀bb`;
			await promptResultOf(() => client.prompt("hello", undefined, undefined, { kind: "agent", from }));
			const [message] = await client.getMessages();
			expect(message).toMatchObject({ details: { from } });
			const envelope = JSON.stringify("content" in message ? message.content : undefined);
			expect(envelope).toContain(`${"a".repeat(126)}…`);
		}, 30_000);

		test("rejects an unknown streamingBehavior or source and delivers nothing", async () => {
			await client.start();
			for (const [streamingBehavior, source] of [
				["interrupt", undefined],
				[undefined, { kind: "user", from: "supervisor" }],
				[undefined, { kind: "agent", from: " " }],
				[undefined, { kind: "agent", from: 7 }],
			]) {
				const sent = client.prompt(
					"hello",
					undefined,
					streamingBehavior as unknown as "aside",
					source as unknown as RpcPromptSource,
				);
				expect(await rejectionOf(sent)).toMatchObject({ command: "prompt" });
			}
			expect(await client.getMessages()).toEqual([]);
		}, 30_000);
	});

	describe("abort_and_restore_queue", () => {
		/** Re-reads session state until `check` holds. The fixture changes these queues inside
		 *  the model call without emitting an event, so each `get_state` round trip is the wait. */
		async function untilState(check: (state: RpcSessionState) => boolean, message: string): Promise<void> {
			await withTimeout(
				(async () => {
					while (!check(await client.getState()));
				})(),
				10_000,
				message,
			);
		}

		/** Runs one more prompt to completion and returns the transcript. A withdrawn message the
		 *  abort left behind would start its own turn and be recorded before (or instead of) it. */
		async function transcriptAfterNextPrompt(): Promise<AgentMessage[]> {
			const reportedIds = new Set<string | undefined>();
			const reported = Promise.withResolvers<void>();
			let promptId: string | undefined;
			const unsubscribe = client.onPromptResult(result => {
				reportedIds.add(result.id);
				if (result.id === promptId) reported.resolve();
			});
			try {
				promptId = await client.prompt("after abort");
				if (reportedIds.has(promptId)) reported.resolve();
				await withTimeout(reported.promise, 10_000, "Post-abort prompt never reported its result");
			} finally {
				unsubscribe();
			}
			return client.getMessages();
		}

		const expectedUserTurns = turns("start a long turn", "after abort");

		test("returns queued steering and follow-ups, interrupts as the user, and runs none of them after", async () => {
			await startStreamingTurn();
			await client.steer("queued steer");
			await client.followUp("queued follow-up");

			expect(await client.abortAndRestoreQueue()).toEqual({
				steering: [{ text: "queued steer", richText: ["queued steer"] }],
				followUp: [{ text: "queued follow-up", richText: ["queued follow-up"] }],
			});
			expect((await client.getState()).queuedMessageCount).toBe(0);
			const messages = await transcriptAfterNextPrompt();
			expect(userTexts(messages)).toEqual(expectedUserTurns);
			// The transcript marks the stop as a deliberate user interrupt, as TUI Esc does.
			expect(abortedReply(messages)).toMatchObject({ errorMessage: USER_INTERRUPT_LABEL });
		}, 30_000);

		test("records a queued non-user steer without returning or running it", async () => {
			await startStreamingTurn("internal-steer");
			await untilState(state => state.queuedMessageCount === 1, "Internal steer was never queued");
			await client.steer("queued steer");

			expect(await client.abortAndRestoreQueue()).toEqual({
				steering: [{ text: "queued steer", richText: ["queued steer"] }],
				followUp: [],
			});
			expect((await client.getState()).queuedMessageCount).toBe(0);
			const messages = await transcriptAfterNextPrompt();
			// Not handed back for the editor and not lost: recorded once after the aborted reply,
			// ahead of the next prompt, and no resume turn ran on it (two replies in all).
			const custom = messages.filter(message => message.role === "custom");
			expect(custom).toMatchObject([{ customType: "test-internal-steer", content: "internal steer" }]);
			const steerIndex = messages.indexOf(custom[0]!);
			expect(steerIndex).toBeGreaterThan(messages.indexOf(abortedReply(messages)!));
			expect(steerIndex).toBeLessThan(
				messages.findIndex(
					message => message.role === "user" && JSON.stringify(message.content).includes("after abort"),
				),
			);
			expect(messages.filter(message => message.role === "assistant")).toHaveLength(2);
			expect(userTexts(messages)).toEqual(expectedUserTurns);
		}, 30_000);

		test("withdraws a steer the streaming response already claimed live", async () => {
			await startStreamingTurn("live-steer");
			await client.steer("live steer");
			// Claimed: it left the pending queue but stays listed until the transcript records it.
			await untilState(
				state => state.queuedMessageCount === 0 && state.queuedMessages.steering.includes("live steer"),
				"Provider never claimed the steer",
			);

			expect(await client.abortAndRestoreQueue()).toEqual({
				steering: [{ text: "live steer", richText: ["live steer"] }],
				followUp: [],
			});
			expect(userTexts(await transcriptAfterNextPrompt())).toEqual(expectedUserTurns);
		}, 30_000);

		test("under protocol v1, a result over the frame limit drops images and still returns every text", async () => {
			// RpcClient always negotiates v2, so speak raw v1 JSONL to the fixture.
			const child = Bun.spawn(
				[process.execPath, path.join(import.meta.dir, "fixtures", "queued-message-rpc-agent.ts")],
				{
					cwd: directory,
					env: { ...Bun.env, PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", QUEUED_RPC_SCRIPT: "hold" },
					stdin: "pipe",
					stdout: "pipe",
					stderr: "ignore",
				},
			);
			const frames = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
			const next = (match: (frame: Record<string, unknown>) => boolean, message: string) =>
				withTimeout(
					(async () => {
						for (;;) {
							const { value, done } = await frames.next();
							if (done) throw new Error(`RPC output ended: ${message}`);
							if (isRecord(value) && match(value)) return value;
						}
					})(),
					10_000,
					message,
				);
			const send = async (frame: object) => {
				child.stdin.write(`${JSON.stringify(frame)}\n`);
				await child.stdin.flush();
			};
			const isResponse = (id: string) => (frame: Record<string, unknown>) =>
				frame.type === "response" && frame.id === id;
			try {
				await next(frame => frame.type === "ready", "Fixture never became ready");
				await send({ id: "start", type: "prompt", message: "start a long turn" });
				await next(frame => frame.type === "agent_start", "First turn never started streaming");
				// Each steer fits one v1 frame; together they exceed it. Undecodable image bytes skip
				// resizing, so the queued images keep their size.
				const image = { type: "image", mimeType: "image/png", data: "A".repeat(700 * 1024) };
				for (const id of ["first", "second"]) {
					await send({ id, type: "steer", message: `${id} steer`, images: [image] });
					expect(await next(isResponse(id), `Steer ${id} was never acknowledged`)).toMatchObject({
						success: true,
					});
				}

				await send({ id: "stop", type: "abort_and_restore_queue" });
				expect(await next(isResponse("stop"), "abort_and_restore_queue never responded")).toEqual({
					id: "stop",
					type: "response",
					command: "abort_and_restore_queue",
					success: true,
					data: {
						steering: [{ text: "first steer" }, { text: "second steer" }],
						followUp: [],
						imagesDropped: true,
					},
				});
			} finally {
				child.kill();
				await child.exited;
			}
		}, 30_000);

		test("keeps an oldest-first prefix flagged truncated when even the texts exceed the limit", () => {
			const first = { text: "a".repeat(100) };
			const restored = {
				steering: [{ ...first, images: [{ type: "image" as const, mimeType: "image/png", data: "AAAA" }] }],
				followUp: [{ text: "b".repeat(100) }, { text: "c" }],
			};
			const expected: RpcResponse = {
				id: "stop",
				type: "response",
				command: "abort_and_restore_queue",
				success: true,
				data: { steering: [first], followUp: [], imagesDropped: true, truncated: true },
			};
			// Exactly the size of the expected response: the boundary must still admit `first`.
			const maxBytes = Buffer.byteLength(JSON.stringify(expected));
			expect(fitAbortAndRestoreQueueResponse("stop", restored, maxBytes)).toEqual(expected);
		});
	});

	describe("abort_and_deliver_queue and resume", () => {
		const isContinuation = (message: AgentMessage) =>
			message.role === "assistant" && JSON.stringify(message.content).includes("Handled queued request");

		/** Re-reads the transcript until the interrupted run's continuation has answered. */
		async function untilContinued(): Promise<AgentMessage[]> {
			let messages: AgentMessage[] = [];
			await withTimeout(
				(async () => {
					while (!(messages = await client.getMessages()).some(isContinuation));
				})(),
				10_000,
				"The interrupted run never continued",
			);
			return messages;
		}

		test("abort_and_deliver_queue continues the run with queued input, and does nothing without it", async () => {
			await startStreamingTurn();
			expect(await client.abortAndDeliverQueue()).toBe(false);
			expect((await client.getState()).isStreaming).toBe(true);

			await client.steer("queued steer");
			expect(await client.abortAndDeliverQueue()).toBe(true);
			const messages = await untilContinued();
			expect(userTexts(messages)).toEqual(turns("start a long turn", "queued steer"));
			expect(abortedReply(messages)).toMatchObject({ errorMessage: USER_INTERRUPT_LABEL });
		}, 30_000);

		test("resume delivers a prompt sent just before it instead of the continue directive", async () => {
			await startStreamingTurn();
			const steered = client.prompt("late steer", undefined, "steer");
			await client.resume();
			await steered;
			expect(userTexts(await untilContinued())).toEqual(turns("start a long turn", "late steer"));
		}, 30_000);

		test("resume interrupts a run with nothing queued and continues it, and refuses an empty session", async () => {
			await client.start();
			expect(await rejectionOf(client.resume())).toMatchObject({ command: "resume", message: "Nothing to resume" });
			await client.stop();

			await startStreamingTurn();
			await client.resume();
			// Interrupted before any output, the prompt runs again as is: no second user turn.
			expect(userTexts(await untilContinued())).toEqual(turns("start a long turn"));
		}, 30_000);
	});

	describe("prompt_result with input left queued", () => {
		type Frame = RpcPromptResultFrame | { type: "session_settled" };
		const FOLLOW_UP = "keep me queued";
		const QUEUED = "queued own";
		const DELIVERING = "on its way";
		const SKILL = "/skill:reviewer go";

		/** Records `prompt_result` and `session_settled` frames in arrival order, for the rest of the test. */
		function recordFrames() {
			const frames: Frame[] = [];
			let arrival = Promise.withResolvers<void>();
			const record = (frame: Frame) => {
				frames.push(frame);
				arrival.resolve();
				arrival = Promise.withResolvers<void>();
			};
			client.onPromptResult(record);
			client.onSessionSettled(() => record({ type: "session_settled" }));
			const isResultOf = (id: string) => (frame: Frame) => frame.type === "prompt_result" && frame.id === id;
			return {
				resultsOf: (id: string) => frames.filter(isResultOf(id)),
				/** Waits up to `ms` for the first `prompt_result` of `id`. */
				untilResult: (id: string, ms: number) =>
					withTimeout(
						(async () => {
							while (!frames.some(isResultOf(id))) await arrival.promise;
						})(),
						ms,
						`No prompt_result for ${id} within ${ms} ms`,
					),
				/** Whether a `session_settled` arrived before the first `prompt_result` of `id`. */
				settledBefore: (id: string) =>
					frames.slice(0, frames.findIndex(isResultOf(id))).some(frame => frame.type === "session_settled"),
			};
		}

		/** Shared steps: P's run streams, `queue` puts one message behind it, and `abort` ends that run
		 *  while holding the message on the queue. */
		async function abortHolding<T>(queue: () => Promise<T>) {
			const promptId = await startStreamingTurn("hold");
			const frames = recordFrames();
			const queued = await queue();
			await client.abort();
			expect((await client.getState()).queuedMessageCount).toBe(1);
			return { promptId, queued, frames };
		}

		// A regression leaves the aborted prompt's result owed, so a host awaiting it hangs.
		test.each<[string, () => Promise<unknown>, unknown]>([
			["remove_queued_message", () => client.removeQueuedMessage(FOLLOW_UP, "followUp"), { removed: true }],
			[
				"abort_and_restore_queue",
				() => client.abortAndRestoreQueue(),
				{ steering: [], followUp: [{ text: FOLLOW_UP, richText: [FOLLOW_UP] }] },
			],
		])(
			"reports an aborted prompt at its own run's end, before %s takes back the follow-up the abort held",
			async (_command, takeBack, takenBack) => {
				const { promptId, frames } = await abortHolding(() => client.followUp(FOLLOW_UP));
				await frames.untilResult(promptId, 2_000);
				expect(frames.resultsOf(promptId)).toMatchObject([
					{ status: "aborted", agentInvoked: true, sessionSettled: false },
				]);

				expect(await takeBack()).toEqual(takenBack);
				await client.getState();
				expect(frames.resultsOf(promptId)).toHaveLength(1);
				expect(frames.settledBefore(promptId)).toBe(false);
			},
			30_000,
		);

		test("gives an aborted prompt its own run's outcome, not that of the run resume starts for the held follow-up", async () => {
			const { promptId, frames } = await abortHolding(() => client.followUp(FOLLOW_UP));
			await client.resume();
			await client.waitForSettled(10_000);
			expect(frames.resultsOf(promptId)).toMatchObject([{ status: "aborted", agentInvoked: true }]);
			expect(userTexts(await client.getMessages()).at(-1)).toEqual([{ type: "text", text: FOLLOW_UP }]);
		}, 30_000);

		// A regression leaves the queued prompt's result owed, so a host awaiting it hangs.
		test.each<[string, () => Promise<unknown>, unknown]>([
			["remove_queued_message", () => client.removeQueuedMessage(QUEUED, "followUp"), { removed: true }],
			[
				"abort_and_restore_queue",
				() => client.abortAndRestoreQueue(),
				{ steering: [], followUp: [{ text: QUEUED, richText: [QUEUED] }] },
			],
		])(
			"reports a queued prompt aborted once %s takes back its message, which the abort held",
			async (_command, takeBack, takenBack) => {
				const { queued: qId, frames } = await abortHolding(() => client.prompt(QUEUED, undefined, "followUp"));
				expect(frames.resultsOf(qId)).toEqual([]);

				expect(await takeBack()).toEqual(takenBack);
				await frames.untilResult(qId, 2_000);
				await client.getState();
				expect(frames.resultsOf(qId)).toMatchObject([{ status: "aborted", agentInvoked: true }]);
				expect(frames.settledBefore(qId)).toBe(false);
			},
			30_000,
		);

		// A regression leaves the queued skill prompt's result owed, so a host awaiting it hangs.
		test("reports a queued /skill: prompt aborted once remove_queued_message takes back its message, which the abort held", async () => {
			const { queued: skillId, frames } = await abortHolding(() => client.prompt(SKILL, undefined, "followUp"));
			expect(frames.resultsOf(skillId)).toEqual([]);

			expect(await client.removeQueuedMessage(SKILL, "followUp")).toEqual({ removed: true });
			await frames.untilResult(skillId, 2_000);
			await client.getState();
			expect(frames.resultsOf(skillId)).toMatchObject([{ status: "aborted", agentInvoked: true }]);
			expect(frames.settledBefore(skillId)).toBe(false);
		}, 30_000);

		test("reports a queued prompt aborted when the host removes its message during the live run, not that run's outcome", async () => {
			const promptId = await startStreamingTurn("until-steer");
			const frames = recordFrames();
			const qId = await client.prompt(QUEUED, undefined, "followUp");
			expect(await client.removeQueuedMessage(QUEUED, "followUp")).toEqual({ removed: true });
			// The steer releases the held model call; the run then takes it and ends.
			await client.steer("go");
			await client.waitForSettled(10_000);
			await frames.untilResult(promptId, 10_000);
			expect(frames.resultsOf(qId)).toMatchObject([{ status: "aborted", agentInvoked: true }]);
			expect(frames.resultsOf(promptId)).toMatchObject([{ status: "completed" }]);
		}, 30_000);

		/** Queues DELIVERING, waits until it is on its way into a held request, then queues QUEUED behind it. */
		async function holdDelivery() {
			await startStreamingTurn("hold-delivery");
			const frames = recordFrames();
			const held = Promise.withResolvers<void>();
			client.onSessionEvent(event => {
				if (event.type === "notice" && event.message === "delivery held") held.resolve();
			});
			const deliveringId = await client.prompt(DELIVERING, undefined, "followUp");
			await withTimeout(held.promise, 10_000, "The follow-up was never taken for a request");
			const queuedId = await client.prompt(QUEUED, undefined, "followUp");
			return { deliveringId, queuedId, frames };
		}

		test("remove_queued_message leaves a prompt already on its way to the model to the run that reads it", async () => {
			const { deliveringId, queuedId, frames } = await holdDelivery();
			expect(await client.removeQueuedMessage(QUEUED, "followUp")).toEqual({ removed: true });
			await frames.untilResult(queuedId, 2_000);
			// The steer releases the held request.
			await client.steer("go");
			await frames.untilResult(deliveringId, 10_000);
			await client.waitForSettled(10_000);
			expect(frames.resultsOf(queuedId)).toMatchObject([{ status: "aborted", agentInvoked: true }]);
			expect(frames.resultsOf(deliveringId)).toMatchObject([{ status: "completed", agentInvoked: true }]);
			expect(userTexts(await client.getMessages())).toEqual(turns("start a long turn", DELIVERING, "go"));
		}, 30_000);

		test("abort_and_restore_queue reports aborted both the prompt on its way to the model and the one behind it", async () => {
			const { deliveringId, queuedId, frames } = await holdDelivery();
			expect(await client.abortAndRestoreQueue()).toMatchObject({
				followUp: [{ text: DELIVERING }, { text: QUEUED }],
			});
			await frames.untilResult(deliveringId, 2_000);
			await frames.untilResult(queuedId, 2_000);
			await client.getState();
			for (const id of [deliveringId, queuedId]) {
				expect(frames.resultsOf(id)).toMatchObject([{ status: "aborted", agentInvoked: true }]);
			}
			expect(userTexts(await client.getMessages())).toEqual(turns("start a long turn"));
		}, 30_000);
	});
});

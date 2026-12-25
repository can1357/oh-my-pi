import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isRecord, ptree, TempDir } from "@oh-my-pi/pi-utils";
import {
	type EndpointBehavior,
	endpoint as startEndpoint,
	type EndpointSetup,
	send,
	sse,
	textEvents,
	toolEvents,
	type ResponsesSocket,
} from "../../ai/test/fixtures/openai-responses-server";
import { RpcClient } from "../src/modes/rpc/rpc-client";
import type { AgentSessionEvent } from "../src/session/agent-session";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const stop of cleanup.splice(0).reverse()) await stop();
});
function endpoint(behavior?: EndpointBehavior, setup?: EndpointSetup) {
	const fixture = startEndpoint(behavior, setup);
	cleanup.push(() => fixture.server.stop(true));
	return fixture;
}

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const promptTimeout = 25_000;
const testTimeout = 60_000;

/** Launch the real source CLI, never RpcClient's ambient-env-merging default spawn. */
async function withCli(
	remote: { server: { url: URL } },
	run: (host: {
		client: RpcClient;
		prompt: (text: string) => Promise<AgentEvent[]>;
		project: string;
		effect: string;
		events: AgentEvent[];
		sessionEvents: AgentSessionEvent[];
	}) => Promise<void>,
	options: { idle?: number; websockets?: boolean | "default"; modelPreference?: boolean } = {},
): Promise<void> {
	using tempDir = TempDir.createSync("omp-responses-rpc-");
	const home = tempDir.join("home");
	const project = tempDir.join("project");
	const agentDir = tempDir.join("agent");
	const tmp = tempDir.join("tmp");
	const xdg = tempDir.join("xdg");
	await Promise.all([home, project, agentDir, tmp, xdg].map(dir => fs.mkdir(dir, { recursive: true })));
	await Bun.write(
		path.join(agentDir, "models.yml"),
		JSON.stringify({
			providers: {
				openai: {
					baseUrl: `${remote.server.url.origin}/v1`,
					api: "openai-responses",
					auth: "none",
					models: [
						{
							id: "gpt-5-mini",
							name: "Loopback GPT-5 mini",
							preferWebsockets: options.modelPreference ?? true,
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 131072,
							maxTokens: 1024,
						},
					],
				},
			},
		}),
	);
	await Bun.write(
		path.join(agentDir, "config.yml"),
		JSON.stringify({
			modelRoles: { default: "openai/gpt-5-mini" },
			defaultThinkingLevel: "off",
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1000, modelFallback: false },
			providers: {
				openaiResponsesWebsockets: options.websockets === "default" ? undefined : (options.websockets ?? true),
				streamFirstEventTimeoutSeconds: 1,
				streamIdleTimeoutSeconds: options.idle ?? 1,
				cacheWarming: "off",
			},
			compaction: { enabled: false },
			bash: { allowCompoundCommands: true, direnv: "off" },
		}),
	);
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home,
		USERPROFILE: home,
		PI_CODING_AGENT_DIR: agentDir,
		XDG_CONFIG_HOME: path.join(xdg, "config"),
		XDG_CACHE_HOME: path.join(xdg, "cache"),
		XDG_DATA_HOME: path.join(xdg, "data"),
		XDG_STATE_HOME: path.join(xdg, "state"),
		TMPDIR: tmp,
		TMP: tmp,
		TEMP: tmp,
		SHELL: "/bin/sh",
		NO_COLOR: "1",
		TERM: "dumb",
		// Test runtime: keeps the child off the OS keychain.
		PI_TEST_RUNTIME: "1",
		...(process.env.PI_NATIVES_DIR ? { PI_NATIVES_DIR: process.env.PI_NATIVES_DIR } : {}),
	};
	const client = new RpcClient({
		provider: "openai",
		model: "gpt-5-mini",
		sessionDir: tempDir.join("sessions"),
		args: ["--no-title", "--no-lsp", "--no-extensions", "--no-context-files", "--tools", "bash"],
		spawn: args => ptree.spawn([process.execPath, cliEntry, ...args], { cwd: project, env, stdin: "pipe" }),
	});
	const events: AgentEvent[] = [];
	const sessionEvents: AgentSessionEvent[] = [];
	const detachEvents = client.onEvent(event => events.push(event));
	const detachSessionEvents = client.onSessionEvent(event => sessionEvents.push(event));
	try {
		await client.start();
		await run({
			client,
			prompt: text => client.promptAndWait(text, undefined, promptTimeout),
			project,
			effect: path.join(project, "effect"),
			events,
			sessionEvents,
		});
	} finally {
		detachEvents();
		detachSessionEvents();
		await client.stop();
	}
}

/** Subscribe before triggering the action; timeout rejection still unwinds every finally. */
function waitForEvent(client: RpcClient, matches: (event: AgentEvent) => boolean): Promise<AgentEvent> {
	const { promise, resolve, reject } = Promise.withResolvers<AgentEvent>();
	// Failure bound only, never a scheduling delay: the real child-process event must win.
	const timer = setTimeout(() => reject(new Error("Missing expected real CLI event")), promptTimeout);
	const unsubscribe = client.onEvent(event => {
		if (matches(event)) resolve(event);
	});
	return promise.finally(() => {
		clearTimeout(timer);
		unsubscribe();
	});
}

function assistantMessages(messages: AgentMessage[]): AssistantMessage[] {
	return messages.filter((message): message is AssistantMessage => message.role === "assistant");
}

function assistantText(messages: AgentMessage[]): string {
	return assistantMessages(messages)
		.flatMap(message => message.content.flatMap(block => (block.type === "text" ? [block.text] : [])))
		.join("");
}

function bashEvents(project: string) {
	return toolEvents(
		"bash",
		JSON.stringify({
			i: "Appending one test byte",
			command: "printf x >> effect; printf TOOL_ROUNDTRIP",
			cwd: project,
			timeout: 5,
			pty: false,
		}),
		"resp_tool",
		"call_append_once",
	);
}

function hasTextDelta(event: AgentEvent, text: string): boolean {
	return (
		event.type === "message_update" &&
		event.assistantMessageEvent.type === "text_delta" &&
		event.assistantMessageEvent.delta.includes(text)
	);
}

function responsesInputText(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return undefined;
	const blocks: unknown[] = value;
	const text: string[] = [];
	for (const block of blocks) {
		if (!isRecord(block) || block.type !== "input_text" || typeof block.text !== "string") return undefined;
		text.push(block.text);
	}
	return text.join("\n");
}

function hasCompletedBashOutput(text: string): boolean {
	return (
		/(?:^|\n)TOOL_ROUNDTRIP(?:\n|$)/.test(text) &&
		!/\[(?:backgrounded as |exit code |timed out\b|aborted\]|cancelled\]|missing exit status\]|output incomplete:)/.test(
			text,
		)
	);
}

/** The successful output of the promoted job's completion notice in `input`, if the request carries one. */
function promotedCompletion(input: unknown[], jobId: string): string | undefined {
	let completed: string | undefined;
	for (const item of input) {
		if (!isRecord(item) || item.role !== "user" || (item.type !== undefined && item.type !== "message")) continue;
		const text = responsesInputText(item.content);
		if (text === undefined) continue;
		// The completion header quotes the command, which also contains the output marker.
		const completion =
			/^<system-notice>\nBackground job ([^\s]+)(?: \([^\n]*\))? has completed\.\nResume your work using the result below\.\n([\s\S]*?)\n<\/system-notice>\s*$/.exec(
				text,
			);
		if (!completion || completion[1] !== jobId || !hasCompletedBashOutput(completion[2])) continue;
		if (completed !== undefined) throw new Error("Duplicate promoted bash completion");
		completed = completion[2];
	}
	return completed;
}

describe("real CLI Responses WebSocket recovery", () => {
	test.each([
		{ name: "default-off setting", websockets: "default" as const, modelPreference: true },
		{ name: "explicitly disabled setting", websockets: false, modelPreference: true },
		{ name: "model veto under an enabled setting", websockets: true, modelPreference: false },
	])(
		"keeps $name on HTTP through the real CLI",
		async options => {
			const fixture = endpoint();
			await withCli(
				fixture,
				async ({ client, prompt }) => {
					await prompt("USE_CONFIGURED_TRANSPORT");
					expect(assistantText(await client.getMessages())).toBe("HTTP");
					expect(fixture.httpRequests).toHaveLength(1);
					expect(fixture.upgrades).toHaveLength(0);
				},
				options,
			);
		},
		testTimeout,
	);

	test(
		"keeps incremental tool history on a live socket and replays it after a successful close",
		async () => {
			let project = "";
			const fixture = endpoint((socket, _body, index) => {
				if (index === 2) send(socket, bashEvents(project));
				else
					send(
						socket,
						textEvents(
							index === 1 ? "HELLO" : index === 3 ? "TOOL_ACCEPTED" : `ANSWER_${index}`,
							`resp_${index}`,
						),
					);
			});
			await withCli(fixture, async host => {
				const { prompt } = host;
				project = host.project;
				await prompt("FIRST_USER");
				const events = await prompt("RUN_BASH");
				await prompt("NEXT_USER");
				expect(await Bun.file(host.effect).text()).toBe("x");
				expect(events.filter(event => event.type === "tool_execution_end")).toMatchObject([
					{ toolName: "bash", isError: false },
				]);
				const messages = await host.client.getMessages();
				expect(assistantText(messages)).toBe("HELLOTOOL_ACCEPTEDANSWER_4");
				expect(messages.filter(message => message.role === "toolResult")).toHaveLength(1);
				expect(JSON.stringify(fixture.requests[2].body.input)).toContain("TOOL_ROUNDTRIP");
				expect(fixture.requests.map(request => request.connection)).toEqual([1, 1, 1, 1]);
				expect(fixture.requests.map(request => request.body.previous_response_id)).toEqual([
					undefined,
					"resp_1",
					"resp_tool",
					"resp_3",
				]);
				expect(JSON.stringify(fixture.requests[1].body.input)).not.toContain("FIRST_USER");
				expect(JSON.stringify(fixture.requests[3].body.input)).not.toContain("RUN_BASH");
				fixture.sockets.get(1)?.close(1000, "completed socket replacement");
				await fixture.waitForClosed(1);
				await prompt("AFTER_CLOSE");
				const replacement = fixture.requests[4];
				expect(replacement.connection).toBe(2);
				expect(replacement.body.previous_response_id).toBeUndefined();
				const replay = JSON.stringify(replacement.body.input);
				for (const marker of ["FIRST_USER", "HELLO", "TOOL_ROUNDTRIP"]) expect(replay).toContain(marker);
				expect(assistantText(await host.client.getMessages())).toBe("HELLOTOOL_ACCEPTEDANSWER_4ANSWER_5");
				expect(fixture.httpRequests).toHaveLength(0);
			});
		},
		testTimeout,
	);

	test(
		"426 uses the original HTTP 429 retry, tool and usage path, stays sticky, and resets on RPC newSession",
		async () => {
			let rejectUpgrade = true;
			let project = "";
			const fixture = endpoint(undefined, {
				rejectUpgrade: () => (rejectUpgrade ? new Response("Use SSE", { status: 426 }) : undefined),
				httpResponse: (_body, index) => {
					if (index === 1) {
						return Response.json(
							{ error: { message: "Rate limit", type: "rate_limit_error" } },
							{
								status: 429,
								headers: { "retry-after": "0.001" },
							},
						);
					}
					if (index === 2) return sse(bashEvents(project));
					return sse(textEvents(index === 3 ? "SSE_TOOL_ACCEPTED" : "SSE_STICKY", `resp_http_${index}`));
				},
			});
			await withCli(fixture, async host => {
				const { prompt } = host;
				project = host.project;
				await prompt("FALLBACK_TOOL");
				expect(fixture.requests).toHaveLength(0);
				expect(fixture.upgrades).toHaveLength(1);
				expect(fixture.httpRequests).toHaveLength(3);
				expect(fixture.httpRequests[0]).toEqual(fixture.httpRequests[1]);
				expect(fixture.httpRequests[0].previous_response_id).toBeUndefined();
				expect(fixture.httpRequests[0].stream).toBe(true);
				expect(JSON.stringify(fixture.httpRequests[0].tools)).toContain("bash");
				expect(JSON.stringify(fixture.httpRequests[2].input)).toContain("TOOL_ROUNDTRIP");
				expect(await Bun.file(host.effect).text()).toBe("x");
				const completed = assistantMessages(await host.client.getMessages()).filter(
					message => message.stopReason !== "error",
				);
				expect(completed.map(message => message.usage.totalTokens)).toEqual([8, 8]);
				expect(assistantText(completed)).toBe("SSE_TOOL_ACCEPTED");
				rejectUpgrade = false;
				await prompt("STILL_SSE");
				expect(fixture.upgrades).toHaveLength(1);
				expect(fixture.httpRequests).toHaveLength(4);
				expect(assistantText(await host.client.getMessages())).toBe("SSE_TOOL_ACCEPTEDSSE_STICKY");
				expect(await host.client.newSession()).toEqual({ cancelled: false });
				await prompt("NEW_SESSION_WS");
				expect(fixture.requests).toHaveLength(1);
				expect(fixture.upgrades).toHaveLength(2);
				expect(fixture.requests[0].body.previous_response_id).toBeUndefined();
				expect(JSON.stringify(fixture.requests[0].body.input)).not.toContain("FALLBACK_TOOL");
				expect(assistantText(await host.client.getMessages())).toBe("WS");
			});
		},
		testTimeout,
	);

	test(
		"an active complete service outage fails boundedly, then same-address restore uses SSE until a new session",
		async () => {
			const fixture = endpoint(socket => send(socket, textEvents("OUTAGE_PARTIAL", "resp_outage").slice(0, 4)));
			const port = fixture.server.port;

			await withCli(fixture, async ({ client, prompt, sessionEvents }) => {
				const partial = waitForEvent(client, event => hasTextDelta(event, "OUTAGE_PARTIAL"));
				const result = prompt("OUTAGE_USER").then(
					() => ({ error: undefined }),
					(error: unknown) => ({ error }),
				);
				await partial;
				expect(fixture.requests).toHaveLength(1);
				await fixture.server.stop(true);
				const failed = await result;
				expect(failed.error).toBeInstanceOf(Error);
				expect(String(failed.error)).not.toContain("Timeout waiting for prompt_result");
				expect(sessionEvents.filter(event => event.type === "auto_retry_start").length).toBeLessThanOrEqual(1);
				expect(assistantText(await client.getMessages())).toContain("OUTAGE_PARTIAL");
				const replacement = endpoint(undefined, { port });

				await prompt("RESTORED_SAME_SESSION");
				expect(replacement.upgrades).toHaveLength(0);
				expect(replacement.httpRequests).toHaveLength(1);
				expect(assistantText(await client.getMessages())).toContain("HTTP");
				await client.newSession();
				await prompt("RESTORED_NEW_SESSION");
				expect(replacement.requests).toHaveLength(1);
				expect(replacement.httpRequests).toHaveLength(1);
				expect(assistantText(await client.getMessages())).toBe("WS");
			});
		},
		testTimeout,
	);

	test.each(["visible text", "after bash", "unfinished tool"] as const)(
		"recovers from a websocket disconnect (%s) without repeating work",
		async phase => {
			const toolRan = phase === "after bash";
			const incomplete = phase === "unfinished tool";
			let project = "";
			let socket: ResponsesSocket | undefined;
			let promotedJobId: string | undefined;
			let runningOutput: string | undefined;
			let waiting = false;
			let completedRequest: { connection: number; body: Record<string, unknown> } | undefined;
			let completedOutput: string | undefined;
			const protocolFailure = Promise.withResolvers<never>();
			const fixture = endpoint(
				(ws, body, index) => {
					if (toolRan) {
						try {
							if (completedRequest) throw new Error("Unexpected WebSocket request after bash completion");
							if (index === 1) {
								send(ws, bashEvents(project));
								return;
							}
							if (!Array.isArray(body.input)) throw new Error("Missing bash continuation input");
							const input: unknown[] = body.input;
							if (!waiting) {
								const outputs = input
									.filter(isRecord)
									.filter(item => item.type === "function_call_output" && item.call_id === "call_append_once");
								if (index !== 2 || outputs.length !== 1)
									throw new Error("Expected one call_append_once output on the first bash continuation");
								const output = responsesInputText(outputs[0].output);
								if (output === undefined) throw new Error("Malformed call_append_once output");
								const running =
									/(?:^|\n)\[backgrounded as ([^\s,\]]+)(?: \([^\n]*\))?, (?:no deadline|deadline \d+(?:\.\d+)?s total); result arrives as follow-up; never poll\](?:\n|$)/.exec(
										output,
									);
								if (running) {
									promotedJobId = running[1];
									runningOutput = output;
									// A job that ends right after promotion can deliver its completion in this same request.
									completedOutput = promotedCompletion(input, promotedJobId);
									if (completedOutput === undefined) {
										waiting = true;
										send(ws, textEvents("WAITING_FOR_JOB ", "resp_waiting"));
										return;
									}
								} else {
									if (!hasCompletedBashOutput(output)) throw new Error("Bash did not complete successfully");
									completedOutput = output;
								}
							} else {
								if (index !== 3 || promotedJobId === undefined)
									throw new Error("Unexpected promoted bash continuation");
								completedOutput = promotedCompletion(input, promotedJobId);
								if (completedOutput === undefined)
									throw new Error(`Missing successful completion for background bash job ${promotedJobId}`);
							}
							completedRequest = fixture.requests[index - 1];
						} catch (error) {
							protocolFailure.reject(error);
							return;
						}
					}
					socket = ws;
					send(
						ws,
						incomplete
							? toolEvents("bash", '{"command":"printf x >> effect', "resp_half", "call_half").slice(0, 3)
							: textEvents("VISIBLE_PREFIX ", "resp_partial").slice(0, 4),
					);
				},
				{ httpResponse: () => sse(textEvents("SSE_RECOVERY", "resp_continued")) },
			);
			await withCli(fixture, async host => {
				project = host.project;
				const { client, prompt, events } = host;
				const partial = Promise.race([
					waitForEvent(client, event =>
						incomplete
							? event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_delta"
							: hasTextDelta(event, "VISIBLE_PREFIX"),
					),
					protocolFailure.promise,
				]);
				const result = prompt("CONTINUE_USER").then(
					() => ({ error: undefined }),
					(error: unknown) => ({ error }),
				);
				await partial;
				expect(fixture.httpRequests).toHaveLength(0);
				if (toolRan) {
					expect(await Bun.file(host.effect).text()).toBe("x");
					expect(completedRequest).toBeDefined();
					expect(JSON.stringify(completedRequest!.body.input)).toContain("TOOL_ROUNDTRIP");
					expect(completedOutput).toMatch(/(?:^|\n)TOOL_ROUNDTRIP(?:\n|$)/);
					expect(completedRequest).toBe(fixture.requests[waiting ? 2 : 1]);
					if (promotedJobId !== undefined) expect(runningOutput).toContain(`[backgrounded as ${promotedJobId}`);
				}
				socket?.terminate();
				expect((await Promise.race([result, protocolFailure.promise])).error).toBeUndefined();
				await Promise.race([client.waitForSettled(promptTimeout), protocolFailure.promise]);
				expect(fixture.requests).toHaveLength(toolRan ? (waiting ? 3 : 2) : 1);
				expect(fixture.httpRequests).toHaveLength(1);
				const [recovery] = fixture.httpRequests;
				expect(recovery.previous_response_id).toBeUndefined();
				const replay = JSON.stringify(recovery.input);
				const messages = await client.getMessages();
				expect(events.filter(event => event.type === "tool_execution_start")).toHaveLength(toolRan ? 1 : 0);
				expect(messages.filter(message => message.role === "toolResult")).toHaveLength(toolRan ? 1 : 0);
				if (toolRan) {
					expect(await Bun.file(host.effect).text()).toBe("x");
					expect(events.find(event => event.type === "tool_execution_end")).toMatchObject({
						toolName: "bash",
						isError: false,
					});
					expect(replay).toContain("TOOL_ROUNDTRIP");
				} else expect(await Bun.file(host.effect).exists()).toBe(false);
				if (!incomplete) {
					expect(replay).toContain("VISIBLE_PREFIX");
					expect(replay).toContain("Continue exactly where it stopped");
					expect(
						assistantMessages(messages).find(message => message.stopReason === "error")?.content,
					).toContainEqual(expect.objectContaining({ type: "text", text: "VISIBLE_PREFIX " }));
					expect(events.filter(event => hasTextDelta(event, "VISIBLE_PREFIX"))).toHaveLength(1);
				}
				expect(assistantText(messages)).toBe(
					incomplete
						? "SSE_RECOVERY"
						: waiting
							? "WAITING_FOR_JOB VISIBLE_PREFIX SSE_RECOVERY"
							: "VISIBLE_PREFIX SSE_RECOVERY",
				);
			});
		},
		testTimeout,
	);

	test(
		"caller cancellation creates no late recovery or sticky downgrade and the next prompt still uses WS",
		async () => {
			let socket: ResponsesSocket | undefined;
			const fixture = endpoint((ws, _body, index) => {
				if (index === 1) {
					socket = ws;
					send(ws, textEvents("CANCEL_PREFIX", "resp_cancel").slice(0, 4));
				} else send(ws, textEvents("AFTER_CANCEL_WS", "resp_after_cancel"));
			});
			await withCli(fixture, async ({ client, prompt, sessionEvents }) => {
				const partial = waitForEvent(client, event => hasTextDelta(event, "CANCEL_PREFIX"));
				const result = prompt("CANCEL_USER").then(
					() => undefined,
					(error: unknown) => error,
				);
				await partial;
				await client.abort();
				await result;
				await client.waitForSettled(promptTimeout);
				if (socket) send(socket, textEvents("LATE_SHOULD_NOT_APPEAR", "resp_late"));
				await client.getState();
				expect(fixture.httpRequests).toHaveLength(0);
				expect(fixture.requests).toHaveLength(1);
				expect(sessionEvents.filter(event => event.type === "auto_retry_start")).toHaveLength(0);
				const cancelled = assistantMessages(await client.getMessages());
				expect(cancelled.some(message => message.stopReason === "aborted")).toBe(true);
				expect(assistantText(cancelled)).not.toContain("LATE_SHOULD_NOT_APPEAR");
				await prompt("AFTER_CANCEL_USER");
				expect(fixture.requests).toHaveLength(2);
				expect(fixture.requests[1].body.previous_response_id).toBeUndefined();
				expect(fixture.httpRequests).toHaveLength(0);
				expect(assistantText(await client.getMessages())).toContain("AFTER_CANCEL_WS");
			});
		},
		testTimeout,
	);

	for (const phase of ["first-event", "idle"] as const) {
		test(
			`${phase} timeout remains a local failure and TurnRecovery continues over SSE instead of treating it as caller cancellation`,
			async () => {
				const fixture = endpoint(socket => {
					if (phase === "idle") send(socket, textEvents("TIMEOUT_PARTIAL ", "resp_timeout").slice(0, 4));
				});
				await withCli(
					fixture,
					async ({ client, prompt, events, sessionEvents }) => {
						await prompt("TIMEOUT_USER");
						expect(fixture.requests).toHaveLength(1);
						expect(fixture.httpRequests).toHaveLength(1);
						const failed = events.filter(
							event =>
								event.type === "message_end" &&
								event.message.role === "assistant" &&
								event.message.stopReason === "error",
						);
						expect(failed).toHaveLength(1);
						expect(JSON.stringify(failed)).toMatch(/timeout|timed out/i);
						expect(
							events.some(
								event =>
									event.type === "message_end" &&
									event.message.role === "assistant" &&
									event.message.stopReason === "aborted",
							),
						).toBe(false);
						expect(assistantText(await client.getMessages())).toBe(
							phase === "idle" ? "TIMEOUT_PARTIAL HTTP" : "HTTP",
						);
						if (phase === "idle") {
							expect(JSON.stringify(fixture.httpRequests[0].input)).toContain(
								"Continue exactly where it stopped",
							);
						} else {
							expect(sessionEvents.some(event => event.type === "auto_retry_start")).toBe(true);
						}
						await prompt("STICKY_AFTER_TIMEOUT");
						expect(fixture.requests).toHaveLength(1);
						expect(fixture.httpRequests).toHaveLength(2);
					},
					// A first-event deadline shorter than ~1 s can expire during the WebSocket
					// handshake on a loaded machine, before the request reaches the socket.
					{ idle: phase === "idle" ? 0.2 : 1 },
				);
			},
			testTimeout,
		);
	}
});

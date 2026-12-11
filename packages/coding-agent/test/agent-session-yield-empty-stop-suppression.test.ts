/**
 * Regression (#3389, #4963): a terminal `yield` must stop the prompt loop before a provider continuation can
 * produce a trailing empty `stop`; otherwise the yielded child resumes into post-yield retries or tool calls.
 */
import { describe, expect, it } from "bun:test";
import type { MockModel, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { stubTool, toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const emptyStop: MockResponse = { content: [], stopReason: "stop", usage: { output: 1, cacheRead: 100 } };

/** Developer messages carrying an empty-stop retry reminder. */
const reminderCount = (session: AgentSession): number =>
	session.agent.state.messages.filter(
		message => message.role === "developer" && /<system-(reminder|injection)>/.test(JSON.stringify(message.content)),
	).length;

describe("AgentSession yield empty-stop suppression", () => {
	const harness = useSessionHarness();

	function createSession(responses: MockResponse[], retry = false) {
		return harness.create({
			mock: { responses },
			tools: [stubTool("yield"), stubTool("record")],
			agent: { convertToLlm },
			settings: { "retry.enabled": retry, "todo.enabled": false },
		});
	}

	/** Run a prompt answered by a terminal yield: the scripted trailing response is not consumed. */
	async function promptYield(session: AgentSession, mock: MockModel): Promise<void> {
		await session.prompt("yield first");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(reminderCount(session)).toBe(0);
	}

	it("settles a successful retry that ends in a terminal yield", async () => {
		mockSchedulerWaitWithClock();
		const { session, mock } = createSession([{ throw: "503 overloaded_error" }, toolCallResponse("yield")], true);
		const retryEvents: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start" || event.type === "auto_retry_end") retryEvents.push(event.type);
		});

		// A retry that never settles hangs here until the test timeout.
		await session.prompt("retry once then yield");

		expect(mock.calls).toHaveLength(2);
		expect(retryEvents).toEqual(["auto_retry_start", "auto_retry_end"]);
		expect(session.isRetrying).toBe(false);
	});

	it("clears yield-termination on the next prompt so empty stops retry normally", async () => {
		const { session, mock } = createSession([
			toolCallResponse("yield"),
			toolCallResponse("record"),
			emptyStop,
			{ content: ["finished after retry"] },
		]);
		await promptYield(session, mock);

		await session.prompt("now record");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(4);
		expect(reminderCount(session)).toBe(1);
	});

	it("treats an idle IRC wake after a yielded run as a fresh turn for empty-stop retry", async () => {
		const { session, mock } = createSession([toolCallResponse("yield"), emptyStop, { content: ["recovered"] }]);
		await promptYield(session, mock);

		const observerEvents: string[] = [];
		const observerSettled = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "agent_end") observerEvents.push(`agent_end:${mock.calls.length}`);
		});
		session.setIrcWakeTurnObserver(() => {
			observerEvents.push("started");
			return () => {
				observerEvents.push(`finished:${mock.calls.length}`);
				observerSettled.resolve();
			};
		});

		const irc = { id: "irc-1", from: "peer", to: "me", body: "ping", ts: Date.now() } as IrcMessage;
		expect(await session.deliverIrcMessage(irc)).toBe("woken");
		await session.waitForIdle();
		await observerSettled.promise;

		expect(mock.calls).toHaveLength(3);
		expect(reminderCount(session)).toBe(1);
		expect(JSON.stringify(session.agent.state.messages.at(-1))).toContain("recovered");
		expect(observerEvents).toEqual(["started", "agent_end:3", "finished:3"]);
	});

	it("ends the run on a yield that completes a workpool batch", async () => {
		const { session, mock } = harness.create({
			mock: { responses: [toolCallResponse("yield"), { content: ["trailing turn"] }] },
			tools: [
				stubTool("yield", async () => ({
					content: [{ type: "text", text: "ok" }],
					details: { status: "success", type: ["review#2"], complete: true },
				})),
			],
			agent: { convertToLlm },
			settings: { "retry.enabled": false, "todo.enabled": false },
		});

		await session.prompt("submit the last item");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
	});

	it("keeps running after a yield tool call that failed", async () => {
		const { session, mock } = harness.create({
			mock: { responses: [toolCallResponse("yield"), { content: ["carried on"] }] },
			tools: [
				stubTool("yield", async () => {
					throw new Error("schema mismatch");
				}),
			],
			agent: { convertToLlm },
			settings: { "retry.enabled": false, "todo.enabled": false },
		});

		await session.prompt("submit a bad result");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
	});

	it("ends the run on a yield whose type is not a valid label list", async () => {
		const { session, mock } = harness.create({
			mock: { responses: [toolCallResponse("yield"), { content: ["trailing turn"] }] },
			tools: [
				stubTool("yield", async () => ({
					content: [{ type: "text", text: "ok" }],
					details: { status: "success", type: [1] },
				})),
			],
			agent: { convertToLlm },
			settings: { "retry.enabled": false, "todo.enabled": false },
		});

		await session.prompt("submit a malformed section");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
	});
});

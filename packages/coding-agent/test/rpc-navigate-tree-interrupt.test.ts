import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const EARLIER = "Earlier request the person typed";
const SECOND = "Second request the person typed";
const STOPPED = "Request the person stops";
const PARTIAL = "Partial answer to the request the person stops";
const JOB_KIND = "navigate-job-result";
const JOB_RESULT = "Result of a background job";
const NAVIGATED = "The tree navigation moved the leaf: ";
const DELIVERED = "The background job's result was delivered";
const NEXT = "Next request the person typed";

/**
 * The RPC agent `runRpcMode` serves over stdio, as a child evaluated from the package directory so its imports resolve.
 * Its provider logs each request's messages to `requests.jsonl` under `NAVIGATE_RPC_DIR`; the reply to STOPPED streams
 * PARTIAL until the run is aborted. With `NAVIGATE_RPC_RESUMED` set, the session starts on saved EARLIER and SECOND
 * turns, as a resumed one does. When a tree navigation ends, the agent emits a NAVIGATED notice with the leaf before and
 * after it; then a background job's result arrives, and once its delivery and any turn it started have ended, the agent
 * emits the DELIVERED notice.
 */
const RPC_AGENT = `
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const dir = process.env.NAVIGATE_RPC_DIR;
const authStorage = await AuthStorage.create(":memory:");
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const reply = text => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "mock",
	usage,
	stopReason: "stop",
	timestamp: Date.now(),
});
const streamFn = (_model, context, options) => {
	fs.appendFileSync(path.join(dir, "requests.jsonl"), JSON.stringify(JSON.stringify(context.messages)) + "\\n");
	const stream = new AssistantMessageEventStream();
	const stalls = JSON.stringify(context.messages.at(-1)).includes(${JSON.stringify(STOPPED)});
	queueMicrotask(() => {
		const message = reply(stalls ? ${JSON.stringify(PARTIAL)} : "ok");
		stream.push({ type: "start", partial: message });
		if (stalls) {
			options?.signal?.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } }),
				{ once: true },
			);
			return;
		}
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
};
const sessionManager = SessionManager.inMemory(dir);
if (process.env.NAVIGATE_RPC_RESUMED) {
	for (const request of [${JSON.stringify(EARLIER)}, ${JSON.stringify(SECOND)}]) {
		sessionManager.appendMessage({ role: "user", content: request, timestamp: Date.now() });
		sessionManager.appendMessage(reply("ok"));
	}
}
const session = new AgentSession({
	agent: new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			systemPrompt: ["Test"],
			tools: [],
			messages: sessionManager.buildSessionContext().messages,
		},
		streamFn,
		convertToLlm,
	}),
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
	modelRegistry,
});
session.yieldQueue.register(${JSON.stringify(JOB_KIND)}, {
	build: entries => ({
		role: "custom",
		customType: ${JSON.stringify(JOB_KIND)},
		content: entries.join("\\n"),
		display: false,
		attribution: "agent",
		timestamp: Date.now(),
	}),
	outside: true,
});
const navigateTree = session.navigateTree.bind(session);
session.navigateTree = async (...args) => {
	const from = sessionManager.getLeafId();
	const result = await navigateTree(...args);
	session.emitNotice("info", ${JSON.stringify(NAVIGATED)} + JSON.stringify({ from, to: sessionManager.getLeafId() }));
	void (async () => {
		await session.yieldQueue.enqueueWithReceipt(${JSON.stringify(JOB_KIND)}, ${JSON.stringify(JOB_RESULT)});
		await session.waitForIdle();
		session.emitNotice("info", ${JSON.stringify(DELIVERED)});
	})();
	return result;
};
await runRpcMode(session);
`;

describe("RPC tree navigation and a later background result", () => {
	let client: RpcClient | undefined;
	let rpcDir: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (rpcDir) await removeWithRetries(rpcDir);
		rpcDir = undefined;
	});

	/**
	 * Starts the RPC agent with EARLIER's turn settled live or, with `resumed`, with EARLIER's and SECOND's turns saved
	 * before the agent started. Returns its client, the requests sent so far, EARLIER's reply, and the leaf before and
	 * after the next tree navigation and the delivery after it, as the agent reports them.
	 */
	async function startWithEarlierTurn(resumed: boolean) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-navigate-rpc-"));
		rpcDir = dir;
		const log = path.join(dir, "requests.jsonl");
		fs.writeFileSync(log, "");
		const rpc = new RpcClient({
			command: () => [process.execPath, "-e", RPC_AGENT],
			cwd: path.join(import.meta.dir, ".."),
			env: {
				NAVIGATE_RPC_DIR: dir,
				PI_CODING_AGENT_DIR: dir,
				PI_NO_TITLE: "1",
				...(resumed ? { NAVIGATE_RPC_RESUMED: "1" } : {}),
			},
		});
		client = rpc;
		const navigated = Promise.withResolvers<{ from: string | null; to: string | null }>();
		const delivered = Promise.withResolvers<void>();
		rpc.onSessionEvent(event => {
			if (event.type !== "notice") return;
			if (event.message.startsWith(NAVIGATED)) navigated.resolve(JSON.parse(event.message.slice(NAVIGATED.length)));
			if (event.message === DELIVERED) delivered.resolve();
		});
		await rpc.start();
		if (!resumed) await rpc.promptAndWait(EARLIER);
		const { entries } = await rpc.getEntries();
		const earlierReply = entries.find(entry => entry.type === "message" && entry.message.role === "assistant");
		if (!earlierReply) throw new Error("Expected the reply to the earlier request");
		const requests = () =>
			fs
				.readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as string);
		return {
			rpc,
			requests,
			navigated: navigated.promise,
			delivered: delivered.promise,
			earlierReplyId: earlierReply.id,
		};
	}

	// Failure mode: after the person interrupts a turn, a navigate_tree from the RPC client clears the interrupt's hold,
	// so a background job's result that arrives later starts a model turn by itself instead of waiting for the person.
	it("records a background result that arrives after an interrupt and a navigation without a turn", async () => {
		const { rpc, requests, navigated, delivered, earlierReplyId } = await startWithEarlierTurn(false);
		// STOPPED's own reply, not EARLIER's: the abort must land once STOPPED's run streams.
		const streaming = Promise.withResolvers<void>();
		rpc.onEvent(event => {
			if (event.type === "message_start" && JSON.stringify(event.message).includes(PARTIAL)) streaming.resolve();
		});
		await rpc.prompt(STOPPED);
		await streaming.promise;
		await rpc.abort();
		const before = requests().length;
		expect(await rpc.navigateTree(earlierReplyId)).toEqual({ cancelled: false });
		const { from, to } = await navigated;
		expect({ moved: to !== from, to }).toEqual({ moved: true, to: earlierReplyId });

		await delivered;
		const recorded = (await rpc.getMessages()).filter(message => JSON.stringify(message).includes(JOB_RESULT));
		expect({ sent: requests().length - before, recorded: recorded.length }).toEqual({ sent: 0, recorded: 1 });

		await rpc.promptAndWait(NEXT);
		const sent = requests().slice(before);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.indexOf(JOB_RESULT)).toBeGreaterThan(-1);
		expect(sent[0]!.indexOf(JOB_RESULT)).toBeLessThan(sent[0]!.indexOf(NEXT));
	}, 60_000);

	// Failure mode: a navigate_tree with no interrupt before it holds automatic turns, so a background job's result that
	// arrives later waits for the person instead of getting a turn of its own.
	it("gives a background result that arrives after a navigation with no interrupt a turn of its own", async () => {
		// Resumed, so no turn has ended in this process and a hold the navigation created would fold the result; SECOND's
		// turn keeps EARLIER's reply off the leaf, so the navigation moves.
		const { rpc, requests, navigated, delivered, earlierReplyId } = await startWithEarlierTurn(true);
		const before = requests().length;
		expect(await rpc.navigateTree(earlierReplyId)).toEqual({ cancelled: false });
		const { from, to } = await navigated;
		expect({ moved: to !== from, to }).toEqual({ moved: true, to: earlierReplyId });

		await delivered;
		const sent = requests().slice(before);
		expect(sent.map(request => request.includes(JOB_RESULT))).toEqual([true]);
	}, 60_000);
});

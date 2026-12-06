/**
 * A message-result subagent whose request budget is spent is asked for its report in a last turn that takes no tool
 * call (`toolChoice: "none"`). On an Anthropic model that turn goes out with no `tool_choice`, which keeps the cached
 * conversation, so the model can still answer it with a tool call, which does not run. Each row runs the real task
 * executor, session and agent loop against a gateway whose replies it scripts, with only the client's `read` tool
 * attached, and checks what the report turn sends and how the run ends.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { withOfficialAnthropicEndpoint } from "../helpers/anthropic-endpoint";
import { asGlobalFetch } from "../helpers/fetch-mock";

// A base URL in the environment would replace the gateway's.
withOfficialAnthropicEndpoint();

const GATEWAY = "http://gateway.test.local:4000";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
let savedEnv: Record<string, string | undefined> = {};
let root: string;

function restoreEnvValue(key: string, value: string | undefined): void {
	for (const env of [process.env, Bun.env]) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-subagent-budget-wrap-up-"));
	const home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	await removeWithRetries(root);
});

/** A `/v1/messages` request body, as far as these rows read it. */
interface MessagesRequest {
	system?: unknown;
	tools?: unknown[];
	messages: unknown[];
	tool_choice?: { type?: string };
}

/** A streamed Anthropic reply of one content block, ending with `stopReason`. */
function streamedReply(block: Record<string, unknown>, deltas: unknown[], stopReason: string): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [],
				model: "claude",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: block },
		...deltas.map(delta => ({ type: "content_block_delta", index: 0, delta })),
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A reply that calls `read` on `notes.txt`, ending with `stopReason`. */
function readCall(turn: number, stopReason: string): Response {
	return streamedReply(
		{ type: "tool_use", id: `toolu_${turn}`, name: "read", input: {} },
		[{ type: "input_json_delta", partial_json: JSON.stringify({ path: "notes.txt" }) }],
		stopReason,
	);
}

const REPORT = "final report";

/** The report as a text reply. */
function report(): Response {
	return streamedReply({ type: "text", text: "" }, [{ type: "text_delta", text: REPORT }], "end_turn");
}

/** The hidden reminder's own words: a request of a turn that takes no tool call asks for none in its messages. */
const NO_TOOL_REMINDER = "Tools disabled for this reply";

/** A budget-stopped run: its result, the requests of its report turn, and the `read` calls that ran in that turn. */
interface BudgetWrapUp {
	result: SingleResult;
	reportTurn: MessagesRequest[];
	readsInReportTurn: number;
}

/**
 * Runs a message-result subagent on the gateway's claude-opus-5-5 with a request budget of 2: its free-running turn
 * reads `notes.txt` on every request until the budget stops it, and the executor asks for its report in a turn that
 * takes no tool call. `reportTurnReply` answers each request of that turn that sends no `tool_choice: none`, and a
 * request that sends it gets the report as text.
 */
async function budgetWrapUp(reportTurnReply: (turn: number) => Response): Promise<BudgetWrapUp> {
	const cwd = path.join(root, "home", "work");
	await fs.mkdir(cwd, { recursive: true });
	await Bun.write(path.join(cwd, "notes.txt"), "notes\n");
	const modelsFile = path.join(root, "models.yml");
	await Bun.write(modelsFile, `providers:\n  anthropic:\n    baseUrl: ${GATEWAY}\n`);

	const settings = Settings.isolated({
		"task.softRequestBudget": 2,
		"task.agentIdleTtlMs": 0,
		"async.enabled": false,
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		modelRoles: { default: "anthropic/claude-opus-5-5" },
	});
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, modelsFile);
	const reads = vi.spyOn(ReadTool.prototype, "execute");
	const reportTurn: MessagesRequest[] = [];
	let readsBeforeReportTurn = 0;
	let turn = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.startsWith(`${GATEWAY}/v1/messages`)) throw new Error(`Unexpected request to ${url}`);
			const body = JSON.parse(requestBodyText(init) ?? "{}") as MessagesRequest;
			turn++;
			// The report turn's first request carries the hidden reminder last; every request from it on is that turn's.
			if (reportTurn.length === 0) {
				if (!JSON.stringify(body.messages.at(-1)).includes(NO_TOOL_REMINDER)) return readCall(turn, "tool_use");
				readsBeforeReportTurn = reads.mock.calls.length;
			}
			reportTurn.push(body);
			return body.tool_choice?.type === "none" ? report() : reportTurnReply(turn);
		}),
	);

	try {
		const result = await runSubprocess({
			cwd,
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled", tools: ["read"] },
			task: "Read notes.txt and report.",
			index: 0,
			id: "WrapUp",
			modelOverride: "anthropic/claude-opus-5-5",
			parentAgentId: MAIN_AGENT_ID,
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		return { result, reportTurn, readsInReportTurn: reads.mock.calls.length - readsBeforeReportTurn };
	} finally {
		authStorage.close();
	}
}

/**
 * The report turn's first request sends no `tool_choice`, and exactly one request follows it, its continuation: that
 * request sends `tool_choice: none` with the first request's tools and system prompt, byte for byte. No `read` call
 * runs in the turn, and the run ends with the report.
 */
function expectOneContinuationWithNone({ result, reportTurn, readsInReportTurn }: BudgetWrapUp): void {
	const [first, ...later] = reportTurn;
	expect(first?.tool_choice).toBeUndefined();
	expect(later.map(request => request.tool_choice)).toEqual([{ type: "none" }]);
	expect(later.map(request => JSON.stringify([request.tools, request.system]))).toEqual([
		JSON.stringify([first?.tools, first?.system]),
	]);
	expect(readsInReportTurn).toBe(0);
	expect(result).toMatchObject({ exitCode: 0, aborted: false });
	expect(result.output).toContain(REPORT);
}

// The report turn's reply is only a `read` call (`tool_use`). It holds no report: the turn asks once more with
// `tool_choice: none`, which writes the conversation to the cache again but only after the model called a tool it was
// told it has none of. A turn that ended on the declined call would leave the run with no result, a budget abort.
it("a subagent's last budget turn whose reply ends on a tool call gets one continuation with tool_choice none and reports", async () => {
	expectOneContinuationWithNone(await budgetWrapUp(turn => readCall(turn, "tool_use")));
}, 30_000);

// The report turn's reply is a `read` call cut off at its output limit (`max_tokens`). The same continuation follows,
// once: a request that kept the turn open to tool calls could be cut off on a tool call again and again.
it("a subagent's last budget turn whose reply stops at its output limit after a tool call gets one continuation with tool_choice none and reports", async () => {
	expectOneContinuationWithNone(await budgetWrapUp(turn => readCall(turn, "max_tokens")));
}, 30_000);

// The report turn's reply is the report itself, as text: the turn ends there, with no further request.
it("a subagent's last budget turn whose reply is text sends no further request and reports", async () => {
	const { result, reportTurn, readsInReportTurn } = await budgetWrapUp(report);
	expect(reportTurn.map(request => request.tool_choice)).toEqual([undefined]);
	expect(readsInReportTurn).toBe(0);
	expect(result).toMatchObject({ exitCode: 0, aborted: false });
	expect(result.output).toContain(REPORT);
}, 30_000);

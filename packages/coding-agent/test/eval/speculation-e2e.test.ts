/**
 * End-to-end: stream interceptor, mid-stream arg read, store launch, cell execution, and
 * bridge claim. Uses a scripted mock model, so it cannot prove progressive arg delivery.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { retainCompletionHandle } from "@oh-my-pi/pi-coding-agent/eval/completion-bridge";
import { cfgEvalSpeculationEnabled, cfgEvalSpeculationMaxPerTurn } from "@oh-my-pi/pi-coding-agent/eval/settings";
import {
	EvalSpeculationStore,
	registerEvalSpeculation,
} from "@oh-my-pi/pi-coding-agent/eval/speculation/completion-store";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { CodingAgentSpeculativeExecutionHost } from "@oh-my-pi/pi-coding-agent/speculation/host";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

/**
 * Prefix on every stubbed result. Prompt-specific so a leak between prompts is visible.
 */
const SPECULATED_PREFIX = "SPECULATED:";
const UNREACHABLE_COMPLETION = 'if (false) await completion("haiku please"); print("cell ran");';

/** Scripted assistant turn issuing one `eval` cell. */
function evalCall(code: string, callId: string): MockResponse {
	return {
		content: [{ type: "toolCall", id: callId, name: "eval", arguments: { language: "js", code } }],
		stopReason: "toolUse",
	};
}

function stopReply(text: string): MockResponse {
	return { content: [{ type: "text", text }], stopReason: "stop" };
}

function getToolResultText(messages: AgentMessage[], callId: string): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "toolResult" || message.toolCallId !== callId) continue;
		const textBlock = message.content.find((block): block is { type: "text"; text: string } => block.type === "text");
		return textBlock?.text;
	}
	return undefined;
}

describe("speculative tool calling through a real session", () => {
	let session: AgentSession;
	let tempDir: string;
	let authStorage: AuthStorage | undefined;
	let scriptedResponses: MockResponse[];
	let speculated: Array<Record<string, unknown>>;

	async function build(approvalMode: "yolo" | "always-ask" = "yolo"): Promise<void> {
		tempDir = path.join(os.tmpdir(), `pi-sptc-e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		fs.mkdirSync(tempDir, { recursive: true });
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir });

		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected claude-sonnet-4-5 to be bundled");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		const settings = Settings.isolated({
			"eval.speculation.enabled": true,
			"eval.speculation.maxPerTurn": 4,
			"tools.approvalMode": approvalMode,
			"compaction.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		});
		const sessionManager = SessionManager.inMemory(tempDir);

		const toolSession: ToolSession = {
			cwd: tempDir,
			hasUI: false,
			settings,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionId: () => sessionManager.getSessionId?.() ?? null,
			getSessionSpawns: () => "*",
		};

		speculated = [];
		const store = new EvalSpeculationStore({
			isEnabled: () => cfgEvalSpeculationEnabled.get(settings),
			maxPerTurn: () => cfgEvalSpeculationMaxPerTurn.get(settings),
			run: (_name, args, signal) => {
				speculated.push(args);
				return Promise.resolve(
					retainCompletionHandle("spec", { session: toolSession, signal }, async () => ({
						text: SPECULATED_PREFIX + String(args.prompt),
						details: { model: "test", structured: false },
					})),
				);
			},
		});
		registerEvalSpeculation(toolSession, store);

		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir,
			sessionManager,
			modelRegistry,
			undefined,
			settings,
		);
		const evalTool = new ExtensionToolWrapper(new EvalTool(toolSession) as unknown as AgentTool, runner);
		scriptedResponses = [];
		const mock = createMockModel({ handler: () => scriptedResponses.shift() ?? stopReply("done") });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [evalTool],
				messages: [],
			},
			convertToLlm,
			streamFn: mock.stream,
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			evalSpeculation: {
				store,
				host: new CodingAgentSpeculativeExecutionHost(settings, toolSession, runner),
			},
			toolRegistry: new Map([[evalTool.name, evalTool]]),
		});
	}

	afterEach(async () => {
		await session?.dispose();
		authStorage?.close();
		authStorage = undefined;
		if (tempDir && fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
	});

	afterAll(() => {
		resetSettingsForTest();
	});

	it("launches a speculation for a literal call that the cell never runs", async () => {
		await build();
		scriptedResponses = [evalCall(UNREACHABLE_COMPLETION, "call_spec_1"), stopReply("ok")];

		await session.prompt("run a cell");

		expect(session.agent.state.error).toBeUndefined();
		expect(speculated).toEqual([{ prompt: "haiku please" }]);
	});

	it("does not send a speculative prompt when eval needs approval", async () => {
		await build("always-ask");
		scriptedResponses = [evalCall(UNREACHABLE_COMPLETION, "call_unapproved"), stopReply("ok")];

		await session.prompt("run a cell");

		expect(getToolResultText(session.agent.state.messages, "call_unapproved")).toContain("requires approval");
		expect(speculated).toBeEmpty();
	});

	// Covers the whole chain: interceptor, arg read, store, and WeakMap binding.
	it("serves the cell's completion() from the speculation instead of dispatching again", async () => {
		await build();
		const code = 'const a = await completion("haiku please").wait(); print(a);';
		scriptedResponses = [evalCall(code, "call_spec_2"), stopReply("ok")];

		await session.prompt("run a cell");

		const resultText = getToolResultText(session.agent.state.messages, "call_spec_2");
		expect(resultText, "expected a toolResult for the eval cell").toBeDefined();
		expect(resultText, `cell output should carry the speculated value, saw: ${JSON.stringify(resultText)}`).toContain(
			`${SPECULATED_PREFIX}haiku please`,
		);
		// Exactly one dispatch total: the speculative launch. A claim miss would
		// show as a second entry here or as the marker missing above.
		expect(speculated).toHaveLength(1);
	});

	it("keys speculations per prompt rather than serving whichever is parked", async () => {
		await build();
		// Both literals are scanned and launched, including the unreachable one the
		// cell never calls. Only the executed prompt's own result may come back.
		const code = [
			'if (false) { await completion("never called"); }',
			'const a = await completion("actually called").wait();',
			"print(a);",
		].join("\n");
		scriptedResponses = [evalCall(code, "call_spec_3"), stopReply("ok")];

		await session.prompt("run a cell");

		const resultText = getToolResultText(session.agent.state.messages, "call_spec_3");
		expect(resultText, `expected the executed prompt's own result: ${JSON.stringify(resultText)}`).toContain(
			`${SPECULATED_PREFIX}actually called`,
		);
		expect(resultText, `another prompt's answer leaked into the cell: ${JSON.stringify(resultText)}`).not.toContain(
			`${SPECULATED_PREFIX}never called`,
		);
		// Both were speculated; the unreachable one is abandoned at the turn end.
		expect(speculated.map(args => args.prompt).sort()).toEqual(["actually called", "never called"]);
	});

	it("lets a non-speculatable call fall through to the real bridge", async () => {
		await build();
		// A concatenation is not a single literal, so the scanner skips it while the
		// parked literal above stays unclaimed.
		const code = [
			'if (false) { await completion("parked but unused"); }',
			'const a = await completion("con" + "catenated").wait().catch(e => "ERR:" + e);',
			"print(a);",
		].join("\n");
		scriptedResponses = [evalCall(code, "call_spec_4"), stopReply("ok")];

		await session.prompt("run a cell");

		const resultText = getToolResultText(session.agent.state.messages, "call_spec_4");
		// Only the cell's own catch can produce this, so it proves the call really
		// dispatched rather than the cell dying before reaching completion().
		expect(resultText, `expected a real dispatch attempt, saw: ${JSON.stringify(resultText)}`).toContain("ERR:");
		expect(resultText, `no speculated value may satisfy this call: ${JSON.stringify(resultText)}`).not.toContain(
			SPECULATED_PREFIX,
		);
		// Only the literal was speculated. The executed call never entered the store.
		expect(speculated.map(args => args.prompt)).toEqual(["parked but unused"]);
	});
});

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { PrewalkCoordinator } from "@oh-my-pi/pi-coding-agent/session/prewalk";
import {
	cfgModelToolCallLoopGuardEnabled,
	cfgModelToolCallLoopGuardThreshold,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("AgentSession tool-call loop guard", () => {
	const harness = useSessionHarness();
	const kit = new LeanSessionKit("pi-tool-call-loop-", { keys: ["openai"] });
	beforeAll(() => harness.authStorage.keys.setRuntime("openai", "openai-test-key"));
	afterEach(async () => {
		vi.restoreAllMocks();
		await kit.disposeSessions();
	});
	afterAll(async () => {
		await kit[Symbol.asyncDispose]();
	});

	function mockTool(name: string, output: string): AgentTool {
		return {
			name,
			label: name,
			description: `Mock ${name}`,
			parameters: type({ "command?": "string", "path?": "string", "sessions?": "string[]", "timeout?": "number" }),
			execute: async () => ({ content: [{ type: "text", text: output }] }),
		};
	}

	/** Runs one prompt whose model makes `calls` in turn, then answers; returns the mock and the loop redirects. */
	async function run(tool: AgentTool, calls: [string, Record<string, unknown>][], exemptTools?: string[]) {
		const mock = createMockModel({
			provider: "openai",
			responses: [
				...calls.map(([name, args], i) => toolCallResponse(name, args, `tc-${i}`)),
				{ content: ["Done."] },
			],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [tool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 2,
				...(exemptTools && { "model.toolCallLoopGuard.exemptTools": exemptTools }),
			},
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		await session.prompt("go");
		await session.waitForIdle();
		const redirects = session.agent.state.messages.filter(
			(message): message is CustomMessage =>
				message.role === "custom" && message.customType === "tool-call-loop-redirect",
		);
		return { mock, session, redirects };
	}

	function redirectsOf(session: AgentSession): CustomMessage[] {
		return session.agent.state.messages.filter(
			(message): message is CustomMessage =>
				message.role === "custom" && message.customType === "tool-call-loop-redirect",
		);
	}

	it("injects a hidden redirect before the next model call", async () => {
		const bash = mockTool("bash", "1263 passed, 4 skipped");
		const call: [string, Record<string, unknown>] = ["bash", { command: "pytest -q" }];
		const { mock, redirects } = await run(bash, [call, call], ["wait"]);

		expect(mock.calls).toHaveLength(3);
		const lastContext = JSON.stringify(mock.calls[2]!.context.messages);
		expect(lastContext).toContain("tool_call_loop_detected");
		expect(lastContext).toContain("1263 passed, 4 skipped");
		expect(redirects).toHaveLength(1);
		expect(redirects[0]!.display).toBe(false);
	});

	it.each([
		{
			scenario: "exempt tool command",
			command: "mcp__peers_wait --json {}",
			exempt: "mcp__peers_wait",
			redirects: 0,
		},
		{ scenario: "other tool command", command: "mcp__other_tool --json {}", exempt: "mcp__peers_wait", redirects: 1 },
		{ scenario: "reserved shell command", command: "grep -r toolCommands", exempt: "grep", redirects: 1 },
		{ scenario: "transport exemption", command: "git status", exempt: "bash", redirects: 0 },
	])("applies loop exemptions to $scenario", async ({ command, exempt, redirects }) => {
		const call: [string, Record<string, unknown>] = ["bash", { command }];
		const result = await run(mockTool("bash", "No new results"), [call, call], [exempt]);

		expect(result.mock.calls).toHaveLength(3);
		expect(result.session.agent.state.messages.filter(message => message.role === "toolResult")).toHaveLength(2);
		expect(result.redirects).toHaveLength(redirects);
	});

	it.each([
		{ scenario: "still-running poll", result: "Still running", noop: false, redirects: 0 },
		{
			scenario: "empty poll with no turn in flight",
			result: "No turns in flight to wait for.",
			noop: true,
			redirects: 2,
		},
	])(
		"exempts repeated vibe_wait calls by default unless the poll is noop (issue #15011): $scenario",
		async ({ result, noop, redirects }) => {
			const call: [string, Record<string, unknown>] = ["vibe_wait", { sessions: ["worker"], timeout: 600 }];
			const tool: AgentTool = {
				...mockTool("vibe_wait", result),
				execute: async () => ({ content: [{ type: "text", text: result }], useless: true, noop }),
			};
			const outcome = await run(tool, [call, call, call]);

			expect(outcome.mock.calls).toHaveLength(4);
			expect(outcome.redirects).toHaveLength(redirects);
		},
	);

	it("counts repeated empty wait calls toward the loop guard despite the wait exemption", async () => {
		const mock = createMockModel({
			responses: [
				toolCallResponse("wait", {}, "tc-0"),
				toolCallResponse("wait", {}, "tc-1"),
				toolCallResponse("wait", {}, "tc-2"),
				{ content: ["Done."] },
			],
		});
		const { session } = await kit.create({
			toolNames: ["wait"],
			settings: Settings.isolated({
				"todo.enabled": false,
				"launch.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 2,
			}),
		});
		session.agent.streamFn = mock.stream;
		await session.prompt("go");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(4);
		const redirects = redirectsOf(session);
		expect(redirects).toHaveLength(2);
		expect(redirects[0]!.details).toMatchObject({ kind: "repeated_tool_call", toolName: "wait" });
	});

	it("redirects a streak of varied calls to tools that do not exist (issue #10876)", async () => {
		const { mock, redirects } = await run(
			mockTool("write", "written"),
			[
				["wri", { path: "a.txt" }],
				["ed", { path: "b.txt" }],
			],
			[],
		);

		expect(mock.calls).toHaveLength(3);
		expect(redirects).toHaveLength(1);
		expect(redirects[0]!.details).toMatchObject({ kind: "unresolved_tool_call", toolName: "ed", count: 2 });
		expect(JSON.stringify(redirects[0]!.content)).toContain("tools that do not exist");
	});

	// Cell-loop rows. Each row is one cell: the model's eval call runs `steps` through the session's own eval tool on
	// each of its `turns`, then the model answers. A step is a bridged call (`[name, args]`), a raw statement (`{ code }`)
	// or a change of the threshold mid-cell (`{ threshold }`); `preamble` defines names the statements use.
	type Call = [string, Record<string, unknown>];
	type Step = Call | { code: string } | { threshold: number };
	type CellCase = {
		scenario: string;
		steps: Step[];
		preamble?: string;
		threshold: number;
		turns?: number;
		/** The model's replies between the cell's turns pause the turn rather than finish it. */
		pause?: boolean;
		exempt?: string[];
		tools?: (onRun: () => void, settings: Settings, interrupt: () => void) => CustomTool[];
		tolerant?: boolean; // a refused bridged call is recorded and the cell carries on
		/** The steps run after the model turn ends: "live" before the run's next request, "hook" inside the turn-end hooks. */
		background?: boolean | "live" | "hook";
		prompts?: number; // user prompts, each running the cell
		idle?: boolean; // the cell runs while no model turn is running
		models: number;
		marker?: boolean;
		text?: string;
		redirects?: number;
		refusals?: number;
		omit?: string; // no recorded refusal contains this
		executions?: number; // runs of the cell's tool
		absent?: string[]; // cell data neither the last request nor the session log holds
	};

	/** The tool a `{ threshold }` step calls; it is exempt and reports nothing, so it breaks no streak. */
	const THRESHOLD_TOOL = "set_threshold";
	const thresholdSchema = type({ threshold: "number" });
	const PAUSED_REPLY: MockResponse = { content: ["Checking."], stopDetails: { type: "pause_turn" } };

	const lookupTool: CustomTool = {
		name: "lookup",
		label: "Lookup",
		description: "Mock lookup tool that answers an unknown task with an error result",
		parameters: type({ "op?": "string", "task?": "string" }),
		execute: async () => ({
			content: [{ type: "text", text: 'Errors: Task "no such task" not found' }],
			isError: true,
		}),
	};
	/** With `interrupt`, the call ends the cell's session and then throws the tool's own abort, as an interrupted call does. */
	const echoTool = (options: { onRun?: () => void; interrupt?: () => void } = {}): CustomTool => ({
		name: "echo",
		label: "Echo",
		description: "Mock echo tool that accepts any value",
		parameters: type({ "value?": "unknown" }),
		execute: async () => {
			options.onRun?.();
			if (options.interrupt) {
				options.interrupt();
				throw new ToolAbortError();
			}
			return { content: [{ type: "text", text: "echoed" }] };
		},
	});
	const emptyPoll: CustomTool = {
		name: "vibe_wait",
		label: "Vibe wait",
		description: "Mock vibe poll with nothing to wait for",
		parameters: type({ "sessions?": "string[]", "timeout?": "number" }),
		execute: async () => ({
			content: [{ type: "text", text: "No turns in flight to wait for." }],
			useless: true,
			noop: true,
		}),
	};
	/** Switches the loop guard off from inside the cell, between two of its calls. */
	const switchOffTool = (settings: Settings): CustomTool => ({
		name: "switch_off",
		label: "Switch off",
		description: "Switches the tool-call loop guard off",
		parameters: type({ "note?": "string" }),
		execute: async () => {
			cfgModelToolCallLoopGuardEnabled.override(settings, false);
			return { content: [{ type: "text", text: "off" }] };
		},
	});
	const thresholdTool = (settings: Settings): CustomTool<typeof thresholdSchema> => ({
		name: THRESHOLD_TOOL,
		label: "Set threshold",
		description: "Sets the tool-call loop guard threshold",
		parameters: thresholdSchema,
		execute: async (_toolCallId, params) => {
			cfgModelToolCallLoopGuardThreshold.set(settings, params.threshold);
			return { content: [{ type: "text", text: "threshold set" }], useless: true };
		},
	});

	const times = (n: number, step: Step): Step[] => Array.from({ length: n }, () => step);
	const raw = (code: string): Step => ({ code });
	const lookupCall: Call = ["lookup", { op: "done", task: "no such task" }];

	/** The cell's source: the preamble, then each step; a refused call is wrapped so the cell carries on. */
	function cellSource(row: Pick<CellCase, "steps" | "preamble" | "tolerant">): string {
		const statements = row.steps.map(step => {
			const statement = Array.isArray(step)
				? `await tool.${step[0]}(${JSON.stringify(step[1])});`
				: "code" in step
					? step.code
					: `await tool.${THRESHOLD_TOOL}(${JSON.stringify({ threshold: step.threshold })});`;
			return row.tolerant
				? `try { ${statement} } catch (error) { console.log("refusal: " + (error instanceof Error ? error.message : String(error))); }`
				: statement;
		});
		return [row.preamble ?? "", ...statements].join("\n");
	}

	/** The session's eval tool: a cell run through it is counted as the model's own eval call would be. */
	function evalTool(session: AgentSession): AgentTool {
		const tool = session.getToolByName("eval");
		if (!tool) throw new Error("the session has no eval tool");
		return tool;
	}

	async function runCellOutside(session: AgentSession, source: string): Promise<void> {
		await evalTool(session).execute("tc-cell", { language: "js", code: source }, undefined, undefined, undefined);
	}

	const cellCases: CellCase[] = [
		{
			scenario: "redirects a call that a cell repeats through the eval bridge",
			steps: times(5, lookupCall),
			threshold: 5,
			exempt: ["wait"],
			models: 2,
			marker: true,
			text: "lookup",
			redirects: 1,
			absent: ["no such task"],
		},
		{
			scenario: "counts an empty vibe_wait poll a cell makes, though vibe_wait is exempt by default (issue #18871)",
			steps: times(3, ["vibe_wait", { sessions: ["worker"], timeout: 600 }]),
			tools: () => [emptyPoll],
			threshold: 2,
			models: 2,
			marker: true,
		},
		{
			scenario: "redirects a cell loop whose repeats span model turns",
			steps: times(2, lookupCall),
			turns: 2,
			threshold: 3,
			exempt: ["wait"],
			models: 3,
			marker: true,
			redirects: 1,
		},
		{
			scenario: "counts refused cyclic cell calls with different other keys as one loop, as failed calls repeat by their failure text",
			preamble: "const ring = id => { const value = Object.create(null); value.self = value; value.id = id; return value; };",
			steps: [0, 1, 2].map(id => raw(`await tool.echo({ value: ring(${id}) });`)),
			tools: onRun => [echoTool({ onRun })],
			tolerant: true,
			threshold: 3,
			models: 2,
			marker: true,
			refusals: 3,
			executions: 0,
		},
		{
			scenario: "redirects a cell whose calls name tools that do not exist as a streak of unresolved calls",
			steps: [
				["wri", { path: "a.txt" }],
				["ed", { path: "a.txt" }],
				["pach", { path: "a.txt" }],
			],
			tools: () => [],
			tolerant: true,
			threshold: 3,
			models: 2,
			text: "tools that do not exist",
			absent: ["pach", "a.txt"],
		},
		{
			scenario: "counts a cell call that names no tool",
			steps: times(3, ["nosuch", { op: "done" }]),
			tools: () => [],
			tolerant: true,
			threshold: 3,
			models: 2,
			marker: true,
		},
		{
			scenario: "does not redirect a repeat a cell made outside a model turn",
			steps: times(5, lookupCall),
			threshold: 5,
			idle: true,
			models: 1,
			redirects: 0,
		},
		{
			scenario: "applies a threshold changed mid-turn to the cell's next call",
			steps: [lookupCall, lookupCall, { threshold: 2 }, lookupCall, lookupCall],
			threshold: 5,
			exempt: ["wait"],
			models: 2,
			marker: true,
		},
		{
			scenario: "redirects a cell repeat made after its model turn ended",
			steps: times(5, lookupCall),
			threshold: 3,
			exempt: ["wait"],
			background: true,
			models: 2,
			redirects: 1,
		},
		{
			scenario: "delivers a repeat a cell reaches after its turn ended to the live run's next request",
			steps: times(5, lookupCall),
			threshold: 3,
			exempt: ["wait"],
			background: "live",
			models: 2,
			marker: true,
			redirects: 1,
			absent: ["no such task"],
		},
		{
			scenario: "delivers a repeat a cell reaches inside the turn-end hooks to the live run's next request",
			steps: times(5, lookupCall),
			threshold: 3,
			exempt: ["wait"],
			background: "hook",
			models: 2,
			marker: true,
			redirects: 1,
			absent: ["no such task"],
		},
		{
			scenario: "redirects one failing call that a cell repeats over different item ids",
			steps: [
				...[1, 2, 3].map((id): Step => ["echo", { value: `item ${id}` }]),
				...[1, 2, 3].map((id): Step => ["lookup", { op: "done", task: `item ${id}` }]),
			],
			tools: () => [lookupTool, echoTool()],
			threshold: 3,
			exempt: ["wait"],
			models: 2,
			marker: true,
			text: "`lookup` call pattern repeated",
			redirects: 1,
		},
		{
			scenario: "does not count the calls of a cell interrupted while its tool runs",
			steps: times(3, ["echo", {}]),
			tools: (onRun, _settings, interrupt) => [echoTool({ onRun, interrupt })],
			tolerant: true,
			threshold: 3,
			models: 1,
			marker: false,
			redirects: 0,
			executions: 1,
		},
		{
			scenario: "does not carry a cell's streak into the next prompt",
			steps: [lookupCall],
			prompts: 2,
			threshold: 2,
			exempt: ["wait"],
			models: 4,
			marker: false,
			redirects: 0,
		},
		{
			scenario: "reports a cyclic cell argument as the tool's refusal and still counts the repeats",
			preamble: "const ring = () => { const value = Object.create(null); value.self = value; return value; };",
			steps: times(3, raw("await tool.echo({ value: ring() });")),
			tools: () => [echoTool()],
			tolerant: true,
			threshold: 3,
			models: 2,
			marker: true,
			refusals: 3,
			omit: "cyclic",
		},
		{
			scenario: "refuses a cell call whose arguments are not JSON, and the cell carries on",
			steps: times(3, raw("await tool.echo({ value: 5n });")),
			tools: onRun => [echoTool({ onRun })],
			tolerant: true,
			threshold: 3,
			models: 2,
			marker: true,
			refusals: 3,
			executions: 0,
		},
		{
			scenario: "counts a cell's repeats across a paused reply within one run",
			steps: [["echo", { value: "once" }]],
			tools: () => [echoTool()],
			threshold: 2,
			turns: 2,
			pause: true,
			models: 4,
			marker: true,
			redirects: 1,
		},
		{
			scenario: "drops a latched cell detection when the loop guard is switched off before the turn ends",
			steps: [lookupCall, lookupCall, ["switch_off", {}]],
			tools: (_onRun, settings) => [lookupTool, switchOffTool(settings)],
			threshold: 2,
			exempt: ["wait"],
			models: 2,
			marker: false,
			redirects: 0,
		},
		{
			scenario: "drops a pending cell redirect when the loop guard is switched off before it is delivered",
			steps: [lookupCall, lookupCall, ["switch_off", {}]],
			tools: (_onRun, settings) => [lookupTool, switchOffTool(settings)],
			threshold: 2,
			exempt: ["wait"],
			background: "live",
			models: 2,
			marker: false,
			redirects: 0,
		},
	];

	async function runCell(row: CellCase) {
		const thresholdSteps = row.steps.some(step => !Array.isArray(step) && "threshold" in step);
		const exempt = thresholdSteps ? [...(row.exempt ?? []), THRESHOLD_TOOL] : row.exempt;
		const settings = Settings.isolated({
			"todo.enabled": false,
			"model.toolCallLoopGuard.enabled": true,
			...(exempt && { "model.toolCallLoopGuard.exemptTools": exempt }),
		});
		cfgModelToolCallLoopGuardThreshold.set(settings, row.threshold);
		let runs = 0;
		const tools = row.tools?.(
			() => {
				runs++;
			},
			settings,
			() => {
				void session?.abort();
			},
		) ?? [lookupTool];
		if (thresholdSteps) tools.push(thresholdTool(settings));

		const source = cellSource(row);
		const turns = row.idle ? 0 : (row.turns ?? 1);
		const prompts = row.prompts ?? 1;
		const responses: MockResponse[] = [];
		for (let prompt = 0; prompt < prompts; prompt++) {
			for (let turn = 0; turn < turns; turn++) {
				if (turn > 0 && row.pause) responses.push(PAUSED_REPLY);
				responses.push(
					toolCallResponse("eval", { language: "js", code: row.background ? "1" : source }, `tc-cell-${prompt}-${turn}`),
				);
			}
			responses.push({ content: ["Done."] });
		}
		const mock = createMockModel({ responses });

		// The cell runs once, outside the model's own call: after the turn ends, or inside its hooks.
		let session: AgentSession | undefined;
		let cellRan = false;
		const runCellOnce = async (): Promise<void> => {
			if (cellRan) return;
			cellRan = true;
			await runCellOutside(session!, source);
		};
		if (row.background === "live") {
			const setOnTurnEnd = Agent.prototype.setOnTurnEnd;
			vi.spyOn(Agent.prototype, "setOnTurnEnd").mockImplementation(function (this: Agent, onTurnEnd) {
				setOnTurnEnd.call(this, async (...args) => {
					await onTurnEnd?.(...args);
					await runCellOnce();
				});
			});
		}
		if (row.background === "hook") {
			const advanceAtTurnEnd = PrewalkCoordinator.prototype.advanceAtTurnEnd;
			vi.spyOn(PrewalkCoordinator.prototype, "advanceAtTurnEnd").mockImplementation(async function (
				this: PrewalkCoordinator,
				liveMessages,
				context,
			) {
				await runCellOnce();
				return advanceAtTurnEnd.call(this, liveMessages, context);
			});
		}

		const created = await kit.create({
			customTools: tools,
			toolNames: [...tools.map(tool => tool.name), "eval"],
			settings,
		});
		const live = created.session;
		session = live;
		live.agent.streamFn = mock.stream;

		if (row.idle) {
			// Outside any model turn there is no eval call to drive, so the calls go to the session's cell recorder directly.
			row.steps.forEach((step, index) => {
				if (Array.isArray(step)) {
					live.recordCellToolCall(
						{ type: "toolCall", id: `idle-${index}`, name: step[0], arguments: step[1] },
						undefined,
						false,
						false,
					);
				}
			});
		}
		for (let prompt = 0; prompt < prompts; prompt++) {
			await live.prompt(row.idle ? "hello" : "run the cell");
			await live.waitForIdle();
		}
		if (row.background === true) await runCellOnce();

		const refusals = live.agent.state.messages
			.flatMap(message => (message.role === "toolResult" ? message.content : []))
			.flatMap(part => (part.type === "text" ? part.text.split("\n") : []))
			.filter(line => line.startsWith("refusal: "))
			.map(line => line.slice("refusal: ".length));
		return {
			mock,
			redirects: redirectsOf(live),
			entries: live.sessionManager.getEntries(),
			refusals,
			executions: runs,
		};
	}

	it("does not carry a cell's streak into a new session", async () => {
		const settings = Settings.isolated({ "todo.enabled": false, "model.toolCallLoopGuard.enabled": true });
		cfgModelToolCallLoopGuardThreshold.set(settings, 2);
		const { session } = await kit.create({ customTools: [lookupTool], toolNames: ["lookup", "eval"], settings });
		const source = cellSource({ steps: [lookupCall] });

		await runCellOutside(session, source);
		await session.newSession();
		await runCellOutside(session, source);

		expect(session.agent.state.messages).toHaveLength(0);
	});

	it.each(cellCases)("$scenario", async row => {
		const { mock, redirects, entries, refusals, executions } = await runCell(row);

		expect(mock.calls).toHaveLength(row.models);
		const lastContext = JSON.stringify(mock.calls[row.models - 1]!.context.messages);
		if (row.marker) expect(lastContext).toContain("tool_call_loop_detected");
		if (row.marker === false) expect(lastContext).not.toContain("tool_call_loop_detected");
		if (row.text) expect(lastContext).toContain(row.text);
		if (row.redirects !== undefined) {
			expect(redirects).toHaveLength(row.redirects);
			const persisted = entries.filter(
				entry => entry.type === "custom_message" && entry.customType === "tool-call-loop-redirect",
			);
			expect(persisted).toHaveLength(row.redirects);
		}
		if ((row.background === "live" || row.background === "hook") && row.marker)
			expect(lastContext.split("tool_call_loop_detected")).toHaveLength(2);
		// The eval call that ran the cell carries its source, so only the redirect and its journal entry are checked.
		const redirectEntries = entries.filter(
			entry => entry.type === "custom_message" && entry.customType === "tool-call-loop-redirect",
		);
		for (const data of row.absent ?? []) {
			expect(JSON.stringify(redirects)).not.toContain(data);
			expect(JSON.stringify(redirectEntries)).not.toContain(data);
		}
		if (row.refusals !== undefined) expect(refusals).toHaveLength(row.refusals);
		if (row.omit) expect(refusals.every(message => !message.includes(row.omit!))).toBe(true);
		if (row.executions !== undefined) expect(executions).toBe(row.executions);
	});
});

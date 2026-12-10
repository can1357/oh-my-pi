import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { ToolChoice } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	type AgentSession,
	PromptDroppedError,
	type PromptOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CostCapError } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { PromptDispatchError } from "@oh-my-pi/pi-coding-agent/task/yield-driver";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as toolChoice from "../../src/utils/tool-choice";
import * as telemetryExport from "../../src/telemetry-export";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
const SECTIONS_SCHEMA = {
	type: "object",
	properties: { a: { type: "string" }, b: { type: "string" } },
	required: ["a", "b"],
};

interface PrintedEvent {
	type: string;
	toolName?: string;
	isError?: boolean;
	result?: { details?: { data?: unknown; status?: string } };
}

const FORCED_YIELD: ToolChoice = { type: "function", name: "yield" };

const yieldCall = (data: unknown): MockResponse => ({
	content: [{ type: "toolCall", name: "yield", arguments: { data } }],
});
const prose = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });
const yieldSection = (label: string, data: unknown): MockResponse => ({
	content: [{ type: "toolCall", name: "yield", arguments: { type: [label], data } }],
});
const yieldRaw = (args: Record<string, unknown>): MockResponse => ({
	content: [{ type: "toolCall", name: "yield", arguments: args }],
});

describe("print mode with an output schema", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let stdout: string[];
	let stderr: string[];

	beforeAll(async () => {
		tempDir = await TempDir.create("print-output-schema-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("mock", "test-key");
		registerMockApi();
	});
	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});
	beforeEach(() => {
		vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
		stdout = [];
		stderr = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			stderr.push(String(chunk));
			return true;
		});
		vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
			if (typeof args[0] === "string") stdout.push(args[0]);
			const last = args.at(-1);
			if (typeof last === "function") last();
			return true;
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function open(
		mock: MockModel,
		mode: "strict" | "permissive" | undefined,
		extra: { schema?: unknown; deadline?: number; maxCost?: number; printWake?: boolean } = {},
	): Promise<AgentSession> {
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated({
				"retry.enabled": false,
				"compaction.enabled": false,
				...(extra.printWake === undefined ? {} : { "async.printWake": extra.printWake }),
				...(extra.maxCost === undefined ? {} : { "session.maxCost": extra.maxCost }),
			}),
			model: mock.model,
			toolNames: [],
			restrictToolNames: true,
			outputSchema: extra.schema ?? SCHEMA,
			outputSchemaMode: mode,
			requireYieldTool: true,
			deadline: extra.deadline,
		});
		return session;
	}

	async function run(
		mock: MockModel,
		options: {
			mode?: "text" | "json";
			schemaMode?: "strict" | "permissive";
			deadline?: number;
			/** Also arm the session's own deadline, as the CLI does. */
			sessionDeadline?: boolean;
			schema?: unknown;
			messages?: string[];
			maxCost?: number;
		} = {},
	): Promise<number> {
		const schema = options.schema ?? SCHEMA;
		const session = await open(mock, options.schemaMode, {
			schema,
			deadline: options.sessionDeadline ? options.deadline : undefined,
			maxCost: options.maxCost,
		});
		return runPrintMode(session, {
			mode: options.mode ?? "text",
			initialMessage: "answer with the schema",
			messages: options.messages,
			outputSchema: schema,
			outputSchemaMode: options.schemaMode,
			deadline: options.deadline,
		});
	}

	it("prints only the validated JSON in text mode and drops the prose around the yield", async () => {
		const mock = createMockModel({
			responses: [
				{
					content: [
						"thinking out loud",
						{ type: "toolCall", name: "yield", arguments: { data: { answer: "42" } } },
					],
				},
			],
		});
		expect(await run(mock)).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"42"}\n');
		expect(mock.calls).toHaveLength(1);
	});

	it("leaves the json event stream as it is and delivers the result in the yield event", async () => {
		const mock = createMockModel({ responses: [yieldCall({ answer: "42" })] });
		expect(await run(mock, { mode: "json" })).toBe(0);
		const events = stdout
			.join("")
			.split("\n")
			.filter(line => line.length > 0)
			.map((line): PrintedEvent => JSON.parse(line));
		const yielded = events.find(event => event.type === "tool_execution_end" && event.toolName === "yield");
		expect(yielded?.result?.details?.data).toEqual({ answer: "42" });
		expect(events.some(event => event.type === "structured_output")).toBe(false);
	});

	it("exits 4 with no stdout when strict mode sees data that never fits the schema", async () => {
		const mock = createMockModel({ handler: () => yieldCall({ other: 1 }) });
		expect(await run(mock, { schemaMode: "strict" })).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("schema_violation");
	});

	it("accepts the overridden data in permissive mode, exiting 0 with a warning on stderr", async () => {
		const mock = createMockModel({ handler: () => yieldCall({ other: 1 }) });
		expect(await run(mock, { schemaMode: "permissive" })).toBe(0);
		expect(stdout.join("")).toBe('{"other":1}\n');
		expect(stderr.join("")).toContain("schema");
	});

	it("reminds a model that never yields, forcing the yield tool on the last reminder, then exits 4", async () => {
		// The mock API has no named tool choice of its own; stand in for a provider that forces one.
		vi.spyOn(toolChoice, "buildNamedToolChoice").mockReturnValue(FORCED_YIELD);
		const mock = createMockModel({ handler: () => prose("here is my answer in prose") });
		expect(await run(mock)).toBe(4);
		expect(mock.calls).toHaveLength(4);
		expect(mock.calls.map(call => call.options?.toolChoice)).toEqual([undefined, undefined, undefined, FORCED_YIELD]);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("without calling yield");
	});

	it("takes the result a reminder produces", async () => {
		const mock = createMockModel({ responses: [prose("forgot the tool"), yieldCall({ answer: "late" })] });
		expect(await run(mock)).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"late"}\n');
		expect(mock.calls).toHaveLength(2);
	});

	it("retries a reminder dropped before dispatch instead of giving up", async () => {
		const mock = createMockModel({ responses: [prose("forgot the tool"), yieldCall({ answer: "late" })] });
		const session = await open(mock, undefined);
		const prompt = session.prompt.bind(session);
		const reminders: string[] = [];
		vi.spyOn(session, "prompt").mockImplementation((text: string, options?: PromptOptions) => {
			if (options?.synthetic) reminders.push(text);
			if (options?.synthetic && reminders.length === 1) throw new PromptDroppedError();
			return prompt(text, options);
		});
		const code = await runPrintMode(session, {
			mode: "text",
			initialMessage: "answer with the schema",
			outputSchema: SCHEMA,
		});
		expect(code).toBe(0);
		expect(reminders).toHaveLength(2);
		expect(reminders[1]).toBe(reminders[0]);
		expect(stdout.join("")).toBe('{"answer":"late"}\n');
		expect(stderr.join("")).not.toContain("reminder failed");
	});

	it("tells the model on the final reminder that it is the last and must yield", async () => {
		const mock = createMockModel({ handler: () => prose("no tool") });
		const session = await open(mock, undefined);
		const prompt = session.prompt.bind(session);
		const reminders: string[] = [];
		vi.spyOn(session, "prompt").mockImplementation((text: string, options?: PromptOptions) => {
			if (options?.synthetic) reminders.push(text);
			return prompt(text, options);
		});
		await runPrintMode(session, { mode: "text", initialMessage: "go", outputSchema: SCHEMA });
		expect(reminders).toHaveLength(3);
		expect(reminders[0]).not.toContain("last reminder");
		expect(reminders[0]).toContain("Resume work");
		expect(reminders[2]).toContain("This is the last reminder. Call `yield` now");
		expect(reminders[2]).not.toContain("Resume work");
	});

	it("names why a reminder failed instead of reporting only the missing yield", async () => {
		const mock = createMockModel({ handler: () => prose("no tool") });
		const session = await open(mock, undefined);
		const prompt = session.prompt.bind(session);
		vi.spyOn(session, "prompt").mockImplementation((text: string, options?: PromptOptions) => {
			if (options?.synthetic) throw new Error("session is busy");
			return prompt(text, options);
		});
		const code = await runPrintMode(session, {
			mode: "text",
			initialMessage: "answer with the schema",
			outputSchema: SCHEMA,
		});
		expect(code).toBe(4);
		expect(stderr.join("")).toContain("yield reminder failed: session is busy");
		expect(stdout.join("")).toBe("");
	});

	it.each([
		["PromptDispatchError", () => new PromptDispatchError("yield reminder dropped before provider dispatch"), true],
		["CostCapError", () => new CostCapError({ spent: 2, cap: 1, message: "cost cap reached" }), false],
	])("ends the reminder ladder after a %s", async (_name, makeError, reported) => {
		const mock = createMockModel({ handler: () => prose("no tool") });
		const session = await open(mock, undefined);
		const prompt = session.prompt.bind(session);
		let reminders = 0;
		vi.spyOn(session, "prompt").mockImplementation((text: string, options?: PromptOptions) => {
			if (!options?.synthetic) return prompt(text, options);
			reminders++;
			throw makeError();
		});
		const code = await runPrintMode(session, {
			mode: "text",
			initialMessage: "answer with the schema",
			outputSchema: SCHEMA,
		});
		expect(code).toBe(4);
		expect(reminders).toBe(1);
		// A cost-cap refusal is already reported by the cost gate's own notice.
		expect(stderr.join("").includes("yield reminder failed")).toBe(reported);
	});

	it("reports no valid result in json mode when strict data never fits, with no successful yield event", async () => {
		const mock = createMockModel({ handler: () => yieldCall({ other: 1 }) });
		expect(await run(mock, { mode: "json", schemaMode: "strict" })).toBe(4);
		const events = stdout
			.join("")
			.split("\n")
			.filter(line => line.length > 0)
			.map((line): PrintedEvent => JSON.parse(line));
		const yields = events.filter(event => event.type === "tool_execution_end" && event.toolName === "yield");
		expect(yields.length).toBeGreaterThan(0);
		expect(yields.some(event => event.result?.details?.status === "success" && !event.isError)).toBe(false);
	});

	it("does not send reminders after a provider error", async () => {
		const mock = createMockModel({ handler: () => ({ stopReason: "error", errorMessage: "upstream exploded" }) });
		expect(await run(mock)).toBe(1);
		expect(mock.calls).toHaveLength(1);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("upstream exploded");
	});

	it("stops reminding once --max-time has passed", async () => {
		const mock = createMockModel({ handler: () => ({ ...prose("slow prose"), delayMs: 60 }) });
		expect(await run(mock, { deadline: Date.now() + 20 })).toBe(1);
		expect(mock.calls).toHaveLength(1);
		expect(stderr.join("")).toContain("--max-time");
	});

	it("exits 4 with the model's reason when it aborts through yield", async () => {
		const mock = createMockModel({ responses: [yieldRaw({ error: "cannot classify this input" })] });
		expect(await run(mock)).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("cannot classify this input");
	});

	it("assembles incremental sections and ends the ladder on the terminal finalize", async () => {
		const mock = createMockModel({
			responses: [
				yieldSection("a", "1"),
				prose("section a sent"),
				yieldSection("b", "2"),
				prose("section b sent"),
				yieldRaw({ type: "result" }),
			],
		});
		expect(await run(mock, { schema: SECTIONS_SCHEMA })).toBe(0);
		expect(stdout.join("")).toBe('{"a":"1","b":"2"}\n');
		expect(mock.calls).toHaveLength(5);
	});

	it("ends the run on a section yielded by the forced last reminder", async () => {
		const mock = createMockModel({
			responses: [prose("one"), prose("two"), prose("three"), yieldSection("answer", "forced"), prose("extra")],
		});
		expect(await run(mock)).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"forced"}\n');
		// The pinned tool choice would keep the model submitting sections: no turn follows the forced one.
		expect(mock.calls).toHaveLength(4);
		expect(stderr.join("")).not.toContain("finished without calling yield");
	});

	it("stops reminding when the session deadline passes during a reminder turn", async () => {
		const mock = createMockModel({
			responses: [prose("first")],
			handler: () => ({ ...prose("too slow"), delayMs: 10_000 }),
		});
		expect(await run(mock, { deadline: Date.now() + 1000, sessionDeadline: true })).toBe(1);
		expect(mock.calls).toHaveLength(2);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("--max-time");
	});

	it("abandons a reminder that outlives --max-time instead of waiting for it", async () => {
		const mock = createMockModel({
			responses: [prose("first")],
			handler: () => ({ ...prose("too slow"), delayMs: 10_000 }),
		});
		const started = Date.now();
		expect(await run(mock, { deadline: started + 600 })).toBe(1);
		expect(Date.now() - started).toBeLessThan(5000);
		expect(mock.calls).toHaveLength(2);
		expect(stderr.join("")).toContain("--max-time");
	});

	it("exits 3 when the cost cap refuses a reminder", async () => {
		const costly = (): MockResponse => ({ ...prose("no yield"), usage: { cost: { total: 0.6 } } });
		const mock = createMockModel({ handler: costly });
		expect(await run(mock, { maxCost: 1 })).toBe(3);
		expect(mock.calls).toHaveLength(2);
		expect(stdout.join("")).toBe("");
	});

	it("prints the last prompt's yield and never an earlier prompt's", async () => {
		const mock = createMockModel({
			responses: [yieldCall({ answer: "first" }), prose("second prompt, no tool"), yieldCall({ answer: "second" })],
		});
		expect(await run(mock, { messages: ["second question"] })).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"second"}\n');
		expect(mock.calls).toHaveLength(3);
	});

	it("fails a later prompt that never yields instead of printing the earlier prompt's yield", async () => {
		const mock = createMockModel({
			responses: [yieldCall({ answer: "first" })],
			handler: () => prose("second prompt, still no tool"),
		});
		expect(await run(mock, { messages: ["second question"] })).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("without calling yield");
		expect(mock.calls).toHaveLength(5);
	});

	/** Run a schema session whose first model turn starts the given background jobs, then yields. */
	async function runWithJobs(
		start: (session: AgentSession) => Promise<void> | void,
		afterFirst?: (session: AgentSession, call: number) => void,
		firstResponse: () => MockResponse = () => yieldCall({ answer: "first" }),
		printWake?: boolean,
		deadline?: number,
	): Promise<{ code: number; mock: MockModel }> {
		let call = 0;
		const mock = createMockModel({
			handler: async () => {
				if (call++ > 0) {
					afterFirst?.(session, call - 1);
					return prose("noted");
				}
				await start(session);
				return firstResponse();
			},
		});
		const session = await open(mock, undefined, { printWake });
		const code = await runPrintMode(session, {
			mode: "text",
			initialMessage: "answer with the schema",
			outputSchema: SCHEMA,
			deadline,
		});
		return { code, mock };
	}

	/** A job body that never finishes by itself: it fails once the manager cancels it. */
	const untilCancelled = ({ signal }: { signal: AbortSignal }): Promise<string> => {
		const gate = Promise.withResolvers<string>();
		signal.addEventListener("abort", () => gate.reject(signal.reason));
		return gate.promise;
	};
	/** Run `action` once the turn that records the first `yield` result has ended. */
	const afterYield = (session: AgentSession, action: () => void): void => {
		let yielded = false;
		const off = session.subscribe(event => {
			if (event.type === "tool_execution_end" && event.toolName === "yield") yielded = true;
			if (!yielded || event.type !== "turn_end") return;
			off();
			action();
		});
	};

	it.each([
		["", false],
		[" whose job record is gone before the injection", true],
	])("keeps a yield when only a passive job's result arrives after it%s", async (_name, evicted) => {
		const { code, mock } = await runWithJobs(
			async session => {
				const manager = session.asyncJobManager!;
				// A holding job keeps the run open past the yield, so the stop boundary still injects passive results.
				manager.register("bash", "holding", untilCancelled, { ownerId: "Main" });
				const settled = Promise.withResolvers<void>();
				const off = manager.onJobSettled(() => settled.resolve());
				manager.register("bash", "passive", async () => "p-done", { ownerId: "Main", holdsRun: false });
				await settled.promise;
				off();
				// The result is formatted before it queues for the next boundary.
				const giveUpAt = Date.now() + 5000;
				while (!session.yieldQueue.hasDeliverable("passive-job-result")) {
					if (Date.now() > giveUpAt) throw new Error("the passive result never queued");
					// The delivery is formatted off the manager's event loop and emits no event when it queues.
					await Bun.sleep(1);
				}
				// The delivery message itself says the job was passive, whatever the manager still knows of it.
				if (evicted) vi.spyOn(manager, "getJob").mockReturnValue(undefined);
				// Once the yield is recorded the held run is woken by something other than a job result.
				afterYield(session, () => {
					void session.sendCustomMessage(
						{ customType: "test-wake", content: "wake", display: false },
						{ triggerTurn: true },
					);
				});
			},
			// Turn 1 is the wake; the passive result gets turn 2, where the holding job is cancelled (it delivers
			// nothing) so the run ends there.
			(session, turn) => {
				if (turn === 2) session.asyncJobManager!.cancelAll({ ownerId: "Main" });
			},
		);
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"first"}\n');
		expect(stderr.join("")).not.toContain("without calling yield");
		// Wake turn, the passive result's turn, and no reminder after it.
		expect(mock.calls).toHaveLength(3);
	});

	it("asks for a fresh yield when a holding job's result arrives after one", async () => {
		const { code, mock } = await runWithJobs(async session => {
			const done = Promise.withResolvers<string>();
			session.asyncJobManager!.register("bash", "holding", () => done.promise, { ownerId: "Main" });
			// The job finishes only once the yield is recorded, so its result arrives after it.
			afterYield(session, () => done.resolve("h-done"));
		});
		expect(code).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("without calling yield");
		expect(mock.calls.length).toBeGreaterThan(2);
	});

	it("stops at a run still waiting on background jobs when async.printWake is off", async () => {
		const { code, mock } = await runWithJobs(
			session => {
				session.asyncJobManager!.register("bash", "holding", untilCancelled, { ownerId: "Main" });
			},
			undefined,
			() => prose("waiting on the job"),
			false,
		);
		expect(code).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("still waiting on background jobs");
		// A reminder would not count while something can still wake the run.
		expect(mock.calls).toHaveLength(1);
	});

	it("exits 1 when --max-time passes after a yield while a holding job still runs", async () => {
		const { code } = await runWithJobs(
			session => {
				session.asyncJobManager!.register("bash", "holding", untilCancelled, { ownerId: "Main" });
			},
			undefined,
			undefined,
			undefined,
			Date.now() + 1500,
		);
		expect(code).toBe(1);
		expect(stderr.join("")).toContain("--max-time reached before the run ended");
	});
});

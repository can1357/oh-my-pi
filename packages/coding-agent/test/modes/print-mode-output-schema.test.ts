import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { ToolChoice } from "@oh-my-pi/pi-ai";
import {
	createMockModel,
	type MockHandler,
	type MockModel,
	type MockResponse,
	registerMockApi,
} from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as telemetryExport from "../../src/telemetry-export";
import * as toolChoice from "../../src/utils/tool-choice";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
const SECTIONS_SCHEMA = {
	type: "object",
	properties: { a: { type: "string" }, b: { type: "string" } },
	required: ["a", "b"],
};

interface PrintedEvent {
	type?: unknown;
	toolName?: string;
	result?: { details?: { data?: unknown } };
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
		extra: {
			schema?: unknown;
			schemaMode?: "strict" | "permissive";
			deadline?: number;
			maxCost?: number;
			printWake?: boolean;
		} = {},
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
			outputSchemaMode: extra.schemaMode ?? "strict",
			requireYieldTool: true,
			deadline: extra.deadline,
		});
		return session;
	}

	/** Runs one schema print run the way the CLI launches it: the session and print mode share the deadline. */
	async function run(
		mock: MockModel,
		options: {
			mode?: "text" | "json";
			schemaMode?: "strict" | "permissive";
			deadline?: number;
			schema?: unknown;
			messages?: string[];
			maxCost?: number;
		} = {},
	): Promise<number> {
		const schema = options.schema ?? SCHEMA;
		const schemaMode = options.schemaMode ?? "strict";
		const session = await open(mock, { ...options, schema, schemaMode });
		return runPrintMode(session, {
			mode: options.mode ?? "text",
			initialMessage: "answer with the schema",
			messages: options.messages,
			outputSchema: schema,
			outputSchemaMode: schemaMode,
			deadline: options.deadline,
		});
	}

	it.each([
		["a valid result", { answer: "42" }, 0],
		["strict data that never fits", { other: 1 }, 4],
	])("streams only events in json mode and exits by the yield for %s", async (_name, data, code) => {
		const mock = createMockModel({ handler: () => yieldCall(data) });
		expect(await run(mock, { mode: "json" })).toBe(code);
		const events = stdout
			.join("")
			.split("\n")
			.filter(line => line.length > 0)
			.map((line): PrintedEvent => JSON.parse(line));
		expect(events.every(event => typeof event.type === "string")).toBe(true);
		const yielded = events.findLast(event => event.type === "tool_execution_end" && event.toolName === "yield");
		expect(yielded?.result?.details?.data).toEqual(data);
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
		expect(stderr.join("")).toContain("does not match --output-schema");
	});

	it("reminds a model that never yields, forcing the yield tool on the last reminder, then exits 4", async () => {
		// The mock API has no named tool choice of its own; stand in for a provider that forces one.
		vi.spyOn(toolChoice, "buildNamedToolChoice").mockReturnValue(FORCED_YIELD);
		const mock = createMockModel({ handler: () => prose("here is my answer in prose") });
		expect(await run(mock)).toBe(4);
		expect(mock.calls.map(call => call.options?.toolChoice)).toEqual([undefined, undefined, undefined, FORCED_YIELD]);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("without a yield result");
	});

	it("takes the result a reminder produces", async () => {
		const mock = createMockModel({ responses: [prose("forgot the tool"), yieldCall({ answer: "late" })] });
		expect(await run(mock)).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"late"}\n');
		expect(mock.calls).toHaveLength(2);
	});

	it("ends the run on a section yielded by the forced last reminder", async () => {
		const mock = createMockModel({
			responses: [prose("one"), prose("two"), prose("three"), yieldSection("answer", "forced"), prose("extra")],
		});
		expect(await run(mock)).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"forced"}\n');
		// The pinned tool choice would keep the model submitting sections: no turn follows the forced one.
		expect(mock.calls).toHaveLength(4);
	});

	it("lets a turn a background result starts after the last reminder send sections again", async () => {
		// The mock API pins no tool choice, so the last reminder's turn may start a job instead of yielding.
		const job = Promise.withResolvers<string>();
		const replies: Array<() => MockResponse> = [
			() => prose("one"),
			() => prose("two"),
			() => prose("three"),
			() => {
				session.asyncJobManager!.register("bash", "holding", () => job.promise, { ownerId: "Main" });
				return prose("started a job");
			},
			() => yieldSection("a", "1"),
			() => yieldSection("b", "2"),
			() => yieldRaw({ type: "result" }),
		];
		const mock = createMockModel({ handler: () => replies.shift()?.() ?? prose("done") });
		const session = await open(mock, { schema: SECTIONS_SCHEMA });
		const prompt = session.prompt.bind(session);
		let reminders = 0;
		vi.spyOn(session, "prompt").mockImplementation((text, promptOptions) => {
			if (promptOptions?.synthetic) reminders++;
			return prompt(text, promptOptions);
		});
		const waitForRunEnd = session.waitForRunEnd.bind(session);
		vi.spyOn(session, "waitForRunEnd").mockImplementation(() => {
			// The job finishes once the last reminder's own turn is over, so its result wakes a later turn.
			if (reminders === 3) job.resolve("h-done");
			return waitForRunEnd();
		});
		const code = await runPrintMode(session, {
			mode: "text",
			initialMessage: "answer with the schema",
			outputSchema: SECTIONS_SCHEMA,
			outputSchemaMode: "strict",
		});
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"a":"1","b":"2"}\n');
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

	it("exits 4 with the model's reason when it aborts through yield", async () => {
		const mock = createMockModel({ responses: [yieldRaw({ error: "cannot classify this input" })] });
		expect(await run(mock)).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("cannot classify this input");
	});

	it("does not send reminders after a provider error", async () => {
		const mock = createMockModel({ handler: () => ({ stopReason: "error", errorMessage: "upstream exploded" }) });
		expect(await run(mock)).toBe(1);
		expect(mock.calls).toHaveLength(1);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("upstream exploded");
	});

	it("sends no reminder once --max-time has passed between turns", async () => {
		const mock = createMockModel({ handler: () => ({ ...prose("slow prose"), delayMs: 60 }) });
		// Only print mode holds the deadline, so the turn ends normally after it.
		const session = await open(mock);
		const code = await runPrintMode(session, {
			mode: "text",
			initialMessage: "answer with the schema",
			outputSchema: SCHEMA,
			outputSchemaMode: "strict",
			deadline: Date.now() + 20,
		});
		expect(code).toBe(4);
		expect(mock.calls).toHaveLength(1);
	});

	it("exits 1 when --max-time aborts a reminder turn", async () => {
		const mock = createMockModel({
			responses: [prose("first")],
			handler: () => ({ ...prose("too slow"), delayMs: 10_000 }),
		});
		const started = Date.now();
		expect(await run(mock, { deadline: started + 500 })).toBe(1);
		expect(Date.now() - started).toBeLessThan(5000);
		expect(mock.calls).toHaveLength(2);
		expect(stdout.join("")).toBe("");
	});

	it("exits 3 and sends no further reminder once the cost cap refuses one", async () => {
		const costly = (): MockResponse => ({ ...prose("no yield"), usage: { cost: { total: 0.6 } } });
		const mock = createMockModel({ handler: costly });
		expect(await run(mock, { maxCost: 1 })).toBe(3);
		expect(mock.calls).toHaveLength(2);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("").match(/Cost cap reached/g)).toHaveLength(1);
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
		expect(mock.calls).toHaveLength(5);
	});

	it("keeps the prompt's result when a later /retry has nothing to retry", async () => {
		const mock = createMockModel({ handler: () => yieldCall({ answer: "first" }) });
		// The refused command still fails the run, as it does without a schema.
		expect(await run(mock, { messages: ["/retry"] })).toBe(1);
		expect(stdout.join("")).toBe('{"answer":"first"}\n');
		expect(mock.calls).toHaveLength(1);
	});

	/**
	 * Run a schema session whose first model turn starts background jobs, then answers with `first`; later
	 * turns answer with `later`.
	 */
	async function runWithJobs(
		start: (session: AgentSession) => void,
		options: { first?: MockResponse; later?: MockHandler; printWake?: boolean; deadline?: number } = {},
	): Promise<{ code: number; mock: MockModel }> {
		let call = 0;
		const later = options.later ?? prose("noted");
		const mock = createMockModel({
			handler: (context, streamOptions) => {
				if (call++ > 0) return typeof later === "function" ? later(context, streamOptions) : later;
				start(session);
				return options.first ?? yieldCall({ answer: "first" });
			},
		});
		// Only print mode holds the deadline, so a slow session start cannot cut the first turn short.
		const session = await open(mock, { printWake: options.printWake });
		const code = await runPrintMode(session, {
			mode: "text",
			initialMessage: "answer with the schema",
			outputSchema: SCHEMA,
			outputSchemaMode: "strict",
			deadline: options.deadline,
		});
		return { code, mock };
	}

	/** A holding job that finishes once the first turn, and so its yield, is over. */
	const finishAfterFirstTurn = (session: AgentSession): void => {
		const done = Promise.withResolvers<string>();
		session.asyncJobManager!.register("bash", "holding", () => done.promise, { ownerId: "Main" });
		const off = session.subscribe(event => {
			if (event.type !== "turn_end") return;
			off();
			done.resolve("h-done");
		});
	};

	/** A holding job that never finishes by itself, so the run stays open until dispose cancels it. */
	const holdUntilCancelled = (session: AgentSession): void => {
		session.asyncJobManager!.register(
			"bash",
			"holding",
			({ signal }) => {
				const gate = Promise.withResolvers<string>();
				signal.addEventListener("abort", () => gate.reject(signal.reason));
				return gate.promise;
			},
			{ ownerId: "Main" },
		);
	};

	it("asks for a fresh yield when a background result arrives after one", async () => {
		const { code, mock } = await runWithJobs(finishAfterFirstTurn);
		expect(code).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(mock.calls.length).toBeGreaterThan(2);
	});

	it("prints the replacement, not the superseded result, when it comes in sections", async () => {
		vi.spyOn(toolChoice, "buildNamedToolChoice").mockReturnValue(FORCED_YIELD);
		const { code } = await runWithJobs(finishAfterFirstTurn, {
			first: yieldCall({ answer: "stale" }),
			later: (_context, streamOptions) =>
				streamOptions?.toolChoice ? yieldSection("answer", "fresh") : prose("noted"),
		});
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"fresh"}\n');
	});

	it("sends no reminder to a run still waiting on background jobs when async.printWake is off", async () => {
		const { code, mock } = await runWithJobs(holdUntilCancelled, {
			first: prose("waiting on the job"),
			printWake: false,
		});
		expect(code).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(mock.calls).toHaveLength(1);
	});

	it("exits 1 without a result when --max-time ends the wait on a job that holds the run after a yield", async () => {
		const { code } = await runWithJobs(holdUntilCancelled, { deadline: Date.now() + 300 });
		expect(code).toBe(1);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("--max-time reached before the run ended");
	});
});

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
import { MAX_YIELD_TOOL_ERRORS } from "@oh-my-pi/pi-coding-agent/task/yield-driver";
import { type PrintModeOptions, runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import * as telemetryExport from "../../src/telemetry-export";
import * as toolChoice from "../../src/utils/tool-choice";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
const SECTIONS_SCHEMA = {
	type: "object",
	properties: { a: { type: "string" }, b: { type: "string" } },
	required: ["a", "b"],
};

/** The JSON lines print mode wrote; a line that is not JSON fails the test. */
function printedLines(stdout: string[]): unknown[] {
	const { values, done, error } = Bun.JSONL.parseChunk(stdout.join(""));
	expect({ done, error }).toEqual({ done: true, error: null });
	return values;
}

/** The `output_schema_result` events print mode wrote. */
function resultEvents(stdout: string[]): unknown[] {
	return printedLines(stdout).filter(line => isRecord(line) && line.type === "output_schema_result");
}

const FORCED_YIELD: ToolChoice = { type: "function", name: "yield" };

const yieldCall = (data: unknown): MockResponse => ({
	content: [{ type: "toolCall", name: "yield", arguments: { data } }],
});
const prose = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });
const yieldSection = (label: string, data: unknown): MockResponse => ({
	content: [{ type: "toolCall", name: "yield", arguments: { type: [label], data } }],
});
const conflictingYield: MockResponse = {
	content: [{ type: "toolCall", name: "yield", arguments: { data: { answer: "1" }, error: "both" } }],
};
const yieldRaw = (args: Record<string, unknown>): MockResponse => ({
	content: [{ type: "toolCall", name: "yield", arguments: args }],
});

interface RunOptions {
	mode?: "text" | "json";
	schema?: unknown;
	schemaMode?: "strict" | "permissive";
	messages?: string[];
	maxCost?: number;
	printWake?: boolean;
	/** `--max-time` in ms, armed when the first model response starts so session startup cannot spend it. */
	maxTimeMs?: number;
	/** Sees the session before the run starts. */
	onSession?: (session: AgentSession) => void;
}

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

	async function run(mock: MockModel, options: RunOptions = {}): Promise<number> {
		const schema = options.schema ?? SCHEMA;
		const schemaMode = options.schemaMode ?? "strict";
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
				...(options.printWake === undefined ? {} : { "async.printWake": options.printWake }),
				...(options.maxCost === undefined ? {} : { "session.maxCost": options.maxCost }),
			}),
			model: mock.model,
			toolNames: [],
			restrictToolNames: true,
			outputSchema: schema,
			outputSchemaMode: schemaMode,
			requireYieldTool: true,
		});
		options.onSession?.(session);
		const printOptions: PrintModeOptions = {
			mode: options.mode ?? "text",
			initialMessage: "answer with the schema",
			messages: options.messages,
			outputSchema: schema,
			outputSchemaMode: schemaMode,
		};
		const { maxTimeMs } = options;
		if (maxTimeMs !== undefined) {
			// Print mode reads the deadline when it checks it, so arming it later still applies.
			const unsubscribe = session.subscribe(event => {
				if (event.type !== "message_start" || event.message.role !== "assistant") return;
				unsubscribe();
				printOptions.deadline = Date.now() + maxTimeMs;
			});
		}
		return runPrintMode(session, printOptions);
	}

	it.each([
		["a valid result", { answer: "42" }, 0, [{ type: "output_schema_result", data: { answer: "42" } }]],
		["strict data that never fits", { other: 1 }, 4, []],
	])("streams only events in json mode and exits by the yield for %s", async (_name, data, code, results) => {
		const mock = createMockModel({ handler: () => yieldCall(data) });
		expect(await run(mock, { mode: "json" })).toBe(code);
		const lines = printedLines(stdout);
		expect(lines.every(line => isRecord(line) && typeof line.type === "string")).toBe(true);
		const yielded = lines.findLast(
			line => isRecord(line) && line.type === "tool_execution_end" && line.toolName === "yield",
		);
		expect(yielded).toMatchObject({ result: { details: { data } } });
		expect(resultEvents(stdout)).toEqual(results);
	});

	it("reports a result sent in sections as one assembled event in json mode", async () => {
		const mock = createMockModel({
			responses: [
				yieldSection("a", "1"),
				prose("section a sent"),
				yieldSection("b", "2"),
				yieldRaw({ type: "result" }),
			],
		});
		expect(await run(mock, { mode: "json", schema: SECTIONS_SCHEMA })).toBe(0);
		expect(resultEvents(stdout)).toEqual([{ type: "output_schema_result", data: { a: "1", b: "2" } }]);
	});

	it.each([
		["strict", 4, "", "schema_violation"],
		["permissive", 0, '{"other":1}\n', "does not match --output-schema"],
	] as const)("in %s mode, data that never fits the schema exits %d", async (schemaMode, code, out, err) => {
		const mock = createMockModel({ handler: () => yieldCall({ other: 1 }) });
		expect(await run(mock, { schemaMode })).toBe(code);
		expect(stdout.join("")).toBe(out);
		expect(stderr.join("")).toContain(err);
	});

	it("reminds a model that never yields three times, then exits 4", async () => {
		const mock = createMockModel({ handler: () => prose("here is my answer in prose") });
		expect(await run(mock)).toBe(4);
		expect(mock.calls).toHaveLength(4);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("without a yield result");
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
		let session: AgentSession | undefined;
		let jobStarted = false;
		const replies: Array<() => MockResponse> = [
			() => prose("one"),
			() => prose("two"),
			() => prose("three"),
			() => {
				session!.asyncJobManager!.register("bash", "holding", () => job.promise, { ownerId: "Main" });
				jobStarted = true;
				return prose("started a job");
			},
			() => yieldSection("a", "1"),
			() => yieldSection("b", "2"),
			() => yieldRaw({ type: "result" }),
		];
		const mock = createMockModel({ handler: () => replies.shift()?.() ?? prose("done") });
		const code = await run(mock, {
			schema: SECTIONS_SCHEMA,
			onSession: opened => {
				session = opened;
				const waitForRunEnd = opened.waitForRunEnd.bind(opened);
				// The job finishes once the last reminder's own turn is over, so its result wakes a later turn.
				vi.spyOn(opened, "waitForRunEnd").mockImplementation(() => {
					if (jobStarted) job.resolve("h-done");
					return waitForRunEnd();
				});
			},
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

	it("sends no reminder after an extension aborts the turn, and exits 1 though a reminder would yield", async () => {
		const mock = createMockModel({
			responses: [prose("working")],
			handler: () => yieldCall({ answer: "42" }),
		});
		const code = await run(mock, {
			onSession: session => {
				// What an extension's `ctx.abort()` does (modes/runtime-init.ts).
				const unsubscribe = session.subscribe(event => {
					if (event.type !== "message_start" || event.message.role !== "assistant") return;
					unsubscribe();
					void session.abort({ reason: USER_INTERRUPT_LABEL });
				});
			},
		});
		expect(code).toBe(1);
		expect(mock.calls).toHaveLength(1);
		expect(stdout.join("")).toBe("");
	});

	it("prints a string that is valid as submitted instead of decoding it as JSON", async () => {
		const mock = createMockModel({ handler: () => yieldCall("[]") });
		expect(await run(mock, { schema: { type: "string" } })).toBe(0);
		expect(stdout.join("")).toBe('"[]"\n');
	});

	it("decodes a JSON string that stays a string after the yield's retries run out", async () => {
		// The yield tool decodes a string only when the decoded value fits; this one does not (`a` is a
		// string), so it is recorded as the string once the retries are spent and finalize decodes it.
		const mock = createMockModel({ handler: () => yieldCall('{"a":"x"}') });
		const schema = { type: "object", properties: { a: { type: "number" } }, required: ["a"] };
		expect(await run(mock, { schema, schemaMode: "permissive" })).toBe(0);
		expect(stdout.join("")).toBe('{"a":"x"}\n');
		expect(stderr.join("")).toContain("does not match --output-schema");
	});

	it("sends no reminder once --max-time has passed between turns", async () => {
		const mock = createMockModel({ handler: () => prose("no yield") });
		expect(await run(mock, { maxTimeMs: 0 })).toBe(4);
		expect(mock.calls).toHaveLength(1);
	});

	it("exits 3 and sends no further reminder once the cost cap refuses one", async () => {
		const costly = (): MockResponse => ({ ...prose("no yield"), usage: { cost: { total: 0.6 } } });
		const mock = createMockModel({ handler: costly });
		expect(await run(mock, { maxCost: 1 })).toBe(3);
		expect(mock.calls).toHaveLength(2);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("").match(/Cost cap reached/g)).toHaveLength(1);
	});

	it("stops a model whose yield calls keep being rejected, and exits 4 naming the last error", async () => {
		// A call carrying both data and an error is rejected without spending a schema or empty-result retry.
		const mock = createMockModel({ handler: () => conflictingYield });
		expect(await run(mock)).toBe(4);
		expect(mock.calls).toHaveLength(MAX_YIELD_TOOL_ERRORS);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toMatch(/invalid yield results 6 times.*Last yield error: .*error/s);
	});

	it("counts only consecutive rejected yields", async () => {
		const replies = [conflictingYield, conflictingYield, yieldSection("a", "1")];
		const mock = createMockModel({ handler: () => replies.shift() ?? conflictingYield });
		// Two rejections, a valid section, then rejections again: the count restarts at the section.
		expect(await run(mock, { schema: SECTIONS_SCHEMA })).toBe(4);
		expect(mock.calls).toHaveLength(3 + MAX_YIELD_TOOL_ERRORS);
	});

	/** Queues an extension-style custom message the moment the yield's tool result is recorded. */
	const queueOnYieldResult = (session: AgentSession, deliverAs: "steer" | "followUp"): void => {
		let queued = false;
		session.subscribe(event => {
			if (queued || event.type !== "message_end" || event.message.role !== "toolResult") return;
			queued = true;
			void session.sendCustomMessage(
				{ customType: "ext-note", content: "new input", display: false },
				{ deliverAs },
			);
		});
	};

	it.each([
		{ deliverAs: "steer", queuedAt: "while the yield streams" },
		{ deliverAs: "steer", queuedAt: "after the yield's end" },
		{ deliverAs: "followUp", queuedAt: "after the yield's end" },
	] as const)("does not print a yield outdated by a $deliverAs queued $queuedAt", async ({ deliverAs, queuedAt }) => {
		let session: AgentSession | undefined;
		const replies: Array<() => MockResponse> = [
			() => {
				// Queued while the model's turn is streaming, so it is waiting when the yield completes.
				if (queuedAt === "while the yield streams") {
					void session!.sendCustomMessage(
						{ customType: "ext-note", content: "new input", display: false },
						{ deliverAs },
					);
				}
				return yieldCall({ answer: "stale" });
			},
			() => prose("on it, in prose"),
			() => yieldCall({ answer: "fresh" }),
		];
		const mock = createMockModel({ handler: () => replies.shift()?.() ?? prose("done") });
		const code = await run(mock, {
			onSession: opened => {
				session = opened;
				if (queuedAt === "after the yield's end") queueOnYieldResult(opened, deliverAs);
			},
		});
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"fresh"}\n');
		expect(mock.calls).toHaveLength(3);
	});

	it("keeps the forced last reminder's yield though a steer runs a loop after it", async () => {
		let session: AgentSession | undefined;
		const replies: Array<() => MockResponse> = [
			() => prose("one"),
			() => prose("two"),
			() => prose("three"),
			() => {
				void session!.sendCustomMessage(
					{ customType: "ext-note", content: "new input", display: false },
					{ deliverAs: "steer" },
				);
				return yieldCall({ answer: "forced" });
			},
		];
		const mock = createMockModel({ handler: () => replies.shift()?.() ?? prose("after the steer") });
		const code = await run(mock, {
			onSession: opened => {
				session = opened;
			},
		});
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"forced"}\n');
	});

	it("does not print an outdated complete yield that a later section replaces", async () => {
		let session: AgentSession | undefined;
		const replies: Array<() => MockResponse> = [
			() => {
				void session!.sendCustomMessage(
					{ customType: "ext-note", content: "new input", display: false },
					{ deliverAs: "steer" },
				);
				return yieldCall({ answer: "stale" });
			},
			() => prose("one"),
			() => prose("two"),
			() => prose("three"),
			() => yieldSection("answer", "fresh"),
		];
		const mock = createMockModel({ handler: () => replies.shift()?.() ?? prose("done") });
		const code = await run(mock, {
			onSession: opened => {
				session = opened;
			},
		});
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"fresh"}\n');
	});

	it("keeps the forced last reminder's yield when a section follows it in the steered loop", async () => {
		let session: AgentSession | undefined;
		const replies: Array<() => MockResponse> = [
			() => prose("one"),
			() => prose("two"),
			() => prose("three"),
			() => {
				void session!.sendCustomMessage(
					{ customType: "ext-note", content: "new input", display: false },
					{ deliverAs: "steer" },
				);
				return yieldCall({ answer: "forced" });
			},
			() => yieldSection("answer", "after-steer"),
		];
		const mock = createMockModel({ handler: () => replies.shift()?.() ?? prose("done") });
		const code = await run(mock, {
			onSession: opened => {
				session = opened;
			},
		});
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"forced"}\n');
	});

	it("keeps accepted sections when a steer outdates the finalize, so a bare finalize completes them", async () => {
		let session: AgentSession | undefined;
		const replies: Array<() => MockResponse> = [
			() => yieldSection("a", "1"),
			() => yieldSection("b", "2"),
			() => {
				void session!.sendCustomMessage(
					{ customType: "ext-note", content: "new input", display: false },
					{ deliverAs: "steer" },
				);
				return yieldRaw({ type: "result" });
			},
			() => prose("noted"),
			() => yieldRaw({ type: "result" }),
		];
		const mock = createMockModel({ handler: () => replies.shift()?.() ?? prose("done") });
		const code = await run(mock, {
			schema: SECTIONS_SCHEMA,
			onSession: opened => {
				session = opened;
			},
		});
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"a":"1","b":"2"}\n');
		// The steered loop's prose owes a finalize again: the reminder asks for it.
		expect(mock.calls).toHaveLength(5);
	});

	it("still asks for the result when async.printWake is off and a steer outdated the yield", async () => {
		let session: AgentSession | undefined;
		const replies: Array<() => MockResponse> = [
			() => {
				void session!.sendCustomMessage(
					{ customType: "ext-note", content: "new input", display: false },
					{ deliverAs: "steer" },
				);
				return yieldCall({ answer: "stale" });
			},
			() => prose("on it, in prose"),
			() => yieldCall({ answer: "fresh" }),
		];
		const mock = createMockModel({ handler: () => replies.shift()?.() ?? prose("done") });
		const code = await run(mock, {
			printWake: false,
			onSession: opened => {
				session = opened;
			},
		});
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"fresh"}\n');
	});

	/** A job that holds the run until released, and cancels when the session does. */
	const registerHoldingJob = (session: AgentSession): (() => void) => {
		const done = Promise.withResolvers<string>();
		session.asyncJobManager!.register(
			"bash",
			"holding",
			({ signal }) => {
				signal.addEventListener("abort", () => done.reject(signal.reason));
				return done.promise;
			},
			{ ownerId: "Main" },
		);
		return () => done.resolve("job-done");
	};

	it("ends the whole run at the rejected-yield cap: no wait for jobs, no later prompt", async () => {
		const mock = createMockModel({ handler: () => conflictingYield });
		const code = await run(mock, {
			messages: ["second question"],
			// A wait on the held job would reach this and report --max-time instead of the stop.
			maxTimeMs: 2000,
			onSession: registerHoldingJob,
		});
		expect(code).toBe(4);
		expect(mock.calls).toHaveLength(MAX_YIELD_TOOL_ERRORS);
		expect(stderr.join("")).toContain("invalid yield results 6 times");
		expect(stderr.join("")).not.toContain("--max-time");
	});

	it("does not wake a paid turn for a job that finishes as the rejected-yield cap is reached", async () => {
		let release: (() => void) | undefined;
		let calls = 0;
		const mock = createMockModel({
			handler: () => {
				if (++calls === MAX_YIELD_TOOL_ERRORS) release?.();
				return calls > MAX_YIELD_TOOL_ERRORS ? yieldCall({ answer: "late" }) : conflictingYield;
			},
		});
		const code = await run(mock, {
			onSession: session => {
				release = registerHoldingJob(session);
			},
		});
		expect(code).toBe(4);
		expect(mock.calls).toHaveLength(MAX_YIELD_TOOL_ERRORS);
		expect(stdout.join("")).toBe("");
	});

	it("does not count yield calls a terminal yield's abort cancelled", async () => {
		const mock = createMockModel({
			handler: () => ({
				content: [
					{ type: "toolCall", name: "yield", arguments: { data: { answer: "valid" } } },
					...Array.from({ length: MAX_YIELD_TOOL_ERRORS }, () => ({
						type: "toolCall" as const,
						name: "yield",
						arguments: { data: { answer: "again" } },
					})),
				],
			}),
		});
		expect(await run(mock)).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"valid"}\n');
	});

	it("counts rejected yields per prompt", async () => {
		const replies: MockResponse[] = [
			...Array.from({ length: MAX_YIELD_TOOL_ERRORS - 1 }, () => conflictingYield),
			prose("gave up"),
			prose("gave up"),
			prose("gave up"),
			prose("gave up"),
			conflictingYield,
			yieldCall({ answer: "second" }),
		];
		const mock = createMockModel({ handler: () => replies.shift() ?? prose("done") });
		const code = await run(mock, { messages: ["second question"] });
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"second"}\n');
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

	it.each([
		[
			"keeps the prompt's result and exits 1, as without a schema",
			yieldCall({ answer: "first" }),
			'{"answer":"first"}\n',
			1,
			1,
		],
		["exits 4 when no result came", prose("no tool"), "", 4, 4],
	] as const)("when a later /retry has nothing to retry, %s", async (_name, reply, out, calls, code) => {
		const mock = createMockModel({ handler: () => reply });
		expect(await run(mock, { messages: ["/retry"] })).toBe(code);
		expect(stdout.join("")).toBe(out);
		expect(mock.calls).toHaveLength(calls);
	});

	it("reports the result in json mode though a later /retry with nothing to retry exits 1", async () => {
		const mock = createMockModel({ handler: () => yieldCall({ answer: "first" }) });
		expect(await run(mock, { mode: "json", messages: ["/retry"] })).toBe(1);
		expect(resultEvents(stdout)).toEqual([{ type: "output_schema_result", data: { answer: "first" } }]);
	});

	/** Runs a session whose first model turn starts a background job and answers with `first`; later turns answer with `later`. */
	async function runWithJob(
		startJob: (session: AgentSession) => void,
		options: { first?: MockResponse; later?: MockHandler; printWake?: boolean; maxTimeMs?: number } = {},
	): Promise<{ code: number; mock: MockModel }> {
		let session: AgentSession | undefined;
		let call = 0;
		const later = options.later ?? prose("noted");
		const mock = createMockModel({
			handler: (context, streamOptions) => {
				if (call++ > 0) return typeof later === "function" ? later(context, streamOptions) : later;
				startJob(session!);
				return options.first ?? yieldCall({ answer: "first" });
			},
		});
		const code = await run(mock, {
			printWake: options.printWake,
			maxTimeMs: options.maxTimeMs,
			onSession: opened => {
				session = opened;
			},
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

	it("asks for a fresh yield once a background result supersedes one, and prints the replacement", async () => {
		vi.spyOn(toolChoice, "buildNamedToolChoice").mockReturnValue(FORCED_YIELD);
		const { code } = await runWithJob(finishAfterFirstTurn, {
			first: yieldCall({ answer: "stale" }),
			later: (_context, streamOptions) =>
				streamOptions?.toolChoice ? yieldSection("answer", "fresh") : prose("noted"),
		});
		expect(code).toBe(0);
		expect(stdout.join("")).toBe('{"answer":"fresh"}\n');
	});

	it("sends no reminder to a run still waiting on background jobs when async.printWake is off", async () => {
		const { code, mock } = await runWithJob(holdUntilCancelled, {
			first: prose("waiting on the job"),
			printWake: false,
		});
		expect(code).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(mock.calls).toHaveLength(1);
	});

	it("exits 4 without a result when a valid yield is recorded but a job still holds the run and async.printWake is off", async () => {
		const { code } = await runWithJob(holdUntilCancelled, { printWake: false });
		expect(code).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("async.printWake is off");
	});

	it("reports the model's own yield error when a job still holds the run and async.printWake is off", async () => {
		const { code } = await runWithJob(holdUntilCancelled, {
			first: yieldRaw({ error: "cannot classify this input" }),
			printWake: false,
		});
		expect(code).toBe(4);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("cannot classify this input");
		expect(stderr.join("")).not.toContain("async.printWake");
	});

	it("exits 1 without a result when --max-time ends the wait on a job that holds the run after a yield", async () => {
		const { code } = await runWithJob(holdUntilCancelled, { maxTimeMs: 300 });
		expect(code).toBe(1);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("--max-time reached before the run ended");
	});
});

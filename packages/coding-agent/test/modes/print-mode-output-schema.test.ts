import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { ToolChoice } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as toolChoice from "../../src/utils/tool-choice";
import * as telemetryExport from "../../src/telemetry-export";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };

const FORCED_YIELD: ToolChoice = { type: "function", name: "yield" };

const yieldCall = (data: unknown): MockResponse => ({
	content: [{ type: "toolCall", name: "yield", arguments: { data } }],
});
const prose = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });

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

	async function open(mock: MockModel, mode: "strict" | "permissive" | undefined): Promise<AgentSession> {
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated({ "retry.enabled": false, "compaction.enabled": false }),
			model: mock.model,
			toolNames: [],
			restrictToolNames: true,
			outputSchema: SCHEMA,
			outputSchemaMode: mode,
			requireYieldTool: true,
		});
		return session;
	}

	async function run(
		mock: MockModel,
		options: { mode?: "text" | "json"; schemaMode?: "strict" | "permissive"; deadline?: number } = {},
	): Promise<number> {
		const session = await open(mock, options.schemaMode);
		return runPrintMode(session, {
			mode: options.mode ?? "text",
			initialMessage: "answer with the schema",
			outputSchema: SCHEMA,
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
			.map(
				line => JSON.parse(line) as { type: string; toolName?: string; result?: { details?: { data?: unknown } } },
			);
		const yielded = events.find(event => event.type === "tool_execution_end" && event.toolName === "yield");
		expect(yielded?.result?.details?.data).toEqual({ answer: "42" });
		expect(events.some(event => event.type === "structured_output")).toBe(false);
	});

	it("exits 1 with no stdout when strict mode sees data that never fits the schema", async () => {
		const mock = createMockModel({ handler: () => yieldCall({ other: 1 }) });
		expect(await run(mock, { schemaMode: "strict" })).toBe(1);
		expect(stdout.join("")).toBe("");
		expect(stderr.join("")).toContain("schema_violation");
	});

	it("accepts the overridden data in permissive mode, exiting 0 with a warning on stderr", async () => {
		const mock = createMockModel({ handler: () => yieldCall({ other: 1 }) });
		expect(await run(mock, { schemaMode: "permissive" })).toBe(0);
		expect(stdout.join("")).toBe('{"other":1}\n');
		expect(stderr.join("")).toContain("schema");
	});

	it("reminds a model that never yields, forcing the yield tool on the last reminder, then exits 1", async () => {
		// The mock API has no named tool choice of its own; stand in for a provider that forces one.
		vi.spyOn(toolChoice, "buildNamedToolChoice").mockReturnValue(FORCED_YIELD);
		const mock = createMockModel({ handler: () => prose("here is my answer in prose") });
		expect(await run(mock)).toBe(1);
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
});

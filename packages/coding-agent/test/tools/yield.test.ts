import { describe, expect, it } from "bun:test";
import { Agent, type AgentEvent, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { convertOpenAICodexResponsesTools } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { Model, Tool, ToolCall } from "@oh-my-pi/pi-ai/types";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { buildOutputValidator } from "@oh-my-pi/pi-coding-agent/tools/output-schema-validator";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { buildWorkPoolOutputSchema } from "../../src/task/workpool-yield";
import { yieldSectionShapes } from "../../src/task/yield-assembly";
import { assembleYieldResult } from "@oh-my-pi/pi-coding-agent/task/yield-sections";

function makeTool(outputSchema?: unknown, overrides: Partial<ToolSession> = {}): YieldTool {
	return new YieldTool({
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		outputSchema,
		...overrides,
	});
}

function toRecord(value: unknown): Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function getDataSchema(tool: YieldTool): Record<string, unknown> {
	return toRecord(toRecord(toRecord(tool.parameters).properties).data);
}

function toDefinition(tool: YieldTool): Tool {
	return { name: tool.name, description: tool.description, parameters: tool.parameters, strict: tool.strict };
}

function validateArgs(tool: YieldTool, args: Record<string, unknown>): unknown {
	return validateToolArguments(toDefinition(tool), { type: "toolCall", id: "call", name: tool.name, arguments: args });
}

function toCodex(tool: YieldTool) {
	const model: Model<"openai-codex-responses"> = buildModel({
		id: "gpt-5.1-codex",
		name: "GPT-5.1 Codex",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272000,
		maxTokens: 128000,
	});
	const [converted] = convertOpenAICodexResponsesTools([toDefinition(tool)], model);
	if (converted.type !== "function") throw new Error("expected a function tool payload");
	return converted;
}

/** Runs the three retryable schema failures, checking the dwindling-retry hint on each. */
async function expectRetryLadder(run: (attempt: number) => Promise<unknown>, pattern: RegExp | string): Promise<void> {
	const hints = ["2 retry attempt(s) remain", "1 retry attempt(s) remain", "this is the final retry"];
	for (const [index, hint] of hints.entries()) {
		const submission = run(index + 1);
		await expect(submission).rejects.toThrow(pattern);
		await expect(submission).rejects.toThrow(hint);
	}
}

const OVERRIDDEN_CONTENT = [
	{ type: "text" as const, text: "Result submitted (schema validation overridden after 4 failed attempt(s))." },
];
const EMPTY_GUIDANCE =
	'yield must contain either `data` or `error`. Submit success as {"data":<your output>} or failure as {"error":"message"}.';
const COMBINATORS = ["allOf", "anyOf", "oneOf", "enum", "const", "not"];

const REVIEW_SCHEMA = {
	properties: {
		overall_correctness: { enum: ["correct", "incorrect"] },
		explanation: { type: "string" },
		confidence: { type: "number" },
	},
	optionalProperties: {
		findings: { elements: { properties: { title: { type: "string" }, body: { type: "string" } } } },
	},
};
const TOKEN_SCHEMA = {
	type: "object",
	properties: { token: { type: "string", minLength: 3 } },
	required: ["token"],
};
const CLOSED_ISSUE_SCHEMA = {
	type: "object",
	properties: { issue_key: { type: "string" }, verdict: { enum: ["clean", "blockers"] } },
	required: ["issue_key", "verdict"],
	additionalProperties: false,
};
const FINDINGS_SCHEMA = {
	type: "object",
	properties: { findings: { type: "array", items: { type: "string" } } },
	required: ["findings"],
};

describe("YieldTool", () => {
	describe("workpool", () => {
		const twoItems = [
			{ id: "review#1", index: 1 },
			{ id: "review#2", index: 2 },
		];

		it("accepts one workpool item per yield and completes on the final item", async () => {
			let items: Array<{ id: string; index: number }> = [];
			const tool = makeTool(undefined, { getWorkPoolYieldItems: () => items });
			expect(toRecord(tool.parameters).required).toEqual([]);

			items = twoItems;
			expect(toRecord(tool.parameters).required).toEqual(["key"]);
			expect(tool.description).toContain("ONE workpool item at a time");
			const first = await tool.execute("pool-1", { key: 1, data: "one" });
			expect(first.content).toEqual([{ type: "text", text: "Item 1 submitted. Remaining item(s): 2." }]);
			expect(first.details).toMatchObject({ status: "success", type: ["review#1"], complete: undefined });
			await expect(tool.execute("pool-dup", { key: 1, data: { outcome: "again" } })).rejects.toThrow(
				"already submitted",
			);

			const second = await tool.execute("pool-2", { key: 2, data: { outcome: "two" } });
			expect(second.content).toEqual([
				{ type: "text", text: "Item 2 submitted. All workpool items are complete; ending this turn." },
			]);
			expect(second.details).toMatchObject({ status: "success", type: ["review#2"], complete: true });

			items = [{ id: "next#1", index: 1 }];
			const next = await tool.execute("pool-next", { key: 1, data: { outcome: "new batch" } });
			expect(next.details).toMatchObject({ type: ["next#1"], complete: true });
		});

		it("keeps a failed item in the batch output and accepts its sibling", async () => {
			const tool = makeTool(undefined, { getWorkPoolYieldItems: () => twoItems });
			const failed = await tool.execute("pool-failed", { key: 1, error: "review unavailable" });
			expect(failed.details).toMatchObject({
				status: "success",
				error: "review unavailable",
				data: { error: "review unavailable" },
				type: ["review#1"],
				complete: undefined,
			});
			expect(failed.content[0]).toMatchObject({ text: expect.stringContaining("Remaining item(s): 2") });
			await expect(tool.execute("pool-dup", { key: 1, error: "again" })).rejects.toThrow("already submitted");
			const completed = await tool.execute("pool-completed", { key: 2, data: { ok: true } });
			if (!failed.details || !completed.details) throw new Error("yield details missing");
			expect(completed.details.complete).toBe(true);
			const schema = buildWorkPoolOutputSchema(twoItems);
			const assembled = assembleYieldResult([failed.details, completed.details], yieldSectionShapes(schema));
			expect(assembled?.data).toEqual({ "review#1": { error: "review unavailable" }, "review#2": { ok: true } });
			expect(buildOutputValidator(schema).validator?.validate(assembled?.data).success).toBe(true);
		});

		it("ends a workpool turn when its last item reports an error", async () => {
			const tool = makeTool(undefined, { getWorkPoolYieldItems: () => [{ id: "review#1", index: 1 }] });
			const failed = await tool.execute("pool-final-error", { key: 1, error: "review unavailable" });
			expect(failed.details).toMatchObject({
				status: "success",
				data: { error: "review unavailable" },
				type: ["review#1"],
				complete: true,
			});
		});

		it("keeps the workpool key in data/error conflict resend guidance", async () => {
			const tool = makeTool(undefined, { getWorkPoolYieldItems: () => [{ id: "review#2", index: 2 }] });
			const submission = tool.execute("pool-conflict", { key: 2, data: { ok: true }, error: "boom" });
			await expect(submission).rejects.toThrow("workpool yield requires exactly one of data or error");
			await expect(submission).rejects.toThrow('{"key":2,"data":<your output>}');
			await expect(submission).rejects.toThrow('{"key":2,"error":"boom"}');
			await expect(submission).rejects.not.toThrow('"type"');
		});
	});

	it("commits a terminal yield emitted before parent steering lands (#10645)", async () => {
		// The parent's `hub send` arrives while the child is still streaming its yield call.
		const tool = makeTool();
		const yieldCall: ToolCall = {
			type: "toolCall",
			id: "tool-yield-steering",
			name: "yield",
			arguments: { data: { report: "finished" } },
		};
		const mock = createMockModel({ responses: [{ content: [yieldCall] }, { content: ["parent steering handled"] }] });
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [tool], messages: [] },
			streamFn: mock.stream,
			interruptMode: "immediate",
		});
		const events: AgentEvent[] = [];
		let steeringSent = false;
		const unsubscribe = agent.subscribe(event => {
			events.push(event);
			if (
				!steeringSent &&
				event.type === "message_update" &&
				event.message.role === "assistant" &&
				event.message.content.some(content => content.type === "toolCall" && content.name === "yield")
			) {
				steeringSent = true;
				agent.steer({ role: "user", content: "Wrap up now.", attribution: "agent", timestamp: Date.now() });
			}
		});

		await agent.prompt("start");
		unsubscribe();

		expect(steeringSent).toBe(true);
		const yieldEnd = events.find(
			(event): event is Extract<AgentEvent, { type: "tool_execution_end" }> =>
				event.type === "tool_execution_end" && event.toolCallId === yieldCall.id,
		);
		expect(yieldEnd?.isError).toBe(false);
		expect(yieldEnd?.result.details).toEqual({ data: { report: "finished" }, status: "success", error: undefined });
	});

	describe("argument shape", () => {
		it.each([
			[{}, "yield must contain either `data` or `error`"],
			[{ error: "" }, "yield must contain either `data` or `error`"],
			[{ error: "   " }, "yield must contain either `data` or `error`"],
			[{ type: [] }, "type must be a string or non-empty array of strings"],
			[{ data: { ok: true }, error: "boom" }, "yield cannot contain both data and error"],
			[{ error: { message: "boom" } }, "error must be a string"],
			[{ type: ["notes"] }, 'Section "notes" carries no `data`'],
			[{ type: "summary", data: null, error: null }, "none were submitted"],
		])("rejects %j", async (args, message) => {
			await expect(makeTool().execute("call-invalid", args as never)).rejects.toThrow(message);
		});

		it.each(["", "   ", "unused", "n/a", "None", "  placeholder\n"])(
			"accepts data alongside placeholder error %j",
			async error => {
				const result = await makeTool().execute("call-placeholder", {
					type: "result",
					data: { ok: true },
					error,
				} as never);
				expect(result.details).toMatchObject({ status: "success", data: { ok: true }, error: undefined });
			},
		);

		it.each([
			["blocked", "blocked"],
			["unused", "unused"],
			["  boom\n", "boom"],
		])("aborts with error-only payload %j", async (error, expected) => {
			const result = await makeTool().execute("call-error-only", { error } as never);
			expect(result.details).toEqual({ data: undefined, status: "aborted", error: expected });
		});

		it.each([
			[
				{ type: "result", data: { ok: true }, error: "invalid output shape" },
				'{"type":"result","data":<your output>}',
			],
			[
				{ type: ["findings"], data: { title: "real finding" }, error: "invalid output shape" },
				'{"type":["findings"],"data":<your output>}',
			],
		])("rejects data alongside a real error with resend payloads keeping the type", async (args, resend) => {
			const submission = makeTool().execute("call-conflict", args as never);
			await expect(submission).rejects.toThrow("yield cannot contain both data and error");
			await expect(submission).rejects.toThrow(resend);
			await expect(submission).rejects.toThrow('{"error":"invalid output shape"}');
		});

		it("treats strict-mode nulls as omitted arguments", async () => {
			const tool = makeTool({ type: "object", properties: { answer: { type: "string" } }, required: ["answer"] });
			const result = await tool.execute("call-null-type", {
				type: null,
				data: { answer: "ok" },
				error: null,
			} as never);
			expect(result.details).toEqual({ data: { answer: "ok" }, status: "success", error: undefined });
		});

		it("parses JSON-string data when the schema rejects the string form", async () => {
			const tool = makeTool({ type: "object", properties: { n: { type: "number" } }, required: ["n"] });
			const result = await tool.execute("call-string-data", { data: '{"n":4}' } as never);
			expect(result.details).toEqual({ data: { n: 4 }, status: "success", error: undefined });
		});

		it("pinpoints a trailing brace in JSON-string data and asks for the object itself", async () => {
			const tool = makeTool({ type: "object", properties: { answer: { type: "string" } }, required: ["answer"] });
			const json = JSON.stringify({ answer: 'a quote " and a brace } before a trailing \\' });
			const submission = tool.execute("call-malformed-data", { data: `${json}}` });
			await expect(submission).rejects.toThrow(/`data` is a string of malformed JSON/);
			await expect(submission).rejects.toThrow(
				new RegExp(`complete after ${json.length} characters, but more follow.*"}"`),
			);
			await expect(submission).rejects.toThrow(/Send `data` as the object itself/);
		});

		it("does not prescribe an array when malformed JSON-string data could match an object branch", async () => {
			const tool = makeTool({
				anyOf: [
					{ type: "array", items: { type: "number" } },
					{ type: "object", properties: { n: { type: "number" } }, required: ["n"] },
				],
			});
			const submission = tool.execute("call-malformed-union-data", { data: '{"n":4}}' });
			await expect(submission).rejects.toThrow(/Send `data` as the object or array itself, not a JSON string/);
			const corrected = await tool.execute("call-corrected-union-data", { data: { n: 4 } });
			expect(corrected.details).toMatchObject({ status: "success", data: { n: 4 } });
		});

		it("arg validation serializes object payloads for string-typed output fields", () => {
			const tool = makeTool({ type: "object", properties: { summary: { type: "string" } }, required: ["summary"] });
			expect(
				validateToolArguments(tool as never, {
					type: "toolCall",
					id: "call-dict-summary",
					name: "yield",
					arguments: { data: { summary: { purge: 13, keep: 20 } } },
				}),
			).toEqual({ data: { summary: '{"purge":13,"keep":20}' } });
		});

		it("rejects unsupported root siblings instead of silently omitting them (#16317)", async () => {
			const tool = makeTool({
				type: "object",
				properties: { summary: { type: "string" }, findings: { type: "array", items: { type: "string" } } },
			});
			const validate = (args: Record<string, unknown>, mode?: "payload") =>
				validateAgentToolArguments(tool, { type: "toolCall", id: "call", name: "yield", arguments: args }, mode);

			const withExtras = validate({ data: { summary: "s" }, findings: ["one", "two"], evidence_gaps: ["x"] });
			await expect(tool.execute("call-root-extras", withExtras)).rejects.toThrow(
				'unsupported root field(s) "findings", "evidence_gaps"',
			);
			// A null-valued stray carries no payload, and a bridged `__rawJson` is an internal sentinel.
			for (const args of [
				validate({ data: { summary: "s" }, note: null }),
				validate({ data: { summary: "s" }, __rawJson: "{}" }, "payload"),
			]) {
				const result = await tool.execute("call-ok", args);
				expect(result.details).toMatchObject({ status: "success", data: { summary: "s" } });
			}
		});
	});

	describe("empty submissions", () => {
		it("rejects a data-less terminal type with no submitted sections, then aborts instead of retrying forever", async () => {
			const tool = makeTool({ type: "object", properties: { summary: { type: "string" } }, required: ["summary"] });
			await expect(tool.execute("call-empty-finalize", { type: "result" } as never)).rejects.toThrow(
				/only finalizes sections submitted since the last complete result, and none were submitted since/,
			);
			for (let attempt = 0; attempt < 2; attempt++) {
				await expect(tool.execute("call-empty-retry", { type: "result" } as never)).rejects.toThrow(
					/retries remaining before abort/,
				);
			}
			const aborted = await tool.execute("call-empty-final", { type: "result" } as never);
			expect(aborted.details?.status).toBe("aborted");
			expect(aborted.details?.error).toMatch(/stayed empty after \d+ consecutive attempt/);
		});

		it("resets the untyped empty-result retry budget after a valid yield, then aborts", async () => {
			const tool = makeTool();
			for (let attempt = 1; attempt <= 2; attempt++) {
				await expect(tool.execute("call-empty", {} as never)).rejects.toThrow(EMPTY_GUIDANCE);
			}
			const valid = await tool.execute("call-valid-reset", { data: { ok: true } } as never);
			expect(valid.details).toEqual({ data: { ok: true }, status: "success", error: undefined });
			for (let attempt = 1; attempt <= 3; attempt++) {
				await expect(tool.execute("call-empty", {} as never)).rejects.toThrow(EMPTY_GUIDANCE);
			}
			const abortResult = await tool.execute("call-empty-abort", {} as never);
			expect(abortResult.details).toMatchObject({ status: "aborted", data: undefined });
			expect(String(abortResult.details?.error)).toContain("retrying forever");
			expect(abortResult.content).toEqual([{ type: "text", text: expect.stringContaining("Task aborted") }]);
		});

		it("rejects a data-less finalize when a complete result came after the only sections", async () => {
			const tool = makeTool(FINDINGS_SCHEMA);
			await tool.execute("call-section", { type: ["findings"], data: "one finding" });
			await tool.execute("call-complete", { data: { findings: ["complete"] } });
			// S0 was submitted, but before the complete result that replaced it.
			await expect(tool.execute("call-finalize", { type: "result" })).rejects.toThrow(
				"only finalizes sections submitted since the last complete result, and none were submitted since. Send the result in `data`.",
			);
			await tool.execute("call-later-section", { type: ["findings"], data: "later" });
			const finalize = await tool.execute("call-finalize-later", { type: "result" });
			expect(finalize.details?.status).toBe("success");
		});

		it.each(["result", ["result"]])("accepts a data-less finalize %j after incremental sections", async type => {
			const tool = makeTool(FINDINGS_SCHEMA);
			await expect(
				tool.execute("call-whole-array", { type: ["findings"], data: ["one", "two"] } as never),
			).rejects.toThrow("Send one element per call.");
			const section = await tool.execute("call-section", { type: ["findings"], data: "one finding" } as never);
			expect(section.details?.status).toBe("success");
			const finalize = await tool.execute("call-finalize", { type } as never);
			expect(finalize.details).toEqual({ data: undefined, status: "success", error: undefined, type: "result" });
		});
	});

	describe("incremental sections", () => {
		it.each([
			["no schema", undefined, ["notes", "plan"]],
			[
				"a full schema the section cannot satisfy",
				{
					type: "object",
					properties: { overall_correctness: { type: "string" }, confidence: { type: "number" } },
					required: ["overall_correctness", "confidence"],
				},
				["findings"],
			],
			[
				"an open schema with an invented label",
				{ type: "object", additionalProperties: true, properties: { verdict: { type: "string" } } },
				["scratchpad"],
			],
			[
				"a oneOf with an open variant",
				{ oneOf: [CLOSED_ISSUE_SCHEMA, { type: "object", properties: { notes: { type: "string" } } }] },
				["findings"],
			],
		])("accepts unconstrained sections under %s", async (_name, schema, type) => {
			const result = await makeTool(schema).execute("call-section", { type, data: { title: "bug", n: 3 } } as never);
			expect(result.details).toEqual({ data: { title: "bug", n: 3 }, status: "success", error: undefined, type });
		});

		it("validates array-typed labels against the element schema", async () => {
			const tool = makeTool(REVIEW_SCHEMA);
			const accepted = await tool.execute("call-ok", {
				type: ["findings"],
				data: { title: "bug", body: "x" },
			} as never);
			expect(accepted.details?.data).toEqual({ title: "bug", body: "x" });
			await expect(
				tool.execute("call-missing", { type: ["findings"], data: { title: "only-title" } } as never),
			).rejects.toThrow(/Section "findings" does not match schema.*body/);
		});

		it("validates per-label sub-schemas with retry feedback and resets the budget after a valid section (#3870)", async () => {
			const tool = makeTool(REVIEW_SCHEMA);
			const finding = { title: "bug", body: "details" };
			const prose = tool.execute("call-bad-1", { type: ["findings"], data: "just text" } as never);
			await expect(prose).rejects.toThrow(/Section "findings" does not match schema.*2 retry attempt\(s\) remain/);
			await expect(prose).rejects.not.toThrow(/JSON string/);
			await expect(
				tool.execute("call-bad-2", { type: ["findings"], data: JSON.stringify({ findings: [finding] }) } as never),
			).rejects.toThrow(/1 retry attempt\(s\) remain/);
			const ok = await tool.execute("call-good", { type: ["findings"], data: finding } as never);
			expect(ok.details?.data).toEqual(finding);

			const verdicts = ["Correct", "correct.", "approved"];
			await expectRetryLadder(
				attempt =>
					tool.execute("call-verdict", { type: ["overall_correctness"], data: verdicts[attempt - 1] } as never),
				'Section "overall_correctness" does not match schema',
			);
			const override = await tool.execute("call-v4", { type: ["overall_correctness"], data: "nope" } as never);
			expect(override.details?.schemaOverridden).toBe(true);
			expect(override.content).toEqual(OVERRIDDEN_CONTENT);
		});

		it.each([
			[
				"a closed JTD schema",
				{
					properties: { issue_key: { type: "string" }, verdict: { enum: ["clean", "blockers"] } },
					optionalProperties: {
						blockers: { elements: { properties: { title: { type: "string" } } } },
						non_blocking_notes: { elements: { type: "string" } },
					},
				},
				'"issue_key", "verdict", "blockers", "non_blocking_notes"',
			],
			[
				"a root $ref into $defs",
				{ $ref: "#/$defs/Closed", $defs: { Closed: CLOSED_ISSUE_SCHEMA } },
				'"issue_key", "verdict"',
			],
			["an allOf with a closed member", { allOf: [CLOSED_ISSUE_SCHEMA] }, '"issue_key", "verdict"'],
			[
				"a JTD discriminator",
				{
					discriminator: "verdict",
					mapping: {
						clean: { properties: { issue_key: { type: "string" } } },
						blockers: {
							properties: { issue_key: { type: "string" } },
							optionalProperties: { blockers: { elements: { properties: { title: { type: "string" } } } } },
						},
					},
				},
				'"issue_key", "verdict", "blockers"',
			],
		])("rejects unknown labels under %s without consuming retries (#3927)", async (_name, schema, labels) => {
			const tool = makeTool(schema);
			// Four rejections: a consumed retry budget would have accepted the fourth as an override.
			for (let attempt = 1; attempt <= 4; attempt++) {
				await expect(
					tool.execute("call-stale", { type: ["findings"], data: { title: "finding" } } as never),
				).rejects.toThrow(
					`Section "findings" uses unknown incremental yield label(s): "findings". Resubmit with one of the schema's labels: ${labels}.`,
				);
			}
		});

		it("accepts labels declared by only one discriminator variant, and the tag itself", async () => {
			const tool = makeTool({
				discriminator: "verdict",
				mapping: {
					clean: { properties: { issue_key: { type: "string" } } },
					blockers: {
						optionalProperties: { blockers: { elements: { properties: { title: { type: "string" } } } } },
					},
				},
			});
			const variant = await tool.execute("call-variant", { type: ["blockers"], data: { title: "b" } } as never);
			expect(variant.details?.data).toEqual({ title: "b" });
			const tag = await tool.execute("call-tag", { type: ["verdict"], data: "blockers" } as never);
			expect(tag.details?.data).toBe("blockers");
		});

		it("accepts schema-declared closed labels without concrete per-section validators", async () => {
			const booleanLabel = makeTool({ type: "object", properties: { notes: true }, additionalProperties: false });
			const known = await booleanLabel.execute("call-boolean", { type: ["notes"], data: "plain text" } as never);
			expect(known.details?.data).toBe("plain text");

			const patternLabel = makeTool({
				type: "object",
				patternProperties: { "^section_[a-z]+$": { type: "object", additionalProperties: true } },
				additionalProperties: false,
			});
			const pattern = await patternLabel.execute("call-pattern", {
				type: ["section_alpha"],
				data: { ok: true },
			} as never);
			expect(pattern.details?.data).toEqual({ ok: true });
			await expect(
				patternLabel.execute("call-miss", { type: ["findings"], data: { title: "x" } } as never),
			).rejects.toThrow(/unknown incremental yield label/);
		});

		it("detects array-valued labels when the closed caller schema is a root $ref", () => {
			const shapes = yieldSectionShapes({
				$ref: "#/$defs/Closed",
				$defs: {
					Closed: {
						type: "object",
						properties: { blockers: { type: "array", items: { type: "object" } } },
						additionalProperties: false,
					},
				},
			});
			expect(shapes.get("blockers")).toBe("array");
		});

		it("recovers double-encoded JSON primitives only when raw validation fails", async () => {
			const tool = makeTool({
				properties: {
					overall_correctness: { enum: ["correct", "incorrect"] },
					verdict_count: { type: "number" },
					explanation: { type: "string" },
				},
			});
			const run = (label: string, data: string) => tool.execute("call-prim", { type: [label], data } as never);
			expect((await run("overall_correctness", '"correct"')).details?.data).toBe("correct");
			expect((await run("verdict_count", "42")).details?.data).toBe(42);
			// A raw-valid string that also parses as JSON is kept as-is.
			expect((await run("explanation", "42")).details?.data).toBe("42");
			// Decoded-but-invalid and decoded `null` stay rejected (null would read as missing data).
			for (const data of ['"still-wrong"', "null"]) {
				await expect(run("overall_correctness", data)).rejects.toThrow(
					/Section "overall_correctness" does not match schema/,
				);
			}
		});

		it("reports decoded nested constraints for incremental section payloads", async () => {
			const tool = makeTool({
				type: "object",
				properties: {
					findings: {
						type: "array",
						items: {
							type: "object",
							properties: {
								review: { type: "object", properties: { summary: { type: "string", maxLength: 3 } } },
							},
						},
					},
				},
			});
			const invalid = tool.execute("call-decoded", {
				type: ["findings"],
				data: JSON.stringify({ review: { summary: "four" } }),
			});
			await expect(invalid).rejects.toThrow(
				/Section "findings" does not match schema: review\/summary: must be at most 3 characters/,
			);
			await expect(invalid).rejects.toThrow(/`data`.*decoded value.*not a JSON string/);
		});

		it("reports malformed JSON-string sections without treating an invalid prefix as a complete array", async () => {
			const tool = makeTool({
				type: "object",
				properties: { rows: { type: "array", items: { type: "array", items: { type: "number" } } } },
			});
			const submission = tool.execute("call-malformed-section", { type: ["rows"], data: " [1,]]" });
			await expect(submission).rejects.toThrow(
				/Section "rows" does not match schema.*`data` is a string of malformed JSON: JSON Parse error/,
			);
			await expect(submission).rejects.toThrow(/Send `data` as the array itself/);
			await expect(submission).rejects.not.toThrow(/but more follow/);
		});

		it("keeps a string section's own violations when its text happens to parse as JSON", async () => {
			const tool = makeTool({
				type: "object",
				properties: { notes: { type: "array", items: { type: "string", maxLength: 5 } } },
			});
			const invalid = tool.execute("call-json-note", { type: ["notes"], data: "[1,2,3]" });
			await expect(invalid).rejects.toThrow(/Section "notes" does not match schema: must be at most 5 characters/);
			await expect(invalid).rejects.not.toThrow(/decoded value/);
		});
	});

	describe("parameter schema", () => {
		it("exposes typed last-turn mode in the argument schema", () => {
			const tool = makeTool();
			const typeSchema = toRecord(toRecord(toRecord(tool.parameters).properties).type);
			const variants = Array.isArray(typeSchema.anyOf) ? typeSchema.anyOf.map(toRecord) : [];
			expect(variants.map(variant => variant.type)).toEqual(["string", "array"]);
			expect(variants[1]?.minItems).toBe(1);
			expect(toRecord(variants[1]?.items).type).toBe("string");
			// The untyped empty-result case is rejected by execute(), not by a top-level schema combinator.
			expect(validateArgs(tool, { type: "summary" })).toEqual({ type: "summary" });
		});

		it("expands strict, Codex-valid section variants with nullable optional arguments", () => {
			const tool = makeTool(REVIEW_SCHEMA);
			expect(tool.strict).toBe(true);
			for (const args of [
				{ type: ["findings"], data: { title: "t", body: "b" } },
				{ type: ["overall_correctness"], data: "incorrect" },
				{ data: { overall_correctness: "incorrect", explanation: "x", confidence: 0.5 } },
			]) {
				expect(validateArgs(tool, args)).toMatchObject(args);
			}

			const converted = toCodex(tool);
			expect(converted.strict).toBe(true);
			expect(converted.parameters.type).toBe("object");
			for (const combinator of COMBINATORS) expect(converted.parameters[combinator]).toBeUndefined();
			const props = toRecord(converted.parameters.properties);
			for (const name of ["type", "data", "error"]) {
				const prop = toRecord(props[name]);
				const variants = Array.isArray(prop.anyOf) ? prop.anyOf.map(toRecord) : [];
				expect(variants.some(variant => variant.type === "null")).toBe(true);
			}
		});

		it("emits no itemless arrays to Codex for an output schema array without items", () => {
			const tool = makeTool({
				type: "object",
				properties: { listeners: { type: "array" } },
				required: ["listeners"],
				additionalProperties: false,
			});
			const converted = toCodex(tool);
			expect(converted.strict).toBeUndefined();
			const itemless: unknown[] = [];
			const visit = (node: unknown): void => {
				if (Array.isArray(node)) return node.forEach(visit);
				if (node === null || typeof node !== "object") return;
				const record = node as Record<string, unknown>;
				const isArray = record.type === "array" || (Array.isArray(record.type) && record.type.includes("array"));
				if (isArray && !Object.hasOwn(record, "items")) itemless.push(record);
				Object.values(record).forEach(visit);
			};
			visit(converted.parameters);
			expect(itemless).toEqual([]);
		});

		it("normalizes object/null type arrays into strict-compatible data variants", () => {
			const tool = makeTool({
				type: ["object", "null"],
				properties: { name: { type: "string" } },
				required: ["name"],
			});
			expect(tool.strict).toBe(true);
			const variants = (getDataSchema(tool).anyOf ?? []) as Array<Record<string, unknown>>;
			expect(variants.find(variant => variant.type === "object")).toMatchObject({
				properties: { name: { type: "string" } },
				required: ["name"],
			});
			expect(variants.find(variant => variant.type === "null")).toEqual({ type: "null" });
		});

		it("converts mixed JTD and JSON Schema output definitions into provider-valid schemas", async () => {
			const tool = makeTool({
				type: "object",
				properties: { results: { type: "array", elements: { properties: { issue: { type: "int32" } } } } },
				required: ["results"],
			});
			const dataUnion = getDataSchema(tool);
			// `data` is a section-variant union; the full-output object is the first branch.
			const dataSchema = toRecord(Array.isArray(dataUnion.anyOf) ? dataUnion.anyOf[0] : dataUnion);
			const resultsSchema = toRecord(toRecord(dataSchema.properties).results);
			expect(resultsSchema.type).toBe("array");
			expect(resultsSchema.elements).toBeUndefined();
			expect(toRecord(toRecord(toRecord(resultsSchema.items).properties).issue).type).toBe("integer");

			const valid = await tool.execute("call-valid", { data: { results: [{ issue: 185 }] } } as never);
			expect(valid.details?.status).toBe("success");
			await expect(tool.execute("call-invalid", { data: { results: [{ issue: "185" }] } } as never)).rejects.toThrow(
				"Output does not match schema",
			);
		});

		const circularSchema: Record<string, unknown> = { type: "object" };
		circularSchema.self = circularSchema;
		const deepSchema: Record<string, unknown> = { type: "object", properties: { value: { type: "string" } } };
		let deepRoot = deepSchema;
		for (let i = 0; i < 20_000; i++)
			deepRoot = { type: "object", properties: { next: deepRoot }, required: ["next"] };

		it.each([
			["null", null, {}],
			["true", true, { type: undefined }],
			["a loose object", { type: "object", additionalProperties: true }, { additionalProperties: true }],
			["a required-only object", { type: "object", required: ["data"] }, {}],
			[
				"an invalid type",
				{ type: "object", properties: { value: { type: "not-a-real-type" } }, required: ["value"] },
				{ type: "object", properties: undefined },
			],
			["a circular schema", circularSchema, { type: "object" }],
			["a deeply nested schema", deepRoot, { type: "object" }],
			[
				"an unresolved external $ref",
				{ type: "object", properties: { item: { $ref: "https://example.com/missing.json" } }, required: ["item"] },
				{},
			],
			["an array", [], {}],
			["a number", 123, {}],
			["false", false, {}],
		])("falls back to non-strict unconstrained data for %s", async (_name, schema, expected) => {
			const tool = makeTool(schema);
			expect(tool.strict).toBe(false);
			const dataSchema = getDataSchema(tool);
			const expectedFields: Record<string, unknown> = expected;
			for (const key in expectedFields) expect(dataSchema[key]).toEqual(expectedFields[key]);
			const data = { data: 1, value: 123, item: { whatever: true }, nested: { ok: true } };
			const result = await tool.execute("call-loose", { data } as never);
			expect(result.details).toEqual({ data, status: "success", error: undefined });
		});

		it("accepts primitive and array data when outputSchema is true", async () => {
			const tool = makeTool(true);
			for (const data of [42, ["ok", 1, false]]) {
				const result = await tool.execute("call-true", { data } as never);
				expect(result.details).toEqual({ data, status: "success", error: undefined });
			}
		});

		it("does not treat literal $ref fields inside enum values as schema references", async () => {
			// Object-valued enums force non-strict mode; the literal `$ref` must stay opaque data.
			const tool = makeTool({ enum: [{ $ref: "literal" }] });
			expect(tool.strict).toBe(false);
			const result = await tool.execute("call-literal", { data: { $ref: "literal" } } as never);
			expect(result.details?.data).toEqual({ $ref: "literal" });
			await expect(tool.execute("call-other", { data: { $ref: "different" } } as never)).rejects.toThrow(
				"Output does not match schema",
			);
		});
	});

	describe("strict null normalization", () => {
		it("omits nested null optionals while retaining explicit nullable values", async () => {
			const tool = makeTool({
				properties: {
					status: { type: "string" },
					steps: {
						elements: {
							properties: { name: { type: "string" } },
							optionalProperties: {
								blocker: { type: "string" },
								blocker_details: { type: "string", nullable: true },
							},
						},
					},
				},
				optionalProperties: { landing_receipt: { type: "string" } },
			});
			const result = await tool.execute("call-nested", {
				data: {
					status: "done",
					steps: [{ name: "completed", blocker: null, blocker_details: null }],
					landing_receipt: null,
				},
				error: null,
			});
			expect(result.details?.data).toEqual({
				status: "done",
				steps: [{ name: "completed", blocker_details: null }],
			});
			await expect(
				tool.execute("call-required-null", { data: { status: null, steps: [{ name: "completed" }] } }),
			).rejects.toThrow(/status: expected string, received null/);
		});

		it("omits optional nulls in prefixItems and trailing items without changing required fields", async () => {
			const entry = (required: string) => ({
				type: "object",
				properties: { [required]: { type: "string" }, note: { type: "string" } },
				required: [required],
				additionalProperties: false,
			});
			const tool = makeTool({
				type: "object",
				properties: {
					tuple: { type: "array", prefixItems: [entry("id")], items: entry("label"), minItems: 2, maxItems: 2 },
				},
				required: ["tuple"],
				additionalProperties: false,
			});
			expect(tool.strict).toBe(true);
			const result = await tool.execute("call-tuple", {
				data: {
					tuple: [
						{ id: "done", note: null },
						{ label: "next", note: null },
					],
				},
			});
			expect(result.details?.data).toEqual({ tuple: [{ id: "done" }, { label: "next" }] });
			await expect(
				tool.execute("call-tuple-required", { data: { tuple: [{ id: null }, { label: "next" }] } }),
			).rejects.toThrow(/tuple\/0\/id: expected string, received null/);
		});

		it("normalizes optional nulls inside JTD discriminator variants", async () => {
			const tool = makeTool({
				discriminator: "kind",
				mapping: {
					done: {
						properties: { status: { type: "string" } },
						optionalProperties: { blocker: { type: "string" } },
					},
					blocked: { properties: { reason: { type: "string" } } },
				},
			});
			const result = await tool.execute("call-variant", {
				data: { kind: "done", status: "complete", blocker: null },
			});
			expect(result.details?.data).toEqual({ kind: "done", status: "complete" });
		});
	});

	describe("schema retries", () => {
		it("validates against the original schema, retries, overrides, and keeps structural errors", async () => {
			const tool = makeTool(TOKEN_SCHEMA);
			// Provider-facing parameters drop constraints like minLength; runtime validation keeps them.
			expect(toRecord(toRecord(getDataSchema(tool).properties).token).minLength).toBeUndefined();
			for (const token of ["abcd", "abcde"]) {
				const valid = await tool.execute("call-valid", { data: { token } } as never);
				expect(valid.content).toEqual([{ type: "text", text: "Result submitted." }]);
			}
			// Valid submissions did not consume the budget.
			await expectRetryLadder(
				() => tool.execute("call-short", { data: { token: "ab" } } as never),
				/Output does not match schema.*constraint is dropped/s,
			);
			const override = await tool.execute("call-override", { data: { token: "ab" } } as never);
			expect(override.details).toEqual({
				data: { token: "ab" },
				status: "success",
				error: undefined,
				schemaOverridden: true,
			});
			expect(override.content).toEqual(OVERRIDDEN_CONTENT);
			await expect(tool.execute("call-missing", {} as never)).rejects.toThrow(
				"yield must contain either `data` or `error`",
			);
		});

		it("tells a strict run that a terminal yield past its schema retries fails the run, with no replacement offered", async () => {
			const tool = makeTool(TOKEN_SCHEMA, { outputSchemaMode: "strict" });
			await expectRetryLadder(
				() => tool.execute("call-short", { data: { token: "ab" } }),
				/run is set to fail with a schema violation/,
			);
			const recorded = await tool.execute("call-over", { data: { token: "ab" } });
			expect(recorded.details).toMatchObject({ data: { token: "ab" }, status: "success", schemaOverridden: true });
			const text = recorded.content[0]?.type === "text" ? recorded.content[0].text : "";
			expect(text).toMatch(/fails the schema/);
			expect(text).toMatch(/run fails with a schema violation/);
			expect(text).not.toMatch(/replace/);
		});

		it("offers a strict incremental section a replacement while the run continues", async () => {
			const tool = makeTool(TOKEN_SCHEMA, { outputSchemaMode: "strict" });
			const section = () => tool.execute("call-section", { type: ["token"], data: "ab" });
			for (let attempt = 0; attempt < 3; attempt++) await expect(section()).rejects.toThrow("does not match schema");
			const recorded = await section();
			const text = recorded.content[0]?.type === "text" ? recorded.content[0].text : "";
			expect(text).toMatch(/fails the schema/);
			expect(text).toMatch(/later `yield` replaces it/);
			expect(text).toMatch(/whole result in `data`/);
			expect(text).toMatch(/single-value field/);
			expect(text).toMatch(/run fails with a schema violation/);
		});

		it("inlines $defs/$ref output schemas and still validates the original at runtime", async () => {
			const tool = makeTool({
				$defs: {
					A: {
						type: "object",
						properties: { kind: { const: "A" }, token: { type: "string", minLength: 10 } },
						required: ["kind", "token"],
						additionalProperties: false,
					},
				},
				anyOf: [
					{ $ref: "#/$defs/A" },
					{
						type: "object",
						properties: { kind: { const: "B" }, n: { type: "integer" } },
						required: ["kind", "n"],
						additionalProperties: false,
					},
				],
			});
			expect(toRecord(tool.parameters).$defs).toBeUndefined();
			const variants = (getDataSchema(tool).anyOf ?? []) as Array<Record<string, unknown>>;
			expect(variants[0]?.$ref).toBeUndefined();
			expect(toRecord(variants[0]?.properties).kind).toEqual(expect.anything());

			const args = validateArgs(tool, { data: { kind: "A", token: "x" } });
			await expectRetryLadder(() => tool.execute("call-ref", args as never), "Output does not match schema");
			const override = await tool.execute("call-ref-override", args as never);
			expect(override.content).toEqual(OVERRIDDEN_CONTENT);
		});

		it("rejects nested-array shape mismatches with a retry hint (scout-style JTD)", async () => {
			const tool = makeTool({
				properties: {
					summary: { type: "string" },
					files: { elements: { properties: { path: { type: "string" }, description: { type: "string" } } } },
				},
			});
			const data = { summary: "analysis", files: [{ ref: "finding.md", surface: "gossip" }] };
			await expectRetryLadder(
				() => tool.execute("call-scout", { data } as never),
				/files\/0\/path: is required.*Call yield again with the corrected shape/,
			);
		});

		it("reports the decoded summary limit without changing the schema retry budget", async () => {
			const tool = makeTool({
				type: "object",
				properties: { summary: { type: "string", maxLength: 1200 } },
				required: ["summary"],
			});
			const data = JSON.stringify({ summary: "x".repeat(1228) });
			await expectRetryLadder(async () => {
				const submission = tool.execute("call-decoded-summary", { data });
				await expect(submission).rejects.toThrow(/`data`.*decoded value.*not a JSON string/);
				return submission;
			}, /Output does not match schema: summary: must be at most 1200 characters/);
			const overridden = await tool.execute("call-override", { data });
			expect(overridden.details).toMatchObject({ data, status: "success", schemaOverridden: true });
			expect(overridden.content).toEqual(OVERRIDDEN_CONTENT);
		});
	});
});

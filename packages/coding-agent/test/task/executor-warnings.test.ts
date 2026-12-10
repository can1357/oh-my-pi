import { describe, expect, it } from "bun:test";
import {
	type FinalizeSubprocessOutputArgs,
	finalizeSubprocessOutput,
	SUBAGENT_WARNING_MISSING_YIELD,
	SUBAGENT_WARNING_NULL_YIELD,
	SUBAGENT_WARNING_SCHEMA_OVERRIDDEN,
} from "@oh-my-pi/pi-coding-agent/task/executor";

function finalize(overrides: Partial<FinalizeSubprocessOutputArgs>) {
	return finalizeSubprocessOutput({
		rawOutput: "",
		exitCode: 0,
		stderr: "",
		doneAborted: false,
		signalAborted: false,
		yieldItems: undefined,
		outputSchema: undefined,
		...overrides,
	});
}

const requiredOk = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
const output = (overrides: Partial<FinalizeSubprocessOutputArgs>) => JSON.parse(finalize(overrides).rawOutput);

describe("subagent warning injection", () => {
	it("warns on a data-less success yield and fails it only under a strict schema", () => {
		const nullYield = { rawOutput: "partial output", yieldItems: [{ status: "success" as const }] };
		const plain = finalize(nullYield);
		expect(plain.rawOutput).toBe(`${SUBAGENT_WARNING_NULL_YIELD}\n\npartial output`);
		expect(plain.hasYield).toBe(true);

		const schema = { type: "object", properties: { count: { type: "number" } }, required: ["count"] };
		const strict = finalize({
			...nullYield,
			outputSchema: schema,
			outputSchemaSource: "caller",
			outputSchemaMode: "strict",
		});
		expect(strict.structuredOutput).toMatchObject({ status: "invalid", error: SUBAGENT_WARNING_NULL_YIELD });
		expect(strict.structuredOutput?.data).toBeUndefined();
		// Strict mode promises a schema violation fails the run (PR #10625 review).
		expect(strict.exitCode).not.toBe(0);

		const permissive = finalize({
			...nullYield,
			outputSchema: schema,
			outputSchemaSource: "caller",
			outputSchemaMode: "permissive",
		});
		expect(permissive.structuredOutput?.status).toBe("invalid");
		expect(permissive.exitCode).toBe(0);
	});

	it.each([
		[
			"warns when a schema-bearing run exits cleanly without yield",
			"",
			{ properties: { ok: { type: "boolean" } } },
			SUBAGENT_WARNING_MISSING_YIELD,
		],
		[
			"prefixes the warning on stop outputs",
			"agent stopped after writing analysis",
			requiredOk,
			`${SUBAGENT_WARNING_MISSING_YIELD}\n\nagent stopped after writing analysis`,
		],
		["recovers a fallback completion without warning", '{"data":{"ok":true}}', requiredOk, '{\n  "ok": true\n}'],
		["keeps plain text without a schema", "plain text notes", undefined, "plain text notes"],
	])("missing yield: %s", (_name, rawOutput, outputSchema, expected) => {
		const result = finalize({ rawOutput, outputSchema });
		expect(result.rawOutput).toBe(expected);
		expect(result.hasYield).toBe(false);
	});

	it("does not inject missing-submit warning when execution exits non-zero", () => {
		const result = finalize({
			exitCode: 1,
			stderr: "subagent terminated",
			doneAborted: true,
			outputSchema: requiredOk,
		});
		expect(result).toMatchObject({ rawOutput: "", stderr: "subagent terminated", exitCode: 1 });
	});

	it("normalizes explicit aborted yield into aborted payload", () => {
		const result = finalize({
			rawOutput: "partial output",
			exitCode: 1,
			stderr: "old error",
			yieldItems: [{ status: "aborted", error: "blocked by permissions" }],
		});

		expect(result).toMatchObject({ abortedViaYield: true, exitCode: 0, stderr: "blocked by permissions" });
		expect(result.rawOutput).toContain('"aborted": true');
		expect(result.rawOutput).toContain('"blocked by permissions"');
	});

	it("accepts successful yield data without warning", () => {
		const result = finalize({
			rawOutput: "should be replaced",
			yieldItems: [{ status: "success", data: { ok: true } }],
		});
		expect(result).toMatchObject({ rawOutput: '{\n  "ok": true\n}', exitCode: 0, stderr: "" });
	});

	it("delivers normalized strict-mode optionals from assembled yields, but keeps permissive nulls invalid", () => {
		const args: Partial<FinalizeSubprocessOutputArgs> = {
			yieldItems: [{ status: "success", data: { status: "done", detail: { blocker: null } } }],
			outputSchema: {
				properties: { status: { type: "string" }, detail: { optionalProperties: { blocker: { type: "string" } } } },
			},
			outputSchemaSource: "caller",
		};
		const strict = finalize({ ...args, outputSchemaMode: "strict" });
		expect(strict.exitCode).toBe(0);
		expect(strict.structuredOutput).toMatchObject({ status: "valid", data: { status: "done", detail: {} } });

		const permissive = finalize({ ...args, outputSchemaMode: "permissive" });
		expect(permissive.exitCode).toBe(1);
		expect(permissive.structuredOutput?.status).toBe("invalid");
	});

	it("honors a schemaOverridden yield and surfaces its data with a warning, unless strict", () => {
		// Reports #2, #8, #11, #16, #17, #20: a reviewer accepted after exhausting its schema retries
		// must not have its output swapped for a post-mortem `schema_violation` blob.
		const permissive = finalize({
			yieldItems: [{ status: "success", data: { findings: [{}, {}] }, schemaOverridden: true }],
			outputSchema: {
				type: "object",
				required: ["findings"],
				properties: { findings: { type: "array", minItems: 1, items: { type: "object", required: ["severity"] } } },
			},
		});
		expect(permissive.exitCode).toBe(0);
		expect(permissive.stderr).toBe(SUBAGENT_WARNING_SCHEMA_OVERRIDDEN);
		expect(JSON.parse(permissive.rawOutput)).toEqual({ findings: [{}, {}] });

		const strict = finalize({
			yieldItems: [{ status: "success", data: { ok: "wrong" }, schemaOverridden: true }],
			outputSchema: requiredOk,
			outputSchemaMode: "strict",
			outputSchemaSource: "caller",
		});
		expect(strict.exitCode).toBe(1);
		expect(strict.stderr).toContain("schema_violation");
		expect(strict.structuredOutput).toEqual({
			source: "caller",
			mode: "strict",
			status: "invalid",
			data: { ok: "wrong" },
			error: expect.any(String),
		});
	});

	it("treats malformed output schemas as no validation instead of schema_violation", () => {
		// Report #60: the yield tool degrades an empty-string schema to a loose one and accepts the data.
		const result = finalize({
			yieldItems: [{ status: "success", data: { verdict: "looks good" } }],
			outputSchema: "",
		});

		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.rawOutput)).toEqual({ verdict: "looks good" });
		expect(result.stderr.startsWith("invalid output schema:")).toBe(true);
	});
});

describe("incremental typed yield sections", () => {
	it("assembles sections on idle, appending repeats to an array-typed key", () => {
		const result = finalize({
			yieldItems: [
				{ status: "success", type: ["summary"], data: "first" },
				{ status: "success", type: ["summary", "notes"], data: { detail: "second" } },
			],
			outputSchema: {
				type: "object",
				required: ["summary", "notes"],
				properties: {
					summary: { type: "array", minItems: 2 },
					notes: { type: "object", required: ["detail"], properties: { detail: { type: "string" } } },
				},
			},
		});

		expect(result.exitCode).toBe(0);
		expect(result.hasYield).toBe(true);
		expect(JSON.parse(result.rawOutput)).toEqual({
			summary: ["first", { detail: "second" }],
			notes: { detail: "second" },
		});
	});

	it("validates assembled typed yield data against the output schema", () => {
		const result = finalize({
			yieldItems: [{ status: "success", type: ["summary"], data: "text only" }],
			outputSchema: {
				type: "object",
				required: ["summary", "notes"],
				properties: { summary: { type: "string" }, notes: { type: "string" } },
			},
		});

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("schema_violation");
		expect(JSON.parse(result.rawOutput)).toMatchObject({ error: "schema_violation", missingRequired: ["notes"] });
	});

	it("wraps a single section of an elements-typed key in a list and keeps scalars", () => {
		const result = finalize({
			yieldItems: [
				{ status: "success", type: ["findings"], data: { title: "Handle null response" } },
				{ status: "success", type: ["explanation"], data: "One bug blocks approval." },
				{ status: "success", type: ["confidence"], data: 0.8 },
			],
			outputSchema: {
				properties: { explanation: { type: "string" }, confidence: { type: "number" } },
				optionalProperties: { findings: { elements: { properties: { title: { type: "string" } } } } },
			},
		});

		expect(result).toMatchObject({ exitCode: 0, stderr: "" });
		expect(JSON.parse(result.rawOutput)).toEqual({
			findings: [{ title: "Handle null response" }],
			explanation: "One bug blocks approval.",
			confidence: 0.8,
		});
	});

	it("keeps the latest value when a scalar section is yielded again after finalize (#13448)", () => {
		expect(
			output({
				yieldItems: [
					{ status: "success", type: ["findings"], data: { title: "first" } },
					{ status: "success", type: ["findings"], data: { title: "second" } },
					{ status: "success", type: ["explanation"], data: "Before jobs settled." },
					{ status: "success", type: "result" },
					{ status: "success", type: ["explanation"], data: "After jobs settled." },
					{ status: "success", type: "result" },
				],
				outputSchema: {
					properties: { explanation: { type: "string" } },
					optionalProperties: { findings: { elements: { properties: { title: { type: "string" } } } } },
				},
			}),
		).toEqual({ findings: [{ title: "first" }, { title: "second" }], explanation: "After jobs settled." });
	});

	it("keeps the latest scalar section when properties live in JTD discriminator variants", () => {
		// A discriminator compiles to a root `oneOf`; shapes must come from the variants.
		expect(
			output({
				yieldItems: [
					{ status: "success", type: ["kind"], data: "review" },
					{ status: "success", type: ["verdict"], data: "draft" },
					{ status: "success", type: ["notes"], data: "only note" },
					{ status: "success", type: ["verdict"], data: "final" },
					{ status: "success", type: "result" },
				],
				outputSchema: {
					discriminator: "kind",
					mapping: {
						review: { properties: { verdict: { type: "string" }, notes: { elements: { type: "string" } } } },
						skip: { properties: { verdict: { type: "string" } } },
					},
				},
			}),
		).toEqual({ kind: "review", verdict: "final", notes: ["only note"] });
	});

	it("clears a discarded scalar override after a valid replacement", () => {
		const result = finalize({
			outputSchemaMode: "strict",
			outputSchemaSource: "caller",
			outputSchema: { type: "object", required: ["explanation"], properties: { explanation: { type: "string" } } },
			yieldItems: [
				{ status: "success", type: ["explanation"], data: 42, schemaOverridden: true },
				{ status: "success", type: "result" },
				{ status: "success", type: ["explanation"], data: "Corrected after jobs settled." },
				{ status: "success", type: "result" },
			],
		});

		expect(result).toMatchObject({ exitCode: 0, stderr: "" });
		expect(result.structuredOutput).toEqual({
			source: "caller",
			mode: "strict",
			status: "valid",
			data: { explanation: "Corrected after jobs settled." },
		});
	});

	it("keeps accumulated sections when a data-less terminal yield finalizes", () => {
		expect(
			output({
				yieldItems: [
					{ status: "success", type: ["summary"], data: "first" },
					{ status: "success", type: "final" },
				],
			}),
		).toEqual({ summary: "first" });
	});

	it("can finalize the same array-valued sections again without duplicating items", () => {
		const yieldItems: FinalizeSubprocessOutputArgs["yieldItems"] = [
			{ status: "success", type: ["notes"], data: ["first"] },
			{ status: "success", type: ["notes"], data: "second" },
			{ status: "success", type: "result" },
		];

		expect(output({ yieldItems })).toEqual({ notes: ["first", "second"] });
		expect(output({ yieldItems })).toEqual({ notes: ["first", "second"] });
	});

	it("finalizes a string-typed terminal yield that carries data as the top-level result", () => {
		// Regression: a `type: "result"` finalize was nested as a section labeled "result" (schema_violation).
		const data = { summary: "did it", filesChanged: ["a.ts"] };
		const result = finalize({
			yieldItems: [{ status: "success", type: "result", data }],
			outputSchema: { properties: { summary: { type: "string" }, filesChanged: { elements: { type: "string" } } } },
		});

		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.rawOutput)).toEqual(data);
	});
});

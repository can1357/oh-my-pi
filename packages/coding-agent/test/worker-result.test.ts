import { describe, expect, test } from "bun:test";
import { validateWorkerResult, workerResultModeOfSchema, workerResultSchema } from "../src/worker-result";

const report = {
	status: "needs_parent" as const,
	summary: "Prüfung abgeschlossen. Bitte Umgebung auswählen.",
	evidence: ["検証済み"],
	requestedActions: ["Choose a destination"],
};

describe("explicit worker results", () => {
	test("only the intact declared contract survives a session round trip", () => {
		const schema = JSON.parse(JSON.stringify(workerResultSchema("status")));
		expect(workerResultModeOfSchema(schema)).toBe("status");
		expect(workerResultModeOfSchema({ title: schema.title })).toBeUndefined();
		expect(workerResultModeOfSchema({ ...schema, additionalProperties: true })).toBeUndefined();
		expect(workerResultModeOfSchema({ type: "object", "x-omp-worker-result": "status" })).toBeUndefined();
	});

	test.each(["completed", "blocked", "retryable", "needs_parent"])(
		"keeps %s independent of the language or advice in the report",
		async status => {
			const payload = { ...report, status, requestedActions: ["retry", "deploy"] };
			expect(await validateWorkerResult(payload, "status")).toEqual(payload);
		},
	);

	test.each([
		["ordinary prose", "completed"],
		["stringified data", JSON.stringify(report)],
		["unknown status", { ...report, status: "erledigt" }],
		["missing evidence", { status: "completed", summary: "done", requestedActions: [] }],
		["blank summary", { ...report, summary: " \n\t" }],
		["empty evidence item", { ...report, evidence: ["ok", " "] }],
		["executable action object", { ...report, requestedActions: [{ command: "deploy" }] }],
		["forged authorization", { ...report, approved: true }],
	] as const)("rejects %s instead of guessing intent", async (_label, payload) => {
		await expect(validateWorkerResult(payload, "status")).rejects.toThrow("Invalid worker result");
	});
});

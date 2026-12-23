import { describe, expect, test } from "bun:test";
import { convertTools } from "@oh-my-pi/pi-ai/providers/google-shared";
import { Settings } from "../src/config/settings";
import { buildOutputValidator } from "../src/tools/output-schema-validator";
import { YieldTool } from "../src/tools/yield";
import { validateWorkerResult, workerResultSchema } from "../src/worker-result";

const report = {
	status: "needs_parent" as const,
	summary: "Prüfung abgeschlossen. Bitte Umgebung auswählen.",
	evidence: ["検証済み"],
	requestedActions: ["Choose a destination"],
};

describe("explicit worker results", () => {
	test("the schema the child sees enforces the same contract as the report parser", async () => {
		const { validator } = buildOutputValidator(workerResultSchema("status"));
		for (const payload of [
			report,
			{ ...report, summary: " " },
			{ ...report, approved: true },
			{ status: "blocked" },
		]) {
			const accepted = await validateWorkerResult(payload, "status").then(
				() => true,
				() => false,
			);
			expect(validator?.validate(payload).success).toBe(accepted);
		}
	});

	test("the yield tool sends providers the report shape without omp's internal marker", () => {
		const tool = new YieldTool({
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			outputSchema: workerResultSchema("status"),
			outputSchemaMode: "strict",
		});
		// Google rejects the whole request for a field name it does not know.
		const google = JSON.stringify(convertTools([tool]));
		expect(google).toContain("requestedActions");
		expect(google).not.toContain("x-omp-worker-result");
		expect(JSON.stringify(tool.parameters)).not.toContain("x-omp-worker-result");
	});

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

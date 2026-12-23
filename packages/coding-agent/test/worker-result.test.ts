import { afterEach, describe, expect, test, vi } from "bun:test";
import { convertTools } from "@oh-my-pi/pi-ai/providers/google-shared";
import { Settings } from "../src/config/settings";
import * as leanProof from "../src/lean-proof";
import { buildOutputValidator } from "../src/tools/output-schema-validator";
import { YieldTool } from "../src/tools/yield";
import {
	resolveWorkerResultRequest,
	validateWorkerResult,
	type WorkerResultContract,
	workerResultContractOfSpawn,
	workerResultInstructions,
	workerResultSchema,
} from "../src/worker-result";

const STATUS: WorkerResultContract = { mode: "status" };
const STATEMENT = "∀ n : Nat, n + 0 = n";
const LEAN: WorkerResultContract = { mode: "lean4", statement: STATEMENT };

const report = {
	status: "needs_parent" as const,
	summary: "Prüfung abgeschlossen. Bitte Umgebung auswählen.",
	evidence: ["検証済み"],
	requestedActions: ["Choose a destination"],
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("explicit worker results", () => {
	test.each([
		["status", STATUS],
		["lean4", LEAN],
	] as const)("the %s schema the child sees enforces the same contract as the report parser", async (_l, contract) => {
		vi.spyOn(leanProof, "checkLeanProof").mockResolvedValue(undefined);
		const { validator } = buildOutputValidator(workerResultSchema(contract));
		const done = { ...report, status: "completed" as const };
		for (const payload of [
			report,
			{ ...report, summary: " " },
			{ ...report, approved: true },
			{ status: "blocked" },
			done,
			{ ...done, leanProof: { proof: "by intro n; rfl" } },
			{ ...done, leanProof: { proof: " " } },
			{ ...report, leanProof: { proof: "trivial" } },
			{ ...done, leanProof: { statement: "True", proof: "trivial" } },
		]) {
			const accepted = await validateWorkerResult(payload, contract).then(
				() => true,
				() => false,
			);
			expect(validator?.validate(payload).success).toBe(accepted);
		}
	});

	test.each([
		["status", STATUS],
		["lean4", LEAN],
	] as const)("the yield tool sends providers the %s report shape without omp's internal marker", (_l, contract) => {
		const tool = new YieldTool({
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			outputSchema: workerResultSchema(contract),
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
		["undeclared proof", { ...report, status: "completed" as const, leanProof: { proof: "by trivial" } }],
	] as const)("rejects %s instead of guessing intent", async (_label, payload) => {
		await expect(validateWorkerResult(payload, STATUS)).rejects.toThrow("Invalid worker result");
	});
});

describe("saved worker report contracts", () => {
	test("a revived spawn settles under its intact opt-in, and an ordinary spawn under none", () => {
		const lean = JSON.parse(JSON.stringify(workerResultSchema(LEAN)));
		expect(workerResultContractOfSpawn({ lean4: STATEMENT }, lean)).toEqual(LEAN);
		expect(workerResultContractOfSpawn("status", workerResultSchema(STATUS))).toEqual(STATUS);
		expect(workerResultContractOfSpawn(undefined, { type: "object" })).toBeUndefined();
		expect(workerResultContractOfSpawn(undefined, undefined)).toBeUndefined();
	});

	test.each([
		["an edited saved statement", { lean4: "True" }, workerResultSchema(LEAN), /does not match/],
		["an edited saved schema", { lean4: STATEMENT }, { ...workerResultSchema(LEAN), title: "x" }, /does not match/],
		["a statement the screen refuses", { lean4: "True # x" }, workerResultSchema(LEAN), /invalid saved request/],
		["a report schema without its opt-in", undefined, workerResultSchema(LEAN), /without its opt-in/],
	] as const)("reports %s as damaged rather than as no contract", (_label, request, schema, message) => {
		expect(workerResultContractOfSpawn(request as never, schema)).toMatch(message);
	});
});

describe("lean4 worker results", () => {
	test("accepts only a parent statement that passes the Lean screen", () => {
		expect(resolveWorkerResultRequest({ lean4: STATEMENT })).toEqual(LEAN);
		expect(resolveWorkerResultRequest({ lean4: "True) := trivial\ntheorem x : (True" })).toMatch(/unbalanced/);
		expect(resolveWorkerResultRequest({ lean4: STATEMENT, statement: "True" })).toMatch(/use "status"/);
		expect(resolveWorkerResultRequest("lean4")).toMatch(/use "status"/);
	});

	test("tells the worker the exact statement it must prove, and a status worker nothing about proofs", () => {
		expect(workerResultInstructions(LEAN)).toContain(`\n\n${STATEMENT}\n\n`);
		expect(workerResultInstructions(STATUS)).not.toContain("leanProof");
	});

	test("checks the worker's proof against the parent's statement, never one the worker supplies", async () => {
		const check = vi.spyOn(leanProof, "checkLeanProof").mockResolvedValue(undefined);
		const done = { ...report, status: "completed" as const, leanProof: { proof: "by intro n; rfl" } };
		expect(await validateWorkerResult(done, LEAN)).toEqual(done);
		expect(check).toHaveBeenCalledWith({ statement: STATEMENT, proof: "by intro n; rfl" }, undefined);

		// A worker that tries to substitute an easier proposition is refused by the schema.
		const substituted = { ...done, leanProof: { statement: "True", proof: "trivial" } };
		await expect(validateWorkerResult(substituted, LEAN)).rejects.toThrow("Invalid worker result");
		expect(check).toHaveBeenCalledTimes(1);
	});

	test("a blocked proof task can report a blocker, but only completion can submit a proof", async () => {
		const check = vi.spyOn(leanProof, "checkLeanProof").mockResolvedValue(undefined);
		expect(await validateWorkerResult(report, LEAN)).toEqual(report);
		await expect(validateWorkerResult({ ...report, leanProof: { proof: "trivial" } }, LEAN)).rejects.toThrow(
			"Invalid worker result",
		);
		const done = { ...report, status: "completed" as const };
		await expect(validateWorkerResult(done, LEAN)).rejects.toThrow("Invalid worker result");
		await expect(validateWorkerResult({ ...done, leanProof: { proof: " " } }, LEAN)).rejects.toThrow(
			"Invalid worker result",
		);
		expect(check).not.toHaveBeenCalled();
	});

	test("a failed proof check rejects the report", async () => {
		vi.spyOn(leanProof, "checkLeanProof").mockRejectedValue(new Error("Lean proof rejected: type mismatch"));
		const done = { ...report, status: "completed" as const, leanProof: { proof: "rfl" } };
		await expect(validateWorkerResult(done, LEAN)).rejects.toThrow("type mismatch");
	});
});

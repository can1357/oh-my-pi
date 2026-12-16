import { afterEach, describe, expect, test, vi } from "bun:test";
import * as leanProof from "../src/lean-proof";
import {
	resolveWorkerResultRequest,
	validateWorkerResult,
	type WorkerResultContract,
	workerResultContractOfSchema,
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
	test("only the intact declared contract survives a session round trip", () => {
		const status = JSON.parse(JSON.stringify(workerResultSchema(STATUS)));
		expect(workerResultContractOfSchema(status)).toEqual(STATUS);
		expect(workerResultContractOfSchema({ title: status.title })).toBeUndefined();
		expect(workerResultContractOfSchema({ ...status, additionalProperties: true })).toBeUndefined();
		expect(workerResultContractOfSchema({ type: "object", "x-omp-worker-result": "status" })).toBeUndefined();

		const lean = JSON.parse(JSON.stringify(workerResultSchema(LEAN)));
		expect(workerResultContractOfSchema(lean)).toEqual(LEAN);
		// Editing the persisted statement does not yield a contract for the edited statement.
		expect(workerResultContractOfSchema({ ...lean, "x-omp-lean4-statement": "True" })).toBeUndefined();
	});

	test.each(["completed", "blocked", "retryable", "needs_parent"])(
		"keeps %s independent of the language or advice in the report",
		async status => {
			const payload = { ...report, status, requestedActions: ["retry", "deploy"] };
			expect(await validateWorkerResult(payload, STATUS)).toEqual(payload);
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
		["undeclared proof", { ...report, status: "completed" as const, leanProof: { proof: "by trivial" } }],
	] as const)("rejects %s instead of guessing intent", async (_label, payload) => {
		await expect(validateWorkerResult(payload, STATUS)).rejects.toThrow("Invalid worker result");
	});
});

describe("lean4 worker results", () => {
	test("accepts only a parent statement that passes the Lean screen", () => {
		expect(resolveWorkerResultRequest({ lean4: STATEMENT })).toEqual(LEAN);
		expect(resolveWorkerResultRequest({ lean4: "True) := trivial\ntheorem x : (True" })).toMatch(/unbalanced/);
		expect(resolveWorkerResultRequest({ lean4: STATEMENT, statement: "True" })).toMatch(/use "status"/);
		expect(resolveWorkerResultRequest("lean4")).toMatch(/use "status"/);
	});

	test("tells the worker the exact statement it must prove", () => {
		expect(workerResultInstructions(LEAN)).toContain(`\n\n${STATEMENT}\n\n`);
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

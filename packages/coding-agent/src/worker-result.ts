import { type } from "@oh-my-pi/omptype";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { checkLeanProof, screenLeanStatement } from "./lean-proof";
import workerResultTemplate from "./prompts/tools/task-worker-result.md" with { type: "text" };

export type WorkerResultMode = "status" | "lean4";
/** What a parent puts in `workerResult`: a status report, or a proof of a proposition the parent fixes. */
export type WorkerResultRequest = "status" | { lean4: string };
/** A resolved request. The Lean statement always comes from the parent, never from the worker's report. */
export type WorkerResultContract = { mode: "status" } | { mode: "lean4"; statement: string };

const MARKER = "x-omp-worker-result";
const text = type(/\S/);
const reportFields = { summary: text, evidence: text.array(), requestedActions: text.array() };
const incomplete = "'blocked' | 'retryable' | 'needs_parent'";
/** The report shape; the JSON schema the child sees and the TypeScript type are both derived from it. */
const statusType = type({ status: `'completed' | ${incomplete}`, ...reportFields, "+": "reject" });

/** A worker's assessment, not the job's transport state or permission to perform an action. */
export type WorkerResult = typeof statusType.infer & {
	/** Only for `lean4`, only on `completed`: a proof of the parent's statement. */
	leanProof?: { proof: string };
};

/** The contract's report shape. A `lean4` report carries a proof only on `completed`, and only of the parent's statement. */
function reportType(contract: WorkerResultContract) {
	if (contract.mode === "status") return statusType;
	const proof = text.describe(`Lean 4 proof term or \`by\` block proving: ${contract.statement}`);
	return type({ status: "'completed'", ...reportFields, leanProof: { proof, "+": "reject" }, "+": "reject" }).or({
		status: incomplete,
		...reportFields,
		"+": "reject",
	});
}

/**
 * Resolve a parent's `workerResult` request. Returns an error message for a malformed request,
 * including a statement the Lean screen would refuse, so the spawn fails before any work is done.
 */
export function resolveWorkerResultRequest(request: unknown): WorkerResultContract | string {
	if (request === "status") return { mode: "status" };
	if (isRecord(request) && Object.keys(request).length === 1 && typeof request.lean4 === "string") {
		const problem = screenLeanStatement(request.lean4);
		return problem ?? { mode: "lean4", statement: request.lean4 };
	}
	return `use "status" or { lean4: "<proposition>" }`;
}

export function workerResultSchema(contract: WorkerResultContract): Record<string, unknown> {
	return { title: `WorkerResult/${contract.mode}`, [MARKER]: contract.mode, ...reportType(contract).toJsonSchema() };
}

/**
 * True for the built-in report schema. Used only to keep it out of ordinary schema inheritance: a report is
 * requested per spawn through `workerResult`, never recognized from a schema.
 */
export function isWorkerResultSchema(schema: unknown): boolean {
	return isRecord(schema) && schema[MARKER] !== undefined;
}

/** The schema as a provider may see it: the built-in report schema without omp's marker, any other unchanged. */
export function withoutWorkerResultMarker(schema: unknown): unknown {
	if (!isRecord(schema) || !isWorkerResultSchema(schema)) return schema;
	const { [MARKER]: _marker, ...wire } = schema;
	return wire;
}

/**
 * The contract a run settles under, from its own opt-in and the schema its session carries (both restored
 * from the transcript on a revive). `undefined` = no report requested. A string = the saved contract is
 * damaged (an invalid request, a report schema without the opt-in, or a schema that no longer matches the
 * request); the run must fail rather than settle as an ordinary run without its check.
 */
export function workerResultContractOfSpawn(
	request: WorkerResultRequest | undefined,
	schema: unknown,
): WorkerResultContract | string | undefined {
	if (request === undefined) {
		return isWorkerResultSchema(schema) ? "the session carries a worker report schema without its opt-in" : undefined;
	}
	const contract = resolveWorkerResultRequest(request);
	if (typeof contract === "string") return `invalid saved request ${JSON.stringify(request)}: ${contract}`;
	if (!Bun.deepEquals(schema, workerResultSchema(contract))) {
		return "the session's report schema does not match the spawn's request";
	}
	return contract;
}

export function workerResultInstructions(contract: WorkerResultContract): string {
	return prompt.render(workerResultTemplate, contract).trim();
}

/** Called only for an explicitly selected contract, never for ordinary prose or a caller's custom schema. */
export async function validateWorkerResult(
	value: unknown,
	contract: WorkerResultContract,
	signal?: AbortSignal,
): Promise<WorkerResult> {
	signal?.throwIfAborted();
	const report: WorkerResult | type.errors = reportType(contract)(value);
	if (report instanceof type.errors) throw new Error(`Invalid worker result: ${report.summary}`);
	if (contract.mode === "lean4" && report.leanProof) {
		await checkLeanProof({ statement: contract.statement, proof: report.leanProof.proof }, signal);
	}
	return report;
}

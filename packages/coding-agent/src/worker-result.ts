import { isRecord } from "@oh-my-pi/pi-utils";
import { checkLeanProof, screenLeanStatement } from "./lean-proof";
import { buildOutputValidator, formatValidationIssueHeadline } from "./tools/output-schema-validator";

export type WorkerResultMode = "status" | "lean4";
/** What a parent puts in `workerResult`: a status report, or a proof of a proposition the parent fixes. */
export type WorkerResultRequest = "status" | { lean4: string };
/** A resolved request. The Lean statement always comes from the parent, never from the worker's report. */
export type WorkerResultContract = { mode: "status" } | { mode: "lean4"; statement: string };

const incomplete = ["blocked", "retryable", "needs_parent"] as const;

/** A worker's assessment, not the job's transport state or permission to perform an action. */
export interface WorkerResult {
	status: "completed" | (typeof incomplete)[number];
	summary: string;
	evidence: string[];
	requestedActions: string[];
	/** Only for `lean4`, only on `completed`: a proof of the parent's statement. */
	leanProof?: { proof: string };
}

const MARKER = "x-omp-worker-result";
const STATEMENT_KEY = "x-omp-lean4-statement";

const text = { type: "string", pattern: "\\S" };
const list = { type: "array", items: text };
const common = {
	type: "object",
	additionalProperties: false,
	required: ["status", "summary", "evidence", "requestedActions"],
	properties: {
		status: { type: "string", enum: ["completed", ...incomplete] },
		summary: text,
		evidence: list,
		requestedActions: list,
	},
};
const statusSchema = { title: "WorkerResult/status", [MARKER]: "status", ...common };

function lean4Schema(statement: string): Record<string, unknown> {
	return {
		title: "WorkerResult/lean4",
		[MARKER]: "lean4",
		[STATEMENT_KEY]: statement,
		...common,
		properties: {
			...common.properties,
			leanProof: {
				type: "object",
				additionalProperties: false,
				required: ["proof"],
				properties: {
					proof: { ...text, description: `Lean 4 proof term or \`by\` block proving: ${statement}` },
				},
			},
		},
		oneOf: [
			{ properties: { status: { const: "completed" } }, required: ["leanProof"] },
			{ properties: { status: { enum: incomplete } }, not: { required: ["leanProof"] } },
		],
	};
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
	return contract.mode === "lean4" ? lean4Schema(contract.statement) : statusSchema;
}

/** Recover the contract after journal serialization, never from report text or a schema title. */
export function workerResultContractOfSchema(schema: unknown): WorkerResultContract | undefined {
	if (!isRecord(schema)) return undefined;
	const mode = schema[MARKER];
	let contract: WorkerResultContract;
	if (mode === "status") contract = { mode };
	else if (mode === "lean4" && typeof schema[STATEMENT_KEY] === "string")
		contract = { mode, statement: schema[STATEMENT_KEY] };
	else return undefined;
	return Bun.deepEquals(schema, workerResultSchema(contract)) ? contract : undefined;
}

const instructions =
	"Report to the parent in English unless asked otherwise. Use exactly these fields: status (completed, blocked, retryable for a transient failure, or needs_parent for a decision), summary (nonblank explanation), evidence and requestedActions (arrays of nonblank strings, [] if none). A retry or action is only a request, never permission.";

export function workerResultInstructions(contract: WorkerResultContract): string {
	if (contract.mode === "status") return instructions;
	return `${instructions} Only for completed, also supply leanProof: {proof}. The proof must establish exactly this proposition, which the parent fixed and you cannot change:\n\n${contract.statement}\n\nSupply only the proof: a Lean 4 term or a \`by\` tactic block, without a theorem wrapper, imports, commands, comments or placeholders such as sorry. Only core Lean 4 is available (no Mathlib). If the proposition is false or you cannot prove it, report blocked or needs_parent instead.`;
}

/** Called only for an explicitly selected contract, never for ordinary prose or a caller's custom schema. */
export async function validateWorkerResult(
	value: unknown,
	contract: WorkerResultContract,
	signal?: AbortSignal,
): Promise<WorkerResult> {
	signal?.throwIfAborted();
	const { validator, error } = buildOutputValidator(workerResultSchema(contract));
	if (!validator) throw new Error(error ?? "Missing worker result schema");
	const result = validator.validate(value);
	if (!result.success) throw new Error(`Invalid worker result: ${formatValidationIssueHeadline(result.issues[0])}`);
	const report = value as WorkerResult;
	if (contract.mode === "lean4" && report.status === "completed") {
		await checkLeanProof({ statement: contract.statement, proof: report.leanProof!.proof }, signal);
	}
	return report;
}

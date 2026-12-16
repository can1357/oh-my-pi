import { isRecord } from "@oh-my-pi/pi-utils";
import { buildOutputValidator, formatValidationIssueHeadline } from "./tools/output-schema-validator";

export type WorkerResultMode = "status";
const incomplete = ["blocked", "retryable", "needs_parent"] as const;

/** A worker's assessment, not the job's transport state or permission to perform an action. */
export interface WorkerResult {
	status: "completed" | (typeof incomplete)[number];
	summary: string;
	evidence: string[];
	requestedActions: string[];
}

const text = { type: "string", pattern: "\\S" };
const list = { type: "array", items: text };
const statusSchema = {
	title: "WorkerResult/status",
	"x-omp-worker-result": "status",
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

export function workerResultSchema(_mode: WorkerResultMode): Record<string, unknown> {
	return statusSchema;
}

/** Recover the contract after journal serialization, never from report text or a schema title. */
export function workerResultModeOfSchema(schema: unknown): WorkerResultMode | undefined {
	if (!isRecord(schema) || schema["x-omp-worker-result"] !== "status") return undefined;
	return Bun.deepEquals(schema, statusSchema) ? "status" : undefined;
}

const instructions =
	"Report to the parent in English unless asked otherwise. Use exactly these fields: status (completed, blocked, retryable for a transient failure, or needs_parent for a decision), summary (nonblank explanation), evidence and requestedActions (arrays of nonblank strings, [] if none). A retry or action is only a request, never permission.";

export function workerResultInstructions(_mode: WorkerResultMode): string {
	return instructions;
}

/** Called only for an explicitly selected contract, never for ordinary prose or a caller's custom schema. */
export async function validateWorkerResult(
	value: unknown,
	mode: WorkerResultMode,
	signal?: AbortSignal,
): Promise<WorkerResult> {
	signal?.throwIfAborted();
	const { validator, error } = buildOutputValidator(workerResultSchema(mode));
	if (!validator) throw new Error(error ?? "Missing worker result schema");
	const result = validator.validate(value);
	if (!result.success) throw new Error(`Invalid worker result: ${formatValidationIssueHeadline(result.issues[0])}`);
	return value as WorkerResult;
}

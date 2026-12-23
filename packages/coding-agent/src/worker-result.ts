import { type } from "@oh-my-pi/omptype";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import workerResultTemplate from "./prompts/tools/task-worker-result.md" with { type: "text" };

export type WorkerResultMode = "status";

const text = type(/\S/);
/** The report shape; the JSON schema the child sees and the TypeScript type are both derived from it. */
const workerResultType = type({
	status: "'completed' | 'blocked' | 'retryable' | 'needs_parent'",
	summary: text,
	evidence: text.array(),
	requestedActions: text.array(),
	"+": "reject",
});

/** A worker's assessment, not the job's transport state or permission to perform an action. */
export type WorkerResult = typeof workerResultType.infer;

const statusSchema: Record<string, unknown> = {
	title: "WorkerResult/status",
	"x-omp-worker-result": "status",
	...workerResultType.toJsonSchema(),
};

export function workerResultSchema(_mode: WorkerResultMode): Record<string, unknown> {
	return statusSchema;
}

/**
 * True for the built-in report schema. Used only to keep it out of ordinary schema inheritance: a report is
 * requested per spawn through `workerResult`, never recognized from a schema.
 */
export function isWorkerResultSchema(schema: unknown): boolean {
	return isRecord(schema) && schema["x-omp-worker-result"] !== undefined;
}

/** The schema as a provider may see it: the built-in report schema without omp's marker, any other unchanged. */
export function withoutWorkerResultMarker(schema: unknown): unknown {
	if (!isRecord(schema) || !isWorkerResultSchema(schema)) return schema;
	const { "x-omp-worker-result": _marker, ...wire } = schema;
	return wire;
}

export function workerResultInstructions(mode: WorkerResultMode): string {
	return prompt.render(workerResultTemplate, { mode }).trim();
}

/** Called only for an explicitly selected contract, never for ordinary prose or a caller's custom schema. */
export async function validateWorkerResult(
	value: unknown,
	_mode: WorkerResultMode,
	signal?: AbortSignal,
): Promise<WorkerResult> {
	signal?.throwIfAborted();
	const report = workerResultType(value);
	if (report instanceof type.errors) throw new Error(`Invalid worker result: ${report.summary}`);
	return report;
}

/**
 * Owner-routed async job delivery: formatting and batch-message assembly for
 * `async-result` follow-ups, and the rows a finished `/tan` leaves instead
 * ({@link buildTanResultMessages}).
 *
 * Each {@link AgentSession} registers a delivery sink for its own agent id
 * (`AsyncJobManager.registerDeliverySink`) and enqueues formatted entries on
 * its yield queue; the queue's idle flush injects them as a follow-up turn.
 * This replaces the old single hardwired `onJobComplete` closure that routed
 * every completion — regardless of owner — into the first top-level session.
 */
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { unseenTerminalOutput } from "../async/wait-output";
import type { AsyncJobManagerApi } from "../async/job-manager";
import type { AsyncJob, AsyncJobType } from "../async";
import asyncResultTemplate from "../prompts/tools/async-result.md" with { type: "text" };
import tanResultTemplate from "../prompts/system/tan-result.md" with { type: "text" };
import type { StructuredSubagentOutput } from "../task/task-details";
import { escapeHarnessTags, harnessTagEscapes } from "./harness-tags";
import {
	type CustomMessage,
	type NormalizedCustomMessagePayload,
	TAN_RESULT_MESSAGE_TYPE,
	type TanResultDetails,
} from "./messages";
import type { OutputMeta } from "../tools/output-meta-format";
import { truncateMiddle } from "../tools/streaming-output";

/**
 * `customType` of the injected async-result follow-up message. The task
 * executor's run monitor matches on it to invalidate a previously recorded
 * yield: a result injected after the yield supersedes that yield's payload.
 */
export const ASYNC_RESULT_MESSAGE_TYPE = "async-result";

/** Result payloads longer than this spill to an artifact with an inline preview. */
export const ASYNC_INLINE_RESULT_MAX_CHARS = 12_000;
export const ASYNC_PREVIEW_MAX_CHARS = 4_000;
/**
 * Tail share of the preview when the link points at a raw capture: tools append
 * notices (wall time, exit code, timeout) after the captured stream.
 */
export const ASYNC_PREVIEW_TAIL_CHARS = 1_000;

export interface AsyncResultEntry {
	jobId: string;
	result: string;
	job: AsyncJob | undefined;
	durationMs: number | undefined;
	/**
	 * Owning session's async-delivery generation at enqueue time. A session
	 * transition (`/new`, switch, handoff) bumps the generation, so an entry
	 * whose generation no longer matches belongs to a replaced transcript and
	 * is dropped at flush — even after its job id has been reused, which clears
	 * the manager's per-id suppression marker.
	 */
	epoch: number;
}

type AsyncResultJobDetails = {
	jobId: string;
	type?: AsyncJobType;
	status?: AsyncJob["status"];
	agentId?: string;
	label?: string;
	/** What the job was for, in the model's words ({@link AsyncJob.intent}); its receipt's line. */
	intent?: string;
	/** A command's exit code. */
	exitCode?: number;
	durationMs?: number;
	/** Set for a passive (observe-only) job, which never holds the run open; absent for a job that holds it. */
	holdsRun?: false;
	/** Source capture metadata belongs to this job, not to the enclosing delivery report. */
	meta?: OutputMeta;
	/** Full structured payload (source/mode/status/data/error), when the job used an output schema. */
	schema?: StructuredSubagentOutput;
	/** Where the delivery's text carries this job's output. */
	output?: AsyncResultOutput;
};

/** Where an `async-result` message's text (its first text part) carries one job's output, as UTF-16 offsets. */
export interface AsyncResultOutput {
	start: number;
	end: number;
	/** Offsets in the output of each `&lt;` that escapes a harness tag (`escapeHarnessTags`); absent when none does. */
	escapes?: number[];
}

export type AsyncResultDetails = {
	jobs: AsyncResultJobDetails[];
	meta?: OutputMeta;
};

/**
 * Compact, size-capped JSON block for the delivery text, used only for
 * schema-invalid/error results (valid results point to `agent://<jobId>`
 * instead, since the sidecar's `<output>` block already carries the full
 * JSON — no need to duplicate it here).
 */
export function renderStructuredJson(structured: StructuredSubagentOutput): string | undefined {
	if (!Object.hasOwn(structured, "data")) return undefined;
	let serialized: string;
	try {
		serialized = JSON.stringify(structured.data, null, 2) ?? "null";
	} catch {
		return undefined;
	}
	return truncateMiddle(serialized, { maxBytes: ASYNC_PREVIEW_MAX_CHARS }).content;
}

/**
 * Headline for the delivery's "Structured output:" line. `unavailable` means
 * no payload was ever validated (the run failed before yielding, or the
 * schema itself was unusable) — never a schema verdict, so it must not read
 * as "schema unavailable"/"schema invalid".
 */
export function structuredStatusLabel(status: StructuredSubagentOutput["status"]): string {
	return status === "unavailable" ? "unavailable" : `schema ${status}`;
}

/**
 * Which agent handles a result for task job `jobId` names. A task job's id can
 * differ from its agent id (a messaged agent's next turn, vibe turns, workpool
 * batches, /tan) while its output and transcript stay under the agent id.
 * `agent://` answers for this job only when it completed without reporting that
 * it wrote no output; otherwise only `history://` resolves to its turn.
 * `undefined`: the job id already is the agent id, or this is not a task job.
 */
export function taskAgentHandles(
	jobId: string,
	job: Pick<AsyncJob, "type" | "status" | "agentOutputPublished"> | undefined,
	agentUrlId: string | undefined,
): "agent" | "history" | undefined {
	if (job?.type !== "task" || !agentUrlId || agentUrlId === jobId) return undefined;
	return job.status === "completed" && job.agentOutputPublished !== false ? "agent" : "history";
}

/** Longest command a completion header quotes before eliding its middle. */
const COMMAND_IDENTITY_MAX_CHARS = 400;

/**
 * A bash command on one line, middle elided past the cap so commands differing only at the end stay distinct.
 * Names the job in the notices that report on it: its completion and its `notify` matches.
 */
export function commandIdentity(command: string): string {
	const oneLine = command.trim().replace(/\r\n|\r|\n/g, "\\n");
	if (oneLine.length <= COMMAND_IDENTITY_MAX_CHARS) return oneLine;
	const keep = COMMAND_IDENTITY_MAX_CHARS / 2;
	return `${oneLine.slice(0, keep)}…${oneLine.slice(-keep)}`;
}

/**
 * The rows a finished `/tan` job (`request`: the user's work it ran) leaves in
 * its owner's session, which never ran that work: a breadcrumb the user sees,
 * kept out of the model's context, and a hidden record linking the clone's
 * output. Neither asks the owner to act, and the record carries no report
 * body, so the owner neither resumes the tangent nor follows its next steps;
 * the breadcrumb carries the report in full, and `usage` (the clone's spend).
 */
export function buildTanResultMessages(
	jobId: string,
	job: AsyncJob,
	request: string,
	usage?: Pick<TanResultDetails, "cost" | "tokens">,
): {
	breadcrumb: NormalizedCustomMessagePayload<TanResultDetails>;
	record: NormalizedCustomMessagePayload<TanResultDetails>;
} {
	const agentId = job.agentId ?? jobId;
	const failed = job.status === "failed";
	const details: TanResultDetails = {
		jobId,
		agentId,
		work: request,
		failed,
		durationMs: Math.max(0, (job.endTime ?? Date.now()) - job.startTime),
	};
	const record = prompt.render(tanResultTemplate, {
		agentId,
		request: escapeHarnessTags(request),
		failed,
		showAgentUrl: taskAgentHandles(jobId, job, agentId) !== "history",
	});
	return {
		breadcrumb: {
			customType: TAN_RESULT_MESSAGE_TYPE,
			content: request,
			display: true,
			excludeFromContext: true,
			attribution: "agent",
			details: { ...details, report: (failed ? job.errorText : job.resultText) ?? "", ...usage },
		},
		record: { customType: TAN_RESULT_MESSAGE_TYPE, content: record, display: false, attribution: "agent", details },
	};
}

export function buildAsyncResultBatchMessage(
	entries: AsyncResultEntry[],
	manager?: AsyncJobManagerApi,
): CustomMessage<AsyncResultDetails> | null {
	if (entries.length === 0) return null;
	const jobs = entries.map(entry => {
		const structured = entry.job?.structured;
		const hasStructuredData = structured ? Object.hasOwn(structured, "data") : false;
		const structuredJson = structured && structured.status !== "valid" ? renderStructuredJson(structured) : undefined;
		// The job manager disambiguates a requested job id when it collides
		// with another live job (e.g. a task job reusing a vibe turn's job
		// id), suffixing `jobId` — but the task's artifacts are still
		// written under its own agent id (`AsyncJob.agentId`). Build the
		// advertised `agent://` URL from that, or the delivery would point
		// at an id with no backing `<id>.md`/`.json` on disk.
		const agentUrlId = entry.job?.agentId ?? entry.jobId;
		const handles = taskAgentHandles(entry.jobId, entry.job, agentUrlId);
		// Job output (a command's output, or a task's `<task-result>` around a
		// subagent's output), a subagent's payload and its validation error are
		// text the job controls: it must not close the `<system-notice>` it renders
		// into or open a forged harness block. Neither may the label naming it.
		// A bash job is named by its whole command: its label truncates the tail, so parallel jobs
		// that share a prefix would otherwise read the same in the notice that delivers them.
		const command = entry.job?.type === "bash" ? entry.job.process?.command : undefined;
		const headerLabel = command === undefined ? entry.job?.label : commandIdentity(command);
		const exitCode = entry.job?.latestDetails?.exitCode;
		const tail = entry.job && unseenTerminalOutput(entry.job, entry.job.ownerId ?? "", manager);
		const output = tail ? `${entry.result}\n${tail}` : entry.result;
		const result = escapeHarnessTags(output);
		return {
			jobId: entry.jobId,
			agentUrlId,
			showAgentUrl: handles === "agent",
			showHistoryUrl: handles === "history",
			result,
			// Escaping lengthens the text, so an unchanged length means nothing was escaped.
			escapes: result.length === output.length ? undefined : harnessTagEscapes(output),
			type: entry.job?.type,
			status: entry.job?.status,
			agentId: entry.job?.agentId,
			label: entry.job?.label,
			intent: entry.job?.intent,
			exitCode: typeof exitCode === "number" ? exitCode : undefined,
			headerLabel: headerLabel ? escapeHarnessTags(headerLabel) : undefined,
			namedByCommand: command !== undefined,
			durationMs: entry.durationMs,
			holdsRun: entry.job?.holdsRun,
			meta: entry.job?.latestDetails?.meta,
			structured,
			structuredJson: structuredJson === undefined ? undefined : escapeHarnessTags(structuredJson),
			hasStructuredData,
			schemaStatus: structured?.status,
			schemaStatusLabel: structured ? structuredStatusLabel(structured.status) : undefined,
			schemaError: structured?.error === undefined ? undefined : escapeHarnessTags(structured.error),
			schemaValid: structured?.status === "valid",
		};
	});
	const { text, ranges } = prompt.renderTracked(asyncResultTemplate, { multiple: jobs.length > 1, jobs }, jobs);
	const details: AsyncResultDetails = {
		meta: { source: { type: "report", value: "background job delivery" } },
		jobs: jobs.map((job, index) => {
			// An agent link or structured-output note ends a job's range after its result.
			const output =
				job.showAgentUrl || job.showHistoryUrl || job.schemaStatus
					? undefined
					: recordedOutput(text, ranges[index], job.result, job.escapes);
			return {
				jobId: job.jobId,
				type: job.type,
				status: job.status,
				agentId: job.agentId,
				label: job.label,
				...(job.intent ? { intent: job.intent } : {}),
				...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
				durationMs: job.durationMs,
				...(job.holdsRun === false ? { holdsRun: false } : {}),
				...(job.meta ? { meta: job.meta } : {}),
				...(job.structured ? { schema: job.structured } : {}),
				...(output ? { output } : {}),
			};
		}),
	};
	const images = entries.flatMap(entry => entry.job?.latestDetails?.images ?? []);
	return {
		role: "custom",
		customType: ASYNC_RESULT_MESSAGE_TYPE,
		content: images.length > 0 ? [{ type: "text", text }, ...images] : text,
		display: true,
		attribution: "agent",
		details,
		timestamp: Date.now(),
	};
}

/**
 * Where a job's escaped `result` sits in the delivery `text`, found within the one range `rendered`
 * reports for that job (`prompt.renderTracked`: its first to last non-blank line), which the result
 * must end: a heading before it that repeats the result is never taken for it. Blank lines at the
 * result's edges, which rendering drops, are left out; `escapes` ({@link AsyncResultOutput}) follow.
 * An empty result is an empty range.
 */
function recordedOutput(
	text: string,
	rendered: readonly prompt.ItemRange[] | undefined,
	result: string,
	escapes: readonly number[] | undefined,
): AsyncResultOutput | undefined {
	// A blank line is one without a non-whitespace character (`\r` included), as the renderer reads it.
	const lead = /^(?:[^\S\n]*\n)*/.exec(result)![0].length;
	const output = result.slice(lead).trimEnd();
	if (output === "") return { start: 0, end: 0 };
	if (rendered?.length !== 1) return undefined;
	const from = rendered[0]!.start;
	let end = rendered[0]!.end;
	while (end > from && /\s/.test(text[end - 1]!)) end--;
	const start = end - output.length;
	if (start < from || !text.startsWith(output, start)) return undefined;
	const shifted = escapes?.flatMap(at => (at >= lead && at < lead + output.length ? [at - lead] : []));
	return { start, end, ...(shifted?.length ? { escapes: shifted } : {}) };
}

/**
 * The reports of an `async-result` or `async-notify` notice, one per job or service, without the notice's wrapper
 * and its instruction to resume. Reverses `async-result.md` and `async-notify.md`, so it changes with them. The
 * order `details` records bounds the split, since job output can itself hold such headings; a notice it cannot
 * split, such as an older one without `details`, is one report.
 */
export function deliveredReports(message: CustomMessage): string[] {
	const { content, details } = message;
	const text =
		typeof content === "string" ? content : content.map(block => (block.type === "text" ? block.text : "")).join("");
	if (!text.startsWith("<system-notice>\n")) return [text];
	const result = message.customType === ASYNC_RESULT_MESSAGE_TYPE;
	let body = text.slice("<system-notice>\n".length).replace(/\n<\/system-notice>\s*$/, "");
	if (result) {
		body = body
			.replace(/^\d+ background jobs have completed\. Resume your work using the results below\.\n+/, "")
			.replace(/^(Background job [\s\S]*? has completed\.)[ \n]Resume your work using the result below\.\n/, "$1\n");
	}
	const sources = isRecord(details) ? (result ? details.jobs : details.reports) : undefined;
	if (!Array.isArray(sources) || sources.length === 0) return [body];
	const reports: string[] = [];
	let start = 0;
	for (const [i, source] of sources.entries()) {
		const next = sources[i + 1];
		let end = body.length;
		if (i + 1 < sources.length) {
			if (!isRecord(next)) return [body];
			const id = result ? next.jobId : next.id;
			if (typeof id !== "string") return [body];
			const label = result ? "── Job" : next.type === "service" ? "Supervised process" : "Background job";
			end = body.indexOf(`\n${label} ${id} `, start);
			if (end < 0) return [body];
		}
		let report = body.slice(start, end).trimEnd();
		if (result && isRecord(source)) {
			const status = source.status;
			if (status === "completed" || status === "failed" || status === "cancelled") {
				const exit = typeof source.exitCode === "number" ? `, exit ${source.exitCode}` : "";
				report = `[${status}${exit}] ${report}`;
			}
		}
		reports.push(report);
		start = end + 1;
	}
	return reports;
}

import { type } from "@oh-my-pi/omptype";
import {
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	TOOL_INTERRUPT_ABORT_REASON,
} from "@oh-my-pi/pi-agent-core";
import { formatDuration, truncate, untilAborted } from "@oh-my-pi/pi-utils";
import { scheduler } from "node:timers/promises";
import monitorDescription from "../prompts/tools/monitor.md" with { type: "text" };
import { compileNotifyPattern, NOTIFY_MAX_LINES, type NotifyPattern } from "../async/notify";
import { jobOutputSources, primaryOutputSource } from "../async/job-output";
import type { AsyncJob } from "../async/job-manager";
import { stillRunning, visibleJobs } from "../async/job-control";
import { SourceLineReader } from "../job-widgets/runtime";
import type { JobTextSource } from "../job-widgets/types";
import type { ToolSession } from ".";
import type { MonitorDetails } from "./details/monitor";
import { earlierCalls, everyCall } from "./earlier-calls";
import { throwIfAborted, ToolError } from "./tool-errors";

const DEFAULT_TIMEOUT_SEC = 300;
const DEFAULT_DEBOUNCE_MS = 200;
const POLL_MS = 250;
const PROGRESS_MS = 500;

export const monitorSchema = type({
	job: "string > 0",
	pattern: "string > 0",
	"timeout?": "number > 0",
	"reason?": "string",
	"debounce_ms?": "number.integer >= 0",
});

export type MonitorParams = typeof monitorSchema.infer;

function interruptedResult(job: string, pattern: string, reason?: string): AgentToolResult<MonitorDetails> {
	return {
		content: [{ type: "text", text: "Monitor interrupted." }],
		details: {
			op: "monitor",
			job,
			pattern,
			reason,
			matched: false,
			timedOut: false,
			interrupted: true,
			jobStatus: "running",
			lines: [],
		},
	};
}

function primaryTextSource(job: AsyncJob): JobTextSource | undefined {
	const inputs = job.widgetInputs;
	if (!inputs) return undefined;
	const sources = inputs.sources();
	return sources.find(source => source.id === "out") ?? sources.find(source => !source.id.includes("pipe")) ?? sources[0];
}

interface OutputCursor {
	streamId: number;
	nextLine: number;
}

async function readNewMatchingLines(
	job: AsyncJob,
	pattern: NotifyPattern,
	cursor: OutputCursor,
	flush: boolean,
): Promise<{ lines: string[]; omitted: number } | undefined> {
	const sources = await jobOutputSources(job);
	const primary =
		primaryOutputSource(sources, streamId =>
			streamId === cursor.streamId ? Math.max(0, cursor.nextLine - 1) : Number.POSITIVE_INFINITY,
		) ?? sources.find(source => source.id === 0) ?? sources[0];
	if (!primary || primary.binary) return undefined;
	const chunk = await primary.readLines(cursor.nextLine, 500);
	if (!chunk || chunk.lines.length === 0) return undefined;
	cursor.streamId = primary.id;
	cursor.nextLine = chunk.from + chunk.lines.length;
	const hits = pattern.matcher.matchLines(chunk.lines.join("\n")).lines;
	if (hits.length === 0) return undefined;
	const lines: string[] = [];
	let omitted = 0;
	for (const index of hits) {
		const line = chunk.lines[index];
		if (line.trim().length === 0) continue;
		if (lines.length < NOTIFY_MAX_LINES) lines.push(truncate(line, 400));
		else omitted += 1;
	}
	return lines.length > 0 || omitted > 0 ? { lines, omitted } : undefined;
}

async function collectFromTextSource(
	source: JobTextSource,
	pattern: NotifyPattern,
	reader: SourceLineReader,
	flush: boolean,
): Promise<{ lines: string[]; omitted: number } | undefined> {
	const { lines } = reader.read(flush);
	if (lines.length === 0) return undefined;
	const hits = pattern.matcher.matchLines(lines.join("\n")).lines;
	if (hits.length === 0) return undefined;
	const matched: string[] = [];
	let omitted = 0;
	for (const index of hits) {
		const line = lines[index];
		if (line.trim().length === 0) continue;
		if (matched.length < NOTIFY_MAX_LINES) matched.push(truncate(line, 400));
		else omitted += 1;
	}
	return matched.length > 0 || omitted > 0 ? { lines: matched, omitted } : undefined;
}

function buildMatchedResult(
	job: AsyncJob,
	pattern: NotifyPattern,
	lines: string[],
	omitted: number,
	reason?: string,
): AgentToolResult<MonitorDetails> {
	const body = lines.join("\n");
	const suffix = omitted > 0 ? `\n(…${omitted} more matching lines omitted)` : "";
	const reasonLine = reason ? ` (${reason})` : "";
	return {
		content: [{ type: "text", text: `Pattern matched on job ${job.id}${reasonLine}:\n${body}${suffix}` }],
		details: {
			op: "monitor",
			job: job.id,
			pattern: pattern.source,
			reason,
			matched: true,
			timedOut: false,
			jobStatus: job.status,
			lines,
			...(omitted > 0 ? { omitted } : {}),
		},
	};
}

function buildEndedResult(
	job: AsyncJob,
	pattern: NotifyPattern,
	reason?: string,
): AgentToolResult<MonitorDetails> {
	return {
		content: [
			{
				type: "text",
				text: `Job ${job.id} ${job.status} without matching /${pattern.source}/.`,
			},
		],
		details: {
			op: "monitor",
			job: job.id,
			pattern: pattern.source,
			reason,
			matched: false,
			timedOut: false,
			jobStatus: job.status,
			lines: [],
		},
	};
}

function buildTimeoutResult(
	job: AsyncJob,
	pattern: NotifyPattern,
	waitedMs: number,
	reason?: string,
): AgentToolResult<MonitorDetails> {
	const status = stillRunning(job) ? "still running" : job.status;
	return {
		content: [
			{
				type: "text",
				text: `Timed out after ${formatDuration(waitedMs)} waiting for /${pattern.source}/ on job ${job.id} (${status}).`,
			},
		],
		details: {
			op: "monitor",
			job: job.id,
			pattern: pattern.source,
			reason,
			matched: false,
			timedOut: true,
			jobStatus: job.status,
			lines: [],
		},
	};
}

async function monitorJobOutput(
	session: ToolSession,
	job: AsyncJob,
	params: MonitorParams,
	pattern: NotifyPattern,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<MonitorDetails> | undefined,
): Promise<AgentToolResult<MonitorDetails>> {
	const manager = session.asyncJobManager;
	const timeoutSec = params.timeout ?? DEFAULT_TIMEOUT_SEC;
	const debounceMs = params.debounce_ms ?? DEFAULT_DEBOUNCE_MS;
	const deadline = Date.now() + timeoutSec * 1000;
	const startedAt = Date.now();
	const reason = params.reason?.trim() || undefined;

	const textSource = primaryTextSource(job);
	const textReader = textSource ? new SourceLineReader(textSource) : undefined;
	const outputCursor: OutputCursor = { streamId: 0, nextLine: 1 };

	let pending: { lines: string[]; omitted: number } | undefined;
	let debounceUntil = 0;
	let lastProgress = 0;

	const watched = manager ? [job.id] : [];
	manager?.watchJobs(watched);

	try {
		return await untilAborted(signal, async () => {
			for (;;) {
				throwIfAborted(signal);
				const now = Date.now();
				if (now >= deadline) {
					return buildTimeoutResult(job, pattern, now - startedAt, reason);
				}

				const fresh = manager?.getJob(job.id) ?? job;
				job = fresh;

				let batch: { lines: string[]; omitted: number } | undefined;
				if (textReader && textSource) {
					batch = await collectFromTextSource(textSource, pattern, textReader, !stillRunning(job));
				} else if (job.outputs) {
					batch = await readNewMatchingLines(job, pattern, outputCursor, !stillRunning(job));
				}

				if (batch) {
					if (!pending) {
						pending = batch;
						debounceUntil = now + debounceMs;
					} else {
						pending.lines.push(...batch.lines);
						pending.omitted += batch.omitted;
						if (pending.lines.length > NOTIFY_MAX_LINES) {
							const extra = pending.lines.length - NOTIFY_MAX_LINES;
							pending.omitted += extra;
							pending.lines = pending.lines.slice(0, NOTIFY_MAX_LINES);
						}
						debounceUntil = now + debounceMs;
					}
				}

				if (pending && now >= debounceUntil) {
					return buildMatchedResult(job, pattern, pending.lines, pending.omitted, reason);
				}

				if (!stillRunning(job)) {
					if (pending) {
						return buildMatchedResult(job, pattern, pending.lines, pending.omitted, reason);
					}
					return buildEndedResult(job, pattern, reason);
				}

				if (onUpdate && now - lastProgress >= PROGRESS_MS) {
					lastProgress = now;
					const label = reason ?? `/${pattern.source}/`;
					onUpdate({
						content: [{ type: "text", text: `Monitoring ${job.id} for ${label}…` }],
						details: {
							op: "monitor",
							job: job.id,
							pattern: pattern.source,
							reason,
							matched: false,
							timedOut: false,
							jobStatus: job.status,
							lines: [],
						},
					});
				}

				await scheduler.wait(Math.min(POLL_MS, deadline - now), undefined, { signal });
			}
		});
	} catch (error) {
		if (signal?.reason === TOOL_INTERRUPT_ABORT_REASON) {
			return interruptedResult(job.id, pattern.source, reason);
		}
		throw error;
	} finally {
		manager?.unwatchJobs(watched);
	}
}

export class MonitorTool implements AgentTool<typeof monitorSchema, MonitorDetails> {
	readonly name = "monitor";
	readonly label = "Monitor";
	readonly summary = "Block until a background job's output matches a regex";
	readonly parameters = monitorSchema;
	readonly strict = true;
	readonly interruptible = true;
	readonly handlesToolInterrupt = true;
	readonly approval = "read";
	readonly effect = "read";
	readonly loadMode = "essential";
	readonly intent = "optional";
	readonly description = monitorDescription;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: MonitorParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<MonitorDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<MonitorDetails>> {
		try {
			const earlier = earlierCalls(context, signal, everyCall);
			if (earlier) await earlier;
		} catch (error) {
			if (signal?.reason !== TOOL_INTERRUPT_ABORT_REASON) throw error;
		}

		const manager = this.session.asyncJobManager;
		if (!manager) {
			throw new ToolError("Background jobs are disabled; nothing to monitor.");
		}

		const ownerId = this.session.getAgentId?.();
		const [job] = visibleJobs(manager, [params.job.trim()], ownerId);
		if (!job) {
			throw new ToolError(`No background job ${params.job} visible to you. Start one with bash or check proc://.`);
		}
		if (!job.widgetInputs && !job.outputs) {
			throw new ToolError(`Job ${job.id} has no output stream to watch.`);
		}

		const pattern = compileNotifyPattern(params.pattern);
		return monitorJobOutput(this.session, job, params, pattern, signal, onUpdate);
	}
}
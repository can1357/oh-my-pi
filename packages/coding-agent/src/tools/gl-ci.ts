import { scheduler } from "node:timers/promises";
import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import { mapWithConcurrencyLimit } from "../task/parallel";
import { gitlab } from "../utils/gitlab";
import type {
	GlPipelineWatchFailedLogDetails,
	GlPipelineWatchJobDetails,
	GlPipelineWatchViewDetails,
	GlToolDetails,
} from "./details/gitlab";
import {
	normalizeOptionalString,
	parsePositiveDecimalInt,
	requireCurrentGitBranch,
	requireNonEmpty,
	saveArtifactText,
} from "./gh-common";
import { formatShortSha, pushLine } from "./gh-format";
import {
	isRateLimitedGhError,
	parseTimestampMs,
	resolveTailLimit,
	RUN_WATCH_FAST_WINDOW_MS,
	RUN_WATCH_GRACE_DEFAULT,
	RUN_WATCH_INTERVAL_DEFAULT,
	RUN_WATCH_INTERVAL_SLOW,
	RUN_WATCH_MAX_POLL_FAILURES,
	RUN_WATCH_NO_RUNS_GIVE_UP_MS,
	tailLogLines,
} from "./gh-run-watch";
import { resolveSearchLimit } from "./gh-search";
import { formatGitlabProjectArg } from "./glab-mr";
import {
	buildGlTextResult,
	encodeProjectPath,
	type GlApiQueryValue,
	glabApiJson,
	glabApiPaginated,
	glabApiText,
	parseGitlabJobUrl,
	parseGitlabMrUrl,
	parseGitlabPipelineUrl,
	requireConsistentUrlProject,
	resolveGitlabMrIid,
	resolveGitlabProject,
	requireSingleMrIdentifier,
	type GitlabProjectRef,
} from "./gl-common";
import { toGitlabIsoDateBound } from "./gl-search";
import type { GitlabInput, GlBridgeApi, GlJobApi, GlMrApi, GlPipelineApi, GlPipelineSummaryApi } from "./gl-types";
import type { ToolSession } from ".";
import { throwIfAborted, ToolAbortError, ToolError } from "./tool-errors";

const JOB_LOG_TAIL_DEFAULT = 200;
const JOB_LOG_TAIL_MAX = 2000;
const MAX_FAILED_JOB_TRACES = 20;
const TRACE_FETCH_CONCURRENCY = 4;
const MR_SCOPE = "pipeline/job operations";
const TERMINAL_PIPELINE_STATUSES = new Set(["success", "failed", "canceled", "skipped", "manual", "blocked"]);
const GITLAB_SECTION_MARKER_PATTERN = new RegExp("\\u001b\\[0Ksection_(?:start|end):[^\\r\\n]*\\r?", "g");
const GLAB_TRUNCATED_SUFFIX_PATTERN = /\n?\[glab subprocess output truncated after 8 MiB\]\n?$/;

interface PipelineSnapshot {
	pipeline: GlPipelineApi;
	jobs: GlJobApi[];
	bridges: GlBridgeApi[];
}

interface TraceCapture {
	text: string;
	truncated: boolean;
}

interface PipelineTarget {
	pipelineId: number;
	/** API id of the project owning the pipeline (may differ from the target project on fork MRs). */
	projectApiId: string;
}

interface FailedJobTrace {
	job: Pick<GlJobApi, "id" | "name" | "stage" | "status" | "failure_reason" | "web_url">;
	full?: string;
	tail?: string;
	available: boolean;
	truncated?: boolean;
	unavailableReason?: string;
}

export function stripGitlabTraceAnsi(raw: string): string {
	const stripped = Bun.stripANSI(raw.replace(GITLAB_SECTION_MARKER_PATTERN, ""));
	return stripped.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

async function fetchTrace(cwd: string, host: string, jobPath: string, signal?: AbortSignal): Promise<TraceCapture> {
	const raw = await glabApiText(cwd, host, `${jobPath}/trace`, { trimOutput: false }, signal);
	const truncated = GLAB_TRUNCATED_SUFFIX_PATTERN.test(raw);
	const body = truncated ? raw.replace(GLAB_TRUNCATED_SUFFIX_PATTERN, "") : raw;
	return { text: stripGitlabTraceAnsi(body), truncated };
}

/** Parses a numeric CI id from a URL id or `#123`/`123` input; rejects flag-like input. */
function parseCiId(input: string, urlId: number | undefined, kind: string, hint: string): number | undefined {
	if (input.startsWith("-")) throw new ToolError(`Invalid ${kind} identifier '${input}'. Pass a ${hint}.`);
	return urlId ?? parsePositiveDecimalInt(input.replace(/^#/, ""));
}

function isRealFailure(job: { status?: string; allow_failure?: boolean }): boolean {
	return job.status === "failed" && job.allow_failure !== true;
}

function hasId<T extends { id?: number }>(item: T): item is T & { id: number } {
	return typeof item.id === "number";
}

function allowBadge(job: { allow_failure?: boolean }): string {
	return job.allow_failure ? " (allowed to fail)" : "";
}

function downstreamSuffix(bridge: GlBridgeApi, withUrl: boolean): string {
	const downstream = bridge.downstream_pipeline;
	if (!downstream) return "";
	const url = withUrl ? ` ${downstream.web_url ?? ""}` : "";
	return ` → #${downstream.id} [${downstream.status ?? "unknown"}]${url}`;
}

function getJobDurationSeconds(job: GlJobApi | GlBridgeApi, observedAtMs: number): number | undefined {
	if (typeof job.duration === "number" && Number.isFinite(job.duration)) {
		return Math.max(0, Math.round(job.duration));
	}
	const startedMs = parseTimestampMs(job.started_at ?? undefined);
	if (startedMs === undefined) return undefined;
	const endMs = parseTimestampMs(job.finished_at ?? undefined) ?? observedAtMs;
	return Math.max(0, Math.round((endMs - startedMs) / 1000));
}

async function resolvePipelineTarget(
	cwd: string,
	projectRef: GitlabProjectRef,
	params: GitlabInput,
	signal: AbortSignal | undefined,
): Promise<PipelineTarget | undefined> {
	const encodedPath = encodeProjectPath(projectRef.path);
	const explicitPipeline = normalizeOptionalString(params.pipeline);
	if (explicitPipeline) {
		const urlId = parseGitlabPipelineUrl(explicitPipeline).pipelineId;
		const pipelineId = parseCiId(explicitPipeline, urlId, "pipeline", "pipeline ID or URL");
		if (pipelineId === undefined) {
			throw new ToolError(`Invalid GitLab pipeline identifier '${explicitPipeline}'. Pass a numeric ID or URL.`);
		}
		return { pipelineId, projectApiId: encodedPath };
	}

	const get = <T>(path: string, query?: Record<string, GlApiQueryValue>): Promise<T> =>
		glabApiJson<T>(cwd, projectRef.host, `projects/${encodedPath}/${path}`, query && { query }, signal);
	const toTarget = (selected: GlPipelineSummaryApi | undefined, projectId: number | undefined) =>
		selected?.id !== undefined
			? { pipelineId: selected.id, projectApiId: projectId !== undefined ? String(projectId) : encodedPath }
			: undefined;
	const fromRef = async (ref: string): Promise<PipelineTarget | undefined> => {
		const [selected] = await get<GlPipelineSummaryApi[]>("pipelines", { ref, per_page: 1 });
		return toTarget(selected, selected?.project_id);
	};
	const fromMr = async (mr: GlMrApi, iid: number): Promise<PipelineTarget | undefined> => {
		let selected = mr.head_pipeline ?? mr.pipeline ?? undefined;
		if (selected?.id === undefined) {
			[selected] = await get<GlPipelineSummaryApi[]>(`merge_requests/${iid}/pipelines`, { per_page: 1 });
		}
		return toTarget(selected, selected?.project_id ?? mr.source_project_id);
	};

	const explicitMr = requireSingleMrIdentifier(params.mr, MR_SCOPE);
	if (explicitMr) {
		const iid = await resolveGitlabMrIid(cwd, projectRef, explicitMr, signal);
		return fromMr(await get<GlMrApi>(`merge_requests/${iid}`), iid);
	}

	const explicitRef = normalizeOptionalString(params.ref);
	if (explicitRef) return fromRef(explicitRef);

	const branch = await requireCurrentGitBranch(cwd, signal);
	const mrs = await get<GlMrApi[]>("merge_requests", { source_branch: branch, state: "opened", per_page: 5 });
	const openMrs = mrs.filter(mr => mr.iid !== undefined);
	if (openMrs.length > 1) {
		const ids = openMrs.map(mr => `!${mr.iid}`).join(", ");
		throw new ToolError(
			`Ambiguous open merge requests for current branch '${branch}' in ${projectRef.full} (${ids}). Pass \`mr\` or \`pipeline\` explicitly.`,
		);
	}
	const openMr = openMrs[0];
	const fromOpenMr = openMr?.iid !== undefined ? await fromMr(openMr, openMr.iid) : undefined;
	return fromOpenMr ?? fromRef(branch);
}

/** Resolves the project from `repo` plus any job/pipeline/MR URLs, which must agree. */
async function resolveCiProject(
	session: ToolSession,
	params: GitlabInput,
	signal: AbortSignal | undefined,
	withJob: boolean,
): Promise<GitlabProjectRef> {
	const jobUrl = withJob ? parseGitlabJobUrl(normalizeOptionalString(params.job)) : undefined;
	const pipelineUrl = parseGitlabPipelineUrl(normalizeOptionalString(params.pipeline));
	const mrUrl = parseGitlabMrUrl(requireSingleMrIdentifier(params.mr, MR_SCOPE));
	const urlProject = requireConsistentUrlProject([jobUrl?.project, pipelineUrl.project, mrUrl.project]);
	return resolveGitlabProject(session.cwd, normalizeOptionalString(params.repo), urlProject, signal);
}

async function resolveCiJob(
	session: ToolSession,
	params: GitlabInput,
	signal: AbortSignal | undefined,
): Promise<{ ref: GitlabProjectRef; jobId: number; pipelineId?: number; jobPath: string }> {
	const ref = await resolveCiProject(session, params, signal, true);
	const jobInput = requireNonEmpty(normalizeOptionalString(params.job), "job");
	const directId = parseCiId(jobInput, parseGitlabJobUrl(jobInput).jobId, "job", "job ID, URL, or job name");
	if (directId !== undefined) {
		return { ref, jobId: directId, jobPath: `projects/${encodeProjectPath(ref.path)}/jobs/${directId}` };
	}

	const target = await resolvePipelineTarget(session.cwd, ref, params, signal);
	if (!target) {
		throw new ToolError(`Could not find a pipeline in ${ref.full} to look up job '${jobInput}'.`);
	}
	const { projectApiId, pipelineId } = target;
	const jobsPath = `projects/${projectApiId}/pipelines/${pipelineId}/jobs`;
	const jobs = await glabApiPaginated<GlJobApi>(session.cwd, ref.host, jobsPath, {}, 10, signal);
	const match = jobs
		.filter(job => job.name === jobInput && job.id !== undefined)
		.sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
	if (!match?.id) {
		const available = [...new Set(jobs.map(job => job.name).filter((name): name is string => Boolean(name)))];
		throw new ToolError(
			`Job '${jobInput}' not found in pipeline #${pipelineId}. Available jobs: ${available.join(", ") || "(none)"}.`,
		);
	}
	return { ref, jobId: match.id, pipelineId, jobPath: `projects/${projectApiId}/jobs/${match.id}` };
}

export async function executePipelineList(
	session: ToolSession,
	params: GitlabInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GlToolDetails>> {
	const mrStr = requireSingleMrIdentifier(params.mr, MR_SCOPE);
	const mrUrl = parseGitlabMrUrl(mrStr);
	const ref = await resolveGitlabProject(session.cwd, normalizeOptionalString(params.repo), mrUrl.project, signal);
	const project = `projects/${encodeProjectPath(ref.path)}`;
	const limit = resolveSearchLimit(params.limit);

	let endpoint: string;
	let query: Record<string, GlApiQueryValue>;
	let scopeNote: string | undefined;
	if (mrStr) {
		const iid = await resolveGitlabMrIid(session.cwd, ref, mrStr, signal);
		scopeNote = `MR !${iid}`;
		endpoint = `${project}/merge_requests/${iid}/pipelines`;
		query = { per_page: limit };
	} else {
		const since = normalizeOptionalString(params.since);
		const until = normalizeOptionalString(params.until);
		const refFilter = normalizeOptionalString(params.ref);
		if (refFilter) scopeNote = `ref ${refFilter}`;
		endpoint = `${project}/pipelines`;
		query = {
			per_page: limit,
			ref: refFilter,
			status: normalizeOptionalString(params.state),
			updated_after: since ? toGitlabIsoDateBound(since, "start") : undefined,
			updated_before: until ? toGitlabIsoDateBound(until, "end") : undefined,
		};
	}
	const pipelines = await glabApiJson<GlPipelineSummaryApi[]>(session.cwd, ref.host, endpoint, { query }, signal);

	const lines = [`# GitLab Pipelines in ${ref.full}`, ""];
	pushLine(lines, "Scope", scopeNote);
	pushLine(lines, "Count", pipelines.length);
	if (pipelines.length === 0) lines.push("", "No pipelines found.");
	for (const pipeline of pipelines) {
		lines.push("", `- #${pipeline.id ?? "?"} [${pipeline.status ?? "unknown"}]`);
		pushLine(lines, "  Ref", pipeline.ref);
		pushLine(lines, "  Commit", formatShortSha(pipeline.sha));
		pushLine(lines, "  Source", pipeline.source);
		pushLine(lines, "  Updated", pipeline.updated_at ?? pipeline.created_at);
		pushLine(lines, "  URL", pipeline.web_url);
	}

	return buildGlTextResult(lines.join("\n").trim(), `https://${ref.host}/${ref.path}/-/pipelines`, {
		repo: ref.full,
	});
}

async function fetchPipeline(cwd: string, host: string, target: PipelineTarget, signal?: AbortSignal) {
	const base = `projects/${target.projectApiId}/pipelines/${target.pipelineId}`;
	const [pipeline, jobs, bridges] = await Promise.all([
		glabApiJson<GlPipelineApi>(cwd, host, base, undefined, signal),
		glabApiPaginated<GlJobApi>(cwd, host, `${base}/jobs`, {}, 10, signal),
		glabApiPaginated<GlBridgeApi>(cwd, host, `${base}/bridges`, {}, 5, signal).catch(err => {
			if (err instanceof ToolAbortError) throw err;
			logger.debug("gl: ignoring bridges lookup error", { err: String(err) });
			return [] as GlBridgeApi[];
		}),
	]);
	return { pipeline, jobs, bridges };
}

/** Pipeline report shared by `pipeline_view` (verbose) and the final `pipeline_watch` result. */
function formatPipelineReport(repo: string, snapshot: PipelineSnapshot, fallback: number | string, verbose: boolean) {
	const { pipeline, jobs, bridges } = snapshot;
	const nowMs = Date.now();
	const lines = [`# Pipeline #${pipeline.id ?? fallback} [${pipeline.status ?? "unknown"}]`, ""];
	pushLine(lines, "Project", repo);
	pushLine(lines, "Ref", pipeline.ref);
	pushLine(lines, "Commit", formatShortSha(pipeline.sha));
	pushLine(lines, "Source", pipeline.source);
	if (pipeline.duration != null) pushLine(lines, "Duration", `${Math.round(pipeline.duration)}s`);
	if (verbose) {
		pushLine(lines, "Created", pipeline.created_at);
		pushLine(lines, "Finished", pipeline.finished_at ?? undefined);
	}
	pushLine(lines, "URL", pipeline.web_url);

	if (jobs.length === 0) {
		if (verbose) lines.push("", "## Jobs", "", "No jobs reported.");
	} else {
		lines.push("", `## Jobs (${jobs.length})`);
		for (const [stage, stageJobs] of Map.groupBy(jobs, job => job.stage ?? "default")) {
			lines.push("", `### Stage: ${stage}`, "");
			for (const job of stageJobs) {
				const dur = getJobDurationSeconds(job, nowMs);
				let line = `- [${job.status ?? "unknown"}] ${job.name ?? "job"}${dur !== undefined ? ` (${dur}s)` : ""}${allowBadge(job)}`;
				if (verbose) {
					if (job.failure_reason) line += ` — ${job.failure_reason}`;
					if (job.id !== undefined) line += `  id:${job.id}`;
				}
				lines.push(line);
				if (verbose && job.web_url) pushLine(lines, "  URL", job.web_url);
			}
		}
	}

	if (bridges.length > 0) {
		lines.push("", `## Downstream Bridges (${bridges.length})`, "");
		for (const bridge of bridges) {
			const allow = verbose ? "" : allowBadge(bridge);
			lines.push(
				`- [${bridge.status ?? "unknown"}] ${bridge.name ?? "bridge"} (${bridge.stage ?? "default"})${allow}${downstreamSuffix(bridge, true)}`,
			);
		}
	}
	return lines;
}

function summaryDetails(repo: string, pipeline: GlPipelineApi | undefined, pipelineId?: number): GlToolDetails {
	return pipeline
		? { repo, branch: pipeline.ref, headSha: pipeline.sha, pipelineId, status: pipeline.status }
		: { repo };
}

export async function executePipelineView(
	session: ToolSession,
	params: GitlabInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GlToolDetails>> {
	const ref = await resolveCiProject(session, params, signal, false);
	const target = await resolvePipelineTarget(session.cwd, ref, params, signal);
	if (!target) throw new ToolError(`No pipeline found in ${ref.full} for the requested target.`);
	const snapshot = await fetchPipeline(session.cwd, ref.host, target, signal);
	const { pipeline } = snapshot;
	const text = formatPipelineReport(ref.full, snapshot, target.pipelineId, true).join("\n").trim();
	const details = summaryDetails(ref.full, pipeline, pipeline.id ?? target.pipelineId);
	return buildGlTextResult(text, pipeline.web_url, details);
}

function buildWatchDetails(
	repo: string,
	snapshot: PipelineSnapshot | undefined,
	options: Pick<GlPipelineWatchViewDetails, "state" | "pollCount" | "note" | "failedLogs" | "ref">,
): GlPipelineWatchViewDetails {
	const nowMs = Date.now();
	const pipeline = snapshot?.pipeline;
	const toWatchJob = (
		job: (GlJobApi | GlBridgeApi) & { id: number },
		name: string,
		failureReason?: string | null,
	): GlPipelineWatchJobDetails => ({
		id: job.id,
		name,
		stage: job.stage,
		status: job.status,
		allowFailure: job.allow_failure,
		failureReason: failureReason ?? undefined,
		durationSeconds: getJobDurationSeconds(job, nowMs),
		url: job.web_url,
	});
	const jobs = [
		...(snapshot?.jobs ?? [])
			.filter(hasId)
			.map(job => toWatchJob(job, job.name ?? `job-${job.id}`, job.failure_reason)),
		...(snapshot?.bridges ?? [])
			.filter(hasId)
			.map(bridge =>
				toWatchJob(bridge, `${bridge.name ?? `trigger-${bridge.id}`} [trigger]${downstreamSuffix(bridge, false)}`),
			),
	];
	return {
		...options,
		repo,
		pipelineId: pipeline?.id,
		status: pipeline?.status,
		ref: pipeline ? pipeline.ref : options.ref,
		headSha: pipeline?.sha,
		source: pipeline?.source,
		url: pipeline?.web_url,
		jobs,
	};
}

function formatWatchSnapshotText(
	repo: string,
	snapshot: PipelineSnapshot | undefined,
	pollCount: number,
	note?: string,
) {
	if (!snapshot) {
		return [`Watching ${repo} (poll ${pollCount})`, note].filter(Boolean).join("\n");
	}
	const { pipeline, jobs, bridges } = snapshot;
	const lines = [
		`Watching pipeline #${pipeline.id ?? "?"} on ${repo} [${pipeline.status ?? "unknown"}] (poll ${pollCount})`,
	];
	pushLine(lines, "Ref", pipeline.ref);
	pushLine(lines, "Commit", formatShortSha(pipeline.sha));
	if (note) lines.push(note);
	if (jobs.length > 0 || bridges.length > 0) lines.push("");
	for (const job of jobs) {
		lines.push(`- [${job.status ?? "unknown"}] ${job.stage ?? "default"}/${job.name ?? "job"}${allowBadge(job)}`);
	}
	for (const bridge of bridges) {
		lines.push(
			`- [${bridge.status ?? "unknown"}] ${bridge.stage ?? "default"}/${bridge.name ?? "trigger"} [trigger]${allowBadge(bridge)}${downstreamSuffix(bridge, false)}`,
		);
	}
	return lines.join("\n").trim();
}

async function fetchFailedJobTraces(
	failedJobs: GlJobApi[],
	failedBridges: readonly GlBridgeApi[],
	tail: number,
	readTrace: (jobId: number) => Promise<TraceCapture>,
): Promise<FailedJobTrace[]> {
	const { results } = await mapWithConcurrencyLimit(
		failedJobs,
		TRACE_FETCH_CONCURRENCY,
		async (job, index): Promise<FailedJobTrace> => {
			if (index >= MAX_FAILED_JOB_TRACES) {
				const unavailableReason = `skipped trace fetch (exceeded ${MAX_FAILED_JOB_TRACES} failed jobs limit)`;
				return { job, available: false, unavailableReason };
			}
			if (job.id === undefined) return { job, available: false, unavailableReason: "missing job ID" };
			try {
				const captured = await readTrace(job.id);
				return {
					job,
					full: captured.text,
					tail: tailLogLines(captured.text, tail) ?? "(empty log)",
					available: true,
					truncated: captured.truncated,
				};
			} catch (err) {
				if (err instanceof ToolAbortError) throw err;
				return { job, available: false, unavailableReason: err instanceof Error ? err.message : String(err) };
			}
		},
	);
	const bridgeTraces = failedBridges.map((bridge): FailedJobTrace => {
		const ds = bridge.downstream_pipeline;
		const downstream = ds
			? `downstream pipeline #${ds.id} [${ds.status ?? "unknown"}]${ds.web_url ? ` ${ds.web_url}` : ""}`
			: "no downstream pipeline info";
		const { id, stage, status, web_url } = bridge;
		return {
			job: { id, name: `${bridge.name ?? "trigger"} [trigger]`, stage, status, web_url },
			available: false,
			unavailableReason: `trigger job failed (${downstream}); trigger jobs have no trace log`,
		};
	});
	// Without a pool signal every slot is filled unless a worker threw, which rejects above.
	return [...(results as FailedJobTrace[]), ...bridgeTraces];
}

function formatWatchFinalResult(
	project: string,
	snapshot: PipelineSnapshot,
	failedTraces: readonly FailedJobTrace[],
	tail: number,
	mode: "tail" | "full",
): string {
	const lines = formatPipelineReport(project, snapshot, "?", false);
	if (failedTraces.length > 0) lines.push("", "## Failed Jobs", "");
	for (const entry of failedTraces) {
		lines.push(`### ${entry.job.name ?? "job"} [${entry.job.status ?? "failed"}]`);
		pushLine(lines, "Stage", entry.job.stage);
		pushLine(lines, "Job ID", entry.job.id);
		pushLine(lines, "Failure reason", entry.job.failure_reason ?? undefined);
		pushLine(lines, "URL", entry.job.web_url);
		lines.push("");
		const text = mode === "full" ? entry.full : entry.tail;
		if (entry.available && text !== undefined) {
			const note = entry.truncated ? " (capture truncated after 8 MiB; end of job log not captured)" : "";
			const heading =
				mode === "full"
					? `${entry.truncated ? "Partial" : "Full"} log${note}:`
					: `Last ${tail}${entry.truncated ? " captured" : ""} log lines${note}:`;
			lines.push(heading, "```text", text, "```");
		} else {
			lines.push(mode === "full" ? "Full log unavailable." : "Log tail unavailable.");
			if (entry.unavailableReason) pushLine(lines, "Reason", entry.unavailableReason);
		}
		lines.push("");
	}
	return lines.join("\n").trim();
}

export async function executePipelineWatch(
	session: ToolSession,
	params: GitlabInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<GlToolDetails> | undefined,
): Promise<AgentToolResult<GlToolDetails>> {
	const projectRef = await resolveCiProject(session, params, signal, false);
	const repo = projectRef.full;
	const paramsRef = normalizeOptionalString(params.ref);
	const tail = resolveTailLimit(params.tail);
	const watchStartMs = Date.now();
	const waitInterval = () => {
		const fast = Date.now() - watchStartMs < RUN_WATCH_FAST_WINDOW_MS;
		return scheduler.wait((fast ? RUN_WATCH_INTERVAL_DEFAULT : RUN_WATCH_INTERVAL_SLOW) * 1000, { signal });
	};

	let consecutivePollFailures = 0;
	const handlePollError = async (err: unknown): Promise<void> => {
		if (signal?.aborted) throw err;
		consecutivePollFailures += 1;
		if (!isRateLimitedGhError(err) || consecutivePollFailures > RUN_WATCH_MAX_POLL_FAILURES) throw err;
		await scheduler.wait(RUN_WATCH_INTERVAL_SLOW * 1000, { signal });
	};

	let pollCount = 0;
	const emit = (snapshot: PipelineSnapshot | undefined, pipelineId?: number, note?: string): void => {
		onUpdate?.({
			content: [{ type: "text", text: formatWatchSnapshotText(repo, snapshot, pollCount, note) }],
			details: {
				...summaryDetails(repo, snapshot?.pipeline, pipelineId),
				watch: buildWatchDetails(repo, snapshot, { state: "watching", pollCount, note, ref: paramsRef }),
			},
		});
	};

	// Runs one poll step; a tolerated (rate-limited) failure backs off and yields `undefined`.
	const poll = async <T>(step: () => Promise<T>): Promise<{ value: T } | undefined> => {
		try {
			const value = await step();
			consecutivePollFailures = 0;
			return { value };
		} catch (err) {
			await handlePollError(err);
			return undefined;
		}
	};
	const resolveTarget = () => resolvePipelineTarget(session.cwd, projectRef, params, signal);
	let polled = await poll(resolveTarget);
	while (!polled) polled = await poll(resolveTarget);
	let target = polled.value;
	while (!target) {
		throwIfAborted(signal);
		if (Date.now() - watchStartMs >= RUN_WATCH_NO_RUNS_GIVE_UP_MS) {
			const elapsedSec = Math.round((Date.now() - watchStartMs) / 1000);
			return buildGlTextResult(
				`No pipelines found for ${repo} after ${elapsedSec}s (${pollCount} polls). Pass \`pipeline\`, \`mr\`, or \`ref\` explicitly.`,
				undefined,
				{ repo, watch: buildWatchDetails(repo, undefined, { state: "completed", pollCount, ref: paramsRef }) },
				{ useless: true },
			);
		}
		pollCount += 1;
		emit(undefined, undefined, "Waiting for pipeline to appear...");
		await waitInterval();
		target = (await poll(resolveTarget))?.value;
	}

	const { pipelineId, projectApiId } = target;
	const fetchSnapshot = () => fetchPipeline(session.cwd, projectRef.host, { pipelineId, projectApiId }, signal);
	const assess = (snapshot: PipelineSnapshot) => {
		const failedJobs = snapshot.jobs.filter(isRealFailure);
		const failedBridges = snapshot.bridges.filter(isRealFailure);
		const status = snapshot.pipeline.status;
		return {
			failedJobs,
			failedBridges,
			failing: failedJobs.length > 0 || failedBridges.length > 0,
			isTerminal: status !== undefined && TERMINAL_PIPELINE_STATUSES.has(status),
		};
	};

	while (true) {
		throwIfAborted(signal);
		pollCount += 1;

		const fetched = await poll(fetchSnapshot);
		if (!fetched) continue;
		let snapshot = fetched.value;
		emit(snapshot, pipelineId);

		let state = assess(snapshot);
		if (state.failing && !state.isTerminal) {
			const note = `Failure detected. Waiting ${RUN_WATCH_GRACE_DEFAULT}s to capture concurrent failures before fetching logs.`;
			emit(snapshot, pipelineId, note);
			await scheduler.wait(RUN_WATCH_GRACE_DEFAULT * 1000, { signal });
			try {
				// Always adopt the fresher snapshot: if an auto-retry replaced the failed attempt,
				// refetched failures drop to 0 and we must resume watching or report the new status.
				snapshot = await fetchSnapshot();
				state = assess(snapshot);
			} catch (err) {
				if (signal?.aborted) throw err;
				if (isRateLimitedGhError(err)) {
					await handlePollError(err);
					continue;
				}
			}
		}

		if (!state.failing && !state.isTerminal) {
			await waitInterval();
			continue;
		}
		const { pipeline } = snapshot;
		const details = summaryDetails(repo, pipeline, pipelineId);
		if (!state.failing) {
			return buildGlTextResult(formatWatchFinalResult(repo, snapshot, [], tail, "tail"), pipeline.web_url, {
				...details,
				watch: buildWatchDetails(repo, snapshot, { state: "completed", pollCount }),
			});
		}
		const { failedJobs, failedBridges } = state;
		const failedTraces = await fetchFailedJobTraces(failedJobs, failedBridges, tail, jobId =>
			fetchTrace(session.cwd, projectRef.host, `projects/${projectApiId}/jobs/${jobId}`, signal),
		);
		const failedLogs: GlPipelineWatchFailedLogDetails[] = failedTraces.map(({ job, ...entry }) => ({
			pipelineId,
			jobId: job.id ?? 0,
			jobName: job.name ?? `job-${job.id ?? "?"}`,
			stage: job.stage,
			status: job.status,
			tail: entry.tail,
			available: entry.available,
			unavailableReason: entry.unavailableReason,
		}));
		const watch = buildWatchDetails(repo, snapshot, { state: "completed", pollCount, failedLogs });
		const fullReport = formatWatchFinalResult(repo, snapshot, failedTraces, tail, "full");
		const artifactId = await saveArtifactText(session, fullReport);
		const prefix = failedTraces.some(entry => entry.truncated === true)
			? "Partial log (capture truncated after 8 MiB)"
			: "Full log";
		const artifactLabel =
			failedTraces.length === 1
				? `${prefix} for failed job '${failedTraces[0]!.job.name ?? failedTraces[0]!.job.id}'`
				: `${prefix}s for ${failedTraces.length} failed jobs`;
		const failedNames = [
			...failedJobs.map(job => job.name ?? String(job.id ?? "job")),
			...failedBridges.map(bridge => `${bridge.name ?? String(bridge.id ?? "trigger")} [trigger]`),
		];
		const report = formatWatchFinalResult(repo, snapshot, failedTraces, tail, "tail");
		const resultDetails = { ...details, failedJobs: failedNames, artifactId, watch };
		return buildGlTextResult(report, pipeline.web_url, resultDetails, { artifactId, artifactLabel });
	}
}

export async function executeJobLog(
	session: ToolSession,
	params: GitlabInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GlToolDetails>> {
	if (params.tail !== undefined && (!Number.isFinite(params.tail) || params.tail < 1)) {
		throw new ToolError("tail must be a positive number (>= 1)");
	}
	const tail = Math.min(Math.max(1, Math.floor(params.tail ?? JOB_LOG_TAIL_DEFAULT)), JOB_LOG_TAIL_MAX);
	const { ref, jobPath, ...resolved } = await resolveCiJob(session, params, signal);
	const [job, captured] = await Promise.all([
		glabApiJson<GlJobApi>(session.cwd, ref.host, jobPath, undefined, signal),
		fetchTrace(session.cwd, ref.host, jobPath, signal),
	]);

	const normalizedTrace = captured.text.endsWith("\n") ? captured.text.slice(0, -1) : captured.text;
	const logLines = normalizedTrace.length === 0 ? [] : normalizedTrace.split("\n");
	const overTail = logLines.length > tail;
	const artifactId = overTail || captured.truncated ? await saveArtifactText(session, captured.text) : undefined;
	const pipelineId = job.pipeline?.id ?? resolved.pipelineId;

	const lines = [`# Job #${job.id ?? resolved.jobId}: ${job.name ?? "job"} [${job.status ?? "unknown"}]`, ""];
	pushLine(lines, "Project", ref.full);
	pushLine(lines, "Stage", job.stage);
	pushLine(lines, "Pipeline", pipelineId);
	pushLine(lines, "Ref", job.ref);
	if (job.failure_reason) pushLine(lines, "Failure reason", job.failure_reason);
	pushLine(lines, "URL", job.web_url);
	const truncatedNote = "trace truncated after 8 MiB; end of job log not captured";
	let heading: string;
	if (captured.truncated) {
		heading = overTail
			? `Last ${tail} of ${logLines.length} captured log lines (${truncatedNote}):`
			: `Partial log (${logLines.length} lines; ${truncatedNote}):`;
	} else {
		heading = overTail ? `Last ${tail} of ${logLines.length} log lines:` : `Log (${logLines.length} lines):`;
	}
	const body = overTail ? logLines.slice(-tail).join("\n") : normalizedTrace;
	lines.push("", heading, "```text", body, "```");

	const details = { repo: ref.full, branch: job.ref, pipelineId, jobId: job.id ?? resolved.jobId, status: job.status };
	const artifactLabel = captured.truncated ? "Partial job log (capture truncated after 8 MiB)" : "Full job log";
	return buildGlTextResult(
		lines.join("\n").trim(),
		job.web_url,
		{ ...details, artifactId },
		{ artifactId, artifactLabel },
	);
}

export async function executeJobRetry(
	session: ToolSession,
	params: GitlabInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GlToolDetails>> {
	const { ref, jobId, jobPath, ...resolved } = await resolveCiJob(session, params, signal);
	const retried = await glabApiJson<GlJobApi>(session.cwd, ref.host, `${jobPath}/retry`, { method: "POST" }, signal);
	const pipelineId = retried.pipeline?.id ?? resolved.pipelineId;

	const lines = [`# Retried Job #${jobId}`, ""];
	pushLine(lines, "New job ID", retried.id);
	pushLine(lines, "Name", retried.name);
	pushLine(lines, "Stage", retried.stage);
	pushLine(lines, "Status", retried.status);
	pushLine(lines, "Pipeline", pipelineId);
	pushLine(lines, "URL", retried.web_url);

	return buildGlTextResult(lines.join("\n").trim(), retried.web_url, {
		repo: ref.full,
		pipelineId,
		jobId: retried.id,
		status: retried.status,
	});
}

export async function executeCiLint(
	session: ToolSession,
	params: GitlabInput,
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<GlToolDetails>> {
	const explicitRepo = normalizeOptionalString(params.repo);
	const ref = explicitRepo ? await resolveGitlabProject(session.cwd, explicitRepo, undefined, signal) : undefined;
	const args = ["ci", "lint"];
	if (ref) args.push("-R", formatGitlabProjectArg(ref.full));
	if (params.dryRun === true) args.push("--dry-run");
	const refFlag = normalizeOptionalString(params.ref);
	if (refFlag) args.push("--ref", refFlag);
	if (params.includeJobs === true) args.push("--include-jobs");
	const ciPath = normalizeOptionalString(params.path);
	if (ciPath) {
		if (ciPath.startsWith("-")) {
			throw new ToolError(`Invalid CI config path '${ciPath}': path must not start with '-'.`);
		}
		args.push(ciPath);
	}

	const output = await gitlab.text(session.cwd, args, signal);
	return buildGlTextResult(output.trim() || "CI configuration is valid.", undefined, {
		repo: ref?.full,
		branch: refFlag,
	});
}

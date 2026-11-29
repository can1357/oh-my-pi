/** `gitlab` — glab CLI dispatch: projects, files, MRs, discussions, search, checkout/push, CI pipelines. */
import type { ReactNode } from "react";
import { Badge, Row } from "../parts";
import { isRecord, num, str, truncate } from "../util";
import {
	CreateSalient,
	ciTone,
	createForgeRenderer,
	FailedLogTail,
	formatIdList,
	SalientPair,
	SearchSalient,
	shortSha,
} from "./forge";

const SUCCESS_STATUSES: Record<string, true> = { success: true, skipped: true, manual: true };
const FAILURE_STATUSES: Record<string, true> = { failed: true, canceled: true };
const RUNNING_STATUSES: Record<string, true> = { running: true };
const PIPELINE_STATUSES = { success: SUCCESS_STATUSES, failure: FAILURE_STATUSES, running: RUNNING_STATUSES };

function mrId(value: string): string | null {
	const trimmed = value.trim();
	if (!trimmed) return null;
	const direct = /^!?(\d+)$/.exec(trimmed);
	if (direct) return `!${direct[1]}`;
	const match = /\/merge_requests\/(\d+)/.exec(trimmed);
	if (match) return `!${match[1]}`;
	return truncate(trimmed, 40);
}

function Salient({ args }: { args: Record<string, unknown> }): ReactNode {
	const op = str(args.op) ?? "";
	const repo = str(args.repo) ?? str(args.group);
	if (op.startsWith("search_")) return <SearchSalient args={args} repo={repo} />;
	if (
		op === "mr_checkout" ||
		op === "mr_push" ||
		op === "mr_update" ||
		op === "mr_discussions" ||
		op === "mr_note" ||
		op === "mr_discussion_resolve"
	) {
		return <SalientPair primary={formatIdList(args.mr, mrId) ?? str(args.ref)} muted={repo} />;
	}
	if (op === "mr_create") return <CreateSalient args={args} />;
	if (op === "pipeline_watch" || op === "pipeline_view") {
		const pipeline = str(args.pipeline);
		const mr = formatIdList(args.mr, mrId);
		const ref = str(args.ref);
		if (pipeline) return <span>pipeline {truncate(pipeline, 50)}</span>;
		if (mr) return <span>{mr} pipeline</span>;
		return <span className="tv-muted">{ref ?? "current branch"} pipeline</span>;
	}
	if (op === "job_log" || op === "job_retry") {
		const job = str(args.job);
		return <SalientPair primary={job && truncate(job, 50)} muted={repo} />;
	}
	const path = str(args.path);
	const ref = str(args.ref);
	return (
		<>
			{path && <span>{truncate(path, 50)}</span>}
			{repo && <span className="tv-muted">{repo}</span>}
			{ref && <span className="tv-muted">{ref}</span>}
		</>
	);
}

function jobVisual(job: Record<string, unknown>): { icon: string; cls: string } {
	const status = str(job.status) ?? "";
	if (SUCCESS_STATUSES[status]) return { icon: "✓", cls: "tv-ok-text" };
	if (FAILURE_STATUSES[status]) {
		return job.allowFailure === true ? { icon: "!", cls: "tv-warn-text" } : { icon: "✕", cls: "tv-err-text" };
	}
	if (RUNNING_STATUSES[status]) return { icon: "●", cls: "tv-warn-text" };
	return { icon: "○", cls: "tv-faint" };
}

function WatchView({ watch }: { watch: Record<string, unknown> }): ReactNode {
	const repo = str(watch.repo) ?? "";
	const watching = str(watch.state) === "watching";
	const pipelineId = num(watch.pipelineId);
	const ref = str(watch.ref);
	const sha = str(watch.headSha);
	const status = str(watch.status);
	const target = pipelineId !== null ? `pipeline #${pipelineId}` : "pipeline";
	const header = `${watching ? "watching " : ""}${target}${ref ? ` (${ref})` : ""}${sha ? ` ${shortSha(sha)}` : ""} on ${repo}`;
	const note = str(watch.note);
	const jobs = Array.isArray(watch.jobs) ? watch.jobs : [];
	const failedLogs = Array.isArray(watch.failedLogs) ? watch.failedLogs : [];
	const tone = ciTone(status, status, PIPELINE_STATUSES);

	return (
		<>
			<div className="tv-muted">
				{header} {status && <Badge tone={tone}>{status}</Badge>}
			</div>
			{note && <div className="tv-faint">{note}</div>}
			<div className="tv-list">
				{jobs.length === 0 && (
					<Row>
						<span className="tv-faint">waiting for pipeline jobs…</span>
					</Row>
				)}
				{jobs.map((job, index) => {
					if (!isRecord(job)) return null;
					const visual = jobVisual(job);
					const duration = num(job.durationSeconds);
					const stage = str(job.stage);
					return (
						<Row key={num(job.id) ?? index}>
							<span className={visual.cls}>{visual.icon}</span>{" "}
							{stage && <span className="tv-muted">{stage}: </span>}
							<span>{str(job.name) ?? "job"}</span>
							{job.allowFailure === true && <span className="tv-faint"> (allowed to fail)</span>}
							{duration !== null && <span className="tv-faint"> {duration}s</span>}
						</Row>
					);
				})}
			</div>
			{failedLogs.map((entry, index) => {
				if (!isRecord(entry)) return null;
				const jobName = str(entry.jobName) ?? "job";
				const stage = str(entry.stage);
				const jobId = num(entry.jobId);
				const title = `${jobName}${stage ? ` — ${stage}` : ""}${jobId !== null ? ` #${jobId}` : ""}`;
				return <FailedLogTail title={title} entry={entry} key={index} />;
			})}
		</>
	);
}

export const gitlabRenderer = createForgeRenderer({
	Salient,
	WatchView,
	checkout: { idKey: "mrIid", prefix: "!", label: "MR" },
	detailKeys: ["repo", "branch", "worktreePath", "remote", "remoteBranch", "headSha", "pipelineId", "jobId", "status"],
});

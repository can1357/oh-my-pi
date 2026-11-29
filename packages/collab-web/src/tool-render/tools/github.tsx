/** `github` — gh CLI dispatch: repo views, PRs, searches, Actions run watch. */
import type { ReactNode } from "react";
import { Badge, Kv, Row } from "../parts";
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

const SUCCESS_CONCLUSIONS: Record<string, true> = { success: true, neutral: true, skipped: true };
const FAILURE_CONCLUSIONS: Record<string, true> = {
	failure: true,
	timed_out: true,
	cancelled: true,
	action_required: true,
	startup_failure: true,
};
const RUNNING_STATUSES: Record<string, true> = { in_progress: true };
const RUN_STATUSES = { success: SUCCESS_CONCLUSIONS, failure: FAILURE_CONCLUSIONS, running: RUNNING_STATUSES };

/** `123`, a PR/issue URL, or a branch name → `#123` or a truncated literal. */
function issueId(value: string): string | null {
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (/^\d+$/.test(trimmed)) return `#${trimmed}`;
	const match = trimmed.match(/\/(?:issues|pull)\/(\d+)/);
	if (match) return `#${match[1]}`;
	return truncate(trimmed, 40);
}

function Salient({ args }: { args: Record<string, unknown> }): ReactNode {
	const op = str(args.op) ?? "";
	const repo = str(args.repo);
	if (op.startsWith("search_")) return <SearchSalient args={args} repo={repo} />;
	if (op === "pr_checkout" || op === "pr_push") {
		return <SalientPair primary={formatIdList(args.pr, issueId) ?? str(args.branch)} muted={repo} />;
	}
	if (op === "pr_create") return <CreateSalient args={args} />;
	if (op === "run_watch") {
		const run = str(args.run);
		const branch = str(args.branch);
		if (run) return <span>run {truncate(run, 50)}</span>;
		return <span className="tv-muted">{branch ?? "HEAD"} workflow runs</span>;
	}
	return <SalientPair primary={repo} muted={str(args.branch)} />;
}

function jobVisual(job: Record<string, unknown>): { icon: string; cls: string } {
	const conclusion = str(job.conclusion);
	const status = str(job.status);
	if (conclusion && SUCCESS_CONCLUSIONS[conclusion]) return { icon: "✓", cls: "tv-ok-text" };
	if (conclusion && FAILURE_CONCLUSIONS[conclusion]) return { icon: "✕", cls: "tv-err-text" };
	if (status && RUNNING_STATUSES[status]) return { icon: "●", cls: "tv-warn-text" };
	return { icon: "○", cls: "tv-faint" };
}

function RunBlock({ run }: { run: Record<string, unknown> }): ReactNode {
	const label = str(run.workflowName) ?? str(run.displayTitle) ?? "GitHub Actions";
	const meta: string[] = [];
	const branch = str(run.branch);
	const sha = str(run.headSha);
	if (branch) meta.push(branch);
	else if (sha) meta.push(shortSha(sha));
	const id = num(run.id);
	if (id !== null) meta.push(`#${id}`);
	const conclusion = str(run.conclusion);
	const status = str(run.status);
	const tone = ciTone(conclusion, status, RUN_STATUSES);
	const jobs = Array.isArray(run.jobs) ? run.jobs : [];
	return (
		<div className="tv-list">
			<Row>
				<span>{label}</span> <span className="tv-muted">{meta.join("  ")}</span>{" "}
				{(conclusion || status) && <Badge tone={tone}>{conclusion ?? status}</Badge>}
			</Row>
			{jobs.length === 0 && (
				<Row>
					<span className="tv-faint">waiting for workflow jobs…</span>
				</Row>
			)}
			{jobs.map((job, index) => {
				if (!isRecord(job)) return null;
				const visual = jobVisual(job);
				const duration = num(job.durationSeconds);
				return (
					<Row key={num(job.id) ?? index}>
						<span className={visual.cls}>{visual.icon}</span> <span>{str(job.name) ?? "job"}</span>
						{duration !== null && <span className="tv-faint"> {duration}s</span>}
					</Row>
				);
			})}
		</div>
	);
}

function WatchView({ watch }: { watch: Record<string, unknown> }): ReactNode {
	const repo = str(watch.repo) ?? "";
	const watching = str(watch.state) === "watching";
	const run = isRecord(watch.run) ? watch.run : null;
	const runId = run ? num(run.id) : null;
	let header: string;
	if (str(watch.mode) === "run" && runId !== null) {
		header = `${watching ? "watching " : ""}run #${runId} on ${repo}`;
	} else {
		const sha = str(watch.headSha);
		const target = sha ? shortSha(sha) : "this commit";
		header = watching ? `watching ${target} on ${repo}` : `workflow runs for ${target} on ${repo}`;
	}
	const note = str(watch.note);
	const runs: Record<string, unknown>[] = [];
	if (run) runs.push(run);
	else if (Array.isArray(watch.runs)) {
		for (const item of watch.runs) {
			if (isRecord(item)) runs.push(item);
		}
	}
	const failedLogs = Array.isArray(watch.failedLogs) ? watch.failedLogs : [];
	return (
		<>
			<div className="tv-muted">{header}</div>
			{note && <div className="tv-faint">{note}</div>}
			{runs.length === 0 && <div className="tv-faint">waiting for workflow runs…</div>}
			{runs.map((item, index) => (
				<RunBlock run={item} key={num(item.id) ?? index} />
			))}
			{failedLogs.map((entry, index) => {
				if (!isRecord(entry)) return null;
				const jobName = str(entry.jobName) ?? "job";
				const workflow = str(entry.workflowName);
				const failedRunId = num(entry.runId);
				const context = workflow ?? "run";
				const title = `${jobName} — ${context}${failedRunId !== null ? ` #${failedRunId}` : ""}`;
				return <FailedLogTail title={title} entry={entry} key={index} />;
			})}
		</>
	);
}

/** `details.runIds` as one `runs` row. */
function runIdsRows(details: Record<string, unknown>): ReactNode[] {
	if (!Array.isArray(details.runIds)) return [];
	const ids: string[] = [];
	for (const id of details.runIds) {
		if (typeof id === "number") ids.push(`#${id}`);
	}
	if (ids.length === 0) return [];
	return [
		<Kv k="runs" key="runs">
			{ids.join(", ")}
		</Kv>,
	];
}

export const githubRenderer = createForgeRenderer({
	Salient,
	WatchView,
	checkout: { idKey: "prNumber", prefix: "#", label: "PR" },
	detailKeys: ["repo", "branch", "worktreePath", "remote", "remoteBranch", "headSha", "runId", "status", "conclusion"],
	extraDetailRows: runIdsRows,
});

import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { GhRunJobSnapshot, GhToolDetails } from "@oh-my-pi/pi-tui/tools/github";
import { truncateLineBytes } from "@oh-my-pi/pi-tui/tools/streaming-output";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { github } from "../utils/github";
import type { ToolSession } from ".";
import {
	buildTextResult,
	ghApiHostArgs,
	normalizeBlock,
	normalizeOptionalString,
	normalizeText,
	parseRepoRef,
	requireNonEmpty,
	resolveGitHubRepo,
} from "./gh-common";
import { fetchRunJobs, parseRunReference } from "./gh-run-watch";
import type { GithubInput } from "./gh-types";

const RUN_LOGS_ERROR_MAX_BYTES = 512;

/**
 * Pick the one job a `--job` selector names. Exact numeric IDs and exact
 * (case-insensitive) names win; otherwise a unique case-insensitive prefix
 * resolves. Ambiguity and misses are errors that list the jobs the run has.
 */
export function matchRunJob(jobs: GhRunJobSnapshot[], selector: string): GhRunJobSnapshot {
	const names = jobs.map(job => job.name);
	const listing = names.length > 0 ? names.join(", ") : "(none)";
	const fail = (reason: string): never => {
		throw new ToolError(`${reason} Jobs in the run: ${listing}`);
	};

	if (/^\d+$/.test(selector)) {
		const byId = jobs.filter(job => String(job.id) === selector);
		if (byId.length === 1) return byId[0]!;
	}
	const lowered = selector.toLowerCase();
	const exact = jobs.filter(job => job.name.toLowerCase() === lowered);
	if (exact.length === 1) return exact[0]!;
	if (exact.length > 1) {
		fail(
			`Job '${selector}' matches ${exact.length} jobs: ${exact.map(job => job.name).join(", ")}. Use the job ID instead.`,
		);
	}

	const prefixed = jobs.filter(job => job.name.toLowerCase().startsWith(lowered));
	if (prefixed.length === 1) return prefixed[0]!;
	if (prefixed.length > 1) {
		fail(
			`Job '${selector}' matches ${prefixed.length} jobs: ${prefixed.map(job => job.name).join(", ")}. Use a longer prefix or the job ID.`,
		);
	}

	return fail(`No job matches '${selector}' in this run.`);
}

export function resolveRunLogsTail(value: number | undefined): number | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!Number.isFinite(value) || value <= 0) {
		throw new ToolError("tail must be a positive number");
	}
	return Math.floor(value);
}

function tailLogText(log: string, tail: number | undefined): string {
	if (tail === undefined) {
		return log;
	}
	const lines = log.split("\n");
	return lines.slice(-tail).join("\n").trimEnd();
}

export async function fetchJobLog(
	cwd: string,
	repo: string,
	job: GhRunJobSnapshot,
	signal?: AbortSignal,
): Promise<{ log?: string; unavailableReason?: string }> {
	const ref = parseRepoRef(repo);
	const args = ["api", ...ghApiHostArgs(ref), `/repos/${ref.slug}/actions/jobs/${job.id}/logs`];
	// `gh api` refuses a response holding terminal escapes unless this flag is
	// passed; older gh builds predate it, so retry once without it and let the
	// normalizer strip the escapes this op returns itself.
	let result = await github.run(cwd, [...args, "--allow-escape-sequences"], signal);
	if (result.exitCode !== 0 && /^unknown flag: --allow-escape-sequences(?:\r?\n|$)/.test(result.stderr)) {
		result = await github.run(cwd, args, signal);
	}
	if (result.exitCode === 0) {
		const log = normalizeBlock(result.stdout);
		// A queued job answers 200 with an empty body: there is no log yet, and
		// that is information rather than a failure.
		if (!log) {
			return {
				unavailableReason: `job '${job.name}' (${job.id}) has no log output yet (${job.status ?? "unknown status"}).`,
			};
		}
		return { log };
	}

	const stderr = normalizeText(result.stderr);
	const reason = truncateLineBytes(
		`gh failed with exit code ${result.exitCode}${stderr ? `: ${stderr}` : "."}`,
		RUN_LOGS_ERROR_MAX_BYTES,
	).text;
	// GitHub answers 404 while a queued job has no downloadable log. Report the
	// job's own state instead of failing the read.
	if (!job.completedAt && (job.status === "queued" || job.status === "waiting" || job.status === "pending")) {
		return { unavailableReason: `job '${job.name}' (${job.id}) has no log output yet (${job.status}).` };
	}
	throw new ToolError(`GitHub log read failed for job '${job.name}' (${job.id}) in run: ${reason}`);
}

export async function executeRunLogs(
	session: ToolSession,
	params: GithubInput,
	signal?: AbortSignal,
): Promise<AgentToolResult<GhToolDetails>> {
	const explicitRepo = normalizeOptionalString(params.repo);
	const runReference = parseRunReference(params.run);
	const repo = await resolveGitHubRepo(session.cwd, explicitRepo, runReference.repo, signal);
	if (runReference.runId === undefined) {
		throw new ToolError("run_logs requires a numeric run ID or a full GitHub Actions run URL");
	}
	const selector = requireNonEmpty(normalizeOptionalString(params.job), "job");
	const tail = resolveRunLogsTail(params.tail);

	const jobs = await fetchRunJobs(session.cwd, repo, runReference.runId, signal);
	const job = matchRunJob(jobs, selector);
	const details: GhToolDetails = {
		repo,
		runId: runReference.runId,
		status: job.status,
		conclusion: job.conclusion,
	};

	const fetched = await fetchJobLog(session.cwd, repo, job, signal);
	if (fetched.unavailableReason) {
		return buildTextResult(`[No log output yet: ${fetched.unavailableReason}]`, undefined, details);
	}
	return buildTextResult(tailLogText(fetched.log ?? "", tail), undefined, details);
}

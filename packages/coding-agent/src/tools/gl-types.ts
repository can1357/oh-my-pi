import { type } from "@oh-my-pi/omptype";

export const gitlabSchema = type({
	op: type(
		"'repo_view' | 'file_read' | 'issue_view' | 'mr_create' | 'mr_update' | 'mr_checkout' | 'mr_push' | 'mr_discussions' | 'mr_note' | 'mr_discussion_resolve' | 'search_mrs' | 'search_issues' | 'search_code' | 'search_commits' | 'search_projects' | 'pipeline_list' | 'pipeline_view' | 'pipeline_watch' | 'job_log' | 'job_retry' | 'ci_lint'",
	).describe("gitlab operation"),
	"repo?": type("string").describe("[host/]group/project (nested groups supported)"),
	"group?": type("string").describe("[host/]group path for search scoping"),
	"ref?": type("string").describe("branch, tag, commit sha, or local mr branch"),
	"path?": type("string").describe("repository-relative file or directory path"),
	"mr?": type("string | string[]").describe("merge request iid, !iid, url, or branch"),
	"issue?": type("string").describe("issue iid, #iid, or url"),
	"force?": type("boolean").describe("reset existing local branch"),
	"forceWithLease?": type("boolean").describe("force-with-lease push"),
	"title?": type("string").describe("merge request title"),
	"body?": type("string").describe("markdown body or comment text"),
	"sourceBranch?": type("string").describe("mr source branch"),
	"targetBranch?": type("string").describe("mr target branch"),
	"draft?": type("boolean").describe("mark mr as draft/ready or filter draft state"),
	"fill?": type("boolean").describe("auto-fill mr title and description from commits"),
	"removeSourceBranch?": type("boolean").describe("delete source branch when mr is merged"),
	"squash?": type("boolean").describe("squash commits when mr is merged"),
	"reviewer?": type("string[]").describe("reviewer usernames"),
	"assignee?": type("string[]").describe("assignee usernames"),
	"label?": type("string[]").describe("labels"),
	"discussionId?": type("string").describe("discussion id or >=8-char prefix"),
	"resolved?": type("boolean").describe("set discussion resolved state"),
	"line?": type("number").describe("new-side line number for diff comment"),
	"oldLine?": type("number").describe("old-side line number for diff comment"),
	"resolvable?": type("boolean").describe("create general note as resolvable discussion (default true)"),
	"internal?": type("boolean").describe("post internal note (not allowed on diff comments)"),
	"state?": type("string").describe("filter state (opened/closed/merged/all/unresolved/resolved or pipeline status)"),
	"noteType?": type("'diff' | 'general' | 'system' | 'all'").describe("discussion note type filter"),
	"author?": type("string").describe("author username filter"),
	"query?": type("string").describe("search query"),
	"since?": type("string").describe("lower-bound date filter"),
	"until?": type("string").describe("upper-bound date filter"),
	"dateField?": type("'created' | 'updated'").describe("date field for search filters"),
	"limit?": type("number").describe("max results"),
	"pipeline?": type("string").describe("pipeline id or url"),
	"job?": type("string").describe("job id, url, or job name"),
	"tail?": type("number").describe("log lines to show"),
	"dryRun?": type("boolean").describe("run ci_lint as dry run"),
	"includeJobs?": type("boolean").describe("include expanded jobs in ci_lint output"),
});

export type GitlabInput = typeof gitlabSchema.infer;

export interface GlUserApi {
	username?: string;
	name?: string;
}

export interface GlProjectApi {
	name?: string;
	path_with_namespace?: string;
	description?: string | null;
	visibility?: string;
	default_branch?: string | null;
	web_url?: string;
	http_url_to_repo?: string;
	ssh_url_to_repo?: string;
	star_count?: number;
	forks_count?: number;
	open_issues_count?: number;
	archived?: boolean;
	topics?: string[];
	tag_list?: string[];
	readme_url?: string | null;
	last_activity_at?: string;
}

export interface GlPipelineSummaryApi {
	id?: number;
	project_id?: number;
	sha?: string;
	ref?: string;
	status?: string;
	source?: string;
	created_at?: string;
	updated_at?: string;
	web_url?: string;
}

/** Run timing shared by pipelines, jobs, and bridges. */
interface GlRunTimingApi {
	started_at?: string | null;
	finished_at?: string | null;
	duration?: number | null;
}

export type GlPipelineApi = GlPipelineSummaryApi & GlRunTimingApi;

/** Fields jobs and bridges share as pipeline graph nodes. */
interface GlCiNodeApi extends GlRunTimingApi {
	id?: number;
	name?: string;
	stage?: string;
	status?: string;
	allow_failure?: boolean;
	web_url?: string;
}

export interface GlJobApi extends GlCiNodeApi {
	failure_reason?: string | null;
	ref?: string;
	pipeline?: GlPipelineSummaryApi | null;
}

export interface GlBridgeApi extends GlCiNodeApi {
	downstream_pipeline?: GlPipelineSummaryApi | null;
}

/** Fields merge requests and issues share. */
interface GlWorkItemApi {
	iid?: number;
	title?: string;
	description?: string | null;
	state?: string;
	author?: GlUserApi | null;
	assignees?: GlUserApi[];
	labels?: string[];
	milestone?: { title?: string } | null;
	web_url?: string;
	created_at?: string;
	updated_at?: string;
}

export interface GlMrApi extends GlWorkItemApi {
	source_project_id?: number;
	target_project_id?: number;
	draft?: boolean;
	work_in_progress?: boolean;
	source_branch?: string;
	target_branch?: string;
	sha?: string;
	merge_status?: string;
	detailed_merge_status?: string;
	has_conflicts?: boolean;
	blocking_discussions_resolved?: boolean;
	reviewers?: GlUserApi[];
	diff_refs?: { base_sha?: string | null; head_sha?: string | null; start_sha?: string | null } | null;
	head_pipeline?: GlPipelineSummaryApi | null;
	pipeline?: GlPipelineSummaryApi | null;
	remove_source_branch?: boolean;
	squash?: boolean;
	allow_collaboration?: boolean;
}

export interface GlApprovalsApi {
	approvals_required?: number;
	approved_by?: Array<{ user?: GlUserApi | null }>;
}

export interface GlNotePositionApi {
	old_path?: string | null;
	new_path?: string | null;
	old_line?: number | null;
	new_line?: number | null;
}

export interface GlNoteApi {
	id?: number;
	type?: string | null;
	body?: string;
	author?: GlUserApi | null;
	created_at?: string;
	system?: boolean;
	resolvable?: boolean;
	resolved?: boolean;
	internal?: boolean;
	position?: GlNotePositionApi | null;
}

export interface GlDiscussionApi {
	id?: string;
	notes?: GlNoteApi[];
}

export interface GlIssueApi extends GlWorkItemApi {
	confidential?: boolean;
	issue_type?: string;
}

export interface GlTreeEntryApi {
	name?: string;
	type?: "tree" | "blob" | "commit" | string;
	path?: string;
}

export interface GlFileApi {
	size?: number;
	encoding?: string;
	content?: string;
	ref?: string;
}

export interface GlSearchCodeItemApi {
	data?: string;
	path?: string;
	filename?: string;
	ref?: string;
	startline?: number;
	project_id?: number;
}

export interface GlSearchCommitItemApi {
	id?: string;
	short_id?: string;
	title?: string;
	message?: string;
	author_name?: string;
	authored_date?: string;
	committed_date?: string;
	web_url?: string;
	project_id?: number;
}

import { type } from "@oh-my-pi/omptype";

export const githubSchema = type({
	op: type(
		"'repo_view' | 'file_read' | 'pr_create' | 'pr_update' | 'pr_checkout' | 'pr_push' | 'search_issues' | 'search_prs' | 'search_code' | 'search_commits' | 'search_repos' | 'run_watch'",
	).describe("github operation"),
	"repo?": type("string").describe("owner/repo"),
	"branch?": type("string").describe("branch"),
	"path?": type("string").describe("repository-relative file or directory path (optional :start-end line range)"),
	"pr?": type("string | string[]").describe("pr number, url, or branch"),
	"force?": type("boolean").describe("reset existing local branch"),
	"forceWithLease?": type("boolean").describe("force-with-lease push"),
	"title?": type("string").describe("pr title"),
	"body?": type("string").describe("pr body markdown"),
	"base?": type("string").describe("pr base branch"),
	"head?": type("string").describe("pr head branch"),
	"draft?": type("boolean").describe("open pr as draft or toggle draft state on pr_update"),
	"fill?": type("boolean").describe("auto-fill pr title/body from commits"),
	"reviewer?": type("string[]").describe("reviewers"),
	"assignee?": type("string[]").describe("assignees"),
	"label?": type("string[]").describe("labels"),
	"state?": type("'open' | 'closed'").describe("pr state"),
	"query?": type("string").describe("search query"),
	"since?": type("string").describe("lower-bound date filter"),
	"until?": type("string").describe("upper-bound date filter"),
	"dateField?": type("'created' | 'updated'").describe("date field"),
	"limit?": type("number").describe("max results"),
	"run?": type("string").describe("actions run id or url"),
	"tail?": type("number").describe("log lines per failed job"),
});

export type GithubInput = typeof githubSchema.infer;

export interface GhUser {
	login?: string;
	name?: string | null;
}

export interface GhLabel {
	name?: string;
}

export interface GhSearchCommitGitActor {
	name?: string;
	email?: string;
	date?: string;
}

// `/search/<endpoint>` REST shapes (subset), projected into the `GhSearch*Result` shapes. We call the API directly
// because `gh search prs|issues` quotes multi-token positional queries (`is:"merged is:pr"`) and returns 0 hits.
export interface GhApiSearchResponse<T> {
	total_count?: number;
	items?: T[];
}
export type GhApiUser = GhUser;
export type GhApiLabel = GhLabel;
export interface GhApiSearchIssueItem {
	number?: number;
	title?: string;
	state?: string;
	user?: GhApiUser | null;
	labels?: GhApiLabel[];
	created_at?: string;
	updated_at?: string;
	html_url?: string;
	repository_url?: string;
	pull_request?: { merged_at?: string | null } | null;
}
export interface GhApiSearchCodeItem {
	name?: string;
	path?: string;
	sha?: string;
	html_url?: string;
	repository?: { full_name?: string } | null;
	text_matches?: GhSearchCodeTextMatch[];
}
export interface GhApiSearchCommitItem {
	sha?: string;
	node_id?: string;
	html_url?: string;
	author?: GhApiUser | null;
	committer?: GhApiUser | null;
	commit?: GhSearchCommitDetail | null;
	repository?: { full_name?: string } | null;
}
export interface GhApiSearchRepoItem {
	full_name?: string;
	description?: string | null;
	language?: string | null;
	stargazers_count?: number;
	forks_count?: number;
	open_issues_count?: number;
	archived?: boolean;
	fork?: boolean;
	private?: boolean;
	visibility?: string | null;
	updated_at?: string;
	created_at?: string;
	html_url?: string;
	owner?: GhApiUser | null;
}

export interface GhComment {
	author?: GhUser | null;
	body?: string;
	createdAt?: string;
	url?: string;
	isMinimized?: boolean;
}

export interface GhRepoViewData {
	nameWithOwner?: string;
	description?: string | null;
	url?: string;
	sshUrl?: string;
	defaultBranchRef?: { name?: string } | null;
	homepageUrl?: string | null;
	forkCount?: number;
	isArchived?: boolean;
	isFork?: boolean;
	primaryLanguage?: { name?: string } | null;
	repositoryTopics?: { name?: string; topic?: { name?: string } }[];
	stargazerCount?: number;
	updatedAt?: string;
	viewerPermission?: string | null;
	visibility?: string | null;
}

export interface GhIssueViewData {
	author?: GhUser | null;
	body?: string | null;
	comments?: GhComment[];
	createdAt?: string;
	labels?: GhLabel[];
	number?: number;
	state?: string;
	stateReason?: string | null;
	title?: string;
	updatedAt?: string;
	url?: string;
}

export interface GhPrFile {
	path?: string;
	additions?: number;
	deletions?: number;
	changeType?: string;
}

export interface GhPrViewData extends GhIssueViewData {
	baseRefName?: string;
	files?: GhPrFile[];
	headRefName?: string;
	headRefOid?: string;
	headRepository?: GhRepoViewData | null;
	headRepositoryOwner?: GhUser | null;
	isCrossRepository?: boolean;
	isDraft?: boolean;
	maintainerCanModify?: boolean;
	mergeStateStatus?: string;
	reviewComments?: GhPrReviewComment[];
	reviews?: GhPrReview[];
	reviewDecision?: string;
}

export interface GhPrReview {
	author?: GhUser | null;
	body?: string | null;
	commit?: { oid?: string | null } | null;
	state?: string | null;
	submittedAt?: string | null;
}

export interface GhPrReviewCommentApi {
	body?: string | null;
	created_at?: string | null;
	html_url?: string | null;
	id?: number;
	in_reply_to_id?: number | null;
	line?: number | null;
	original_line?: number | null;
	path?: string | null;
	side?: string | null;
	user?: GhUser | null;
}

export interface GhPrReviewComment {
	author?: GhUser | null;
	body?: string | null;
	createdAt?: string;
	id: number;
	inReplyToId?: number;
	line?: number;
	originalLine?: number;
	path?: string;
	side?: string;
	url?: string;
}

export interface GhBranchApiResponse {
	commit?: { sha?: string | null } | null;
}

interface GhSearchRepository {
	nameWithOwner?: string;
}

export interface GhSearchResult extends Pick<
	GhIssueViewData,
	"author" | "createdAt" | "labels" | "number" | "state" | "title" | "updatedAt" | "url"
> {
	repository?: GhSearchRepository | null;
}

export interface GhSearchCodeTextMatch {
	fragment?: string;
	property?: string;
	matches?: Array<{ text?: string; indices?: [number, number] }>;
}

export interface GhSearchCodeResult {
	path?: string;
	repository?: GhSearchRepository | null;
	sha?: string;
	textMatches?: GhSearchCodeTextMatch[];
	url?: string;
}

interface GhSearchCommitDetail {
	author?: GhSearchCommitGitActor | null;
	committer?: GhSearchCommitGitActor | null;
	message?: string;
}

export interface GhSearchCommitResult extends Pick<GhApiSearchCommitItem, "author" | "commit" | "committer" | "sha"> {
	id?: string;
	repository?: GhSearchRepository | null;
	url?: string;
}

export interface GhSearchRepoResult {
	createdAt?: string;
	description?: string | null;
	forksCount?: number;
	fullName?: string;
	isArchived?: boolean;
	isFork?: boolean;
	isPrivate?: boolean;
	language?: string | null;
	openIssuesCount?: number;
	owner?: GhUser | null;
	stargazersCount?: number;
	updatedAt?: string;
	url?: string;
	visibility?: string | null;
}

export interface GhRunReference {
	repo?: string;
	runId?: number;
}

export interface GhActionsRunListResponse {
	workflow_runs?: GhActionsRunApi[];
}

export interface GhActionsRunApi extends Pick<GhActionsJobApi, "id" | "name" | "status" | "conclusion" | "html_url"> {
	display_title?: string | null;
	head_branch?: string | null;
	head_sha?: string | null;
	created_at?: string | null;
	updated_at?: string | null;
}

export interface GhActionsJobsResponse {
	total_count?: number;
	jobs?: GhActionsJobApi[];
}

export interface GhActionsStepApi {
	number?: number | null;
	name?: string | null;
	status?: string | null;
	conclusion?: string | null;
	started_at?: string | null;
	completed_at?: string | null;
}

export interface GhActionsJobApi extends Omit<GhActionsStepApi, "number"> {
	id?: number;
	html_url?: string | null;
	steps?: GhActionsStepApi[] | null;
}

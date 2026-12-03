import { errorMessage, isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { CwdLookupMemo } from "../utils/forge-cli";
import { gitlab } from "../utils/gitlab";
import { type PrDiffPayload, parsePrUnifiedDiff } from "./gh-pr-diff";
import type { ViewLookupResult } from "./gh-view";
import type { GlMrApi } from "./gl-types";
import {
	type FreshResult,
	GITLAB_TOKEN_ENV_VARS,
	getGlabConfigPath,
	getOrFetchView,
	keepSharedCopy,
	resolveGitlabCacheAuthKey,
} from "./github-cache";
import { ToolAbortError, ToolError } from "./tool-errors";

/** glab `-R` for a `<host>/<namespace…>/<project>` ref: a full URL disambiguates nested groups and self-managed hosts. */
export function formatGitlabProjectArg(project: string): string {
	return `https://${project}`;
}

/** One namespace or project path segment of a GitLab project ref. */
export const GITLAB_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;
/** A GitLab host with optional port; rejects userinfo, paths, and control characters. */
export const GITLAB_HOST_PATTERN = /^[A-Za-z0-9.-]+(?::\d+)?$/;

/** Whether the first segment of a `[host/]group/project` ref names a host (dotted, ported, or `localhost`). */
export function isGitlabHostSegment(segment: string): boolean {
	return segment.includes(".") || segment.includes(":") || segment === "localhost";
}

/** Parse a GitLab project web URL into a `<host>/<namespace…>/<project>` ref. */
export function parseGitlabProjectWebUrl(webUrl: string): string | undefined {
	let url: URL;
	try {
		url = new URL(webUrl);
	} catch {
		return undefined;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
	const segments = url.pathname.split("/").filter(Boolean);
	if (segments.length < 2 || !segments.every(segment => GITLAB_PATH_SEGMENT_PATTERN.test(segment))) return undefined;
	return `${url.host.toLowerCase()}/${segments.join("/")}`;
}

/**
 * glab sends env tokens (`GITLAB_TOKEN`, …) to whatever host it talks to, so while one is set MR hosts must
 * already be trusted: gitlab.com, the default host, a host in glab's config, or the checkout's own GitLab host.
 */
export async function assertGitlabHostTrustedForEnvToken(
	host: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<void> {
	if (!GITLAB_TOKEN_ENV_VARS.some(name => process.env[name])) return;
	const trusted = new Set(["gitlab.com"]);
	for (const name of ["GITLAB_HOST", "GITLAB_URI", "GITLAB_URL", "GL_HOST"]) {
		const value = process.env[name]?.trim();
		if (!value) continue;
		try {
			trusted.add(new URL(value.includes("://") ? value : `https://${value}`).host.toLowerCase());
		} catch {
			logger.debug("glab: ignoring unparseable default host", { name, value });
		}
	}
	if (trusted.has(host)) return;
	try {
		const config = Bun.YAML.parse(await Bun.file(getGlabConfigPath()).text()) as { hosts?: unknown } | null;
		const hosts = config?.hosts;
		if (typeof hosts === "object" && hosts !== null) for (const name in hosts) trusted.add(name.toLowerCase());
	} catch (err) {
		if (!isEnoent(err)) logger.debug("glab: failed to read config hosts", { err: String(err) });
	}
	if (trusted.has(host)) return;
	try {
		// The checkout's remote is the user's own; `glab repo view` already talks to it.
		const ownProject = await resolveDefaultGitlabProjectMemoized(cwd, signal);
		if (ownProject.split("/")[0] === host) return;
	} catch (err) {
		if (signal?.aborted) throw new ToolAbortError();
		logger.debug("glab: no GitLab project for cwd while checking host trust", { err: String(err) });
	}
	throw new ToolError(
		`Refusing to send GitLab token environment variables to ${host}: it is not gitlab.com, GITLAB_HOST, a host in glab's config, or this checkout's GitLab host. Run \`glab auth login --hostname ${host}\` or set GITLAB_HOST to trust it.`,
	);
}

const defaultProjectMemo = new CwdLookupMemo(resolveGitlabProjectFromCwd);

async function resolveGitlabProjectFromCwd(cwd: string): Promise<string> {
	const view = await gitlab.json<{ web_url?: string; http_url_to_repo?: string }>(cwd, ["repo", "view", "-F", "json"]);
	const project =
		parseGitlabProjectWebUrl(view.web_url ?? "") ??
		parseGitlabProjectWebUrl(view.http_url_to_repo?.replace(/\.git$/, "") ?? "");
	if (!project) throw new ToolError(`GitLab CLI returned an unrecognized project URL: ${String(view.web_url)}`);
	return project;
}

/** `glab repo view` for `cwd`, memoized per absolute cwd. */
export function resolveDefaultGitlabProjectMemoized(cwd: string, signal?: AbortSignal): Promise<string> {
	return defaultProjectMemo.get(cwd, signal);
}

export function resetDefaultGitlabProjectMemoForTests(): void {
	defaultProjectMemo.clear();
}

async function fetchMrDiffFresh({
	cwd,
	project,
	iid,
	signal,
}: MrDiffLookupOptions): Promise<FreshResult<PrDiffPayload>> {
	const baseArgs = ["mr", "diff", String(iid), "-R", formatGitlabProjectArg(project)];
	let text: string;
	try {
		text = await gitlab.text(cwd, [...baseArgs, "--raw", "--color", "never"], signal, { trimOutput: false });
	} catch (err) {
		const message = errorMessage(err);
		// Without `--raw`, old glab prints bare `---`/`+++` headers per diff version that no parser can split.
		if (message.includes("unknown flag: --raw")) {
			throw new ToolError("GitLab CLI is too old for `glab mr diff --raw`; upgrade glab.");
		}
		// Instances without `raw_diffs`: the rendered latest-version diff still carries `diff --git` headers.
		if (!(message.includes("could not obtain raw diff") && message.includes("404"))) throw err;
		logger.debug("GitLab raw_diffs endpoint unavailable; retrying without --raw", { project, iid, err: message });
		text = await gitlab.text(cwd, [...baseArgs, "--color", "never"], signal, { trimOutput: false });
	}
	const payload = parsePrUnifiedDiff(text);
	if (payload.files.length === 0 && text.trim()) {
		throw new ToolError("GitLab CLI returned a diff without `diff --git` file headers; upgrade glab.");
	}
	// The cache row stores the verbatim diff once, in `rendered`; `getOrFetchMrDiff` rehydrates `unified`.
	return { rendered: text, sourceUrl: undefined, payload: { unified: "", files: payload.files } };
}

async function fetchMrDiffRevision({ cwd, project, iid, signal }: MrDiffLookupOptions): Promise<string | undefined> {
	const [host, ...projectPath] = project.split("/");
	if (!host || projectPath.length < 2) throw new ToolError(`Invalid GitLab project reference '${project}'.`);
	const mr = await gitlab.json<Pick<GlMrApi, "sha" | "diff_refs">>(
		cwd,
		["api", "--hostname", host, `projects/${encodeURIComponent(projectPath.join("/"))}/merge_requests/${iid}`],
		signal,
	);
	const refs = mr.diff_refs;
	if (!refs?.base_sha || !refs.head_sha) return undefined;
	if (mr.sha && mr.sha !== refs.head_sha) throw new ToolError("GitLab MR diff is still being prepared; try again.");
	return JSON.stringify([refs.base_sha, refs.head_sha, refs.start_sha ?? null]);
}

export interface MrDiffLookupOptions {
	cwd: string;
	/** `<host>/<namespace…>/<project>`. */
	project: string;
	iid: number;
	signal?: AbortSignal;
	settings?: Settings;
	/** `null` bypasses the cache; `undefined` derives the key from glab credentials. */
	cacheAuthKey?: string | null;
}

/** Cache-aware MR diff fetcher; one `mr-diff` cache row backs every variant of `mr://…/diff`. */
export async function getOrFetchMrDiff(options: MrDiffLookupOptions): Promise<ViewLookupResult<PrDiffPayload>> {
	const host = options.project.split("/")[0]!;
	await assertGitlabHostTrustedForEnvToken(host, options.cwd, options.signal);
	const authKey =
		options.cacheAuthKey === undefined ? (resolveGitlabCacheAuthKey(host) ?? null) : options.cacheAuthKey;
	const lookup = await getOrFetchView<PrDiffPayload>({
		repo: options.project,
		kind: "mr-diff",
		number: options.iid,
		includeComments: false,
		settings: options.settings,
		authKey,
		signal: options.signal,
		fetchRevision: signal => fetchMrDiffRevision({ ...options, signal }),
		fetchFresh: signal => fetchMrDiffFresh({ ...options, signal }),
	});
	return {
		...lookup,
		payload: keepSharedCopy({ unified: lookup.rendered, files: lookup.payload.files }, lookup.payload),
	};
}

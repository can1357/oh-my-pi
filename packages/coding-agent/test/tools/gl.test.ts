import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { GlToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/gitlab";
import { getCached, putCached, resetForTests as resetGithubCache } from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import { GitlabTool } from "@oh-my-pi/pi-coding-agent/tools/gl";
import { parseCanonicalGitlabProject } from "@oh-my-pi/pi-coding-agent/tools/gl-common";
import { mrLocalBranchName } from "@oh-my-pi/pi-coding-agent/tools/gl-mr-checkout";
import { toGitlabIsoDateBound } from "@oh-my-pi/pi-coding-agent/tools/gl-search";
import { resetDefaultGitlabProjectMemoForTests } from "@oh-my-pi/pi-coding-agent/tools/glab-mr";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { gitlab } from "@oh-my-pi/pi-coding-agent/utils/gitlab";
import { removeWithRetries, spillFileName } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "../helpers/mock-scheduler-clock";

const ENV: Record<string, string | undefined> = {
	OMP_GITHUB_CACHE_DB: undefined,
	GITLAB_TOKEN: "test-token",
	GITLAB_ACCESS_TOKEN: undefined,
	OAUTH_TOKEN: undefined,
	GITLAB_HOST: "gitlab.example.com",
	GITLAB_URI: undefined,
	GITLAB_URL: undefined,
	GL_HOST: undefined,
	GLAB_CONFIG_DIR: undefined,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_ASKPASS: "true",
	XDG_CONFIG_HOME: undefined,
};
const REPO = "gitlab.example.com/acme/api";
const PROJECT = "projects/acme%2Fapi";

const savedEnv: Record<string, string | undefined> = {};
let tempDir: string;

function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gl-tool-test-"));
	await fs.mkdir(path.join(tempDir, "artifacts"), { recursive: true });
	for (const key in ENV) {
		savedEnv[key] = process.env[key];
		setEnv(key, ENV[key]);
	}
	process.env.OMP_GITHUB_CACHE_DB = path.join(tempDir, "github-cache.db");
	process.env.GLAB_CONFIG_DIR = tempDir;
	resetGithubCache();
	resetDefaultGitlabProjectMemoForTests();
});

afterEach(async () => {
	resetGithubCache();
	resetDefaultGitlabProjectMemoForTests();
	for (const key in ENV) setEnv(key, savedEnv[key]);
	vi.restoreAllMocks();
	await removeWithRetries(tempDir);
});

function createTool(cwd: string = tempDir): GitlabTool {
	const artifactsDir = path.join(tempDir, "artifacts");
	let nextArtifactId = 0;
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getArtifactsDir: () => artifactsDir,
		allocateOutputArtifact: async () => {
			const id = String(nextArtifactId++);
			return { id, path: path.join(artifactsDir, spillFileName(id)) };
		},
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "gitlab.enabled": true }),
	};
	return new GitlabTool(session);
}

/** Runs `op` against {@link REPO} unless `params` names another target. */
async function run(tool: GitlabTool, params: Record<string, unknown>) {
	const result = await tool.execute("call", { repo: REPO, ...params } as never);
	const text = result.content
		.filter(part => part.type === "text")
		.map(part => part.text ?? "")
		.join("\n");
	return { text, details: result.details as GlToolDetails };
}

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	const out = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();
	if (result.exitCode !== 0)
		throw new Error(`git ${args.join(" ")} failed: ${out(result.stderr) || out(result.stdout)}`);
	return out(result.stdout);
}

/**
 * Routes `gitlab.json` by its `projects/...` endpoint; `input` is the parsed `--input` file when the call sends one.
 * An unrouted endpoint throws.
 */
function spyEndpoints(handler: (endpoint: string, args: string[], input?: unknown) => unknown) {
	return vi.spyOn(gitlab, "json").mockImplementation((async (_cwd: string, args: string[]) => {
		const endpoint = args.find(arg => arg.startsWith("projects/")) ?? "";
		const inputIdx = args.indexOf("--input");
		const input = inputIdx >= 0 ? await Bun.file(args[inputIdx + 1]!).json() : undefined;
		const answer = await handler(endpoint, args, input);
		if (answer === undefined) throw new Error(`Unexpected endpoint: ${endpoint}`);
		return answer;
	}) as never);
}

const mrPosition = (old_path: string, new_path: string, new_line: number) => ({
	position_type: "text",
	base_sha: "b1",
	start_sha: "s1",
	head_sha: "h1",
	old_path,
	new_path,
	new_line,
});
const DIFF_REFS = { iid: 7, diff_refs: { base_sha: "b1", start_sha: "s1", head_sha: "h1" } };

describe("GitlabTool approval matrix & host trust", () => {
	it("classifies read-only vs mutating ops accurately", () => {
		const tool = createTool();
		const readOps = [
			"repo_view",
			"file_read",
			"issue_view",
			"mr_discussions",
			"search_mrs",
			"search_issues",
			"search_code",
			"search_commits",
			"search_projects",
			"pipeline_list",
			"pipeline_view",
			"pipeline_watch",
			"job_log",
		] as const;
		const execOps = [
			"mr_create",
			"mr_update",
			"mr_checkout",
			"mr_push",
			"mr_note",
			"mr_discussion_resolve",
			"job_retry",
			"ci_lint",
		] as const;
		for (const op of readOps) expect(tool.approval({ op })).toBe("read");
		for (const op of execOps) expect(tool.approval({ op })).toBe("exec");
	});

	it("blocks untrusted host when GITLAB_TOKEN is set across read, search, note, and pipeline ops", async () => {
		const jsonSpy = vi.spyOn(gitlab, "json").mockRejectedValue(new Error("no cwd repo"));
		const textSpy = vi.spyOn(gitlab, "text").mockResolvedValue("");
		const tool = createTool();
		for (const params of [
			{ op: "file_read", path: "README.md" },
			{ op: "search_mrs" },
			{ op: "mr_note", mr: "5", body: "hi" },
			{ op: "pipeline_view", pipeline: "10" },
		]) {
			await expect(run(tool, { ...params, repo: "untrusted.example/g/p" })).rejects.toThrow(
				/Refusing to send GitLab token environment variables to untrusted\.example/,
			);
		}
		// Only the cwd probe for defaultGitlabHost ran; no API calls hit untrusted.example.
		expect(textSpy).not.toHaveBeenCalled();
		for (const call of jsonSpy.mock.calls) expect(call[1]).toEqual(["repo", "view", "-F", "json"]);
	});
});

describe("GitlabTool repo_view", () => {
	it.each([
		["acme/api", "main", "-/blob/main/README.rst", "README.rst", undefined],
		["acme/api", "release/2026", "-/blob/release/2026/README.md", "README.md", undefined],
		["org/blob", "main", "-/blob/main/docs/README.md", "docs/README.md", undefined],
		["acme/api", "release/2026", "-/blob/release/2026/docs/README.md", "docs/README.md", "other"],
		["blob/team/api", "main", "blob/main/docs/blob/README.md", "docs/blob/README.md", undefined],
		["acme/api", "release/2026", "-/blob/release%2F2026/docs/README.rst", "docs/README.rst", "preview"],
	])("reads %s on default branch %s from %s", async (project, branch, route, file, ref) => {
		const repo = `gitlab.example.com/${project}`;
		const endpoint = `projects/${encodeURIComponent(project)}`;
		spyEndpoints((request, args) => {
			if (request === endpoint) return { default_branch: branch, readme_url: `https://${repo}/${route}` };
			if (
				request === `${endpoint}/repository/files/${encodeURIComponent(file)}` &&
				args.includes(`ref=${ref ?? branch}`)
			) {
				return { encoding: "base64", content: Buffer.from("Project guide").toString("base64") };
			}
		});
		const { text } = await run(createTool(), { op: "repo_view", repo, ref });
		expect(text).toContain("Project guide");
	});

	it("keeps a self-managed GitLab base path out of the README file request", async () => {
		const webUrl = "https://gitlab.example.com/gitlab/acme/api";
		spyEndpoints(endpoint => {
			if (endpoint === PROJECT) {
				return { web_url: webUrl, default_branch: "main", readme_url: `${webUrl}/-/blob/main/docs/README.rst` };
			}
			if (endpoint === `${PROJECT}/repository/files/docs%2FREADME.rst`) {
				return { encoding: "base64", content: Buffer.from("Nested guide").toString("base64") };
			}
		});
		expect((await run(createTool(), { op: "repo_view" })).text).toContain("Nested guide");
	});

	it.each([
		null,
		"not a URL",
		`https://${REPO}/-/blob/release/20260/docs/README.rst`,
		`https://${REPO}/-/blob/release/2026`,
		`https://${REPO}/-/blob/release/2026/docs/bad%20name.md`,
		`https://${REPO}/-/blob/release/2026/docs%2FREADME.md`,
		`https://${REPO}/-/blob/release%ZZ2026/README.rst`,
	])("falls back to README.md for %s", async readmeUrl => {
		spyEndpoints(endpoint => {
			if (endpoint === PROJECT) return { default_branch: "release/2026", readme_url: readmeUrl };
			if (endpoint === `${PROJECT}/repository/files/README.md`) {
				return { encoding: "base64", content: Buffer.from("Root guide").toString("base64") };
			}
		});
		expect((await run(createTool(), { op: "repo_view" })).text).toContain("Root guide");
	});
});

describe("GitlabTool file_read", () => {
	it("decodes UTF-8 files, detects binary files, falls back to directory tree on 404, and rejects leading /", async () => {
		const tool = createTool();
		await expect(run(tool, { op: "file_read", path: "/etc/passwd" })).rejects.toThrow(/repository-relative/);

		const file = (name: string, bytes: Buffer, ref = "main") => ({
			file_name: name,
			encoding: "base64",
			content: bytes.toString("base64"),
			ref,
		});
		spyEndpoints(endpoint => {
			if (endpoint.endsWith("/repository/files/README.md")) return file("README.md", Buffer.from("Hello GitLab\n"));
			if (endpoint.endsWith("/repository/files/blob.bin"))
				return file("blob.bin", Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));
			if (endpoint.endsWith("/repository/files/src")) throw new ToolError("404 File Not Found");
			if (endpoint.endsWith("/repository/tree")) {
				return [
					{ name: "index.ts", type: "blob", path: "src/index.ts" },
					{ name: "utils", type: "tree", path: "src/utils" },
				];
			}
		});
		expect((await run(tool, { op: "file_read", path: "README.md" })).text).toBe("Hello GitLab\n");
		expect((await run(tool, { op: "file_read", path: "blob.bin" })).text).toContain(
			"Cannot read binary file 'blob.bin'",
		);
		const dir = (await run(tool, { op: "file_read", path: "src" })).text;
		expect(dir).toContain(`# Directory src/ in ${REPO}`);
		expect(dir).toContain("- [file] index.ts");
		expect(dir).toContain("- [dir] utils/");

		// Dotted 2-segment group/project without host must use GITLAB_HOST, not gitlab.com.
		const dottedCalls: string[][] = [];
		spyEndpoints((_endpoint, args) => {
			dottedCalls.push(args);
			return file("README.md", Buffer.from("ok"), "HEAD");
		});
		await run(tool, { op: "file_read", repo: "team.infra/api", path: "README.md" });
		expect(dottedCalls[0]).toContain("gitlab.example.com");
		expect(dottedCalls[0]).toContain("ref=HEAD");
	});
});

describe("GitlabTool mr_create & mr_update", () => {
	it("mr_create always passes --push=false --yes, writes multiline body via --description-file and cleans temp dir, and rejects fill+title", async () => {
		const tool = createTool();
		await expect(run(tool, { op: "mr_create", repo: undefined, fill: true, title: "Conflict" })).rejects.toThrow(
			/mutually exclusive/,
		);

		let capturedArgs: string[] = [];
		let bodyFile: string | undefined;
		let bodyText: string | undefined;
		vi.spyOn(gitlab, "text").mockImplementation(async (_cwd, args) => {
			capturedArgs = [...args];
			const idx = args.indexOf("--description-file");
			if (idx >= 0) {
				bodyFile = args[idx + 1]!;
				bodyText = await Bun.file(bodyFile).text();
			}
			return `https://${REPO}/-/merge_requests/19\n`;
		});
		vi.spyOn(gitlab, "json").mockResolvedValue({
			iid: 19,
			title: "Add feature",
			state: "opened",
			source_branch: "feat",
			target_branch: "main",
			web_url: `https://${REPO}/-/merge_requests/19`,
		});

		const { text } = await run(tool, {
			op: "mr_create",
			title: "Add feature",
			body: "Line 1\n\nLine 2",
			sourceBranch: "feat",
			targetBranch: "main",
			draft: true,
			removeSourceBranch: true,
			squash: false,
			reviewer: ["bob"],
		});
		expect(capturedArgs).toEqual(
			expect.arrayContaining([
				"--push=false",
				"--yes",
				"--draft",
				"--remove-source-branch=true",
				"--squash-before-merge=false",
			]),
		);
		expect(bodyText).toBe("Line 1\n\nLine 2");
		expect(await fs.exists(path.dirname(bodyFile!))).toBe(false);
		expect(text).toContain("!19");
	});

	it("mr_update uses --draft/--ready and --description-file, explicit PUT for merge options, and invalidates MR cache", async () => {
		const tool = createTool();
		putCached({ repo: REPO, kind: "mr", number: 19, includeComments: true, payload: {}, rendered: "stale mr" });
		expect(getCached(REPO, "mr", 19, true)).not.toBeNull();

		let cliArgs: string[] = [];
		let putPayload: unknown;
		vi.spyOn(gitlab, "text").mockImplementation(async (_cwd, args) => {
			cliArgs = [...args];
			return "";
		});
		spyEndpoints((_endpoint, _args, input) => {
			putPayload ??= input;
			return { iid: 19, title: "Updated title", state: "opened", web_url: `https://${REPO}/-/merge_requests/19` };
		});

		const { text } = await run(tool, {
			op: "mr_update",
			mr: "19",
			draft: false,
			body: "Updated body",
			removeSourceBranch: true,
			squash: true,
		});
		expect(cliArgs).toContain("--ready");
		expect(cliArgs).toContain("--description-file");
		expect(putPayload).toEqual({ remove_source_branch: true, squash: true });
		expect(getCached(REPO, "mr", 19, true)).toBeNull();
		expect(text).toContain("Updated Merge Request !19");
	});
});

describe("GitlabTool discussions & notes", () => {
	const note = (id: number, body: string, extra: Record<string, unknown>) => ({
		id,
		body,
		system: false,
		resolvable: true,
		...extra,
	});
	const discussions = [
		{
			id: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
			notes: [
				note(1, "Fix edge case", {
					type: "DiffNote",
					author: { username: "bob" },
					resolved: false,
					position: { new_path: "src/main.ts", new_line: 12 },
				}),
			],
		},
		{
			id: "bbbb1111cccc2222dddd3333eeee4444ffff5555",
			notes: [note(2, "Looks great", { type: "DiscussionNote", author: { username: "carol" }, resolved: true })],
		},
		{
			id: "cccc1111dddd2222eeee3333ffff4444aaaa5555",
			notes: [{ id: 3, body: "merged commit", author: { username: "bot" }, system: true }],
		},
	];

	it("mr_discussions hides system notes by default and filters state, noteType, and path", async () => {
		vi.spyOn(gitlab, "json").mockResolvedValue(discussions);
		const tool = createTool();
		const all = (await run(tool, { op: "mr_discussions", mr: "7" })).text;
		expect(all).toContain("1 unresolved, 1 resolved (2 shown)");
		expect(all).not.toContain("merged commit");

		const filtered = (
			await run(tool, { op: "mr_discussions", mr: "7", state: "unresolved", noteType: "diff", path: "src/main.ts" })
		).text;
		expect(filtered).toContain("(1 shown)");
		expect(filtered).toContain("Fix edge case");
		expect(filtered).not.toContain("Looks great");
	});

	it("mr_note validates conflicting flags, expands >=8-char prefix, posts diff comments with diff_refs, and invalidates cache", async () => {
		const tool = createTool();
		for (const [params, error] of [
			[{ body: "bad", discussionId: "aaaa1111", path: "a.ts" }, /cannot be combined/],
			[{ body: "secret", discussionId: "aaaa1111", internal: true }, /cannot be combined/],
			[{ body: "bad", line: 10 }, /path is required/],
		] as const) {
			await expect(run(tool, { op: "mr_note", mr: "7", ...params })).rejects.toThrow(error);
		}

		putCached({ repo: REPO, kind: "mr", number: 7, includeComments: true, payload: {}, rendered: "cached" });
		const posted: Array<{ endpoint: string; body: unknown }> = [];
		spyEndpoints((endpoint, _args, input) => {
			if (input) {
				posted.push({ endpoint, body: input });
				return { id: 99, notes: [{ id: 101 }] };
			}
			if (endpoint.endsWith("/discussions")) return discussions;
			if (endpoint.endsWith("/merge_requests/7")) return DIFF_REFS;
		});

		const reply = await run(tool, { op: "mr_note", mr: "7", discussionId: "aaaa1111", body: "Done!" });
		expect(posted[0]).toEqual({
			endpoint: `${PROJECT}/merge_requests/7/discussions/aaaa1111bbbb2222cccc3333dddd4444eeee5555/notes`,
			body: { body: "Done!" },
		});
		expect(reply.text).toContain("Replied to discussion");
		expect(getCached(REPO, "mr", 7, true)).toBeNull();

		const diffNote = await run(tool, { op: "mr_note", mr: "7", path: "src/main.ts", line: 15, body: "Nit here" });
		expect(posted[1]).toEqual({
			endpoint: `${PROJECT}/merge_requests/7/discussions`,
			body: { body: "Nit here", position: mrPosition("src/main.ts", "src/main.ts", 15) },
		});
		expect(diffNote.text).toContain("Posted diff comment");
	});

	it("resolves renamed file old_path/new_path from MR diffs in mr_note", async () => {
		const posted: unknown[] = [];
		spyEndpoints((endpoint, _args, input) => {
			if (input) {
				posted.push(input);
				return { id: "d1", notes: [{ id: 55 }] };
			}
			if (endpoint === `${PROJECT}/merge_requests/7`) return DIFF_REFS;
			if (endpoint === `${PROJECT}/merge_requests/7/diffs`)
				return [{ old_path: "src/old.ts", new_path: "src/new.ts" }];
		});
		await run(createTool(), { op: "mr_note", mr: "7", path: "src/new.ts", line: 5, body: "renamed nit" });
		expect(posted[0]).toEqual({ body: "renamed nit", position: mrPosition("src/old.ts", "src/new.ts", 5) });
	});

	it("mr_discussion_resolve rejects an ambiguous prefix", async () => {
		vi.spyOn(gitlab, "json").mockResolvedValue([
			{ id: "abcd123400000000000000000000000000000001", notes: [] },
			{ id: "abcd123400000000000000000000000000000002", notes: [] },
		]);
		await expect(
			run(createTool(), { op: "mr_discussion_resolve", mr: "7", discussionId: "abcd1234" }),
		).rejects.toThrow(/Ambiguous discussionId prefix/);
	});
});

describe("GitlabTool mr_checkout & mr_push", () => {
	it("creates an isolated worktree for fork MRs and rejects mr_push on non-checkout branches", async () => {
		const bareOrigin = path.join(tempDir, "origin.git");
		const bareFork = path.join(tempDir, "fork.git");
		const workRepo = path.join(tempDir, "work");
		const forkWork = path.join(tempDir, "fork-work");
		git(tempDir, "init", "--bare", bareOrigin);
		git(tempDir, "init", "--bare", bareFork);
		git(tempDir, "clone", bareOrigin, workRepo);
		await Bun.write(path.join(workRepo, "README.md"), "init\n");
		git(workRepo, "add", ".");
		git(workRepo, "commit", "-m", "initial");
		git(workRepo, "branch", "-M", "main");
		git(workRepo, "push", "-u", "origin", "main");

		git(tempDir, "clone", bareOrigin, forkWork);
		git(forkWork, "checkout", "-b", "feat/fork-mr");
		await Bun.write(path.join(forkWork, "feature.txt"), "fork change\n");
		git(forkWork, "add", ".");
		git(forkWork, "commit", "-m", "fork commit");
		const forkSha = git(forkWork, "rev-parse", "HEAD");
		git(forkWork, "remote", "add", "fork", bareFork);
		git(forkWork, "push", "fork", "feat/fork-mr");

		spyEndpoints(endpoint => {
			if (endpoint === `${PROJECT}/merge_requests/12`) {
				return {
					iid: 12,
					title: "Fork MR",
					source_branch: "feat/fork-mr",
					target_branch: "main",
					sha: forkSha,
					source_project_id: 202,
					target_project_id: 101,
					allow_collaboration: true,
					web_url: `https://${REPO}/-/merge_requests/12`,
				};
			}
			if (endpoint === "projects/202") {
				return {
					id: 202,
					path_with_namespace: "contrib/api",
					http_url_to_repo: bareFork,
					ssh_url_to_repo: bareFork,
				};
			}
		});

		const tool = createTool(workRepo);
		const { details } = await run(tool, { op: "mr_checkout", mr: "12" });
		expect(details.branch).toBe(mrLocalBranchName(REPO, 12));
		expect(details.remote).toBe("fork-contrib");
		expect(await Bun.file(path.join(details.worktreePath!, "feature.txt")).text()).toBe("fork change\n");

		await expect(run(tool, { op: "mr_push", repo: undefined, ref: "main" })).rejects.toThrow(
			/has no MR push metadata; check it out via op: mr_checkout first/,
		);
	});
});

describe("GitlabTool CI pipelines & jobs", () => {
	it("prefers current branch open MR head pipeline over branch push pipeline", async () => {
		const repoDir = path.join(tempDir, "ci-repo");
		git(tempDir, "init", repoDir);
		await Bun.write(path.join(repoDir, "a.txt"), "a\n");
		git(repoDir, "add", ".");
		git(repoDir, "commit", "-m", "init");
		git(repoDir, "checkout", "-b", "feat/ci");

		spyEndpoints((endpoint, args) => {
			if (args[0] === "repo" && args[1] === "view") return { web_url: `https://${REPO}` };
			if (endpoint === `${PROJECT}/merge_requests`)
				return [{ iid: 8, source_branch: "feat/ci", head_pipeline: { id: 505 } }];
			if (endpoint === `${PROJECT}/pipelines/505`)
				return { id: 505, status: "success", ref: "refs/merge-requests/8/head", sha: "deadbeef1234" };
			if (endpoint === `${PROJECT}/pipelines/505/jobs`)
				return [{ id: 901, name: "test", stage: "test", status: "success", duration: 12 }];
			if (endpoint === `${PROJECT}/pipelines/505/bridges`) return [];
		});

		const view = await run(createTool(repoDir), { op: "pipeline_view", repo: undefined });
		expect(view.details.pipelineId).toBe(505);
		expect(view.text).toContain("# Pipeline #505 [success]");
	});

	it("pipeline_watch ignores allow_failure jobs, fast-fails on real failure with grace refetch, strips GitLab ANSI sections, and saves artifact", async () => {
		mockSchedulerWaitWithClock();
		let poll = 0;
		const lint = { id: 1, name: "lint", stage: "lint", status: "failed", allow_failure: true };
		const unit = { id: 2, name: "unit", stage: "test", allow_failure: false };
		spyEndpoints(endpoint => {
			if (endpoint === `${PROJECT}/pipelines/700`) {
				return {
					id: 700,
					status: "running",
					ref: "main",
					sha: "abcdef123456",
					web_url: `https://${REPO}/-/pipelines/700`,
				};
			}
			if (endpoint === `${PROJECT}/pipelines/700/jobs`) {
				poll += 1;
				return poll === 1
					? [lint, { ...unit, status: "running" }]
					: [lint, { ...unit, status: "failed", failure_reason: "script_failure" }];
			}
			if (endpoint === `${PROJECT}/pipelines/700/bridges`) return [];
		});
		vi.spyOn(gitlab, "text").mockResolvedValue(
			"\u001b[0Ksection_start:1700000000:step_script\r\u001b[0K\u001b[32;1mRunning tests\u001b[0;m\nline1\nAssertionError: boom\n\u001b[0Ksection_end:1700000001:step_script\r\u001b[0K\n",
		);

		const updates: Array<GlToolDetails | undefined> = [];
		const result = await createTool().execute(
			"pw1",
			{ op: "pipeline_watch", repo: REPO, pipeline: "700", tail: 2 },
			undefined,
			update => {
				updates.push(update.details);
			},
		);
		const details = result.details as GlToolDetails;
		expect(details.failedJobs).toEqual(["unit"]);
		expect(details.artifactId).toBeDefined();
		expect(updates.length).toBeGreaterThanOrEqual(2);
		const body = result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
		expect(body).not.toContain("section_start");
		expect(body).not.toContain("\u001b[");
		expect(body).toContain("AssertionError: boom");
		expect(body).toContain("local://");
	});

	it("job_log lists available job names when requested job name does not exist in pipeline", async () => {
		spyEndpoints(endpoint => {
			if (endpoint === `${PROJECT}/pipelines/700/jobs`) {
				return [
					{ id: 10, name: "build", stage: "build" },
					{ id: 11, name: "test", stage: "test" },
				];
			}
		});
		await expect(run(createTool(), { op: "job_log", pipeline: "700", job: "deploy" })).rejects.toThrow(
			/Available jobs: build, test/,
		);
	});

	it("rejects conflicting repo vs resource URL, preserves single-label hosts, and rejects ambiguous source_branch MRs", async () => {
		const tool = createTool();
		await expect(
			run(tool, {
				op: "mr_note",
				repo: "gitlab.example.com/acme/other",
				mr: `https://${REPO}/-/merge_requests/7`,
				body: "hi",
			}),
		).rejects.toThrow(/Conflicting GitLab project targets/);

		expect(parseCanonicalGitlabProject("gitlab/acme/api")).toEqual({
			host: "gitlab",
			path: "acme/api",
			full: "gitlab/acme/api",
		});

		spyEndpoints(endpoint => {
			if (endpoint === `${PROJECT}/merge_requests`) {
				return [
					{ iid: 10, state: "opened" },
					{ iid: 12, state: "opened" },
				];
			}
		});
		await expect(run(tool, { op: "mr_update", mr: "main", title: "x" })).rejects.toThrow(
			/Ambiguous merge request branch/,
		);
	});

	it("carries fork pipeline project_id, adopts auto-retried jobs during grace refetch, and surfaces truncated traces", async () => {
		mockSchedulerWaitWithClock();
		let poll = 0;
		const queried: string[] = [];
		spyEndpoints(endpoint => {
			queried.push(endpoint);
			if (endpoint === `${PROJECT}/merge_requests/15`) {
				return {
					iid: 15,
					source_branch: "fork-branch",
					source_project_id: 999,
					head_pipeline: { id: 888, project_id: 999 },
				};
			}
			if (endpoint === "projects/999/pipelines/888")
				return { id: 888, status: poll >= 2 ? "success" : "running", ref: "fork-branch", sha: "1234567890ab" };
			if (endpoint === "projects/999/pipelines/888/jobs") {
				poll += 1;
				const status = poll === 1 ? "failed" : "success";
				return [{ id: poll, name: "test", stage: "test", status, allow_failure: false }];
			}
			if (endpoint === "projects/999/pipelines/888/bridges") return [];
		});

		const tool = createTool();
		const retried = await run(tool, { op: "pipeline_watch", mr: "15" });
		expect(retried.details.status).toBe("success");
		expect(retried.details.failedJobs).toBeUndefined();
		expect(queried).toContain("projects/999/pipelines/888");

		spyEndpoints(() => ({ id: 44, name: "build", status: "failed" }));
		vi.spyOn(gitlab, "text").mockResolvedValue("line1\nline2\n[glab subprocess output truncated after 8 MiB]\n");
		const log = (await run(tool, { op: "job_log", job: "44" })).text;
		expect(log).toContain("trace truncated after 8 MiB");
		expect(log).toContain("Partial job log");
		expect((await run(tool, { op: "job_log", job: "44", tail: 1 })).text).toContain("line2");
		await expect(run(tool, { op: "job_log", job: "44", tail: 0.5 })).rejects.toThrow(
			/tail must be a positive number/,
		);
	});

	it.each([
		[
			"GITLAB_HOST matches no remote",
			"nomatch.org",
			"none of the git remotes configured for this repository correspond to the GITLAB_HOST environment variable. Try adding a matching remote or unsetting the variable.",
			"nomatch.org",
		],
		[
			"the checkout is hosted elsewhere",
			undefined,
			"none of the git remotes configured for this repository point to a known GitLab host. Please use `glab auth login` to authenticate and configure a new host for glab.",
			"gitlab.com",
		],
	])("searches the whole host when %s", async (_label, envHost, stderr, host) => {
		setEnv("GITLAB_HOST", envHost);
		git(tempDir, "init");
		vi.spyOn(gitlab, "run").mockImplementation(async (_cwd, args) =>
			args[0] === "repo" ? { exitCode: 1, stdout: "", stderr } : { exitCode: 0, stdout: "[]", stderr: "" },
		);
		const result = await run(createTool(), { op: "search_issues", repo: undefined, query: "crash" });
		expect(result.text).toContain(`Scope: ${host} (global)`);
	});

	it("preserves relative date timestamps, passes assignee_username[], rejects multi-reviewer, and includes project_id in search_commits", async () => {
		const now = new Date("2026-06-15T18:30:00Z");
		expect(toGitlabIsoDateBound("12h", "start", now)).toBe("2026-06-15T06:30:00.000Z");
		expect(toGitlabIsoDateBound("2026-06-15", "end", now)).toBe("2026-06-15T23:59:59.999Z");
		expect(() => toGitlabIsoDateBound("2026-99-99", "start", now)).toThrow(/Invalid calendar date/);
		const tool = createTool();
		await expect(run(tool, { op: "search_mrs", reviewer: ["alice", "bob"] })).rejects.toThrow(/at most one reviewer/);

		let lastArgs: string[] = [];
		spyEndpoints((_endpoint, args) => {
			lastArgs = args;
			return [{ id: "abc123456789", title: "commit", project_id: 42 }];
		});
		await run(tool, { op: "search_mrs", assignee: ["alice", "bob"] });
		expect(lastArgs).toContain("assignee_username[]=alice");
		expect(lastArgs).toContain("assignee_username[]=bob");
		const commits = await run(tool, {
			op: "search_commits",
			repo: undefined,
			group: "gitlab.example.com/acme",
			query: "fix",
		});
		expect(commits.text).toContain("Project ID: 42");
	});
});

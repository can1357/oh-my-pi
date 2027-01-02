import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	buildGitLabDuoWorkflowFallbackModel,
	buildGitLabDuoWorkflowModelSpec,
	discoverGitLabDuoWorkflowNamespace,
	discoverGitLabDuoWorkflowRuntimeNamespace,
	fetchGitLabDuoWorkflowModels,
} from "@oh-my-pi/pi-catalog/discovery/gitlab-duo-workflow";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isCatalogDescriptor } from "@oh-my-pi/pi-catalog/provider-models/descriptor-types";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { withTempDir } from "./helpers/ucatalog1";

const apiKey = "redacted-test-token";
const projectPath = "group/project";
const projectRoute = "/api/v4/projects/group%2Fproject";
const graphql = "/api/graphql";
const groupsRoute = "/api/v4/groups";
const available = { defaultModel: { name: "Claude", ref: "claude" } };
const empty = { defaultModel: null, selectableModels: [], pinnedModel: null };
const rootProject = (id: string) => ({ namespace: { rootAncestor: { id } } });
const project = (id: string) => ({ [projectPath]: rootProject(id) });
const queryRoot = (rootNamespaceId: string) => ({ rootNamespaceId });

const keys = ["GITLAB_DUO_NAMESPACE_ID", "GITLAB_DUO_PROJECT_ID", "GITLAB_DUO_PROJECT_PATH"] as const;
const saved = keys.map(key => Bun.env[key]);
beforeEach(() => {
	for (const key of keys) delete Bun.env[key];
});
afterEach(() => {
	for (const [index, key] of keys.entries()) {
		const value = saved[index];
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
});

type Variables = { rootNamespaceId?: string; fullPath?: string };
interface GitLabFixture {
	projects?: Record<string, unknown>;
	graphqlProjects?: Record<string, unknown>;
	groups?: unknown[];
	groupsById?: Record<string, unknown>;
	models?: Record<string, unknown>;
	baseUrl?: string;
	cwd?: string;
	pages?: unknown[][];
}

function host(fixture: GitLabFixture = {}) {
	const paths: string[] = [];
	const queries: Variables[] = [];
	const pages: string[] = [];
	const installPath = fixture.baseUrl ? new URL(fixture.baseUrl).pathname.replace(/\/$/, "") : "";
	const fetch: FetchImpl = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		paths.push(url.pathname);
		const route = url.pathname.slice(installPath.length);
		if (route === graphql) {
			const { variables } = JSON.parse(String(init?.body)) as { variables: Variables };
			queries.push(variables);
			const data = variables.fullPath
				? { project: fixture.graphqlProjects?.[variables.fullPath] ?? null }
				: { aiChatAvailableModels: fixture.models?.[variables.rootNamespaceId ?? ""] ?? null };
			return Response.json({ data });
		}
		if (route === groupsRoute) {
			const page = url.searchParams.get("page") ?? "1";
			pages.push(page);
			const nextPage = Number(page) + 1;
			return Response.json(fixture.pages?.[Number(page) - 1] ?? fixture.groups ?? [], {
				headers: { "x-next-page": nextPage <= (fixture.pages?.length ?? 0) ? String(nextPage) : "" },
			});
		}
		const id = decodeURIComponent(route.split("/").at(-1) ?? "");
		const row = route.startsWith(`${groupsRoute}/`) ? fixture.groupsById?.[id] : fixture.projects?.[id];
		return row ? Response.json(row) : new Response(null, { status: 404 });
	};
	const options = { apiKey, fetch, baseUrl: fixture.baseUrl, cwd: fixture.cwd };
	return { options, paths, queries, pages };
}

/** A temp directory with a neutral Git config so discovery cannot walk into a host checkout's ancestor repo. */
async function withGitProject(run: (cwd: string) => Promise<void>): Promise<void> {
	await withTempDir(async cwd => {
		await fs.mkdir(path.join(cwd, ".git"));
		await Bun.write(path.join(cwd, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
		await run(cwd);
	});
}

async function gitRemote(cwd: string, remote: string, worktree = false): Promise<string> {
	const git = path.join(cwd, ".git");
	await fs.mkdir(git);
	await Bun.write(path.join(git, "config"), `[remote "origin"]\n\turl = ${remote}\n`);
	if (!worktree) return cwd;
	const workDir = path.join(cwd, "wt");
	const worktreeGitDir = path.join(git, "worktrees", "wt");
	await fs.mkdir(worktreeGitDir, { recursive: true });
	await fs.mkdir(workDir);
	await Bun.write(path.join(workDir, ".git"), `gitdir: ${worktreeGitDir}\n`);
	await Bun.write(path.join(worktreeGitDir, "commondir"), "../..\n");
	await Bun.write(path.join(worktreeGitDir, "config"), "[core]\n\tbare = false\n");
	return workDir;
}

describe("GitLab Duo Workflow discovery", () => {
	it.each([
		["gid://gitlab/Namespace/10", "gid://gitlab/Namespace/10"],
		["10", "gid://gitlab/Group/10"],
	])("validates override %s using the model query id %s", async (namespaceId, queryId) => {
		const { options, paths, queries } = host({ models: { [queryId]: available } });
		expect(await discoverGitLabDuoWorkflowNamespace({ ...options, namespaceId })).toEqual({
			rootNamespaceId: namespaceId,
			source: "override",
		});
		expect(paths).toEqual([graphql]);
		expect(queries).toEqual([queryRoot(queryId)]);
	});

	it("lets an explicit project path override the environment", async () => {
		const { options, paths } = host({ projects: project("root"), models: { root: available } });
		Bun.env.GITLAB_DUO_PROJECT_PATH = "bogus/path";
		expect(await discoverGitLabDuoWorkflowNamespace({ ...options, projectPath })).toEqual({
			rootNamespaceId: "root",
			source: "project",
		});
		expect(paths).toEqual([projectRoute, graphql]);
	});

	it.each([
		["GITLAB_DUO_NAMESPACE_ID", "root", "override"],
		["GITLAB_DUO_PROJECT_ID", "42", "project"],
		["GITLAB_DUO_PROJECT_PATH", projectPath, "project"],
	] as const)("uses %s if no explicit value was passed", async (key, value, source) => {
		Bun.env[key] = value;
		const { options } = host({ projects: { [value]: rootProject("root") }, models: { root: available } });
		expect(await discoverGitLabDuoWorkflowNamespace(options)).toEqual({ rootNamespaceId: "root", source });
	});

	it.each([null, empty])(
		"runtime overrides skip validation, but catalog discovery rejects unavailable models (%p)",
		async models => {
			await withGitProject(async cwd => {
				const { options, paths } = host({ cwd, models: { root: models } });
				const args = { ...options, namespaceId: "root" };
				expect(await discoverGitLabDuoWorkflowRuntimeNamespace(args)).toEqual({
					rootNamespaceId: "root",
					source: "override",
				});
				expect(paths).toEqual([]);
				await expect(fetchGitLabDuoWorkflowModels(args)).rejects.toThrow("available models");
			});
		},
	);

	it("resolves runtime group paths and numeric project roots without fetching models", async () => {
		const { options, paths } = host({
			groupsById: { "45": { id: "45", full_path: "team" } },
			projects: { "42": rootProject("root") },
		});
		expect(await discoverGitLabDuoWorkflowRuntimeNamespace({ ...options, namespaceId: "45" })).toEqual({
			rootNamespaceId: "45",
			namespacePath: "team",
			source: "override",
		});
		expect(await discoverGitLabDuoWorkflowRuntimeNamespace({ ...options, projectId: "42" })).toEqual({
			rootNamespaceId: "root",
			source: "project",
		});
		expect(paths).toEqual([`${groupsRoute}/45`, "/api/v4/projects/42"]);
	});

	it("uses a runtime group candidate without validating its model roster", async () => {
		await withGitProject(async cwd => {
			const { options, paths } = host({
				cwd,
				groups: [{ id: "root", full_path: "team", duo_features_enabled: true }],
			});
			expect(await discoverGitLabDuoWorkflowRuntimeNamespace(options)).toEqual({
				rootNamespaceId: "root",
				namespacePath: "team",
				source: "group",
			});
			expect(paths).toEqual([groupsRoute]);
		});
	});

	it.each([
		["numeric id", "42", { namespace: { id: "leaf" }, path_with_namespace: projectPath }],
		["REST leaf namespace", projectPath, { namespace: { id: "leaf" } }],
		["REST 404", projectPath, undefined],
	] as const)("resolves the project root through GraphQL after %s", async (_, projectId, rest) => {
		const { options, paths, queries } = host({
			projects: { [projectId]: rest },
			graphqlProjects: project("root"),
			models: { root: available },
		});
		expect(await discoverGitLabDuoWorkflowNamespace({ ...options, projectId })).toEqual({
			rootNamespaceId: "root",
			source: "project",
		});
		expect(paths).toEqual([`/api/v4/projects/${encodeURIComponent(projectId)}`, graphql, graphql]);
		expect(queries).toEqual([{ fullPath: projectPath }, queryRoot("root")]);
	});

	it("returns a runtime GraphQL project path without looking up models", async () => {
		const { options, paths, queries } = host({
			projects: { [projectPath]: { namespace: { id: "leaf" } } },
			graphqlProjects: project("root"),
		});
		expect(await discoverGitLabDuoWorkflowRuntimeNamespace({ ...options, projectId: projectPath })).toEqual({
			rootNamespaceId: "root",
			projectPath,
			source: "project",
		});
		expect(paths).toEqual([projectRoute, graphql]);
		expect(queries).toEqual([{ fullPath: projectPath }]);
	});

	it.each([rootProject("root"), { namespace: { id: "leaf" }, root_namespace_id: "root" }])(
		"validates models directly when REST provides the root (%p)",
		async rest => {
			const { options, paths, queries } = host({ projects: { [projectPath]: rest }, models: { root: available } });
			expect(await discoverGitLabDuoWorkflowNamespace({ ...options, projectId: projectPath })).toEqual({
				rootNamespaceId: "root",
				source: "project",
			});
			expect(paths).toEqual([projectRoute, graphql]);
			expect(queries).toEqual([queryRoot("root")]);
		},
	);

	it("skips unusable groups and continues to later pages", async () => {
		await withGitProject(async cwd => {
			const { options, pages, queries } = host({
				cwd,
				pages: [
					[
						{ id: "missing", duo_features_enabled: true },
						{ id: "empty", duo_core_features_enabled: true },
					],
					[{ id: "root", fullPath: "usable-group" }],
				],
				models: { missing: null, empty, root: available },
			});
			expect(await discoverGitLabDuoWorkflowNamespace(options)).toEqual({
				rootNamespaceId: "root",
				namespacePath: "usable-group",
				source: "group",
			});
			expect(pages).toEqual(["1", "2"]);
			expect(queries).toEqual([queryRoot("missing"), queryRoot("empty"), queryRoot("root")]);
		});
	});

	it("selects the pinned model instead of defaults or selectable models and stores its root", async () => {
		const { options } = host({
			models: {
				root: {
					...available,
					selectableModels: [{ name: "Selectable", ref: "selectable" }],
					pinnedModel: { name: "Pinned", ref: "pinned" },
				},
			},
		});
		const models = await fetchGitLabDuoWorkflowModels({ ...options, namespaceId: "root" });
		expect(models?.map(model => model.id)).toEqual(["pinned"]);
		expect(models?.[0]).toMatchObject({ api: "gitlab-duo-agent", gitlabDuoWorkflowRootNamespaceId: "root" });
	});

	it.each([
		["claude_opus_4_8", 1_000_000],
		["claude_sonnet_4_6", 1_000_000],
		["claude_haiku_4_5", 200_000],
		["gemini_2_5_pro", 1_000_000],
		["gpt_5_codex", 400_000],
		["unknown_model", 200_000],
	])("gives %s its context window without exposing effort controls", (ref, contextWindow) => {
		const spec = buildGitLabDuoWorkflowModelSpec({ name: ref, ref });
		expect(buildModel(spec).contextWindow).toBe(contextWindow);
		expect(getSupportedEfforts(spec)).toEqual([]);
	});

	it("cannot bundle an account's namespace-scoped roster", () => {
		const descriptor = PROVIDER_DESCRIPTORS.find(entry => entry.providerId === "gitlab-duo-agent");
		expect(descriptor && isCatalogDescriptor(descriptor)).toBe(false);
		expect(buildGitLabDuoWorkflowFallbackModel()).not.toHaveProperty("gitlabDuoWorkflowRootNamespaceId");
	});

	it("reports how to select a namespace without leaking bearer credentials", async () => {
		await withGitProject(async cwd => {
			const { options } = host({ cwd, groups: [{ id: "missing" }] });
			const message = await discoverGitLabDuoWorkflowNamespace(options).then(
				() => {
					throw new Error("expected namespace discovery to fail");
				},
				(error: unknown) => String(error),
			);
			expect(message).toContain("GITLAB_DUO_NAMESPACE_ID");
			expect(message).not.toContain(apiKey);
			expect(message).not.toMatch(/Authorization|Bearer|PAT|workflow token/);
		});
	});

	it("returns null if the model refetch fails after namespace discovery", async () => {
		let calls = 0;
		const fetch: FetchImpl = async () =>
			++calls === 1
				? Response.json({ data: { aiChatAvailableModels: available } })
				: new Response(null, { status: 503 });
		expect(await fetchGitLabDuoWorkflowModels({ apiKey, namespaceId: "root", fetch })).toBeNull();
		expect(calls).toBe(2);
	});

	it.each([
		{ name: "default host", remote: "git@gitlab.com:group/project.git" },
		{ name: "linked worktree", remote: "git@gitlab.com:group/project.git", worktree: true },
		{
			name: "relative install",
			remote: "https://gitlab.example.com/gitlab/group/project.git",
			baseUrl: "https://gitlab.example.com/gitlab",
		},
		{
			name: "other HTTPS port",
			remote: "https://gitlab.example.com:9443/group/project.git",
			baseUrl: "https://gitlab.example.com:8443",
			rejectRemote: true,
		},
		{
			name: "other SSH port",
			remote: "ssh://git@gitlab.example.com:2222/group/project.git",
			baseUrl: "https://gitlab.example.com",
		},
	])(
		"checks workspace remotes before group candidates: $name",
		async ({ remote, baseUrl, worktree, rejectRemote }) => {
			await withTempDir(async dir => {
				const cwd = await gitRemote(dir, remote, worktree);
				const { options, paths } = host({
					baseUrl,
					cwd,
					projects: project("remote-root"),
					groups: [{ id: "group-root" }],
					models: { "remote-root": available, "group-root": available },
				});
				if (rejectRemote) {
					expect(await discoverGitLabDuoWorkflowNamespace(options)).toEqual({
						rootNamespaceId: "group-root",
						source: "group",
					});
					expect(paths).toEqual([groupsRoute, graphql]);
				} else {
					const prefix = baseUrl ? new URL(baseUrl).pathname.replace(/\/$/, "") : "";
					expect(await discoverGitLabDuoWorkflowNamespace(options)).toEqual({
						rootNamespaceId: "remote-root",
						source: "remote",
					});
					expect(paths).toEqual([`${prefix}${projectRoute}`, `${prefix}${graphql}`]);
				}
			});
		},
	);
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	assertSecurityScanPlanFresh,
	createSecurityScanPlan,
	prepareSecurityOutputDirectory,
	type SecurityGitAdapter,
	type SecurityPlanRequest,
	type SecurityScanPlan,
	type SecurityTargetRequest,
	StaleSecurityScanPlanError,
} from "../../src/security";

let temporaryRoot = "";
let repositoryRoot = "";
let stateRoot = "";
let statusText = "";

const adapter: SecurityGitAdapter = {
	root: async () => repositoryRoot,
	headSha: async () => "a".repeat(40),
	resolveRef: async (_cwd, refName) =>
		refName === "base" ? "b".repeat(40) : refName === "head" ? "c".repeat(40) : null,
	diffTree: async (_cwd, base, head) => `diff:${base}:${head}`,
	status: async () => statusText,
	files: async () => ["src/a.ts", "src/b.ts"],
	untracked: async () => [],
};
const CONFIG = { security: { enabled: true } };
const WORKFLOW = "security-reviewer@fixture";
const symlinks = process.platform !== "win32";

beforeEach(async () => {
	temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-security-preflight-"));
	repositoryRoot = path.join(temporaryRoot, "repo");
	stateRoot = path.join(temporaryRoot, "output");
	await Bun.write(path.join(repositoryRoot, "src", "a.ts"), "export const a = 1;\n");
	await Bun.write(path.join(repositoryRoot, "src", "b.ts"), "export const b = 2;\n");
	statusText = "";
});

afterEach(async () => {
	await fs.rm(temporaryRoot, { recursive: true, force: true });
});

function plan(target: SecurityTargetRequest = { kind: "repository" }, overrides: Partial<SecurityPlanRequest> = {}) {
	return createSecurityScanPlan(
		{
			cwd: repositoryRoot,
			target,
			outputRoot: stateRoot,
			model: { provider: "openai-codex", modelId: "gpt-5.6-sol", thinkingLevel: "xhigh" },
			account: { provider: "openai-codex", credentialId: 17, accountId: "workspace_fixture" },
			config: CONFIG,
			workflowFingerprint: WORKFLOW,
			createdAt: "2026-07-29T00:00:00.000Z",
			...overrides,
		},
		adapter,
	);
}

const fresh = (created: SecurityScanPlan, config: Record<string, unknown> = CONFIG) =>
	assertSecurityScanPlanFresh(created, { config, workflowFingerprint: WORKFLOW }, adapter);

async function writeExistingOutput(): Promise<void> {
	await Bun.write(path.join(stateRoot, "existing.txt"), "existing");
}

describe("security preflight", () => {
	test("identical inputs produce stable fingerprints and record account/model", async () => {
		const first = await plan();
		expect(first.fingerprint).toBe((await plan()).fingerprint);
		expect(first.account).toEqual({ provider: "openai-codex", credentialId: 17, accountId: "workspace_fixture" });
		expect(first.model).toEqual({ provider: "openai-codex", modelId: "gpt-5.6-sol", thinkingLevel: "xhigh" });
		await fresh(first);
	});

	test("rejects an authentication provider that differs from the pinned model", async () => {
		await expect(
			plan(undefined, {
				model: { provider: "amazon-bedrock", modelId: "us.anthropic.claude-opus-4-8" },
				account: { provider: "bedrock-mantle", api: "openai-responses" },
			}),
		).rejects.toThrow("authentication provider mismatch");
	});

	test.each([
		["tree", async () => Bun.write(path.join(repositoryRoot, "src", "a.ts"), "export const a = 99;\n"), undefined],
		["configuration", async () => {}, { changed: true }],
	] as const)("%s mutation makes a plan stale", async (_label, mutate, config) => {
		const created = await plan();
		await mutate();
		await expect(fresh(created, config)).rejects.toBeInstanceOf(StaleSecurityScanPlanError);
	});

	test("knowledge-base mutation makes a plan stale", async () => {
		const kb = path.join(temporaryRoot, "policy.md");
		await Bun.write(kb, "policy v1\n");
		const created = await plan(undefined, { knowledgeBasePaths: [kb] });
		await Bun.write(kb, "policy v2\n");
		await expect(fresh(created)).rejects.toBeInstanceOf(StaleSecurityScanPlanError);
	});

	test("relative knowledge-base paths resolve from the repository", async () => {
		await Bun.write(path.join(repositoryRoot, "policy.md"), "policy v1\n");
		const created = await plan(undefined, { knowledgeBasePaths: ["policy.md"] });
		expect(created.knowledgeBases[0]?.path).toBe(await fs.realpath(path.join(repositoryRoot, "policy.md")));
	});

	test.skipIf(!symlinks)("symlink target mutation makes a plan stale", async () => {
		const linkedPath = path.join(repositoryRoot, "src", "a.ts");
		await fs.rm(linkedPath);
		await fs.symlink("first-target.ts", linkedPath);
		statusText = " M src/a.ts";
		const created = await plan();
		await fs.rm(linkedPath);
		await fs.symlink("second-target.ts", linkedPath);
		await expect(fresh(created)).rejects.toBeInstanceOf(StaleSecurityScanPlanError);
	});

	test("ref diff records resolved immutable revisions", async () => {
		const created = await plan({ kind: "ref_diff", baseRevision: "base", headRevision: "head" });
		expect(created.target).toMatchObject({ baseRevision: "b".repeat(40), headRevision: "c".repeat(40) });
	});

	test("rejects output inside the repository, a symlinked output, and a non-empty one without archiveExisting", async () => {
		await expect(plan(undefined, { outputRoot: path.join(repositoryRoot, "security-output") })).rejects.toThrow(
			"outside",
		);
		if (symlinks) {
			const target = path.join(temporaryRoot, "real-output");
			await fs.mkdir(target);
			await fs.symlink(target, stateRoot);
			await expect(plan()).rejects.toThrow("symbolic link");
			await fs.rm(stateRoot);
		}
		await writeExistingOutput();
		await expect(plan()).rejects.toThrow("not empty");
	});

	test("archives a non-empty approved output directory before execution", async () => {
		await writeExistingOutput();
		const created = await plan(undefined, { archiveExisting: true });
		const prepared = await prepareSecurityOutputDirectory(created.output, "fixture");
		const archive = `${created.output.root}.archive-fixture`;
		expect(prepared.archivedTo).toBe(archive);
		expect(await fs.readdir(created.output.root)).toEqual([]);
		expect(await Bun.file(path.join(archive, "existing.txt")).text()).toBe("existing");
	});

	test("a root-dot scoped target includes repository descendants", async () => {
		const scoped = await plan({ kind: "scoped_path", includePaths: ["."] });
		expect(scoped.target.includePaths).toEqual(["."]);
		expect(scoped.target.treeDigest).toBe((await plan()).target.treeDigest);
	});

	test("rejects an empty scoped target and scope traversal before planning", async () => {
		await expect(plan({ kind: "scoped_path", includePaths: [] })).rejects.toThrow(
			"scoped_path security scans require at least one include path",
		);
		for (const candidate of ["../outside", "src/../outside", "C:\\outside", "src\\..\\outside"]) {
			await expect(plan({ kind: "scoped_path", includePaths: [candidate] })).rejects.toThrow("repository-relative");
		}
	});
});

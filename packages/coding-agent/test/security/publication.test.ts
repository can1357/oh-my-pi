import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SecurityPublishParams, SecurityScanPlan } from "../../src/security";
import { createSecurityPublicationTool, SecurityStore } from "../../src/security";

let temporaryRoot = "";
let repositoryRoot = "";
let store: SecurityStore;
let plan: SecurityScanPlan;

beforeEach(async () => {
	temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-security-publication-"));
	repositoryRoot = path.join(temporaryRoot, "repo");
	await fs.mkdir(repositoryRoot);
	await fs.writeFile(path.join(repositoryRoot, "real.ts"), "one\ntwo\nthree\n");
	store = await SecurityStore.open(repositoryRoot, { stateRoot: path.join(temporaryRoot, "state") });
	plan = {
		documentType: "omp-security.scan-plan",
		schemaVersion: "1.0",
		id: "secplan_fixture",
		createdAt: "2026-07-29T00:00:00.000Z",
		repositoryRoot,
		target: {
			kind: "repository",
			repositoryRoot,
			displayName: "repo",
			revision: "a".repeat(40),
			includePaths: [],
			excludePaths: [],
			treeDigest: "fixture-tree",
		},
		knowledgeBases: [],
		output: { root: path.join(temporaryRoot, "output"), archiveExisting: false, existingState: "empty" },
		model: { provider: "openai-codex", modelId: "fixture" },
		account: { provider: "openai-codex", credentialId: 1, accountId: "fixture-workspace" },
		configFingerprint: "fixture-config",
		workflowFingerprint: "fixture-workflow",
		fingerprint: "fixture-plan",
	};
});

afterEach(async () => {
	await fs.rm(temporaryRoot, { recursive: true, force: true });
});

type FindingInput = SecurityPublishParams["findings"][number];
type Location = FindingInput["locations"][number];

/** A finding citing `location`, with the remaining fields filled in. */
function finding(rule_id: string, title: string, location: Location, extra: Partial<FindingInput> = {}): FindingInput {
	const base = { summary: "Fixture summary", severity: "high", confidence: "high", category: "fixture" } as const;
	return { ...base, rule_id, title, locations: [location], ...extra };
}

function publicationTool(options: { store?: SecurityStore; resolutionRoot?: string } = {}) {
	return createSecurityPublicationTool({
		plan,
		scanId: "secscan_fixture",
		store: options.store ?? store,
		startedAt: "2026-07-29T00:00:00.000Z",
		resolutionRoot: options.resolutionRoot,
	});
}

function publish(
	findings: FindingInput[],
	{ id = "publish", tool = publicationTool(), completeness = "partial" as "partial" | "complete" } = {},
) {
	return tool.execute(
		id,
		{ findings, coverage: { completeness }, report: "# Fixture\n" },
		undefined,
		undefined,
		undefined as never,
	);
}

const findingsFile = () => Bun.file(path.join(plan.output.root, "findings.json")).text();

describe("security publication", () => {
	test.each(["../outside.ts", "/etc/passwd", "C:/Windows/System32/config"])(
		"rejects the absolute or traversing source location %s",
		async invalidPath => {
			await expect(
				publish([finding("fixture.rule", "Fixture finding", { path: invalidPath, start_line: 1 })]),
			).rejects.toThrow("repository-relative");
		},
	);

	test("creates an absent approved output directory and writes the complete bundle", async () => {
		await publish([], { completeness: "complete" });
		expect((await fs.stat(plan.output.root)).isDirectory()).toBeTrue();
		// Windows keeps no POSIX mode bits (directories read back 0666).
		if (process.platform !== "win32") expect((await fs.stat(plan.output.root)).mode & 0o777).toBe(0o700);
		expect((await fs.readdir(plan.output.root)).sort()).toEqual([
			"findings.json",
			"provenance.json",
			"report.md",
			"results.sarif",
			"scan.json",
		]);
		const serializedScan = await Bun.file(path.join(plan.output.root, "scan.json")).text();
		expect(serializedScan).not.toContain("fixture-workspace");
		expect(serializedScan).not.toContain("credentialId");
		expect(JSON.parse(serializedScan)).not.toHaveProperty("plan");
	});

	test("allows only one publication while persistence is in flight", async () => {
		const putStarted = Promise.withResolvers<void>();
		const releasePut = Promise.withResolvers<void>();
		let putCalls = 0;
		const delayedStore = {
			projectKey: store.projectKey,
			putBundle: async () => {
				putCalls++;
				putStarted.resolve();
				await releasePut.promise;
			},
		} as unknown as SecurityStore;
		const tool = publicationTool({ store: delayedStore });
		const first = publish([], { id: "first", tool, completeness: "complete" });
		await putStarted.promise;
		await expect(publish([], { id: "second", tool, completeness: "complete" })).rejects.toThrow(
			"already been published",
		);
		expect(putCalls).toBe(1);
		releasePut.resolve();
		await first;
	});

	test("withholds findings whose cited or evidence locations cannot be resolved", async () => {
		const result = await publish([
			finding("grounded", "Cites a real location", { path: "real.ts", start_line: 2 }),
			finding("ghost-file", "Cites a file that does not exist", { path: "src/does-not-exist.ts", start_line: 42 }),
			finding("ghost-line", "Cites a line past end of file", { path: "real.ts", start_line: 9999 }),
			finding("ghost-end-line", "Cites an end line past end of file", {
				path: "real.ts",
				start_line: 1,
				end_line: 9999,
			}),
			finding(
				"ghost-evidence",
				"Grounded location but ghost evidence citation",
				{ path: "real.ts", start_line: 1 },
				{
					evidence: [
						{
							label: "sink",
							explanation: "cites a missing file",
							location: { path: "missing-evidence.ts", start_line: 7 },
						},
					],
				},
			),
		]);
		expect(result.details?.findingCount).toBe(1);
		expect(result.details?.droppedFindings).toEqual([
			{
				ruleId: "ghost-file",
				title: "Cites a file that does not exist",
				path: "src/does-not-exist.ts",
				startLine: 42,
				reason: "path_absent",
			},
			{
				ruleId: "ghost-line",
				title: "Cites a line past end of file",
				path: "real.ts",
				startLine: 9999,
				reason: "line_out_of_range",
			},
			{
				ruleId: "ghost-end-line",
				title: "Cites an end line past end of file",
				path: "real.ts",
				startLine: 1,
				reason: "line_out_of_range",
			},
			{
				ruleId: "ghost-evidence",
				title: "Grounded location but ghost evidence citation",
				path: "missing-evidence.ts",
				startLine: 7,
				reason: "path_absent",
			},
		]);
		const persisted = await findingsFile();
		expect(persisted).toContain("grounded");
		for (const dropped of ["does-not-exist.ts", "ghost-line", "ghost-end-line", "ghost-evidence"]) {
			expect(persisted).not.toContain(dropped);
		}
	});

	test("resolves cited locations against resolutionRoot when provided", async () => {
		// A ref_diff scan reads a detached worktree whose tree differs from the live repository root.
		await fs.writeFile(path.join(repositoryRoot, "live-only.ts"), "one\ntwo\n");
		const worktreeRoot = path.join(temporaryRoot, "worktree");
		await fs.mkdir(worktreeRoot);
		await fs.writeFile(path.join(worktreeRoot, "worktree-only.ts"), "one\ntwo\nthree\n");
		const result = await publish(
			[
				finding("worktree-grounded", "Exists only in the scanned worktree", {
					path: "worktree-only.ts",
					start_line: 3,
				}),
				finding("live-only", "Exists only in the live tree", { path: "live-only.ts", start_line: 1 }),
			],
			{ tool: publicationTool({ resolutionRoot: worktreeRoot }) },
		);
		expect(result.details?.findingCount).toBe(1);
		expect(result.details?.droppedFindings).toEqual([
			{
				ruleId: "live-only",
				title: "Exists only in the live tree",
				path: "live-only.ts",
				startLine: 1,
				reason: "path_absent",
			},
		]);
		const persisted = await findingsFile();
		expect(persisted).toContain("worktree-grounded");
		expect(persisted).not.toContain("live-only.ts");
	});
});

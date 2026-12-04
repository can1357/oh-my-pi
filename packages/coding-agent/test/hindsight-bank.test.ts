import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { computeBankScope, ensureBankExists, projectKeyOf } from "@oh-my-pi/pi-coding-agent/hindsight/bank";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { TempDir } from "@oh-my-pi/pi-utils";
import { hindsightConfig as config } from "./helpers/ucodingagen25";

function runGit(cwd: string, args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	if (result.exitCode !== 0) {
		const stderr = new TextDecoder().decode(result.stderr).trim();
		const stdout = new TextDecoder().decode(result.stdout).trim();
		throw new Error(`git ${args.join(" ")} failed: ${stderr || stdout || `exit ${result.exitCode}`}`);
	}
	return new TextDecoder().decode(result.stdout).trim();
}

describe("computeBankScope", () => {
	it.each([
		{ opts: { bankId: "team" }, name: "team" },
		{ opts: {}, name: "omp" },
		{ opts: { bankId: "team", bankIdPrefix: "prod" }, name: "prod-team" },
	])("uses $name for global scoping", ({ opts, name }) => {
		expect(computeBankScope(config(opts), "/work/proj")).toEqual({ bankId: name });
	});

	it.each([
		{ cwd: "/work/General", label: "general" },
		{ cwd: "", label: "unknown" },
	])("uses $label with project bank and tagged scoping", ({ cwd, label }) => {
		const opts = { bankId: "team", bankIdPrefix: "prod" };
		expect(computeBankScope(config({ ...opts, scoping: "per-project" }), cwd)).toEqual({
			bankId: `prod-team-${label}`,
		});
		expect(computeBankScope(config({ scoping: "per-project-tagged" }), cwd)).toEqual({
			bankId: "omp",
			retainTags: [`project:${label}`],
			recallTags: [`project:${label}`],
			recallTagsMatch: "any",
			...(cwd ? { projectKey: projectKeyOf(cwd) } : {}),
		});
	});

	// #2232: linked worktrees must share the primary root's scope, including mixed-case names.
	it("uses the primary root for linked worktrees and the bare repo for its worktrees", async () => {
		using dir = TempDir.createSync("@hindsight-bank-worktree-");
		const primary = dir.join("CasedRepo");
		const linked = dir.join("linked");
		const bare = dir.join("BareRepo.git");
		await fs.mkdir(primary);
		runGit(primary, ["-c", "init.defaultBranch=main", "init"]);
		runGit(primary, ["commit", "--allow-empty", "-m", "base"]);
		runGit(primary, ["worktree", "add", linked, "-b", "feature"]);
		runGit(dir.path(), ["init", "--bare", bare]);
		runGit(primary, ["push", bare, "main"]);
		const bareTrees = [dir.join("bare-a"), dir.join("bare-b")];
		for (const tree of bareTrees) {
			runGit(dir.path(), ["--git-dir", bare, "worktree", "add", tree, "-b", path.basename(tree), "main"]);
		}
		for (const [cwd, label] of [
			[primary, "casedrepo"],
			[linked, "casedrepo"],
			...bareTrees.map(tree => [tree, "barerepo.git"]),
			[dir.path(), path.basename(dir.path()).toLowerCase()],
		]) {
			expect(computeBankScope(config({ scoping: "per-project" }), cwd)).toEqual({ bankId: `omp-${label}` });
			expect(computeBankScope(config({ scoping: "per-project-tagged" }), cwd)).toMatchObject({
				retainTags: [`project:${label}`],
				recallTags: [`project:${label}`],
			});
		}
	});
});

describe("ensureBankExists", () => {
	let client: HindsightApi;
	let createSpy: Mock<HindsightApi["createBank"]> | undefined;

	beforeEach(() => {
		client = new HindsightApi({ baseUrl: "http://localhost:8888" });
	});

	afterEach(() => {
		createSpy?.mockRestore();
	});

	it("calls createBank exactly once per bank id and forwards the mission body", async () => {
		createSpy = vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
		const seen = new Set<string>();
		const opts = config({ bankMission: "remember everything", retainMission: "extract facts" });

		await ensureBankExists(client, "bank-a", opts, seen);
		await ensureBankExists(client, "bank-a", opts, seen);
		await ensureBankExists(client, "bank-b", opts, seen);

		expect(createSpy).toHaveBeenCalledTimes(2);
		expect(createSpy).toHaveBeenCalledWith(
			"bank-a",
			expect.objectContaining({ reflectMission: "remember everything", retainMission: "extract facts" }),
		);
		expect(createSpy).toHaveBeenCalledWith("bank-b", expect.any(Object));
		expect(seen.has("bank-a")).toBe(true);
		expect(seen.has("bank-b")).toBe(true);
	});

	// Regression: mental-model auto-seed used to POST `createMentalModel` against
	// a never-created bank when `bankMission` was blank, because the old
	// `ensureBankMission` skipped creation entirely without a mission.
	it("still PUTs the bank when no mission is configured (so the bank gets created)", async () => {
		createSpy = vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
		const seen = new Set<string>();

		await ensureBankExists(client, "bank", config({ bankMission: "" }), seen);
		await ensureBankExists(client, "bank", config({ bankMission: "   " }), seen);

		expect(createSpy).toHaveBeenCalledTimes(1);
		expect(createSpy).toHaveBeenCalledWith(
			"bank",
			expect.objectContaining({ reflectMission: undefined, retainMission: undefined }),
		);
		expect(seen.has("bank")).toBe(true);
	});

	it("swallows API failures and does not mark the bank as initialised", async () => {
		createSpy = vi.spyOn(HindsightApi.prototype, "createBank").mockRejectedValue(new Error("HTTP 500"));
		const seen = new Set<string>();
		const opts = config({ bankMission: "do the thing" });

		await expect(ensureBankExists(client, "bank-x", opts, seen)).resolves.toBeUndefined();
		expect(seen.has("bank-x")).toBe(false);
	});
});

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { Settings } from "../../src/config/settings";
import { executeBash } from "../../src/exec/bash-executor";
import { requestApproval, resolveApproval } from "../../src/tools/approval";
import { BashTool } from "../../src/tools/bash";
import { SessionBashCdTrust } from "../../src/tools/bash-cd-trust";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function createBash(
	cwd: string,
	settingsOverrides: Record<string, unknown>,
	bashCdTrust = new SessionBashCdTrust(),
	additionalDirectories?: string[],
) {
	const settings = Settings.isolated(settingsOverrides);
	spyOn(settings, "getShellConfig").mockReturnValue({
		shell: "/bin/bash",
		args: ["-c"],
		env: {},
		prefix: undefined,
	});
	return new BashTool({
		cwd,
		settings,
		bashCdTrust,
		additionalDirectories,
		getSessionFile: () => null,
		getSessionId: () => "test-session",
	} as unknown as ConstructorParameters<typeof BashTool>[0]);
}

describe("BashTool leading cd && approval hoisting", () => {
	it("allows leading cd && inside workspace, rejects symlinks escaping workspace, and never hoists semicolons", () => {
		const workspace = makeTempDir("omp-cd-ws-");
		const sub = path.join(workspace, "packages", "app");
		fs.mkdirSync(sub, { recursive: true });
		const outside = makeTempDir("omp-cd-out-");
		fs.symlinkSync(outside, path.join(workspace, "escape-link"));

		const bash = createBash(workspace, {
			"bash.patterns": [
				{ match: "go test*", approval: "allow" },
				{ match: "cd packages/app*", approval: "prompt" },
			],
		});

		// Workspace subdir hoists even with bash.allowCompoundCommands: false.
		expect(bash.approval({ command: "cd packages && go test ./..." })).toEqual({
			tier: "write",
			policy: "allow",
		});
		// Explicit prompt/deny rule on the full command still wins.
		expect(bash.approval({ command: "cd packages/app && go test ./..." })).toMatchObject({
			policy: "prompt",
			override: true,
		});
		// Semicolon never hoists for allow.
		expect(bash.approval({ command: "cd packages; go test ./..." })).toBe("exec");
		// Symlink pointing outside workspace does not hoist.
		expect(bash.approval({ command: "cd escape-link && go test ./..." })).toBe("exec");
		// Direct external dir does not hoist under unscoped rules.
		expect(bash.approval({ command: `cd '${outside}' && go test ./...` })).toBe("exec");
	});

	it("auto-allows linked git worktrees created during the session, rejects pre-existing ones and spoofed .git files", async () => {
		const repo = makeTempDir("omp-cd-repo-");
		await $`git init -b main`.cwd(repo).quiet();
		await $`git config user.email test@example.com`.cwd(repo).quiet();
		await $`git config user.name Test`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "README.md"), "hi\n");
		await $`git add README.md`.cwd(repo).quiet();
		await $`git commit -m init`.cwd(repo).quiet();

		// Pre-existing linked worktree created BEFORE the session starts.
		const preexistingWt = path.join(makeTempDir("omp-cd-wt-pre-"), "wt");
		await $`git worktree add -b pre ${preexistingWt}`.cwd(repo).quiet();

		const trust = new SessionBashCdTrust();
		const bash = createBash(repo, { "bash.patterns": [{ match: "go test*", approval: "allow" }] }, trust);

		// Pre-existing worktree is not auto-allowed.
		expect(bash.approval({ command: `cd '${preexistingWt}' && go test ./...` })).toBe("exec");

		// Simulate a worktree created during the session (before/after reconcile).
		const gen = trust.generation;
		const sessionWt = path.join(makeTempDir("omp-cd-wt-new-"), "wt");
		await $`git worktree add -b feat ${sessionWt}`.cwd(repo).quiet();
		const nestedDir = path.join(sessionWt, "sub");
		fs.mkdirSync(nestedDir, { recursive: true });
		trust.registerCreatedWorktrees(repo, [sessionWt], gen);

		// Session-created worktree and its subdirs are auto-allowed.
		expect(bash.approval({ command: `cd '${sessionWt}' && go test ./...` })).toEqual({
			tier: "write",
			policy: "allow",
		});
		expect(bash.approval({ command: `cd '${nestedDir}' && go test ./...` })).toEqual({
			tier: "write",
			policy: "allow",
		});

		// Spoofed .git file in an untrusted directory pointing at repo/.git is rejected.
		const spoof = makeTempDir("omp-cd-spoof-");
		await Bun.write(path.join(spoof, ".git"), `gitdir: ${path.join(repo, ".git")}\n`);
		expect(bash.approval({ command: `cd '${spoof}' && go test ./...` })).toBe("exec");

		// Replacing a worktree at the same path without an intervening classifyTarget still revokes trust (identity check).
		const replacedWt = path.join(makeTempDir("omp-cd-wt-rep-"), "wt");
		const genRep = trust.generation;
		await $`git worktree add -b rep1 ${replacedWt}`.cwd(repo).quiet();
		trust.registerCreatedWorktrees(repo, [replacedWt], genRep);
		expect(bash.approval({ command: `cd '${replacedWt}' && go test ./...` })).toEqual({
			tier: "write",
			policy: "allow",
		});
		await $`git worktree remove --force ${replacedWt}`.cwd(repo).quiet();
		await $`git worktree add -b rep2 ${replacedWt}`.cwd(repo).quiet();
		expect(bash.approval({ command: `cd '${replacedWt}' && go test ./...` })).toBe("exec");
	});

	it("allows an untrusted external directory only when an operator path-scoped rule explicitly covers it", () => {
		const workspace = makeTempDir("omp-cd-ws2-");
		const scopedDir = makeTempDir("omp-cd-scoped-");
		const otherDir = makeTempDir("omp-cd-other-");
		const escapeLink = path.join(scopedDir, "escape-out");
		fs.symlinkSync(otherDir, escapeLink);

		const bash = createBash(workspace, {
			"bash.patterns": [
				{ path: scopedDir, patterns: [{ match: "go test*", approval: "allow" }] },
				{ match: "cargo test*", approval: "allow" },
			],
		});

		// Explicitly path-scoped rule covers scopedDir (even when scopedDir uses a symlinked prefix like /var on macOS).
		expect(bash.approval({ command: `cd '${scopedDir}' && go test ./...` })).toEqual({
			tier: "write",
			policy: "allow",
		});
		// Symlink inside scopedDir pointing outside must not inherit scopedDir's allow rule.
		expect(bash.approval({ command: `cd '${escapeLink}' && go test ./...` })).toBe("exec");
		// Unscoped rule does not follow into scopedDir or otherDir.
		expect(bash.approval({ command: `cd '${scopedDir}' && cargo test` })).toBe("exec");
		expect(bash.approval({ command: `cd '${otherDir}' && go test ./...` })).toBe("exec");
	});

	it("offers 'Trust <dir> for this session' when only the cd target is untrusted, and trusts that dir on approval", async () => {
		const workspace = makeTempDir("omp-cd-ws3-");
		const external = makeTempDir("omp-cd-ext-");
		const sub = path.join(external, "pkg");
		fs.mkdirSync(sub, { recursive: true });

		const bash = createBash(workspace, {
			"bash.patterns": [{ match: "go test*", approval: "allow" }],
		});

		const args = { command: `cd '${external}' && go test ./...` };
		expect(resolveApproval(bash, args, "write")).toMatchObject({ policy: "prompt", source: "mode" });

		// Unallowed remainder does not offer directory trust.
		expect(bash.sessionApprovalOverride({ command: `cd '${external}' && rm -rf build` })).toBeUndefined();

		const override = bash.sessionApprovalOverride(args);
		expect(override).toBeDefined();
		expect(override!.label).toMatch(/^Trust .+ for this session$/);

		let seenSessionLabel: string | undefined;
		const answer = await requestApproval(
			{
				select: async () => undefined,
				approve: async prompt => {
					seenSessionLabel = prompt.session;
					return "session";
				},
			},
			bash,
			args,
			{ sessionLabel: override!.label },
		);
		expect(answer).toBe("session");
		expect(seenSessionLabel).toBe(override!.label);

		override!.onApprove();
		// Now external and its subdirs are auto-allowed for allowed commands, but unallowed commands still prompt.
		expect(bash.approval(args)).toEqual({ tier: "write", policy: "allow" });
		expect(bash.approval({ command: `cd '${sub}' && go test ./...` })).toEqual({
			tier: "write",
			policy: "allow",
		});
		expect(bash.approval({ command: `cd '${external}' && rm -rf build` })).toBe("exec");
	});

	it("enforces tools.restrictedFolders, target-scoped deny/prompt rules, untrusted worktrees, and reset()", async () => {
		const workspace = makeTempDir("omp-cd-sec-ws-");
		const restricted = path.join(workspace, "secrets");
		const prod = path.join(workspace, "prod");
		fs.mkdirSync(restricted, { recursive: true });
		fs.mkdirSync(prod, { recursive: true });

		const trust = new SessionBashCdTrust();
		const bash = createBash(
			workspace,
			{
				"bash.patterns": [
					{ path: prod, patterns: [{ match: "go test*", approval: "deny" }] },
					{ match: "go test*", approval: "allow" },
				],
			},
			trust,
		);

		// tools.restrictedFolders prompts even when cd && would otherwise allow.
		const restrictedRes = resolveApproval(bash, { command: "cd secrets && go test ./..." }, "write", {}, undefined, {
			cwd: workspace,
			restrictedFolders: [restricted],
		});
		expect(restrictedRes).toMatchObject({ policy: "prompt", source: "restriction", override: true });

		// Semicolon leading cd also triggers tools.restrictedFolders when target exists.
		const semiRestrictedRes = resolveApproval(
			bash,
			{ command: "cd secrets; go test ./..." },
			"write",
			{},
			undefined,
			{
				cwd: workspace,
				restrictedFolders: [restricted],
			},
		);
		expect(semiRestrictedRes).toMatchObject({ policy: "prompt", source: "restriction", override: true });

		// Target-scoped deny rule returns a real deny override (never downgraded to plain "exec").
		expect(bash.approval({ command: "cd prod && go test ./..." })).toMatchObject({
			policy: "deny",
			override: true,
		});

		// registerUntrustedWorktree prevents registerCreatedWorktrees from auto-trusting a fork worktree.
		const repo = makeTempDir("omp-cd-sec-repo-");
		await $`git init -b main`.cwd(repo).quiet();
		await $`git config user.email test@example.com`.cwd(repo).quiet();
		await $`git config user.name Test`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "README.md"), "hi\n");
		await $`git add README.md`.cwd(repo).quiet();
		await $`git commit -m init`.cwd(repo).quiet();

		const gen = trust.generation;
		const forkWt = path.join(makeTempDir("omp-cd-sec-fork-"), "wt");
		await $`git worktree add -b pr-fork ${forkWt}`.cwd(repo).quiet();
		trust.registerUntrustedWorktree(forkWt);
		trust.registerCreatedWorktrees(repo, [forkWt], gen);

		const repoBash = createBash(repo, { "bash.patterns": [{ match: "go test*", approval: "allow" }] }, trust);
		expect(repoBash.approval({ command: `cd '${forkWt}' && go test ./...` })).toBe("exec");

		// reset() clears trusted directories.
		trust.trustDirectory(forkWt);
		expect(repoBash.approval({ command: `cd '${forkWt}' && go test ./...` })).toEqual({
			tier: "write",
			policy: "allow",
		});
		trust.reset();
		expect(repoBash.approval({ command: `cd '${forkWt}' && go test ./...` })).toBe("exec");

		// Stale generation from before reset() must not enroll worktrees into the new session.
		const staleGen = trust.generation;
		const laterWt = path.join(makeTempDir("omp-cd-sec-later-"), "wt");
		await $`git worktree add -b later ${laterWt}`.cwd(repo).quiet();
		trust.reset();
		trust.registerCreatedWorktrees(repo, [laterWt], staleGen);
		expect(repoBash.approval({ command: `cd '${laterWt}' && go test ./...` })).toBe("exec");

		// Overly broad roots (/, $HOME) are never offered for session directory trust.
		expect(repoBash.sessionApprovalOverride({ command: "cd / && go test ./..." })).toBeUndefined();
		expect(repoBash.sessionApprovalOverride({ command: "cd ~ && go test ./..." })).toBeUndefined();
	});

	it("reports created worktree paths from embedded shell git worktree add without enrolling unrelated worktrees", async () => {
		const repo = makeTempDir("omp-cd-e2e-repo-");
		await $`git init`.cwd(repo).quiet();
		await $`git config user.email test@example.com`.cwd(repo).quiet();
		await $`git config user.name Test`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "README.md"), "hello\n");
		await $`git add README.md`.cwd(repo).quiet();
		await $`git commit -m init`.cwd(repo).quiet();

		// Create an unrelated worktree outside the shell before running.
		const externalWt = path.join(makeTempDir("omp-cd-e2e-ext-"), "wt");
		await $`git worktree add -b ext-branch ${externalWt}`.cwd(repo).quiet();

		const shellWt = path.join(makeTempDir("omp-cd-e2e-sh-"), "wt");
		const reported: string[] = [];
		const res = await executeBash(`wt='${shellWt}' && git worktree add -b sh-branch "$wt"`, {
			cwd: repo,
			timeout: 30_000,
			onCreatedWorktrees: paths => reported.push(...paths),
		});
		expect(res.exitCode).toBe(0);
		expect(reported.map(p => fs.realpathSync(p))).toEqual([fs.realpathSync(shellWt)]);

		const trust = new SessionBashCdTrust();
		trust.registerCreatedWorktrees(repo, reported, trust.generation);
		const bash = createBash(repo, { "bash.patterns": [{ match: "go test*", approval: "allow" }] }, trust);
		expect(bash.approval({ command: `cd '${shellWt}' && go test ./...` })).toEqual({
			tier: "write",
			policy: "allow",
		});
		expect(bash.approval({ command: `cd '${externalWt}' && go test ./...` })).toBe("exec");
	});

	it("enforces target-scoped deny in yolo mode, beats outer prompt, isolates scoped allow rules, and blocks symlink trust migration", () => {
		const workspace = makeTempDir("omp-cd-yolo-ws-");
		const prod = makeTempDir("omp-cd-yolo-prod-");
		const trustedOther = makeTempDir("omp-cd-trusted-other-");
		const addedDir = makeTempDir("omp-cd-added-dir-");

		// 1. yolo mode with NO workspace rules must still enforce target-scoped deny (and nested canonicalized deny).
		const nestedSub = path.join(prod, "sub");
		fs.mkdirSync(nestedSub, { recursive: true });
		const yoloBash = createBash(workspace, {
			"bash.patterns": [
				{
					path: prod,
					patterns: [
						{
							path: nestedSub,
							patterns: [{ match: "rm *", approval: "deny" }],
						},
					],
				},
			],
		});
		const yoloDeny = resolveApproval(yoloBash, { command: `cd '${nestedSub}' && rm -rf data` }, "yolo", {});
		expect(yoloDeny).toMatchObject({ policy: "deny", override: true });

		// 2. Outer prompt (cd *) must not mask target-scoped deny.
		const promptVsDenyBash = createBash(workspace, {
			"bash.patterns": [
				{ match: "cd *", approval: "prompt" },
				{ path: prod, patterns: [{ match: "rm *", approval: "deny" }] },
			],
		});
		const promptVsDeny = resolveApproval(promptVsDenyBash, { command: `cd '${prod}' && rm -rf data` }, "write", {});
		expect(promptVsDeny).toMatchObject({ policy: "deny", override: true });

		// 2b. Critical command + target-scoped deny must return explicit deny (enforced even in yolo).
		const criticalVsDeny = resolveApproval(yoloBash, { command: `cd '${nestedSub}' && rm -rf /` }, "yolo", {});
		expect(criticalVsDeny).toMatchObject({ policy: "deny", override: true });

		// 2c. Outer allow (compound) must not mask target-scoped deny or prompt.
		const allowVsDenyBash = createBash(workspace, {
			"bash.allowCompoundCommands": true,
			"bash.patterns": [
				{ match: "cd *", approval: "allow" },
				{ match: "make *", approval: "allow" },
				{
					path: prod,
					patterns: [
						{ match: "make deploy*", approval: "deny" },
						{ match: "make check*", approval: "prompt" },
					],
				},
			],
		});
		expect(resolveApproval(allowVsDenyBash, { command: `cd '${prod}' && make deploy` }, "write", {})).toMatchObject({
			policy: "deny",
			override: true,
		});
		expect(resolveApproval(allowVsDenyBash, { command: `cd '${prod}' && make check` }, "write", {})).toMatchObject({
			policy: "prompt",
			override: true,
		});

		// 3. Workspace-scoped allow does not follow into session-trusted dirs, and additionalDirectories are not workspace.
		const trust = new SessionBashCdTrust();
		trust.trustDirectory(trustedOther);
		const scopedBash = createBash(
			workspace,
			{
				"bash.patterns": [
					{ path: workspace, patterns: [{ match: "make lint", approval: "allow" }] },
					{ match: "go test*", approval: "allow" },
				],
			},
			trust,
			[addedDir],
		);
		expect(scopedBash.approval({ command: "cd . && make lint" })).toEqual({ tier: "write", policy: "allow" });
		expect(scopedBash.approval({ command: `cd '${trustedOther}' && make lint` })).toBe("exec");
		expect(scopedBash.approval({ command: `cd '${trustedOther}' && go test ./...` })).toEqual({
			tier: "write",
			policy: "allow",
		});
		expect(scopedBash.approval({ command: `cd '${addedDir}' && go test ./...` })).toBe("exec");

		// 4. Moving a trusted directory and replacing it with a symlink must not migrate trust.
		const movedAway = `${trustedOther}-moved`;
		fs.renameSync(trustedOther, movedAway);
		tempDirs.push(movedAway);
		fs.symlinkSync(prod, trustedOther);
		expect(scopedBash.approval({ command: `cd '${trustedOther}' && go test ./...` })).toBe("exec");
		expect(scopedBash.approval({ command: `cd '${prod}' && go test ./...` })).toBe("exec");
	});

	it("marks trusted leading cd as ✓ in compound approval details and trusts worktree created via clone-rewrite BashTool.execute", async () => {
		const workspace = makeTempDir("omp-cd-compound-");
		const sub = path.join(workspace, "app");
		fs.mkdirSync(sub, { recursive: true });
		const compoundBash = createBash(workspace, {
			"bash.allowCompoundCommands": true,
			"bash.patterns": [{ match: "go test*", approval: "allow" }],
		});
		const details = compoundBash.formatApprovalDetails({ command: "cd app && go test ./... && rm -rf build" });
		expect(details[1]).toContain("✓ cd app (trusted: workspace)");
		expect(details[2]).toContain("✓ go test ./...");
		expect(details[3]).toContain("? rm -rf build (requires approval)");

		// BashTool.execute with worktree.clone: true (default) rewrites `git worktree add` to `omp worktree add`
		// and still registers the created worktree.
		const repo = makeTempDir("omp-cd-clone-repo-");
		await $`git init -b main`.cwd(repo).quiet();
		await $`git config user.email test@example.com`.cwd(repo).quiet();
		await $`git config user.name Test`.cwd(repo).quiet();
		await Bun.write(path.join(repo, "README.md"), "hi\n");
		await $`git add README.md`.cwd(repo).quiet();
		await $`git commit -m init`.cwd(repo).quiet();

		const trust = new SessionBashCdTrust();
		const cloneBash = createBash(repo, { "bash.patterns": [{ match: "go test*", approval: "allow" }] }, trust);
		const cloneWt = path.join(makeTempDir("omp-cd-clone-wt-"), "wt");
		await cloneBash.execute("call-clone", { command: `git worktree add -b clone-wt '${cloneWt}'` });
		expect(fs.existsSync(path.join(cloneWt, "README.md"))).toBe(true);

		// Skipped clone-rewrite segment (short-circuited by `false &&`) must never enroll a pre-existing or external worktree.
		const skippedWt = path.join(makeTempDir("omp-cd-skip-wt-"), "wt");
		await $`git worktree add -b skip-wt ${skippedWt}`.cwd(repo).quiet();
		await cloneBash
			.execute("call-skip", { command: `false && git worktree add -b skip-wt-other '${skippedWt}'` })
			.catch(() => {});
		expect(cloneBash.approval({ command: `cd '${skippedWt}' && go test ./...` })).toBe("exec");
		expect(cloneBash.approval({ command: `cd '${cloneWt}' && go test ./...` })).toEqual({
			tier: "write",
			policy: "allow",
		});
	});
});

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "../../src/config/model-registry";
import { ExtensionRuntime } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import type {
	ExtensionActions,
	ExtensionContextActions,
	ExtensionUIContext,
} from "../../src/extensibility/extensions/types";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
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
		// First-match-wins ordering on operator path-scoped rules is preserved for untrusted external dirs.
		const otherRepo = makeTempDir("omp-cd-other-repo-");
		const orderedBash = createBash(workspace, {
			"bash.patterns": [
				{
					path: otherRepo,
					patterns: [
						{ match: "git status", approval: "allow" },
						{ match: "git *", approval: "prompt" },
					],
				},
			],
		});
		expect(orderedBash.approval({ command: `cd '${otherRepo}' && git status` })).toEqual({
			tier: "write",
			policy: "allow",
		});
		expect(orderedBash.approval({ command: `cd '${otherRepo}' && git push` })).toMatchObject({
			policy: "prompt",
			override: true,
		});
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
			{ sessionLabel: override!.label, broker: null },
		);
		expect(answer).toEqual({ answer: "session", by: "local" });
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

	it("enforces tools.restrictedFolders, target-scoped deny/prompt rules, and reset()", () => {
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

		// reset() clears trusted directories.
		const ext = makeTempDir("omp-cd-sec-ext-");
		expect(bash.approval({ command: `cd '${ext}' && go test ./...` })).toBe("exec");
		trust.trustDirectory(ext);
		expect(bash.approval({ command: `cd '${ext}' && go test ./...` })).toEqual({
			tier: "write",
			policy: "allow",
		});
		trust.reset();
		expect(bash.approval({ command: `cd '${ext}' && go test ./...` })).toBe("exec");

		// Overly broad roots (/, $HOME) are never offered for session directory trust.
		expect(bash.sessionApprovalOverride({ command: "cd / && go test ./..." })).toBeUndefined();
		expect(bash.sessionApprovalOverride({ command: "cd ~ && go test ./..." })).toBeUndefined();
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

	it("marks trusted leading cd as ✓ in compound approval details", () => {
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

		// Untrusted leading cd with operator path-scoped allow does not taint subsequent clauses in compound details.
		const extScoped = makeTempDir("omp-cd-ext-scoped-");
		const extCompoundBash = createBash(workspace, {
			"bash.allowCompoundCommands": true,
			"bash.patterns": [{ path: extScoped, patterns: [{ match: "git status", approval: "allow" }] }],
		});
		const extDetails = extCompoundBash.formatApprovalDetails({ command: `cd '${extScoped}' && git status` });
		expect(extDetails[1]).toContain("? cd ");
		expect(extDetails[2]).toContain("✓ git status (allowed: git status)");
	});

	it("enforces whole-line and semicolon destination-scoped deny rules in yolo mode, and fails closed on symlink swap TOCTOU", async () => {
		const workspace = makeTempDir("omp-cd-f8f9-ws-");
		const prod = makeTempDir("omp-cd-f8f9-prod-");
		const sub = path.join(workspace, "sub");
		fs.mkdirSync(sub, { recursive: true });

		const wholeLineBash = createBash(workspace, {
			"bash.patterns": [{ path: prod, patterns: [{ match: "cd *", approval: "deny" }] }],
		});
		expect(resolveApproval(wholeLineBash, { command: `cd '${prod}' && rm -rf data` }, "yolo", {})).toMatchObject({
			policy: "deny",
			override: true,
		});

		const semiBash = createBash(workspace, {
			"bash.patterns": [
				{ path: prod, patterns: [{ match: "rm *", approval: "deny" }] },
				{ match: "go test*", approval: "allow" },
			],
		});
		expect(resolveApproval(semiBash, { command: `cd '${prod}'; rm -rf data` }, "yolo", {})).toMatchObject({
			policy: "deny",
			override: true,
		});
		expect(semiBash.approval({ command: `cd '${sub}'; go test ./...` })).toBe("exec");

		// F7: bindApprovalTargets + symlink swap TOCTOU fails closed in execute().
		const swapParent = makeTempDir("omp-cd-toctou-");
		const realTarget = path.join(swapParent, "real");
		const swappedTarget = path.join(swapParent, "swapped");
		fs.mkdirSync(realTarget, { recursive: true });
		fs.mkdirSync(swappedTarget, { recursive: true });
		const linkPath = path.join(workspace, "mutable");
		fs.symlinkSync(realTarget, linkPath);
		// Even if workspace/mutable was a real subdir at approval time and swapped to external dir:
		const wsSub = path.join(workspace, "ws-sub");
		fs.mkdirSync(wsSub, { recursive: true });
		const toctouBash = createBash(workspace, { "bash.patterns": [{ match: "pwd", approval: "allow" }] });
		const args = { command: `cd '${wsSub}' && pwd` };
		toctouBash.bindApprovalTargets(args);
		fs.rmSync(wsSub, { recursive: true, force: true });
		fs.symlinkSync(swappedTarget, wsSub);
		await expect(toctouBash.execute("call-toctou-1", args)).rejects.toThrow(/changed since approval/i);

		// Also when an external directory itself is swapped between bindApprovalTargets and execute().
		const extArgs = { command: `cd '${linkPath}' && pwd` };
		toctouBash.bindApprovalTargets(extArgs);
		fs.rmSync(linkPath);
		fs.symlinkSync(swappedTarget, linkPath);
		await expect(toctouBash.execute("call-toctou-2", extArgs)).rejects.toThrow(/changed since approval/i);
	});

	it("grants trust only for the approved directory via ExtensionToolWrapper + real approval broker without blanket bash session approval", async () => {
		const workspace = makeTempDir("omp-cd-wrapper-ws-");
		const external = makeTempDir("omp-cd-wrapper-ext-");
		const sub = path.join(external, "sub");
		fs.mkdirSync(sub, { recursive: true });

		const agentDir = makeTempDir("omp-cd-wrapper-agent-");
		const authStorage = await AuthStorage.create(path.join(agentDir, "testauth.db"));
		try {
			const modelRegistry = new ModelRegistry(authStorage);
			const session = SessionManager.inMemory(workspace);
			const settings = Settings.isolated({
				"tools.approvalMode": "write",
				"bash.patterns": [{ match: "pwd", approval: "allow" }],
			});
			const bash = createBash(workspace, {
				"tools.approvalMode": "write",
				"bash.patterns": [{ match: "pwd", approval: "allow" }],
			});
			const choices: string[] = ["session", "deny"];
			let approveCount = 0;
			const ui = {
				select: async () => undefined,
				approve: async (prompt: { session?: string }) => {
					approveCount++;
					if (approveCount === 1) {
						expect(prompt.session).toMatch(/^Trust .+ for this session$/);
					}
					return (choices.shift() ?? "deny") as "session" | "deny";
				},
			} as unknown as ExtensionUIContext;
			const runner = new ExtensionRunner([], new ExtensionRuntime(), agentDir, session, modelRegistry);
			runner.initialize({} as ExtensionActions, {} as ExtensionContextActions, undefined, ui);
			const wrapper = new ExtensionToolWrapper(bash as unknown as AgentTool, runner);
			const context = {
				sessionManager: session,
				modelRegistry,
				settings,
			} as unknown as AgentToolContext;

			// 1. First call prompts with `Trust <dir> for this session` and receives `"session"`.
			await wrapper.execute("call-1", { command: `cd '${external}' && pwd` }, undefined, undefined, context);
			expect(approveCount).toBe(1);

			// 2. Subsequent call into a subdirectory of `external` is auto-allowed without prompting.
			await wrapper.execute("call-2", { command: `cd '${sub}' && pwd` }, undefined, undefined, context);
			expect(approveCount).toBe(1);

			// 3. Unrelated bash command still prompts (and is denied when UI returns `"deny"`).
			await expect(
				wrapper.execute("call-3", { command: "echo unrelated" }, undefined, undefined, context),
			).rejects.toThrow();
			expect(approveCount).toBe(2);
		} finally {
			authStorage.close();
		}
	});

	it("does not reject an approved explicit prompt rule on cd <dir> && <cmd> when unchanged, and preserves whole-line prompt precedence", async () => {
		const workspace = makeTempDir("omp-cd-prompt-ws-");
		const sub = path.join(workspace, "sub");
		fs.mkdirSync(sub, { recursive: true });

		const promptBash = createBash(workspace, {
			"bash.patterns": [{ path: sub, patterns: [{ match: "pwd", approval: "prompt" }] }],
		});
		const args = { command: `cd '${sub}' && pwd` };
		expect(resolveApproval(promptBash, args, "write", {})).toMatchObject({
			policy: "prompt",
			override: true,
		});
		promptBash.bindApprovalTargets(args);
		const result = await promptBash.execute("call-approved-prompt", args);
		expect(result.isError).toBeFalsy();

		// F8: first-match-wins on whole-line destination rules (prompt before deny does not escalate to deny).
		const precedenceBash = createBash(workspace, {
			"bash.patterns": [
				{
					path: sub,
					patterns: [
						{ match: "cd *", approval: "prompt" },
						{ match: "cd *", approval: "deny" },
					],
				},
			],
		});
		expect(resolveApproval(precedenceBash, { command: `cd '${sub}' && pwd` }, "write", {})).toMatchObject({
			policy: "prompt",
			override: true,
		});
	});

	it("enforces destination-scoped deny on the leading cd segment, whole-chain deny over prompt, missing cd targets created before execute, and logical PWD + expectedCwdIdentity", async () => {
		const workspace = makeTempDir("omp-cd-regressions-ws-");
		const sub = path.join(workspace, "sub");
		fs.mkdirSync(sub, { recursive: true });

		// 1. Exact destination-scoped deny on the leading cd segment itself (not matching the whole line).
		const exactCdBash = createBash(workspace, {
			"bash.patterns": [{ path: sub, patterns: [{ match: `cd ${sub}`, approval: "deny" }] }],
		});
		expect(resolveApproval(exactCdBash, { command: `cd '${sub}' && pwd` }, "write", {})).toMatchObject({
			policy: "deny",
			override: true,
		});

		// 2. Whole-chain prompt followed by whole-chain deny resolves to deny.
		const wholeChainBash = createBash(workspace, {
			"bash.patterns": [
				{
					path: sub,
					patterns: [
						{ match: "cd * && *", approval: "prompt" },
						{ match: "* && pwd", approval: "deny" },
					],
				},
			],
		});
		expect(resolveApproval(wholeChainBash, { command: `cd '${sub}' && pwd` }, "write", {})).toMatchObject({
			policy: "deny",
			override: true,
		});

		// 3. Missing && and ; destinations created between bindApprovalTargets() and execute() fail closed.
		const missingBash = createBash(workspace, { "bash.patterns": [{ match: "pwd", approval: "allow" }] });
		const missingAnd = path.join(workspace, "missing-and");
		const missingAndArgs = { command: `cd '${missingAnd}' && pwd` };
		missingBash.bindApprovalTargets(missingAndArgs);
		fs.mkdirSync(missingAnd, { recursive: true });
		await expect(missingBash.execute("call-missing-and", missingAndArgs)).rejects.toThrow(/changed since approval/i);

		const missingSemi = path.join(workspace, "missing-semi");
		const missingSemiArgs = { command: `cd '${missingSemi}'; pwd` };
		missingBash.bindApprovalTargets(missingSemiArgs);
		fs.mkdirSync(missingSemi, { recursive: true });
		await expect(missingBash.execute("call-missing-semi", missingSemiArgs)).rejects.toThrow(
			/changed since approval/i,
		);

		// 4. Symlink target preserves logical cwd spelling for PWD/display while verifying expectedCwdIdentity at launch.
		const realDir = path.join(workspace, "real-dir");
		const linkDir = path.join(workspace, "link-dir");
		const swappedDir = path.join(workspace, "swapped-dir");
		fs.mkdirSync(realDir, { recursive: true });
		fs.mkdirSync(swappedDir, { recursive: true });
		fs.symlinkSync(realDir, linkDir);

		const logicalBash = createBash(workspace, { "bash.patterns": [{ match: "pwd -L", approval: "allow" }] });
		const logicalArgs = { command: `cd '${linkDir}' && pwd -L` };
		logicalBash.bindApprovalTargets(logicalArgs);
		const logicalResult = await logicalBash.execute("call-logical-pwd", logicalArgs);
		expect(logicalResult.details?.cwd).toBe(linkDir);
		const logicalText = logicalResult.content.find(block => block.type === "text")?.text ?? "";
		expect(logicalText.trim()).toBe(linkDir);

		const realStat = fs.statSync(fs.realpathSync(linkDir));
		const expectedIdentity = { realPath: fs.realpathSync(linkDir), dev: realStat.dev, ino: realStat.ino };
		fs.rmSync(linkDir);
		fs.symlinkSync(swappedDir, linkDir);
		await expect(executeBash("pwd", { cwd: linkDir, expectedCwdIdentity: expectedIdentity })).rejects.toThrow(
			/changed before execution/i,
		);
	});
});

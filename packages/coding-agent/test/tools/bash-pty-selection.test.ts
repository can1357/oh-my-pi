import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { applyPatchShellInput } from "@oh-my-pi/pi-coding-agent/tools/bash-apply-patch";
import { canUseInteractiveBashPty } from "@oh-my-pi/pi-coding-agent/tools/bash-pty-selection";
import { rewriteGitWorktreeAdd } from "@oh-my-pi/pi-coding-agent/tools/bash-worktree-rewrite";
import { $ } from "bun";

const originalPlatform = process.platform;
const originalNoPty = Bun.env.PI_NO_PTY;
const UI = { hasUI: true, ui: {} };

afterEach(() => {
	Object.defineProperty(process, "platform", { value: originalPlatform });
	if (originalNoPty === undefined) delete Bun.env.PI_NO_PTY;
	else Bun.env.PI_NO_PTY = originalNoPty;
});

it("canUseInteractiveBashPty requires a request and a UI on every platform, and honors PI_NO_PTY", () => {
	delete Bun.env.PI_NO_PTY;
	for (const value of ["win32", "linux"]) {
		Object.defineProperty(process, "platform", { value });
		expect(canUseInteractiveBashPty(true, UI)).toBe(true);
		expect(canUseInteractiveBashPty(false, UI)).toBe(false);
		expect(canUseInteractiveBashPty(true, undefined)).toBe(false);
	}
	Bun.env.PI_NO_PTY = "1";
	expect(canUseInteractiveBashPty(true, UI)).toBe(false);
});

describe("applyPatchShellInput", () => {
	const PATCH = "*** Begin Patch\n*** Update File: a.ts\n@@\n-const a = `$x`;\n+const a = 1;\n*** End Patch";

	it("takes a Codex-style patch literally from a heredoc or a quoted argument", () => {
		expect(applyPatchShellInput(`apply_patch <<'EOF'\n${PATCH}\nEOF\n`)).toBe(PATCH);
		expect(applyPatchShellInput(`apply_patch <<EOF\n${PATCH}\nEOF`)).toBe(PATCH);
		expect(applyPatchShellInput(`apply_patch '${PATCH}'`)).toBe(PATCH);
		expect(applyPatchShellInput(`apply_patch "${PATCH.replaceAll("`", "\\`").replaceAll("$", "\\$")}"`)).toBe(PATCH);
	});

	it("tells an unparsable apply_patch call (null) from a command that runs something else (undefined)", () => {
		expect(applyPatchShellInput("apply_patch < fix.patch")).toBeNull();
		expect(applyPatchShellInput("apply_patcher x")).toBeUndefined();
		expect(applyPatchShellInput("git apply fix.patch")).toBeUndefined();
	});
});

describe("rewriteGitWorktreeAdd", () => {
	const OMP = ["bun", "/opt/omp cli.ts"] as const;
	const CLI = "bun '/opt/omp cli.ts' worktree add";
	let root: string;
	let checkout: string;

	beforeAll(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-rewrite-"));
		checkout = path.join(root, "checkout");
		await $`git init -q ${checkout}`.quiet();
		await fs.mkdir(path.join(checkout, "repo"));
		await $`git init -q --bare ${path.join(root, "bare.git")}`.quiet();
		await $`git init -q --bare ${path.join(checkout, "mirrors", "repo.git")}`.quiet();
		await fs.mkdir(path.join(root, "plain"));
	});

	afterAll(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it.each([
		["git worktree add -b feat ../wt origin/main", `${CLI} -b feat -- ../wt origin/main`],
		["git worktree add 'path with spaces'", `${CLI} -- 'path with spaces'`],
		["git -C repo worktree add ../wt && ls", `${CLI} -C repo -- ../wt && ls`],
	])("routes %s through omp with an option terminator, keeping shell structure", (command, rewritten) => {
		expect(rewriteGitWorktreeAdd(command, OMP, checkout)).toBe(rewritten);
	});

	it.each([
		"git worktree add --lock ../wt",
		'git worktree add "$HOME/wt"',
		"FOO=1 git worktree add ../wt",
		"git worktree list",
		"printf x | git worktree add ../wt",
		"git worktree add ../wt | cat",
	])("leaves unsupported or unsafe %s unchanged", command => {
		expect(rewriteGitWorktreeAdd(command, OMP, checkout)).toBe(command);
	});

	// A bare repository has no work tree to clone; git must run the command as written.
	it.each([
		["checkout", "git -C ../bare.git worktree add --detach ../wt main"],
		["checkout", "git -C mirrors/repo.git worktree add ../wt main"],
		["checkout", "git -C mirrors/repo.git/objects worktree add ../wt main"],
		["bare.git", "git worktree add ../wt main"],
		["plain", "git worktree add ../wt main"],
		// Earlier commands can move the shell (`cd`, even behind an assignment), so only the first command is routed.
		["checkout", "cd mirrors/repo.git && git worktree add ../wt main"],
		["checkout", "FOO=1 cd mirrors/repo.git && git worktree add ../wt main"],
		["checkout", "ls && git worktree add ../wt"],
	])("leaves the command to git when its target may not be a checkout (from %s: %s)", (from, command) => {
		expect(rewriteGitWorktreeAdd(command, OMP, path.join(root, from))).toBe(command);
	});
});

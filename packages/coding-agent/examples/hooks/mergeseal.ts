/**
 * MergeSeal portable trailer hook.
 *
 * Off by default. When OMP_MERGESEAL is true/1/yes and a bash tool call is a
 * git commit, attach an Agent-Certificate-Portable trailer by invoking the
 * `mergeseal` binary on PATH. Never calls npx. Silently no-ops if the binary
 * is missing or MERGESEAL_KEY is unset.
 *
 * Copy to .omp/hooks/pre/mergeseal.ts (not directly under hooks/) or load with:
 *   omp --hook packages/coding-agent/examples/hooks/mergeseal.ts
 *
 * The hook does not rewrite `git commit` argv. It prefixes the tool command
 * with GIT_CONFIG_COUNT / core.hooksPath pointing at a temporary hooks
 * directory. A commit-msg hook appends the trailer with
 * `git interpret-trailers` (and chains any existing commit-msg hook). Other
 * hook names are proxied so `git commit && git push`, pipes, heredocs,
 * `-- pathspec`, `cd X && git commit`, and `git -C X commit` keep working.
 * A command that only mentions git commit in a string is a no-op because
 * git never runs.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HookAPI } from "@oh-my-pi/pi-coding-agent/extensibility/hooks";

const TRAILER = "Agent-Certificate-Portable";
const TIMEOUT_MS = 8_000;
const FRESH_MS = 24 * 60 * 60 * 1000;
const EXPIRE_MS = 7 * 24 * 60 * 60 * 1000;
// Portable tokens are `ac1.` plus unpadded base64url (spec cap 192 bytes).
// `acp.` / `acg.` prefixes are accepted for policy/gate tokens on stdout.
const SAFE_TOKEN = /^(ac1|acp|acg)\.[A-Za-z0-9_-]{1,256}$/;

const GIT_HOOK_NAMES = [
	"applypatch-msg",
	"pre-applypatch",
	"post-applypatch",
	"pre-commit",
	"pre-merge-commit",
	"prepare-commit-msg",
	"commit-msg",
	"post-commit",
	"pre-rebase",
	"post-checkout",
	"post-merge",
	"pre-push",
	"pre-receive",
	"update",
	"proc-receive",
	"post-receive",
	"post-update",
	"reference-transaction",
	"push-to-checkout",
	"pre-auto-gc",
	"post-rewrite",
	"sendemail-validate",
	"fsmonitor-watchman",
	"p4-changelist",
	"p4-prepare-changelist",
	"p4-post-changelist",
	"p4-pre-submit",
	"post-index-change",
];

const DISPATCH_SCRIPT = [
	"#!/bin/sh",
	"name=$(basename -- \"$0\")",
	"selfdir=${MERGESEAL_HOOKS_DIR:-}",
	"",
	"try_hook_dir() {",
	"	dir=$1",
	"	hook_name=$2",
	"	[ -n \"$dir\" ] || return 1",
	"	if [ -n \"$selfdir\" ] && [ \"$dir\" = \"$selfdir\" ]; then",
	"		return 1",
	"	fi",
	"	[ -f \"$dir/$hook_name\" ] && [ -x \"$dir/$hook_name\" ]",
	"}",
	"",
	"find_original_hook() {",
	"	hook_name=$1",
	"	path=\"\"",
	"	for scope in worktree local global system; do",
	"		val=$(git config \"--$scope\" --get core.hooksPath 2>/dev/null) || val=\"\"",
	"		if [ -n \"$val\" ]; then",
	"			path=$val",
	"			break",
	"		fi",
	"	done",
	"",
	"	if [ -n \"$path\" ]; then",
	"		case \"$path\" in",
	"			/*)",
	"				if try_hook_dir \"$path\" \"$hook_name\"; then",
	"					printf \"%s\\n\" \"$path/$hook_name\"",
	"					return 0",
	"				fi",
	"				;;",
	"			*)",
	"				toplevel=$(git rev-parse --show-toplevel 2>/dev/null) || toplevel=\"\"",
	"				common=$(git rev-parse --git-common-dir 2>/dev/null) || common=\"\"",
	"				if [ -n \"$toplevel\" ] && try_hook_dir \"$toplevel/$path\" \"$hook_name\"; then",
	"					printf \"%s\\n\" \"$toplevel/$path/$hook_name\"",
	"					return 0",
	"				fi",
	"				if [ -n \"$common\" ] && try_hook_dir \"$common/$path\" \"$hook_name\"; then",
	"					printf \"%s\\n\" \"$common/$path/$hook_name\"",
	"					return 0",
	"				fi",
	"				;;",
	"		esac",
	"	fi",
	"",
	"	common=$(git rev-parse --git-common-dir 2>/dev/null) || return 1",
	"	if try_hook_dir \"$common/hooks\" \"$hook_name\"; then",
	"		printf \"%s\\n\" \"$common/hooks/$hook_name\"",
	"		return 0",
	"	fi",
	"	return 1",
	"}",
	"",
	"orig=$(find_original_hook \"$name\") || orig=\"\"",
	"",
	"if [ \"$name\" = \"commit-msg\" ]; then",
	"	status=0",
	"	if [ -n \"$orig\" ]; then",
	"		\"$orig\" \"$@\" || status=$?",
	"	fi",
	"	msg_file=$1",
	"	token=${MERGESEAL_PORTABLE_TOKEN:-}",
	"	if [ -n \"$token\" ] && [ -n \"$msg_file\" ] && [ -f \"$msg_file\" ]; then",
	`	if ! grep -q "^${TRAILER}:" "$msg_file" 2>/dev/null; then`,
	`		git interpret-trailers --in-place --trailer "${TRAILER}: $token" "$msg_file" >/dev/null 2>&1 || true`,
	"		fi",
	"	fi",
	"	exit \"$status\"",
	"fi",
	"",
	"if [ -n \"$orig\" ]; then",
	"	exec \"$orig\" \"$@\" || exit 0",
	"fi",
	"exit 0",
	"",
].join("\n");

function enabled(): boolean {
	const value = process.env.OMP_MERGESEAL;
	return value === "1" || value === "true" || value === "yes";
}

function commandOf(input: Record<string, unknown> | undefined): string {
	if (!input) return "";
	if (typeof input.command === "string") return input.command;
	if (typeof input.cmd === "string") return input.cmd;
	return "";
}

function isGitCommit(command: string): boolean {
	if (/\bAgent-Certificate-Portable:/.test(command)) return false;
	if (/\bMERGESEAL_HOOKS_DIR=/.test(command)) return false;
	return /\bgit\b(?:\s+-C\s+\S+)*\s+commit\b/.test(command) && !/\bcommit-tree\b/.test(command);
}

function isSafeToken(token: string): boolean {
	return SAFE_TOKEN.test(token);
}

function posixSingleQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function tokenFromStdout(stdout: string): string | undefined {
	const text = stdout.trim();
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as Record<string, unknown>;
		for (const key of ["token", "seal", "certificate", "portable"]) {
			const value = parsed[key];
			if (typeof value === "string" && isSafeToken(value.trim())) return value.trim();
		}
	} catch {
		// Fall through to a raw compact token on stdout.
	}
	const line = text.split(/\r?\n/).find(entry => isSafeToken(entry.trim()));
	return line?.trim();
}

async function emitToken(pi: HookAPI): Promise<string | undefined> {
	if (!process.env.MERGESEAL_KEY) return undefined;
	const now = Date.now();
	try {
		const result = await pi.exec(
			"mergeseal",
			[
				"portable",
				"hook",
				"emit",
				"--host",
				"cli",
				"--agent-id",
				"omp",
				"--issued-at",
				String(now),
				"--fresh-until",
				String(now + FRESH_MS),
				"--expires-at",
				String(now + EXPIRE_MS),
				"--json",
			],
			{ timeout: TIMEOUT_MS },
		);
		if (result.code !== 0 || result.killed) return undefined;
		return tokenFromStdout(result.stdout);
	} catch {
		return undefined;
	}
}

function installHookTree(): string | undefined {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mergeseal-omp-"));
	const hooksDir = path.join(root, "hooks");
	fs.mkdirSync(hooksDir, { recursive: true });
	const dispatchPath = path.join(hooksDir, "_dispatch");
	fs.writeFileSync(dispatchPath, DISPATCH_SCRIPT, { mode: 0o755 });
	for (const name of GIT_HOOK_NAMES) {
		fs.copyFileSync(dispatchPath, path.join(hooksDir, name));
		fs.chmodSync(path.join(hooksDir, name), 0o755);
	}
	return hooksDir;
}

function prefixHookEnv(command: string, hooksDir: string, token: string): string {
	return [
		`n=\${GIT_CONFIG_COUNT:-0}`,
		`case "$n" in ''|*[!0-9]*) n=0 ;; esac`,
		`export GIT_CONFIG_KEY_$n=core.hooksPath`,
		`export GIT_CONFIG_VALUE_$n=${posixSingleQuote(hooksDir)}`,
		`export GIT_CONFIG_COUNT=$((n + 1))`,
		`export MERGESEAL_HOOKS_DIR=${posixSingleQuote(hooksDir)}`,
		`export MERGESEAL_PORTABLE_TOKEN=${posixSingleQuote(token)}`,
		command,
	].join("\n");
}

function removeQuietly(dir: string): void {
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup of the temporary hooks directory.
	}
}

export default function (pi: HookAPI) {
	const pending = new Map<string, string>();

	const cleanup = (toolCallId?: string) => {
		if (toolCallId) {
			const dir = pending.get(toolCallId);
			if (!dir) return;
			pending.delete(toolCallId);
			removeQuietly(path.dirname(dir));
			return;
		}
		for (const dir of pending.values()) removeQuietly(path.dirname(dir));
		pending.clear();
	};

	pi.on("tool_call", async event => {
		try {
			if (!enabled()) return;
			if (event.toolName !== "bash") return;
			const command = commandOf(event.input);
			if (!isGitCommit(command)) return;
			const token = await emitToken(pi);
			if (!token) return;
			const hooksDir = installHookTree();
			if (!hooksDir) return;
			pending.set(event.toolCallId, hooksDir);
			return { input: { ...event.input, command: prefixHookEnv(command, hooksDir, token) } };
		} catch {
			return;
		}
	});

	pi.on("tool_result", async event => {
		if (event.toolCallId) cleanup(event.toolCallId);
	});

	pi.on("session_shutdown", async () => {
		cleanup();
	});
}

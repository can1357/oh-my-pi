import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { extractFlatShellCommandSegments, tokenizeShellSegments } from "./shell-tokenize";

const SHELL_EXPANSION = /[$`~*?[\]{}<>]/;
const BARE_SAFE = /^[A-Za-z0-9_./:@%+=,-]+$/;

function shellQuote(value: string): string {
	return BARE_SAFE.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Whether `dir` is inside a checkout with a work tree to clone. Discovery walks past a git directory
 * (a bare repository) into an enclosing checkout, so `dir` and its ancestors up to the checkout root
 * must not be one.
 */
function isCheckout(dir: string): boolean {
	const root = vcs.git(dir)?.info().repoRoot;
	if (!root) return false;
	for (let current = dir; ; current = path.dirname(current)) {
		if (["HEAD", "objects", "refs"].every(entry => fs.existsSync(path.join(current, entry)))) return false;
		if (current === root || current === path.dirname(current)) return true;
	}
}

function rewriteSegment(text: string, ompCmd: readonly string[], shellCwd: string): string | undefined {
	if (SHELL_EXPANSION.test(text)) return undefined;
	const tokenLists = tokenizeShellSegments(text);
	if (tokenLists.length !== 1) return undefined;
	const tokens = tokenLists[0];
	if (tokens[0] !== "git") return undefined;

	let index = 1;
	let cwd: string | undefined;
	if (tokens[index] === "-C") {
		cwd = tokens[index + 1];
		if (!cwd) return undefined;
		index += 2;
	}
	if (tokens[index] !== "worktree" || tokens[index + 1] !== "add") return undefined;
	index += 2;

	let branch: [flag: string, name: string] | undefined;
	let detach = false;
	let quiet = false;
	let flagsEnded = false;
	const positionals: string[] = [];
	while (index < tokens.length) {
		const token = tokens[index++];
		if (flagsEnded || !token.startsWith("-")) positionals.push(token);
		else if (token === "--") flagsEnded = true;
		else if (token === "-b" || token === "-B") {
			const value = tokens[index++];
			if (branch || !value) return undefined;
			branch = [token, value];
		} else if (token === "--detach" || token === "-d") detach = true;
		else if (token === "-q" || token === "--quiet") quiet = true;
		else return undefined;
	}
	if (positionals.length < 1 || positionals.length > 2) return undefined;
	if (!isCheckout(path.resolve(shellCwd, cwd ?? "."))) return undefined;

	const argv = [...ompCmd, "worktree", "add"];
	if (cwd) argv.push("-C", cwd);
	if (branch) argv.push(...branch);
	if (detach) argv.push("--detach");
	if (quiet) argv.push("-q");
	argv.push("--", ...positionals);
	return argv.map(shellQuote).join(" ");
}

/**
 * Route a supported `git worktree add` run from `shellCwd` through omp (clone-first materialization).
 * Only the first command qualifies: earlier commands can change the directory or git environment it
 * runs in. Anything else, including targets that are not checkouts, is left to git.
 */
export function rewriteGitWorktreeAdd(command: string, ompCmd: readonly string[], shellCwd: string): string {
	const segments = extractFlatShellCommandSegments(command);
	if (segments.length === 0 || segments.some(segment => segment.pipedStdin)) return command;

	const first = segments[0].text;
	const start = command.indexOf(first);
	const rewritten = start < 0 ? undefined : rewriteSegment(first, ompCmd, shellCwd);
	if (rewritten === undefined) return command;
	return command.slice(0, start) + rewritten + command.slice(start + first.length);
}

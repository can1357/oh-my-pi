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
 * Whether `dir` is inside a checkout with a work tree to clone. A git directory (a bare repository)
 * is rejected before discovery, which would walk past it into an enclosing checkout.
 */
function isCheckout(dir: string): boolean {
	const isGitDir = ["HEAD", "objects", "refs"].every(entry => fs.existsSync(path.join(dir, entry)));
	return !isGitDir && vcs.git(dir) !== null;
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

/** Builtins after which a segment's working directory is no longer `shellCwd`. */
const DIRECTORY_CHANGES: Record<string, true> = { cd: true, pushd: true, popd: true };

/**
 * Route supported `git worktree add` segments run from `shellCwd` through omp (clone-first materialization);
 * anything else, including targets that are not checkouts and segments after a directory change, is left to git.
 */
export function rewriteGitWorktreeAdd(command: string, ompCmd: readonly string[], shellCwd: string): string {
	const segments = extractFlatShellCommandSegments(command);
	if (segments.length === 0 || segments.some(segment => segment.pipedStdin)) return command;

	let cursor = 0;
	let result = "";
	let cwdKnown = true;
	for (const segment of segments) {
		const start = command.indexOf(segment.text, cursor);
		if (start < 0) return command;
		result += command.slice(cursor, start);
		result += (cwdKnown && rewriteSegment(segment.text, ompCmd, shellCwd)) || segment.text;
		cursor = start + segment.text.length;
		if (DIRECTORY_CHANGES[tokenizeShellSegments(segment.text)[0]?.[0] ?? ""] === true) cwdKnown = false;
	}
	return result + command.slice(cursor);
}

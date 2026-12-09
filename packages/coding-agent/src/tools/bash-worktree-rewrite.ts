import { extractFlatShellCommandSegments, tokenizeShellSegments } from "./shell-tokenize";

const SHELL_EXPANSION = /[$`~*?[\]{}<>]/;
const BARE_SAFE = /^[A-Za-z0-9_./:@%+=,-]+$/;

function shellQuote(value: string): string {
	return BARE_SAFE.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

export interface RewrittenWorktreeTarget {
	cwd?: string;
	path: string;
}

function rewriteSegment(
	text: string,
	ompCmd: readonly string[],
): { command: string; target: RewrittenWorktreeTarget } | undefined {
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

	const argv = [...ompCmd, "worktree", "add"];
	if (cwd) argv.push("-C", cwd);
	if (branch) argv.push(...branch);
	if (detach) argv.push("--detach");
	if (quiet) argv.push("-q");
	argv.push("--", ...positionals);
	return {
		command: argv.map(shellQuote).join(" "),
		target: { ...(cwd ? { cwd } : {}), path: positionals[0] },
	};
}

/** Route supported `git worktree add` segments through omp and report their target paths. */
export function rewriteGitWorktreeAddWithTargets(
	command: string,
	ompCmd: readonly string[],
): { command: string; targets: RewrittenWorktreeTarget[] } {
	const segments = extractFlatShellCommandSegments(command);
	if (segments.length === 0 || segments.some(segment => segment.pipedStdin)) {
		return { command, targets: [] };
	}

	let cursor = 0;
	let result = "";
	const targets: RewrittenWorktreeTarget[] = [];
	for (const segment of segments) {
		const start = command.indexOf(segment.text, cursor);
		if (start < 0) return { command, targets: [] };
		result += command.slice(cursor, start);
		const rewritten = rewriteSegment(segment.text, ompCmd);
		if (rewritten) {
			result += rewritten.command;
			targets.push(rewritten.target);
		} else {
			result += segment.text;
		}
		cursor = start + segment.text.length;
	}
	return { command: result + command.slice(cursor), targets };
}

/** Route supported `git worktree add` segments through omp (clone-first materialization); anything else is left to git. */
export function rewriteGitWorktreeAdd(command: string, ompCmd: readonly string[]): string {
	return rewriteGitWorktreeAddWithTargets(command, ompCmd).command;
}

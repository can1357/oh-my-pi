/**
 * Internal URLs in a command a host shell runs. The embedded shell resolves `local://`, `skill://` and the
 * other file-backed schemes itself (`crates/shell/src/host/urls.rs`); only a client terminal (ACP) runs a
 * command under a shell that knows none of them. {@link hostCommandUrls} gives such a command the same
 * result, under the rules the embedded shell applies to an external's arguments.
 */
import * as fs from "node:fs/promises";
import { ShellFsOp, shellOmpWords } from "@oh-my-pi/pi-natives";
import { isCmdShell } from "@oh-my-pi/pi-utils/procmgr";
import type { InternalUrlFilesystem } from "../internal-urls/url-filesystem";
import { bashApprovalDialect } from "./bash-approval-policy";
import { lexShellCommand } from "./shell-tokenize";

/** The host path backing `url`, or `undefined` when nothing backs it or it cannot be resolved. */
export type UrlBacking = (url: string) => Promise<string | undefined>;

/** {@link UrlBacking} over a session's URL filesystem, within its tier. */
export function urlBacking(filesystem: InternalUrlFilesystem): UrlBacking {
	return async url => {
		const answer = await filesystem.handle({ op: ShellFsOp.BackingPath, path: url });
		return answer.error ? undefined : answer.path;
	};
}

/** `scheme://`, as the shell's filesystem spells a URL path (a drive letter is no scheme). */
const URL_ROOT = /^[A-Za-z][A-Za-z0-9+.-]+:\/\//;
/** An unquoted redirection operator attached to its target (`<local://in`, `2>>local://log`). */
const REDIRECT = /^\d*(?:<>|>>|<|>)/;
const HEREDOC = /(?<!<)<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/g;
const WORD_SAFE = /^[A-Za-z0-9_./:@%+=,-]+$/;
const GLOB_RUN = /([*?[\]{}]+)/;

/** Whether `url` names nothing below its scheme: a bare root, or one followed by words. */
function namesNothing(url: string): boolean {
	const rest = url.replace(URL_ROOT, "").replace(/^\/+/, "");
	return rest.replace(/\/+$/, "") === "" || /^\s/.test(rest);
}

/**
 * Where the URL a word hands a program starts: at its beginning, or after what attaches it to an
 * option: a name and `=` (`--index=skill://x/data`, `FILE=local://in`), a short option letter
 * (`-olocal://out`), and then an `@` for "the contents of" (`@local://body.json`, `body=@local://b.md`).
 */
function urlStart(text: string): number | undefined {
	if (URL_ROOT.test(text)) return 0;
	const eq = text.indexOf("=");
	let at = 0;
	if (eq >= 0 && !text.slice(0, eq).includes("://")) at = eq + 1;
	else if (/^-[A-Za-z]/.test(text)) at = 2;
	if (text[at] === "@") at++;
	return URL_ROOT.test(text.slice(at)) ? at : undefined;
}

/** `text` as one literal shell word. */
function quoteWord(text: string, cmd: boolean): string {
	if (text === "" || WORD_SAFE.test(text)) return text;
	return cmd ? `"${text}"` : `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * `lead` and the file `host` that `url` resolved to, as one shell word. With `live`, the URL was
 * written unquoted: a pattern in its last segments (`local://logs/*.txt`) is still the shell's to expand.
 */
function spellWord(lead: string, host: string, url: string, cmd: boolean, live: boolean): string {
	const glob = live ? url.search(/[*?[\]{}]/) : -1;
	const pattern = glob < 0 ? "" : url.slice(url.lastIndexOf("/", glob) + 1);
	if (pattern === "" || !host.endsWith(pattern)) return quoteWord(lead + host, cmd);
	const spelled = pattern
		.split(GLOB_RUN)
		.map((part, index) => (index % 2 === 1 ? part : quoteWord(part, cmd)))
		.join("");
	return quoteWord(lead + host.slice(0, host.length - pattern.length), cmd) + spelled;
}

/** The end of the `$(` substitution opened just before `start` in `text`: the index of its `)`, or -1. */
function substitutionEnd(text: string, start: number): number {
	let depth = 1;
	let quote = "";
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\\") i++;
		else if (quote) {
			if (ch === quote) quote = "";
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "(") depth++;
		else if (ch === ")" && --depth === 0) return i;
	}
	return -1;
}

/**
 * `command` as `shell` should run it: every word naming a URL that `backing` resolves is rewritten
 * to the host file, attached options, redirections, variable assignments and `$(…)` included.
 * `omp`'s own words (as the shell's parser finds them), here-document bodies, message text, and URLs
 * nothing backs stay as written.
 */
export async function hostCommandUrls(command: string, backing: UrlBacking, shell?: string): Promise<string> {
	if (!command.includes("://")) return command;
	const cmd = shell !== undefined && isCmdShell(shell);
	const resolved = new Map<string, Promise<string | undefined>>();
	const resolveHost = (url: string): Promise<string | undefined> => {
		let host = resolved.get(url);
		if (!host) {
			host = backing(url).catch(() => undefined);
			resolved.set(url, host);
		}
		return host;
	};

	// `omp` resolves the URLs it is given itself (`omp read skill://x:1-20`). The native parser finds
	// where its words start, wherever a command runs it: behind launchers, in compound commands and
	// functions, in `$(…)`, or in the script `eval` runs. Its launchers' options, redirections, and
	// the commands it substitutes are not its own.
	const dialect = bashApprovalDialect(shell) ?? undefined;
	const ompWords = shellOmpWords(command, cmd || undefined, dialect);
	/** Whether `command[start, end)`, one lexed word, holds the start of one of `omp`'s words. */
	const ompWord = (start: number, end: number): boolean => {
		let low = 0;
		let high = ompWords.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (ompWords[mid] < start) low = mid + 1;
			else high = mid;
		}
		return low < ompWords.length && ompWords[low] < end;
	};

	/** Command text without here-document bodies, word by word; `text` starts at `command[offset]`. */
	async function code(text: string, offset: number): Promise<string> {
		if (!text.includes("://")) return text;
		let out = "";
		let end = offset;
		for (const token of lexShellCommand(text, { joinContinuations: !cmd })) {
			const start = end;
			end += token.raw.length;
			if (token.kind === "separator" || !token.value.includes("://")) {
				out += token.raw;
			} else if (ompWord(start, end) && !token.raw.includes("$(")) {
				out += token.raw;
			} else {
				// The commands an `omp` word substitutes are not `omp`'s.
				out += await word(token.raw, token.value, start);
			}
		}
		return out;
	}

	/** One word naming a URL, at `command[offset]`: its spelling with the URL's file in place, or as written. */
	async function word(raw: string, value: string, offset: number): Promise<string> {
		if (raw.includes("$(")) return substitutions(raw, offset);
		// Any other expansion decides the word's text only once the shell runs it.
		if (/[$`]/.test(raw)) return raw;
		const redirect = REDIRECT.exec(raw)?.[0] ?? "";
		const operand = value.slice(redirect.length);
		const at = urlStart(operand);
		if (at === undefined) return raw;
		const url = operand.slice(at);
		if (namesNothing(url)) return raw;
		const host = await resolveHost(url);
		if (host === undefined) return raw;
		// Words after a URL make it message text, unless a file has exactly that name.
		if (/\s/.test(url) && !(await fs.lstat(host).then(Boolean, () => false))) return raw;
		return redirect + spellWord(operand.slice(0, at), host, url, cmd, raw.endsWith(url));
	}

	/**
	 * A word holding `$(…)`, at `command[offset]`: outside single quotes, each substitution is a command of
	 * its own.
	 */
	async function substitutions(raw: string, offset: number): Promise<string> {
		let out = "";
		let quote = "";
		for (let i = 0; i < raw.length; i++) {
			const ch = raw[i];
			if (quote === "'") {
				if (ch === "'") quote = "";
			} else if (ch === "\\") {
				out += raw.slice(i, i + 2);
				i++;
				continue;
			} else if (ch === '"') {
				quote = quote ? "" : '"';
			} else if (ch === "'" && !quote) {
				quote = "'";
			} else if (ch === "$" && raw[i + 1] === "(" && raw[i + 2] !== "(") {
				const end = substitutionEnd(raw, i + 2);
				if (end >= 0) {
					out += `$(${await code(raw.slice(i + 2, end), offset + i + 2)})`;
					i = end;
					continue;
				}
			}
			out += ch;
		}
		return out;
	}

	// Here-document bodies are input rather than command text: left alone.
	const out: string[] = [];
	const pending: { delimiter: string; tabs: boolean }[] = [];
	let chunk: string[] = [];
	let chunkAt = 0;
	let lineAt = 0;
	const flush = async () => {
		if (chunk.length > 0) out.push(await code(chunk.join("\n"), chunkAt));
		chunk = [];
	};
	for (const line of command.split("\n")) {
		const at = lineAt;
		lineAt += line.length + 1;
		const open = pending[0];
		if (open) {
			out.push(line);
			if ((open.tabs ? line.replace(/^\t+/, "") : line) === open.delimiter) pending.shift();
			continue;
		}
		if (chunk.length === 0) chunkAt = at;
		chunk.push(line);
		for (const match of line.matchAll(HEREDOC)) {
			pending.push({ delimiter: match[2] ?? match[3] ?? match[4], tabs: match[1] === "-" });
		}
		if (pending.length > 0) await flush();
	}
	await flush();
	return out.join("\n");
}

import { analyzeBashApproval } from "@oh-my-pi/pi-natives";
import { lexShellCommand, type ShellToken } from "../../../tools/shell-tokenize";
import { type BashOutputFormat, bashArgvOutputFormat, bashLineFilter, pipelineFormat } from "./classify";
import { gitOutputFormat } from "./git";

function tokenStart(source: string, matches: (token: ShellToken) => boolean): number {
	let offset = 0;
	for (const token of lexShellCommand(source)) {
		if (matches(token)) return offset;
		offset += token.raw.length;
	}
	return -1;
}

const STDERR_NULL = "2>/dev/null";
/** The text between two pipeline stages. */
const PIPE_SEPARATOR = /^[ \t]*\|[ \t]*$/;

function readerStage(source: string): readonly string[] | undefined {
	let parsed = analyzeBashApproval(source, "bash");
	if (!parsed.valid || parsed.hasControlChars || parsed.hasComment) return undefined;
	// `single` deliberately excludes redirects. Only remove an entire, unquoted token,
	// never text inside a pattern/filename. Any other redirect still prevents `single`.
	if (!parsed.single && source.includes(STDERR_NULL)) {
		const start = tokenStart(source, token => token.kind === "word" && token.raw === STDERR_NULL);
		if (start < 0) return undefined;
		source = source.slice(0, start) + source.slice(start + STDERR_NULL.length);
		parsed = analyzeBashApproval(source, "bash");
	}
	const single = parsed.single;
	if (!single || single.assignNames.length || parsed.hasComment) return undefined;
	return single.strictlyLiteral ? single.argv : undefined;
}

/** Display hint only: never evaluate the command or inspect the filesystem. */
export function bashOutputFormat(command: string | undefined, differencesOnly = false): BashOutputFormat | undefined {
	if (!command) return undefined;
	if (differencesOnly) {
		// Only a standalone diff can explain exit 1 without a journal identifying the writer.
		const argv = readerStage(command);
		return argv?.[0] === "diff" ? gitOutputFormat(argv) : undefined;
	}

	const stages: (readonly string[])[] = [];
	let start = 0;
	let offset = 0;
	for (const token of command.includes("|") ? lexShellCommand(command) : []) {
		const end = offset;
		offset += token.raw.length;
		if (token.kind !== "separator" || !PIPE_SEPARATOR.test(token.raw)) continue;
		const argv = readerStage(command.slice(start, end));
		if (!argv) return undefined;
		stages.push(argv);
		start = offset;
	}
	const last = readerStage(command.slice(start));
	if (!last) return undefined;
	stages.push(last);
	return pipelineFormat(bashArgvOutputFormat(stages[0]!), stages.slice(1).map(bashLineFilter));
}

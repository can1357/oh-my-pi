/**
 * Rule gates for a tool that finds the files it changes only while it runs, like `lsp` and `ast_edit`: its call is
 * judged once on its arguments, and again on the files before they change.
 */
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { pathIsWithinLexical, resolveEquivalentPath } from "@oh-my-pi/pi-utils";
import { nestedCallOrigin } from "../../tools/context";
import { type ChangedFile, type JudgeFiles, UnknownFilesError } from "../../tools/earlier-calls";
import { type PathSpellings, spellingsOf } from "../../tools/path-utils";
import { ToolError } from "../../tools/tool-errors";
import type { ToolGuardCall } from "./runner";

/** Whether `tool` has the files it finds judged through `context.judgeFiles`. */
export function judgesFoundFiles(tool: AgentTool<any, any>): boolean {
	return "judgesFoundFiles" in tool;
}

/** What the judge is shown of a changed file: `realPath` only when a link on `path` leads elsewhere. */
type ShownChange = Omit<ChangedFile, "destination"> & { realPath?: string };

/** What the judge is shown of a changed file, and the names rules match it by. */
function describeChange(
	{ destination, ...shown }: ChangedFile,
	cwd: string,
	realCwd: string,
	spellings: Map<string, PathSpellings>,
): { change: ShownChange; names: string[] } {
	if (destination === undefined) return { change: shown, names: [shown.path] };
	// The working directory's own path may go through a link, which leads to no other file.
	const below = pathIsWithinLexical(realCwd, destination)
		? path.resolve(cwd, path.relative(realCwd, destination))
		: destination;
	const linked = shown.path !== destination && shown.path !== below;
	// The file the path leads to comes first: its extension tells the language of the text.
	// A change through a link that leads to another link also counts as a change of that one.
	// An internal URL is no path to follow.
	const between =
		linked && !shown.moved && path.isAbsolute(shown.path) ? spellingsOf(shown.path, spellings).paths : [];
	return {
		change: linked ? { ...shown, realPath: destination } : shown,
		names: [destination, shown.path, ...between],
	};
}

/**
 * Describes the files that a running call of `tool` is about to change to the rule gates, by the `names` of each, index
 * for index with the `changes` of its arguments; it never executes.
 */
function changedFilesTool(tool: AgentTool<any, any>, names: readonly string[][]): AgentTool {
	// One section per file type: an `astCondition` reads a section in the language of its first file.
	const typeOf = (index: number) => {
		const extension = names[index].map(name => path.extname(name)).find(ext => ext.length > 1);
		return extension?.toLowerCase();
	};
	const types = [...Map.groupBy(names.keys(), typeOf).values()].map(indices => ({
		indices,
		paths: indices.flatMap(index => names[index]),
	}));
	return {
		name: tool.name,
		customWireName: tool.customWireName,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		// Without the text an edit removes or a move carries (`lsp`), no prefilter can rule a file out.
		// The files come from `args`: the judge is shown this for arguments with secrets masked.
		matcherSections: args => {
			const call = args as { changes: readonly ShownChange[] };
			return types.map(({ indices, paths }) => {
				const changes = indices.map(index => call.changes[index]);
				const partial = changes.some(({ removed }) => removed === undefined);
				const texts = partial
					? undefined
					: [...new Set(changes.flatMap(({ removed = [], text = [] }) => [...removed, ...text]))];
				return { path: changes[0].path, paths, text: JSON.stringify({ ...call, changes }), texts, partial };
			});
		},
		execute: async () => {
			throw new Error(`The changes of "${tool.name}" are applied by the call that found them.`);
		},
	};
}

/**
 * The `context.judgeFiles` of `call`, running under `context` in a session at `cwd`: has the rule gates of `check` judge
 * the files it finds.
 */
export function foundFilesJudge(
	call: ToolGuardCall,
	context: AgentToolContext | undefined,
	cwd: string,
	check: (call: ToolGuardCall) => Promise<string | undefined>,
): JudgeFiles {
	const { tool, toolCallId } = call;
	return async find => {
		const refusal = await check({
			...call,
			findJudged: async () => {
				let files: readonly ChangedFile[];
				try {
					files = await find();
				} catch (error) {
					if (error instanceof UnknownFilesError) return { refusal: error.message };
					throw error;
				}
				if (files.length === 0) return undefined;
				const realCwd = resolveEquivalentPath(cwd);
				const spellings = new Map<string, PathSpellings>();
				const described = files.map(file => describeChange(file, cwd, realCwd, spellings));
				const args = { ...(call.args as Record<string, unknown>), changes: described.map(({ change }) => change) };
				const judgmentArgs = context?.toolSecrets?.sanitizeArguments(args, tool.name) ?? args;
				const names = described.map(file => file.names);
				return { tool: changedFilesTool(tool, names), args, judgmentArgs };
			},
			batchId: call.batchId ?? toolCallId,
			callers: nestedCallOrigin(context, toolCallId).callers,
			// Approval and the harm guard decided on the call itself; only rule gates judge its files.
			prompted: true,
			earlier: undefined,
			onTargets: undefined,
		});
		// The tool passes a `ToolError` on instead of reporting it as a failure of the server.
		if (refusal !== undefined) throw new ToolError(refusal);
	};
}

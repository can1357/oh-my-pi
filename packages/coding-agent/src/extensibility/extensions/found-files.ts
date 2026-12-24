/**
 * Rule gates for a tool that finds the files it changes only while it runs, like `lsp`: its call is judged once on its
 * arguments, and again on the files before they change.
 */
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { nestedCallOrigin } from "../../tools/context";
import {
	type ChangedFile,
	type JudgeFiles,
	type TargetFindingTool,
	UnknownFilesError,
} from "../../tools/earlier-calls";
import { ToolError } from "../../tools/tool-errors";
import type { ToolGuardCall } from "./runner";

/** Whether `tool` has the files it finds judged through `context.judgeFiles`. */
export function judgesFoundFiles(tool: AgentTool<any, any>): boolean {
	return "judgesFoundFiles" in tool;
}

/** What the judge is shown of a changed file. */
type ShownChange = Omit<ChangedFile, "destination">;

/** Describes `files`, which a running call of `tool` is about to change, to the rule gates; it never executes. */
function changedFilesTool(tool: AgentTool<any, any>, files: readonly ChangedFile[]): AgentTool & TargetFindingTool {
	const paths = files.map(file => file.path);
	// One section per file type: an `astCondition` reads a section in the language of its first file.
	const types = [...Map.groupBy(files.keys(), index => path.extname(paths[index]).toLowerCase()).values()];
	return {
		name: tool.name,
		customWireName: tool.customWireName,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		touchedFiles: () => paths,
		// The arguments hold no text an edit removes or a move carries, so no prefilter can rule a file out.
		// The files come from `args`: the judge is shown this for arguments with secrets masked.
		matcherSections: args => {
			const call = args as { changes: readonly ShownChange[] };
			return types.map(indices => {
				const changes = indices.map(index => call.changes[index]);
				const names = changes.map(file => file.path);
				return { path: names[0], paths: names, text: JSON.stringify({ ...call, changes }), partial: true };
			});
		},
		findTargets: async () =>
			files.map(({ path: file, destination }) => ({ path: file, file, location: file, canonical: destination })),
		execute: async () => {
			throw new Error(`The changes of "${tool.name}" are applied by the call that found them.`);
		},
	};
}

/** The `context.judgeFiles` of `call`, running under `context`: has the rule gates of `check` judge the files it finds. */
export function foundFilesJudge(
	call: ToolGuardCall,
	context: AgentToolContext | undefined,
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
				const changes = files.map(({ destination: _, ...shown }): ShownChange => shown);
				const args = { ...(call.args as Record<string, unknown>), changes };
				const judgmentArgs = context?.toolSecrets?.sanitizeArguments(args, tool.name) ?? args;
				return { tool: changedFilesTool(tool, files), args, judgmentArgs };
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

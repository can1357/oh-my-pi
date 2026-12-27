import { buildPathTree, type PathTreeInput, walkPathTree } from "@oh-my-pi/pi-utils";
import type { OutputRows } from "../edit/store";
import { formatHashlineHeader } from "./hashline-format";

/** One file's contribution to a grouped file output; `formatGroupedFiles` writes its header. */
export interface GroupedFileSection {
	/** Optional suffix appended to the file header, like ` (1 replacement)`. */
	headerSuffix?: string;
	modelLines: string[];
	/** Defaults to `modelLines`. */
	displayLines?: string[];
	/** Omit the file and its header. */
	skip?: boolean;
}

/** Parallel model-facing and display-facing lines for grouped files. */
export interface GroupedFilesOutput {
	model: string[];
	display: string[];
	/** Per file, the `model` index just past its last line: a head cut keeping `n` lines shows it whole when this is <= n. */
	modelEnds: Map<string, number>;
}

const emptyOutput = (): GroupedFilesOutput => ({ model: [], display: [], modelEnds: new Map() });

/** Push lines shared by both views; a blank one separates groups. */
function pushBoth(out: GroupedFilesOutput, line: string): void {
	out.model.push(line);
	out.display.push(line);
}

/**
 * Render files as a prefix-folded directory tree (grep, ast-grep, ast-edit, LSP diagnostics):
 *   # packages/pkg/src/
 *   ## root.ts
 *   …body…
 *   ## nested/
 *   ### child.ts
 * One `#` per level; files in the folded root get single-`#` headers. A blank line precedes every directory
 * header and every root-level file so the renderers can split the output into collapsible groups.
 */
export function formatGroupedFiles(
	files: string[],
	renderFile: (filePath: string) => GroupedFileSection,
): GroupedFilesOutput {
	const sections = new Map<string, GroupedFileSection>();
	const inputs: PathTreeInput[] = [];
	for (const filePath of files) {
		if (sections.has(filePath)) continue;
		const section = renderFile(filePath);
		if (section.skip) continue;
		sections.set(filePath, section);
		inputs.push({ path: filePath, isDir: false, key: filePath });
	}

	const out = emptyOutput();
	for (const event of walkPathTree(buildPathTree(inputs))) {
		if (out.model.length > 0 && (event.depth === 0 || event.kind === "dir")) pushBoth(out, "");
		const hashes = "#".repeat(event.depth + 1);
		if (event.kind === "dir") {
			pushBoth(out, `${hashes} ${event.name}/`);
			continue;
		}
		const section = sections.get(event.key)!;
		const header = `${hashes} ${event.name}${section.headerSuffix ?? ""}`;
		out.model.push(header, ...section.modelLines);
		out.display.push(header, ...(section.displayLines ?? section.modelLines));
		out.modelEnds.set(event.key, out.model.length);
	}
	return out;
}

/** The rows, with the headers above them, of each file of `output` that `editable` gives a tag, from its first `shown` lines. */
export function groupedOutputRows(
	output: GroupedFilesOutput,
	editable: ReadonlyMap<string, Omit<OutputRows, "body" | "at">>,
	shown = output.model.length,
): OutputRows[] {
	const rows: OutputRows[] = [];
	let start = 0;
	for (const [file, end] of output.modelEnds) {
		const target = editable.get(file);
		if (target) rows.push({ ...target, at: start, body: output.model.slice(start, Math.min(end, shown)).join("\n") });
		start = end;
	}
	return rows;
}

/** One file's rendered search matches, plus its hashline tag when editable. */
export interface FileMatchSection {
	model: string[];
	display: string[];
	tag?: string;
}

/**
 * Render per-file search matches (grep / ast-grep). Grouped mode nests files via {@link formatGroupedFiles},
 * appending `#tag` to headers; flat mode blank-separates files and prefixes each with a hashline header when
 * tagged. Files with no model lines are omitted.
 */
export function formatFileMatches(
	files: string[],
	grouped: boolean,
	renderFile: (filePath: string) => FileMatchSection,
): GroupedFilesOutput {
	if (grouped) {
		return formatGroupedFiles(files, filePath => {
			const rendered = renderFile(filePath);
			return {
				modelLines: rendered.model,
				displayLines: rendered.display,
				headerSuffix: rendered.tag ? `#${rendered.tag}` : "",
				skip: rendered.model.length === 0,
			};
		});
	}
	const out = emptyOutput();
	for (const filePath of files) {
		const rendered = renderFile(filePath);
		if (rendered.model.length === 0) continue;
		if (out.model.length > 0) pushBoth(out, "");
		if (rendered.tag) out.model.push(formatHashlineHeader(filePath, rendered.tag));
		out.model.push(...rendered.model);
		out.display.push(...rendered.display);
		out.modelEnds.set(filePath, out.model.length);
	}
	return out;
}

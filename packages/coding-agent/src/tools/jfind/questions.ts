/**
 * The three request shapes the cascade sends to the judge, as `state` plus
 * one noul question per entry. Nouls give absolute probabilities, so entries
 * are thresholded independently and batches are comparable with each other.
 *
 * State objects are built with alphabetically ordered keys, so the wire bytes
 * are deterministic.
 */
import { type JsonValue, judgeQuestions, type NoulQuestion, renderQuestion } from "@oh-my-pi/pi-ai";
import { countTokens, Encoding } from "@oh-my-pi/pi-natives";
import { prompt } from "@oh-my-pi/pi-utils";
import { MAX_SPOTLIGHT_BODY_BYTES } from "@oh-my-pi/pi-wire";
import questionFile from "../../prompts/judge/find.json" with { type: "json" };
import spotlightProbe from "../../prompts/tools/find-spotlight-probe.md" with { type: "text" };
import spotlightTask from "../../prompts/tools/find-spotlight-task.md" with { type: "text" };
import type { SpotlightRequest } from "../../spotlight/client";
import type { SpotlightThinking } from "../../spotlight/types";
import { type Passage, plainContent } from "./passages";
import { type FileEntry, renderTree } from "./tree";

/** One template per request shape; its rubric rides in the state's `criteria`. */
const QUESTIONS = judgeQuestions(questionFile);

/** Spotlight appends each path right after the probe, so trailing whitespace (an editor's final newline) is trimmed. */
const SPOTLIGHT_PROBE = spotlightProbe.trimEnd();

/** A judgment request: JSON state plus noul questions keyed by entry. */
export interface Request {
	state: { readonly [key: string]: JsonValue };
	questions: Record<string, NoulQuestion>;
}

const TASK =
	"Semantic grep over a source tree: locate files whose content matches the search description. Entries are judged by name, size, position in the tree, and (for folders) a sample of what they contain.";

const TREE_FORMAT =
	"`tree` is a directory listing. Lines starting with # are headers: `# dir/` is a folder; more #s means deeper nesting under the header above; a header may fold several levels (`# a/b/c/`). Every judgeable entry carries a tag like e017 right after the #s: files as `e017 name (size)`, folders as `e017 name/ — N entries: sample of names`. Untagged header lines are only structure.";

const FILE_CRITERIA = {
	// Generated implementation is still implementation. File provenance must
	// not itself be negative evidence for source-code searches.
	no: "The file is unrelated by name and location; generated executable implementation can still be relevant.",
	yes: "A file at this path plausibly contains code, text, or data matching the search.",
};

const FOLDER_CRITERIA = {
	no: "Nothing about the folder's name, location, or sampled contents suggests it holds a match.",
	yes: "The folder plausibly contains, at any depth, at least one file matching the search.",
};

const SKETCH_CRITERIA = {
	no: "Unrelated code; mere mentions, declarations, call sites, tests or configuration without implementation.",
	yes: "Likely substantive implementation, definition or explanation of any part of the requested behavior. A matching helper for one step counts. Excerpts omit most source: favor recall.",
};

const PASSAGE_CRITERIA = {
	no: "This passage only mentions, calls, imports, tests, or configures the subject, or contains unrelated code sharing keywords.",
	yes: "This passage contains an implementation, definition, or substantive explanation of an important part of the search. A helper implementing one requested step counts even when other steps are elsewhere.",
};

/** Question key of the `i`th entry in a filename batch. */
export function entryKey(i: number): string {
	return `e${String(i).padStart(3, "0")}`;
}

/** Question key of the `k`th passage in a sketch or verification batch. */
export function passageKey(k: number): string {
	return `p${String(k).padStart(2, "0")}`;
}

/** Copy of `record` with keys in lexicographic order. */
function sorted<T extends JsonValue>(record: Record<string, T>): Record<string, T> {
	const out: Record<string, T> = {};
	for (const key of Object.keys(record).sort()) out[key] = record[key]!;
	return out;
}

/** One noul per file over a shared tree-rendered listing of the batch. */
export function nameBatch(project: string, query: string, entries: readonly FileEntry[]): Request {
	const questions: Record<string, NoulQuestion> = {};
	for (let i = 0; i < entries.length; i++) {
		const key = entryKey(i);
		questions[key] = renderQuestion(QUESTIONS.name, { key });
	}
	return {
		state: {
			criteria: { file: FILE_CRITERIA, folder: FOLDER_CRITERIA },
			format: TREE_FORMAT,
			project,
			search: query,
			task: TASK,
			tree: renderTree(entries, entryKey),
		},
		questions,
	};
}

/** Question id of the single Spotlight question in {@link spotlightNames}. */
export const SPOTLIGHT_FILES = "files";

/** Per-question rendered context, including the state, chat template and probe. */
const SPOTLIGHT_CONTEXT_TOKENS = 1_048_576;
/** Room for the system/tool template and, on the wire, the model and protocol wrappers. */
const FRAME_HEADROOM = 4096;

/**
 * Fast byte-bound check: true when every entry in `entries` fits inside one Spotlight
 * filename ranking without loading the tokenizer or waiting for lexical ranking.
 */
export function spotlightFitsAll(request: SpotlightRequest, entries: readonly FileEntry[]): boolean {
	const frameBytes = Buffer.byteLength(JSON.stringify(request));
	let safeBytes = SPOTLIGHT_CONTEXT_TOKENS - FRAME_HEADROOM - frameBytes;
	for (let i = 0; i < entries.length; i++) {
		safeBytes -= Buffer.byteLength(entries[i]!.rel) + 1;
		if (safeBytes < 0) return false;
	}
	return true;
}

/**
 * Largest lexical prefix that fits one filename ranking. For normal trees a byte per token is
 * already safe (even 6x JSON escaping stays under 32 MiB), so don't load the tokenizer.
 * For larger listings count Whiskers' Qwen3 tokens, allowing one newline between paths.
 */
export function spotlightNameCount(
	request: SpotlightRequest,
	ranked: readonly { node: number }[],
	entries: readonly FileEntry[],
): number {
	const frameBytes = Buffer.byteLength(JSON.stringify(request));
	let safeBytes = SPOTLIGHT_CONTEXT_TOKENS - FRAME_HEADROOM - frameBytes;
	for (let i = 0; i < ranked.length; i++) {
		safeBytes -= Buffer.byteLength(entries[ranked[i]!.node]!.rel) + 1;
		if (safeBytes < 0) break;
	}
	if (safeBytes >= 0) return ranked.length;

	const encoding = Encoding.Qwen3;
	const stateTokens = countTokens(
		[request.state.task!, request.state.intent!, request.source, request.questions[SPOTLIGHT_FILES]!],
		encoding,
	);
	let tokens = SPOTLIGHT_CONTEXT_TOKENS - FRAME_HEADROOM - stateTokens;
	let bytes = MAX_SPOTLIGHT_BODY_BYTES - FRAME_HEADROOM - frameBytes;
	// Batch the native counts, stopping at the first full budget without encoding the rest of the tree.
	for (let start = 0; start < ranked.length; start += 256) {
		const paths: string[] = [];
		const end = Math.min(ranked.length, start + 256);
		for (let i = start; i < end; i++) paths.push(entries[ranked[i]!.node]!.rel);
		const pathTokens = countTokens(paths, encoding) + paths.length;
		const pathBytes = Buffer.byteLength(JSON.stringify(paths)) - 1; // JSON strings and their separators
		if (pathTokens > tokens || pathBytes > bytes) {
			for (let i = 0; i < paths.length; i++) {
				tokens -= countTokens(paths[i]!, encoding) + 1;
				bytes -= Buffer.byteLength(JSON.stringify(paths[i]!)) + 1;
				if (tokens < 0 || bytes < 0) return start + i;
			}
		} else {
			tokens -= pathTokens;
			bytes -= pathBytes;
		}
	}
	return ranked.length;
}

/**
 * Spotlight's filename ranking: the candidate paths as a `git ls-files`
 * listing, each scored in one request for its relevance to the query.
 */
export function spotlightNames(query: string, paths: readonly string[], thinking: SpotlightThinking): SpotlightRequest {
	return {
		state: { task: prompt.render(spotlightTask, { query }), intent: query },
		source: "git ls-files",
		items: paths,
		questions: { [SPOTLIGHT_FILES]: SPOTLIGHT_PROBE },
		thinking,
	};
}

/** One sketch card: the file it came from and its budgeted verbatim lines. */
export interface SketchCard {
	fileKey: string;
	rel: string;
	sketch: string;
}

/**
 * Mixed-file packing of sketch cards: one state ingestion pays for many
 * independent small cards instead of rereading a whole file to discover its
 * useful spans.
 */
export function sketchBatch(query: string, cards: readonly SketchCard[]): Request {
	const files: Record<string, string> = {};
	const passages: Record<string, [string, string]> = {};
	const questions: Record<string, NoulQuestion> = {};
	cards.forEach((card, k) => {
		const key = passageKey(k);
		files[card.fileKey] = card.rel;
		passages[key] = [card.fileKey, card.sketch];
		questions[key] = renderQuestion(QUESTIONS.sketch, { key });
	});
	return {
		state: { criteria: SKETCH_CRITERIA, files: sorted(files), passages, search: query },
		questions,
	};
}

/** Verification of complete passages from one file, judged independently. */
export function passageBatch(query: string, rel: string, passages: readonly Passage[]): Request {
	const entries: Record<string, string> = {};
	const questions: Record<string, NoulQuestion> = {};
	passages.forEach((passage, k) => {
		const key = passageKey(k);
		entries[key] = plainContent(passage);
		questions[key] = renderQuestion(QUESTIONS.passage, { key });
	});
	return {
		state: { criteria: PASSAGE_CRITERIA, file: rel, passages: entries, search: query },
		questions,
	};
}

/**
 * Verification of complete passages from one or more files packed into one request.
 * Single-file batches emit the compact {@link passageBatch} shape; mixed-file batches
 * key passages by a deterministic file table so small files share a single judge round trip.
 */
export function multiPassageBatch(query: string, items: readonly { rel: string; passage: Passage }[]): Request {
	const firstRel = items[0]!.rel;
	if (items.every(item => item.rel === firstRel)) {
		return passageBatch(
			query,
			firstRel,
			items.map(item => item.passage),
		);
	}
	const files: Record<string, string> = {};
	const relToKey = new Map<string, string>();
	const passages: Record<string, [string, string]> = {};
	const questions: Record<string, NoulQuestion> = {};
	items.forEach(({ rel, passage }, k) => {
		let fileKey = relToKey.get(rel);
		if (!fileKey) {
			fileKey = `f${relToKey.size}`;
			relToKey.set(rel, fileKey);
			files[fileKey] = rel;
		}
		const key = passageKey(k);
		passages[key] = [fileKey, plainContent(passage)];
		questions[key] = renderQuestion(QUESTIONS.passage, { key });
	});
	return {
		state: { criteria: PASSAGE_CRITERIA, files: sorted(files), passages, search: query },
		questions,
	};
}

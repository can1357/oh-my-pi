/**
 * AI-assisted selective staging for the git TUI ("what should we stage?").
 *
 * Every unit of unstaged change — each hunk of a tracked text file, each
 * untracked file, each binary file — is one independent judgment for the
 * `judge` role (TypeSafe jev when credentialed), scored against the full list
 * of changed paths for contrast and fanned out as a single concurrency-capped
 * wave. A verification pick can reject them all; then, since a unit judged
 * alone shows no dependency, each rejected unit sharing names with accepted
 * ones is asked whether they need it ({@link needQuestions}). Accepted
 * untracked files are staged whole, then accepted hunks and tracked binaries
 * via one `git apply --cached`.
 */
import * as path from "node:path";
import { judgeQuestions } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { VcsHunkSelection } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent, logger, toError } from "@oh-my-pi/pi-utils";
import { parseFileDiffs, parseFileHunks } from "../../commit/git/diff";
import { LocalModelMissingError } from "../../downloads/missing-model";
import { openStandaloneJudge } from "../../judgment/standalone";
import questionFile from "../../prompts/judge/git-stage.json" with { type: "json" };
import { mapWithConcurrencyLimitAllSettled } from "../../task/parallel";
import type { ChangedFile } from "./model/state";
import type { AiStageOutcome } from "./model/git-tui";

/** Judgments in flight at once; System One requests are stateless, so the tree is classified as one wave. */
const CONCURRENCY = 64;
/** Head-truncation bound for a unit's change text. */
const UNIT_CHARS = 2400;
/**
 * Probability of the top level ("part of it") at or above which a unit is
 * staged. Genuine matches score ≥ 0.7 (measured on a mixed tree and small
 * fixtures); same-area noise settles around 0.5–0.65 when the instruction
 * names nothing in the tree, so 0.6 trims it without costing recall.
 */
const STAGE_THRESHOLD = 0.6;

/**
 * `belongs` scores one unit; `pick` verifies the strongest candidates.
 *
 * Each unit is judged with the whole changed-path list as contrast. Without
 * it, an isolated yes/no lets anything sharing vocabulary with the instruction
 * drift to 0.55–0.8 (measured on a 278-hunk tree: 105 accepted for a
 * 23-hunk feature); with the tree and an explicit "tangential" level, the same
 * tree yields zero false positives and 16 of the feature's hunks.
 */
const QUESTIONS = judgeQuestions(questionFile);
/** Index of the "part of it" level in the `belongs` question. */
const PART_OF_IT = "2";

/** Highest-scoring accepted units shown together in the verification pick. */
const VERIFY_CANDIDATES = 8;
/** Per-candidate change text bound in the verification pick. */
const VERIFY_CHARS = 600;
/**
 * Probability of `none` at or above which the run stages nothing. When the
 * instruction names work that is not in the tree, per-unit scores of the
 * nearest same-area changes still drift to 0.6–0.85; only a question with an
 * explicit "none of these" alternative separates that (0.55–0.7) from a real
 * match (0.03–0.37, measured across feature, kind-of-edit, and by-name asks).
 */
const NONE_THRESHOLD = 0.5;
/** Choice key for "the instruction describes none of the candidates". */
const NONE = "none";
/**
 * Probability that the accepted units need a rejected one (`needs`) at or
 * above which it is staged with them. On a 62-unit tree (a shell builtin, its
 * follow-ups, and unrelated UI work) the imports and callers a signature change
 * needed scored 0.61–0.87 and the unrelated units sharing names ≤ 0.17.
 */
const NEEDED_THRESHOLD = 0.5;

/** Options for {@link aiStage}. */
export interface AiStageOptions {
	cwd: string;
	/** The user's natural-language description of what to stage. */
	instruction: string;
	/** Unstaged sidebar entries; conflicted files are skipped. */
	files: readonly Pick<ChangedFile, "path" | "kind">[];
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}

/** One independently judged piece of the working tree. */
interface Unit {
	path: string;
	/** 1-based hunk index for `stageHunks`; absent for units staged whole. */
	hunk?: number;
	/** Whole-file units: `git add` for untracked paths, `apply --cached` for tracked binaries. */
	untracked: boolean;
	kind: "hunk" | "deleted file" | "new file" | "binary";
	/** Head-bounded +/− lines or untracked-file head; absent for binaries. */
	change?: string;
}

/**
 * Filter the unstaged tree against `instruction` with the resolved judge and
 * stage the matching units. Called by the git TUI's unstaged-header wand pill.
 * @throws when no judge resolves, git fails, the run is aborted, or every judgment errors.
 */
export async function aiStage(options: AiStageOptions): Promise<AiStageOutcome> {
	const { cwd, instruction, signal, onProgress } = options;
	const repo = vcs.requireGit(cwd);
	const untracked = options.files.filter(file => file.kind === "untracked");
	const tracked = options.files.filter(file => file.kind !== "untracked" && file.kind !== "conflicted");
	if (tracked.length === 0 && untracked.length === 0) throw new Error("No unstaged changes to filter");

	onProgress?.("Resolving model…");
	const { judge, close } = await openStandaloneJudge(cwd, "git_stage");
	try {
		onProgress?.("Reading changes…");
		const rawDiff = tracked.length > 0 ? await repo.diffText({ files: tracked.map(file => file.path) }, signal) : "";
		const deleted = new Set(tracked.flatMap(file => (file.kind === "deleted" ? [file.path] : [])));
		const units: Unit[] = [];
		const filePaths = new Set<string>();
		for (const diff of parseFileDiffs(rawDiff)) {
			filePaths.add(diff.filename);
			if (diff.isBinary) {
				units.push({ path: diff.filename, untracked: false, kind: "binary" });
				continue;
			}
			for (const hunk of parseFileHunks(diff).hunks) {
				// Prompted fallbacks misread unchanged context as part of the
				// change, so only the +/− lines go to the model.
				const changed = hunk.content
					.split("\n")
					.filter(line => line.startsWith("+") || line.startsWith("-"))
					.join("\n");
				if (changed.length === 0) continue;
				// HunkSelection indices are 1-based; parsed hunk.index is 0-based.
				units.push({
					path: diff.filename,
					hunk: hunk.index + 1,
					untracked: false,
					kind: deleted.has(diff.filename) ? "deleted file" : "hunk",
					change: bound(changed, UNIT_CHARS),
				});
			}
		}
		for (const file of untracked) {
			filePaths.add(file.path);
			const head = await readHead(path.join(cwd, file.path), signal);
			units.push(
				head === null
					? { path: file.path, untracked: true, kind: "binary" }
					: { path: file.path, untracked: true, kind: "new file", change: head },
			);
		}
		const totalHunks = units.reduce((count, unit) => count + (unit.hunk === undefined ? 0 : 1), 0);
		const allChangedFiles = [...filePaths];

		const scores = await judgeWave(
			units,
			settled => `Judging ${settled}/${units.length} changes…`,
			async (unit, workerSignal) => {
				const { answers } = await judge.judge(
					{
						state: {
							instruction,
							all_changed_files: allChangedFiles,
							path: unit.path,
							kind: unit.kind,
							...(unit.change === undefined ? {} : { change: unit.change }),
						},
						questions: { belongs: QUESTIONS.belongs },
					},
					{ signal: workerSignal },
				);
				return answers.belongs.probabilities[PART_OF_IT];
			},
			{ signal, onProgress },
		);
		const accepted = scores.map(score => score >= STAGE_THRESHOLD);

		// Per-unit scores rank well but have no null hypothesis: when the
		// instruction describes nothing in the tree, the nearest same-area
		// changes still clear the threshold. One pick over the strongest
		// candidates with an explicit `none` option supplies it.
		const ranked = units
			.map((unit, index) => ({ unit, score: scores[index] }))
			.filter(entry => entry.score >= STAGE_THRESHOLD)
			.sort((a, b) => b.score - a.score)
			.slice(0, VERIFY_CANDIDATES);
		if (ranked.length > 0) {
			onProgress?.("Verifying…");
			const criteria: Record<string, string | null> = { ...QUESTIONS.pick.criteria };
			const candidates = ranked.map(({ unit }, index) => {
				criteria[`c${index}`] = null;
				return {
					key: `c${index}`,
					path: unit.path,
					kind: unit.kind,
					...(unit.change === undefined ? {} : { change: bound(unit.change, VERIFY_CHARS) }),
				};
			});
			const { answers } = await judge.judge(
				{ state: { instruction, candidates }, questions: { pick: { ...QUESTIONS.pick, criteria } } },
				{ signal },
			);
			if (answers.pick.probabilities[NONE] >= NONE_THRESHOLD) {
				logger.debug("git ai-stage: verification rejected every candidate", {
					instruction,
					none: answers.pick.probabilities[NONE],
					candidates: candidates.map(candidate => candidate.path),
				});
				accepted.fill(false);
			}
		}

		const questions = needQuestions(
			units.map(unit => unit.change),
			accepted,
		);
		const needed = await judgeWave(
			questions,
			settled => `Checking ${settled}/${questions.length} related changes…`,
			async ({ index, context }, workerSignal) => {
				const unit = units[index];
				const staged = context.map(other => ({
					path: units[other].path,
					change: bound(units[other].change ?? "", VERIFY_CHARS),
				}));
				const { answers } = await judge.judge(
					{
						state: {
							instruction,
							staged,
							path: unit.path,
							kind: unit.kind,
							...(unit.change === undefined ? {} : { change: unit.change }),
						},
						questions: { needs: QUESTIONS.needs },
					},
					{ signal: workerSignal },
				);
				return answers.needs.noul;
			},
			{ signal, onProgress },
		);
		needed.forEach((probability, at) => {
			if (probability >= NEEDED_THRESHOLD) accepted[questions[at].index] = true;
		});

		const indicesByPath = new Map<string, number[]>();
		const binaryAccepted: string[] = [];
		const untrackedAccepted: string[] = [];
		const matchedPaths = new Set<string>();
		let stagedHunks = 0;
		units.forEach((unit, index) => {
			if (!accepted[index]) return;
			matchedPaths.add(unit.path);
			if (unit.hunk === undefined) {
				(unit.untracked ? untrackedAccepted : binaryAccepted).push(unit.path);
				return;
			}
			stagedHunks++;
			const indices = indicesByPath.get(unit.path);
			if (indices) indices.push(unit.hunk);
			else indicesByPath.set(unit.path, [unit.hunk]);
		});

		const selections: VcsHunkSelection[] = [
			...binaryAccepted.map(filePath => ({
				path: filePath,
				kind: "all" as const,
			})),
			...[...indicesByPath].map(([filePath, indices]) => ({
				path: filePath,
				kind: "indices" as const,
				indices,
			})),
		];
		if (selections.length > 0 || untrackedAccepted.length > 0) onProgress?.("Staging…");
		// Each call writes the index once, waiting out another git process's
		// brief lock; new files go first so a failure there stages nothing.
		if (untrackedAccepted.length > 0) await repo.stageFiles(untrackedAccepted, signal);
		if (selections.length > 0) await repo.stageHunks(selections, rawDiff || null, signal);

		return {
			matchedFiles: matchedPaths.size,
			totalFiles: filePaths.size,
			stagedHunks,
			totalHunks,
			wholeFiles: binaryAccepted.length + untrackedAccepted.length,
		};
	} finally {
		close();
	}
}

/**
 * Judge `items` at most {@link CONCURRENCY} at a time, reporting
 * `progress(settled)` as answers arrive; settled per {@link verdicts}.
 * @throws when the run is aborted or every judgment errors.
 */
async function judgeWave<T>(
	items: T[],
	progress: (settled: number) => string,
	ask: (item: T, signal: AbortSignal) => Promise<number>,
	options: Pick<AiStageOptions, "signal" | "onProgress">,
): Promise<number[]> {
	const { signal, onProgress } = options;
	let settled = 0;
	if (items.length > 0) onProgress?.(progress(0));
	const { results, aborted } = await mapWithConcurrencyLimitAllSettled(
		items,
		CONCURRENCY,
		async (item, _index, workerSignal) => {
			const score = await ask(item, workerSignal);
			onProgress?.(progress(++settled));
			return score;
		},
		signal,
	);
	if (aborted) throw signal?.reason instanceof Error ? signal.reason : new AIError.AbortError("staging aborted");
	return verdicts(results);
}

/** A rejected unit the "needed" wave asks about, and the accepted units it may complete. */
export interface NeedQuestion {
	/** The rejected unit. */
	index: number;
	/** Accepted units shown as what may need it, in unit order. */
	context: number[];
}

/**
 * The "needed" wave's questions over units with `changes` (`undefined` for
 * binaries), in unit order: each rejected unit with text that shares a name
 * with an accepted one, with up to {@link VERIFY_CANDIDATES} accepted units
 * sharing the most with it. A name counts by its rarity across the units, so
 * one every unit holds counts nothing.
 */
export function needQuestions(changes: readonly (string | undefined)[], accepted: readonly boolean[]): NeedQuestion[] {
	const unitNames = changes.map(change => names(change ?? ""));
	const holders = new Map<string, number>();
	for (const set of unitNames) for (const name of set) holders.set(name, (holders.get(name) ?? 0) + 1);
	const rarity = (name: string): number => Math.log(changes.length / (holders.get(name) ?? changes.length));
	const staged = unitNames.flatMap((set, index) => (accepted[index] && set.size > 0 ? [index] : []));
	const questions: NeedQuestion[] = [];
	unitNames.forEach((set, index) => {
		if (accepted[index] || set.size === 0) return;
		const near: { other: number; shared: number }[] = [];
		for (const other of staged) {
			let shared = 0;
			for (const name of set) if (unitNames[other].has(name)) shared += rarity(name);
			if (shared > 0) near.push({ other, shared });
		}
		if (near.length === 0) return;
		near.sort((a, b) => b.shared - a.shared);
		const context = near.slice(0, VERIFY_CANDIDATES).map(({ other }) => other);
		questions.push({ index, context: context.sort((a, b) => a - b) });
	});
	return questions;
}

/** The names (identifier-like words) in `text`. */
function names(text: string): Set<string> {
	const found = new Set<string>();
	for (const word of text.split(/[^\p{L}\p{N}_]+/u)) {
		if (word.length > 1 && !/^\d/.test(word)) found.add(word);
	}
	return found;
}

/**
 * Collapse settled judgments to per-unit scores. A failed judgment scores its
 * unit 0 so one flaky request cannot sink the run — unless every unit failed,
 * which means the backend is broken and the first error surfaces.
 */
function verdicts(results: readonly (PromiseSettledResult<number> | undefined)[]): number[] {
	let failures = 0;
	let firstError: unknown;
	const out = results.map(result => {
		if (result?.status === "fulfilled") return result.value;
		failures++;
		firstError ??= result?.reason;
		if (result) {
			logger.debug("git ai-stage: judgment failed", {
				error: result.reason instanceof Error ? result.reason.message : String(result.reason),
			});
		}
		return 0;
	});
	if (results.length > 0 && failures === results.length) {
		const error = toError(firstError);
		// The app's status line is the only place that can say which model to download.
		throw error.cause instanceof LocalModelMissingError ? error.cause : error;
	}
	return out;
}

/** Head of an untracked file as text; `null` when the file is binary or unreadable. */
async function readHead(filePath: string, signal: AbortSignal | undefined): Promise<string | null> {
	signal?.throwIfAborted();
	try {
		const file = Bun.file(filePath);
		const text = await file.slice(0, UNIT_CHARS).text();
		if (text.includes("\0")) return null;
		return file.size > UNIT_CHARS ? `${text}\n…` : text;
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/** Head-truncate `text` to `limit` characters with an ellipsis marker. */
function bound(text: string, limit: number): string {
	return text.length <= limit ? text : `${text.slice(0, limit)}\n…`;
}

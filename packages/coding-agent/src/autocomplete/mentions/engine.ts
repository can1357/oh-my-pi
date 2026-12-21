/**
 * Unified Mention Engine: coordinates Tier 0 sync sources, prefix-narrowing
 * continuity, parallel abortable Tier 1/2 async fan-out with 16ms coalesced
 * partial updates, Intent Arbitration, and completion application.
 */
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { modelMentionToken, withMentionModifiers } from "../../session/model-mention-syntax";
import { AUTO_THINKING } from "../../thinking/levels";
import { subsequenceMatch } from "../tokens";
import { arbitrateMentions, type ArbitratedMentions } from "./arbiter";
import { parseMentionQuery } from "./parse";
import { ChatMentionSource } from "./sources/chat";
import { FilesMentionSource } from "./sources/files";
import { GitMentionSource } from "./sources/git";
import { IntegrationsMentionSource } from "./sources/integrations";
import { ModelsMentionSource, type ModelsMentionHost } from "./sources/models";
import { SecretsMentionSource, type SecretsMentionHost } from "./sources/secrets";
import { SshMentionSource } from "./sources/ssh";
import { GitRefsMentionPart } from "./sources/vcs";
import {
	bestMatchTier,
	MATCH_TIER,
	type MentionCategoryId,
	type MentionItem,
	type MentionPaletteView,
	type MentionQuery,
	type MentionSource,
	type MentionSourceMeta,
	type MentionSourceResult,
} from "./types";

const COALESCE_MS = 16;

/** Effective inserted text for a mention item, applying a valid thinking-effort override. */
export function mentionInsertText(item: MentionItem, effortOverride?: Effort | "auto"): string {
	if (!item.modelEffort || effortOverride === undefined) return item.insertText;
	if (effortOverride !== AUTO_THINKING && !item.modelEffort.supported.includes(effortOverride)) {
		return item.insertText;
	}
	const { selector, speed } = item.modelEffort;
	const effort = effortOverride === AUTO_THINKING ? undefined : effortOverride;
	const tagged = withMentionModifiers(selector, { effort, speed });
	// A slash command's model argument (`/model opus`) takes the bare selector, a mention its `^` token.
	return item.insertText.startsWith("^") ? modelMentionToken(tagged) : tagged;
}

export interface UnifiedMentionSnapshot {
	readonly items: readonly MentionItem[];
	readonly prefix: string;
	readonly mention: MentionPaletteView;
	readonly query: MentionQuery;
	readonly hasAsyncPending: boolean;
}

export interface UnifiedMentionEngineOptions {
	readonly getBasePath: () => string;
	readonly getCurrentSessionId?: () => string | undefined;
	readonly models?: ModelsMentionHost;
	readonly secrets?: SecretsMentionHost;
	readonly recentFiles?: () => readonly string[];
	/** Custom sources for testing; overrides default built-in sources when supplied. */
	readonly sources?: readonly MentionSource[];
}

/**
 * Coordinates all mention categories behind `@`, `^`, and `#<N>`.
 *
 * Frame 0 is always synchronous (<2ms). Slow async sources (deep `fuzzyFind`,
 * cold git snapshot, gated `gh` search) stream updates via `onPartial` without
 * blocking fast categories or flickering blank frames on prefix extensions.
 */
export class UnifiedMentionEngine {
	readonly #sources: readonly MentionSource[];
	readonly #sourceMetas: readonly MentionSourceMeta[];
	readonly #modelsSource?: ModelsMentionSource;
	readonly #filesSource?: FilesMentionSource;
	readonly #secretsSource?: SecretsMentionSource;
	#lastPrefix?: string;
	#lastResults?: ReadonlyMap<MentionCategoryId, MentionSourceResult>;
	/**
	 * The last `querySync` pass, keyed by its cursor text + lock. The composer calls `queryAsync`
	 * in the same tick right after `querySync`, so it can reuse this instead of re-collecting.
	 */
	#syncPass?: {
		text: string;
		lock?: MentionCategoryId;
		query: MentionQuery;
		results: Map<MentionCategoryId, MentionSourceResult>;
		asyncSources: MentionSource[];
		hasAsyncPending: boolean;
	};

	constructor(options: UnifiedMentionEngineOptions) {
		if (options.sources) {
			this.#sources = options.sources;
			this.#sourceMetas = options.sources.map(s => ({ id: s.id, label: s.label }));
			return;
		}
		const gitRefs = new GitRefsMentionPart(options.getBasePath);
		const filesSource = new FilesMentionSource({
			getBasePath: options.getBasePath,
			dirtyFiles: () => gitRefs.dirtyFiles(),
			recentFiles: options.recentFiles,
		});
		const chatSource = new ChatMentionSource({
			getCwd: options.getBasePath,
			getCurrentSessionId: options.getCurrentSessionId,
		});
		const gitSource = new GitMentionSource(options.getBasePath, gitRefs);
		const sources: MentionSource[] = [filesSource];
		if (options.models) {
			this.#modelsSource = new ModelsMentionSource(options.models);
			sources.push(this.#modelsSource);
		}
		sources.push(
			chatSource,
			gitSource,
			new IntegrationsMentionSource(),
			new SshMentionSource({ getCwd: options.getBasePath }),
		);
		if (options.secrets) {
			this.#secretsSource = new SecretsMentionSource(options.secrets);
			sources.push(this.#secretsSource);
		}
		this.#filesSource = filesSource;
		this.#sources = sources;
		this.#sourceMetas = sources.map(s => ({ id: s.id, label: s.label }));
	}

	/** Pre-warm background caches (cwd dir listing, VCS snapshot, GitHub index). */
	warm(): void {
		for (const source of this.#sources) source.warm?.();
	}

	/**
	 * Forget saved secret metadata after the store changes.
	 */
	invalidateSecrets(): void {
		this.#secretsSource?.invalidate();
		this.#syncPass = undefined;
	}

	/**
	 * Parse the live mention token before the caret using live provider/dir hints. `lock` holds an
	 * `@` token its syntax leaves open to one category (the Files scope, which has no token).
	 */
	parse(textBeforeCursor: string, lock?: MentionCategoryId): MentionQuery | null {
		const query = parseMentionQuery(textBeforeCursor, {
			isKnownProvider: this.#modelsSource ? head => this.#modelsSource!.hasProviderPrefix(head) : undefined,
			isKnownDir: this.#filesSource ? head => this.#filesSource!.isKnownDirSync(head) : undefined,
		});
		if (!query || !lock || query.trigger !== "@" || query.syntaxLock) return query;
		return { ...query, syntaxLock: lock };
	}

	/** Run Tier 0 / warm-cache query synchronously for 0ms frame-0 painting. */
	querySync(
		lines: readonly string[],
		cursorLine: number,
		cursorCol: number,
		lock?: MentionCategoryId,
	): UnifiedMentionSnapshot | null {
		const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
		const query = this.parse(textBeforeCursor, lock);
		if (!query) return null;
		const { results, asyncSources, hasAsyncPending } = this.#collectSyncResults(query);
		this.#syncPass = { text: textBeforeCursor, lock, query, results, asyncSources, hasAsyncPending };
		const arbitrated = arbitrateMentions(query, [...results.values()], this.#sourceMetas);
		this.#rememberPrefix(query.prefix, results);
		return {
			items: arbitrated.items,
			prefix: query.prefix,
			mention: arbitrated.palette,
			query,
			hasAsyncPending,
		};
	}

	/**
	 * Run sync + parallel abortable async refinement across unsuppressed sources,
	 * coalescing incoming updates into 16ms batches via `onPartial`.
	 */
	async queryAsync(
		lines: readonly string[],
		cursorLine: number,
		cursorCol: number,
		signal: AbortSignal | undefined,
		onPartial?: (snapshot: UnifiedMentionSnapshot) => void,
		lock?: MentionCategoryId,
	): Promise<UnifiedMentionSnapshot | null> {
		if (signal?.aborted) return null;
		const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
		// Reuse the sync pass the composer just ran for this exact input, if any. `results` is
		// mutated below as async sources answer, so it must be a copy of the stored map.
		const stored = this.#syncPass;
		let query: MentionQuery;
		let results: Map<MentionCategoryId, MentionSourceResult>;
		let asyncSources: MentionSource[];
		if (stored && stored.text === textBeforeCursor && stored.lock === lock) {
			this.#syncPass = undefined;
			query = stored.query;
			results = new Map(stored.results);
			asyncSources = stored.asyncSources;
		} else {
			const parsed = this.parse(textBeforeCursor, lock);
			if (!parsed) return null;
			query = parsed;
			({ results, asyncSources } = this.#collectSyncResults(query));
		}
		this.#rememberPrefix(query.prefix, results);

		const emit = (pendingCount: number): UnifiedMentionSnapshot => {
			const arbitrated: ArbitratedMentions = arbitrateMentions(query, [...results.values()], this.#sourceMetas);
			return {
				items: arbitrated.items,
				prefix: query.prefix,
				mention: arbitrated.palette,
				query,
				hasAsyncPending: pendingCount > 0,
			};
		};

		if (asyncSources.length === 0) {
			return emit(0);
		}

		// Emit frame 0 immediately if sync sources already have rows or are loading.
		const initial = emit(asyncSources.length);
		if (initial.items.length > 0 || initial.mention.loading) {
			onPartial?.(initial);
		}

		const localController = new AbortController();
		const onAbort = () => localController.abort();
		signal?.addEventListener("abort", onAbort, { once: true });

		let pending = asyncSources.length;
		let flushTimer: NodeJS.Timeout | undefined;
		let dirty = false;

		const flushPartial = () => {
			clearTimeout(flushTimer);
			flushTimer = undefined;
			if (!dirty || localController.signal.aborted) return;
			dirty = false;
			this.#rememberPrefix(query.prefix, results);
			onPartial?.(emit(pending));
		};

		const scheduleFlush = () => {
			dirty = true;
			if (flushTimer === undefined) {
				flushTimer = setTimeout(flushPartial, COALESCE_MS);
			}
		};

		try {
			await Promise.all(
				asyncSources.map(async source => {
					try {
						const final = await source.queryAsync!(query, localController.signal, partial => {
							if (localController.signal.aborted) return;
							results.set(source.id, partial);
							scheduleFlush();
						});
						if (localController.signal.aborted) return;
						if (final) {
							results.set(source.id, final);
							scheduleFlush();
						} else {
							// Clear loading flag if async pass returned no change.
							const prev = results.get(source.id);
							if (prev?.loading) {
								results.set(source.id, { ...prev, loading: false });
								scheduleFlush();
							}
						}
					} catch {
						const prev = results.get(source.id);
						if (prev?.loading) {
							results.set(source.id, { ...prev, loading: false });
							scheduleFlush();
						}
					} finally {
						pending--;
					}
				}),
			);
		} finally {
			clearTimeout(flushTimer);
			signal?.removeEventListener("abort", onAbort);
		}

		if (signal?.aborted) return null;
		this.#rememberPrefix(query.prefix, results);
		return emit(0);
	}

	/** Apply a chosen mention item (with optional thinking-effort override for model rows). */
	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: MentionItem,
		prefix: string,
		effortOverride?: Effort | "auto",
	): { lines: string[]; cursorLine: number; cursorCol: number } {
		const currentLine = lines[cursorLine] ?? "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);
		const afterCursor = currentLine.slice(cursorCol);
		const liveQuery = this.parse(textBeforeCursor);
		const livePrefix = liveQuery?.prefix ?? prefix;
		const prefixStart = Math.max(0, cursorCol - livePrefix.length);

		const insertText = mentionInsertText(item, effortOverride);
		const suffix = item.appendSpace === false || item.isDirectory || item.isNamespaceShortcut ? "" : " ";
		const replacement = `${insertText}${suffix}`;
		const newLines = [...lines];
		newLines[cursorLine] = `${currentLine.slice(0, prefixStart)}${replacement}${afterCursor}`;
		return {
			lines: newLines,
			cursorLine,
			cursorCol: prefixStart + replacement.length,
		};
	}

	#collectSyncResults(query: MentionQuery): {
		results: Map<MentionCategoryId, MentionSourceResult>;
		asyncSources: MentionSource[];
		hasAsyncPending: boolean;
	} {
		const results = new Map<MentionCategoryId, MentionSourceResult>();
		const asyncSources: MentionSource[] = [];
		const explicitLock = query.syntaxLock;
		const last = this.#lastPrefix;
		const continues =
			last !== undefined &&
			this.#lastResults !== undefined &&
			(query.prefix.startsWith(last) || last.startsWith(query.prefix));

		for (const source of this.#sources) {
			// A secret id is not a candidate path, remote lookup, or other mention query.
			if (explicitLock === "secrets" && source.id !== "secrets") continue;
			let res: MentionSourceResult;
			try {
				res = source.querySync(query);
			} catch {
				res = { category: source.id, items: [], bestTier: MATCH_TIER.None, total: 0, available: false };
			}

			// Continuity while async refines: a query extending or trimming the last one shows the
			// last hits that still match, in their order, rather than what the sync tier finds alone
			// (dirty files matching anywhere in their paths, or nothing): the rows narrow and widen as
			// you type instead of being replaced twice per keystroke.
			// Chat and Secrets already rank fresh session metadata for this exact query.
			if (continues && res.loading && source.id !== "chat" && source.id !== "secrets") {
				const prev = this.#lastResults!.get(source.id);
				if (prev && prev.items.length > 0) {
					const qLower = query.query.toLowerCase();
					const narrowed = prev.items.filter(
						item =>
							subsequenceMatch(qLower, item.label.toLowerCase()) ||
							subsequenceMatch(qLower, (item.description ?? "").toLowerCase()),
					);
					if (narrowed.length > 0) {
						res = {
							...res,
							items: narrowed,
							bestTier: bestMatchTier(narrowed),
							total: narrowed.length,
						};
					}
				}
			}

			const suppressed = explicitLock !== undefined && explicitLock !== source.id;
			if (suppressed && res.loading) {
				res = { ...res, loading: false };
			}
			results.set(source.id, res);

			if (!suppressed && source.queryAsync && (res.available || explicitLock === source.id)) {
				// Only launch async work when the source actually needs it (loading or explicitly scoped).
				if (res.loading || source.id === "files" || source.id === "models" || explicitLock === source.id) {
					asyncSources.push(source);
				}
			}
		}

		return { results, asyncSources, hasAsyncPending: asyncSources.length > 0 };
	}

	#rememberPrefix(prefix: string, results: ReadonlyMap<MentionCategoryId, MentionSourceResult>): void {
		this.#lastPrefix = prefix;
		this.#lastResults = new Map(results);
	}
}

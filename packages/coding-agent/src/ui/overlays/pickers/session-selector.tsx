/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Resume a session (`/resume`): compact results with a matching passage when one
 * exists. Tab widens the results to every project without changing the query;
 * each result then names its folder ahead of the passage.
 *
 * Enter resumes; Home and End jump to the first and last result; Backspace (on
 * an empty query) asks to delete; F2 renames in a form that takes the sheet's
 * place; Alt+K / Alt+Shift+K pin and unpin.
 */
import {
	batch,
	computed,
	effect,
	type JSXNode,
	type KeyEvent,
	nativeFeature,
	nativeRendering,
	nativeSupports,
	onCleanup,
	type Reactive,
	read,
	signal,
	structural,
	type UiNode,
	untrack,
} from "@oh-my-pi/pi-tui";
import type { OverlayHandle, OverlayOptions } from "../../shell/overlays";
import { formatBytes, logger, sanitizeText, truncate, untilAborted } from "@oh-my-pi/pi-utils";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import * as path from "node:path";
import type { TspPickerAction, TspPickerItem, TspSpan } from "@oh-my-pi/pi-wire";
import { excerptAround, wordQuery } from "../../../session/search-query";
import type { SessionForkTrigger } from "../../../session/session-entries";
import { type FamilyTreeLeafRow, foldSessionFamilies } from "../../../modes/view-model/overlays/session-families";
import type { ConversationNode } from "../../../session/conversation-tree";
import { conversationLeafText, conversationSplitText } from "../../../modes/view-model/overlays/conversation-rows";
import { SessionGraph, type SessionGraphRow } from "./session-graph";
import {
	SessionSearch,
	type SessionFamilyTreeLoader,
	type SessionHistoryMatcher,
	type SessionListing,
	type SessionSelectorEntry,
	type SessionSelectorLaunchOptions,
	type SessionSemanticMatch,
	type SessionSemanticSearcher,
} from "../../../modes/view-model/overlays/session-selector";
import { tokenHits } from "../../styles/pickers/common";
import "../../styles/pickers/sessions";
import type { SessionsLookTerm } from "../../styles/pickers/sessions";
import { findNode } from "../../node-tree";
import { ActionButton, applyEdit } from "../panels/common";
import { editLine, type LineState } from "../settings/line-edit";
import { pickerAge, pickerDate } from "./format";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import {
	appInterruptKeys,
	matchesAppInterrupt,
	matchesSelectCancel,
	selectKeyId,
} from "../../../config/keybindings/matchers";
import { shortenPath, TRUNCATE_LENGTHS } from "../../../utils/render-utils";
import { replaceTabs, truncateToWidth } from "../../../utils/text-width";
import { actionKbd, confirmKbd, formatKeyHint, formatKeyHints, interruptKbd, kbdOf } from "../../keys/hints";
import { pickerAction } from "./select-sheet";

export interface SessionSelectorProps extends SessionSelectorLaunchOptions {
	readonly sessions: readonly SessionSelectorEntry[];
	onSelect(session: SessionSelectorEntry): void;
	onCancel(): void;
	onExit?(): void;
	onDelete?(session: SessionSelectorEntry): Promise<boolean>;
	onRename?(session: SessionSelectorEntry, title: string): Promise<string | undefined>;
	onSetPinned?(session: SessionSelectorEntry, pinned: boolean): Promise<void>;
	/**
	 * Opens a view above the picker (the shell's overlay stack): where given and Tern draws `el` rows with
	 * program stylesheets, a family's fork graph opens as a popover over the picker; else it unfolds in the list.
	 */
	showOverlay?(view: () => JSXNode, options: OverlayOptions): OverlayHandle;
	/** Every project's sessions (Tab); absent: no scope switch. */
	loadAllSessions?(): Promise<SessionListing>;
	/** Reads the prompts an unfolded family's forks branched with, which name them in its tree and graph. */
	readonly loadFamilyTree?: SessionFamilyTreeLoader;
	/** The complete folder listing replacing the preliminary `sessions` once it settles. */
	readonly completeSessions?: Promise<readonly SessionSelectorEntry[]>;
	/** The matching passage from each session's newest recorded prompt, in prompt-recency order. */
	readonly historyMatcher?: SessionHistoryMatcher;
	/** Optional semantic search runner invoked on keybinding or autoSemanticSearch. */
	readonly semanticSearch?: SessionSemanticSearcher;
	readonly currentSessionPath?: string;
	readonly pinnedIds?: ReadonlySet<string>;
	/** The folder named in the search placeholder (default: the project directory's name). */
	readonly scopeLabel?: string;
	/** Heading in place of `Resume Session` (an import picker's); the scope still follows it. */
	readonly title?: string;
	readonly projectName?: string;
	/** Terminal rows: the list's row budget, and how far Page Up/Down jump. */
	readonly terminalRows?: Reactive<number>;
	/** Stretch the terminal frame to `terminalRows`, its key hints pinned at the bottom (the fullscreen picker). */
	readonly fillHeight?: boolean;
	/** The picker is the whole program (`omp --resume`): Tern draws it filling the screen, not as a sheet. */
	readonly standalone?: boolean;
	/**
	 * The terminal lays out a `window` of the list and asks for the rest (Tern's `window` feature): Tern gets a
	 * slice around what is in sight instead of a prefix that grows to the selection.
	 */
	readonly windowed?: () => boolean;
	/** Host lock while a picked session resumes (input is ignored). */
	readonly locked?: () => boolean;
	/** Clock of ages (default `Date.now`). */
	now?(): number;
}

/** Focus the picker or the title field when the rename form takes its place. */
export function sessionSelectorFocus(root: UiNode): UiNode {
	return findNode(root, node => node.kind === "picker" || node.kind === "input") ?? root;
}

/** Prompt-history lookups wait for typing to pause (they hit SQLite synchronously). */
const HISTORY_MERGE_DEBOUNCE_MS = 150;
const HISTORY_MERGE_MIN_QUERY = 2;
/** Leave most of a frame free for input and painting, even on an all-projects search. */
const FUZZY_SLICE_MS = 4;
/** Rows per native window: keeps wire frames under one 64KB APC chunk even over 100k sessions. */
const NATIVE_WINDOW_STEP = 200;
/** Move (or grow) the native window before keyboard navigation reaches its edge. */
const NATIVE_WINDOW_LOOKAHEAD = 40;

/** The rows of the list sent to a native picker: `at … at + count - 1`. */
interface NativeWindow {
	at: number;
	count: number;
}
/** Avoid exploding every row into 2 lines on a lone ASCII letter while typing a word. */
const SINGLE_ASCII = /^[\x00-\x7f]$/;

const line = (text: string): string => flattenLine(sanitizeText(text));

/** The name a session goes by: its title, else its first message on one line, else its id. */
export function sessionLabel(session: SessionSelectorEntry): string {
	return flattenLine(sanitizeText(session.title?.trim() || session.firstMessage)) || session.id;
}

function formatMatchScore(hit: SessionSemanticMatch): string {
	return `${Math.round(hit.score * 100)}%`;
}

/** Query edits that delete backward: a session-delete key that is one of these edits a typed query. */
const SEARCH_BACKWARD_DELETE = [
	"tui.editor.deleteCharBackward",
	"tui.editor.deleteWordBackward",
	"tui.editor.deleteToLineStart",
] as const;

/** The earliest literal token in a passage. Listing search matches infixes as well as words. */
function firstLiteralHit(text: string, tokens: string[]): { start: number; end: number } | undefined {
	const lower = text.toLowerCase();
	let start = Infinity;
	let end = 0;
	for (const token of tokens) {
		const at = lower.indexOf(token);
		if (at >= 0 && at < start) {
			start = at;
			end = at + token.length;
		}
	}
	return start === Infinity ? undefined : { start, end };
}

interface Passage {
	text: string;
	hits: [number, number][];
	spans: TspSpan[];
}

/** Where a session ran: its recorded cwd, else (a legacy transcript) the folder holding it. */
function sessionFolder(session: SessionSelectorEntry): string {
	return shortenPath(session.cwd || path.dirname(session.path));
}

/** A fork's badge: what created it from its parent; an unrecorded trigger shows as `fork`. */
const FORK_BADGES: Readonly<Record<SessionForkTrigger, string>> = {
	rewind: "Rewind",
	edit: "Edit",
	retry: "Retry",
	fork: "Fork",
	btw: "/btw",
	tan: "Tan",
	transfer: "Transfer",
	collab: "Collab",
	task: "Task",
	linked: "Linked",
};

/** No family unfolds in the list. */
const NO_FAMILIES: ReadonlySet<string> = new Set();

/** Separates a session's last prompt from its reply on the detail line. */
const EXCHANGE_SEPARATOR = " → ";

/** Separates a session's folder from its matching passage on the detail line. */
const FOLDER_SEPARATOR = " · ";

/** A folder as path spans: dim parent, plain last segment. */
function folderSpans(folder: string): TspSpan[] {
	const cut = Math.max(folder.lastIndexOf("/"), folder.lastIndexOf("\\")) + 1;
	return cut > 0 && cut < folder.length
		? [
				{ t: folder.slice(0, cut), s: "path dim" },
				{ t: folder.slice(cut), s: "path" },
			]
		: [{ t: folder, s: "path" }];
}

export function SessionSelector(props: SessionSelectorProps): JSXNode {
	const now = (): number => props.now?.() ?? Date.now();
	const titles = signal(new Map<string, string>());
	const deleted = signal(new Set<string>());
	const pins = signal<ReadonlySet<string>>(props.pinnedIds ?? new Set());
	/** Root paths of the automatic-fork families shown as fork trees instead of their newest session. */
	const openFamilies = signal<ReadonlySet<string>>(new Set());
	/**
	 * Tern draws `el` rows with program stylesheets and the picker can open a popover: the list keeps each family
	 * folded onto its newest session, and the family's fork graph opens over it instead of unfolding into the list.
	 */
	const graphMode = computed(() => props.showOverlay !== undefined && nativeSupports("el") && nativeFeature("styles"));
	/** The fork graph of the selected session's family is open (Tern). */
	const graphOpen = signal(false);
	/** The graph row last clicked, by family root: Enter resumes it while its family's graph shows. */
	const graphPick = signal<{ root: string; path: string } | undefined>(undefined);
	const scope = signal<"folder" | "all">("folder");
	const global = signal<readonly SessionSelectorEntry[] | undefined>(undefined);
	const message = signal<{ kind: "loading" | "error" | "info"; text: string } | undefined>(undefined);
	const errorOpen = signal(false);
	const confirmDelete = signal<SessionSelectorEntry | undefined>(undefined);
	/** The delete question's highlighted answer in the terminal (`Yes` first). */
	const deleteAnswer = signal<"yes" | "no">("yes");
	const rename = signal<{ session: SessionSelectorEntry; line: LineState } | undefined>(undefined);
	const initialSearchText = line(props.initialQuery ?? "");
	const search = signal<LineState>({ text: initialSearchText, cursor: initialSearchText.length });
	const folderSessions = signal<readonly SessionSelectorEntry[]>(props.sessions);
	/** Prompt-history matches of `query` (scoped to folder unless `scope === "all"`). */
	const history = signal<
		{ query: string; scope: "folder" | "all"; excerpts: ReadonlyMap<string, string> } | undefined
	>(undefined);
	const semantic = signal<ReadonlyMap<string, SessionSemanticMatch> | undefined>(undefined);
	const semanticRunning = signal(false);
	let semanticAbort: AbortController | undefined;
	const abortSemantic = (): void => {
		semanticAbort?.abort();
		semanticAbort = undefined;
	};
	onCleanup(abortSemantic);
	const clearSemantic = (): void => {
		abortSemantic();
		semanticRunning.set(false);
		semantic.set(undefined);
	};
	let settleTimer: Timer | undefined;
	let fuzzyTimer: Timer | undefined;
	let settleCancelledForSelection = false;
	const cancelSettle = (): void => {
		clearTimeout(settleTimer);
		clearTimeout(fuzzyTimer);
		settleTimer = undefined;
		fuzzyTimer = undefined;
	};
	onCleanup(cancelSettle);
	let alive = true;
	onCleanup(() => {
		alive = false;
	});
	const pendingComplete: { folder?: Promise<unknown>; all?: Promise<unknown> } = {};
	/** Replace the listing; its new search plan needs its own fuzzy scan for the active query. */
	const adoptComplete = (
		complete: Promise<readonly SessionSelectorEntry[]> | undefined,
		listingScope: "folder" | "all",
	): void => {
		if (!complete) return;
		pendingComplete[listingScope] = complete;
		void complete
			?.then(
				sessions => {
					const target = listingScope === "folder" ? folderSessions : global;
					if (!alive || target.peek() === sessions) return;
					batch(() => {
						target.set(sessions);
						if (scope() !== listingScope) return;
						fuzzy.set(undefined);
						if (!settleCancelledForSelection && !semantic() && !semanticRunning()) scheduleSettle(query());
					});
				},
				() => {},
			)
			.finally(() => {
				if (pendingComplete[listingScope] === complete) pendingComplete[listingScope] = undefined;
			});
	};
	adoptComplete(props.completeSessions, "folder");

	const withEdits = (list: readonly SessionSelectorEntry[]): SessionSelectorEntry[] =>
		list
			.filter(session => !deleted().has(session.path))
			.map(session => {
				const title = titles().get(session.path);
				return title === undefined ? session : { ...session, title };
			});
	const all = structural(() => withEdits(scope() === "all" ? (global() ?? []) : folderSessions()));
	const showFolder = structural(() => scope() === "all");
	const pinnedFirst = (list: SessionSelectorEntry[]): SessionSelectorEntry[] => {
		if (!pins().size) return list;
		const pinned = list.filter(session => pins().has(session.id));
		return pinned.length > 0 ? [...pinned, ...list.filter(session => !pins().has(session.id))] : list;
	};
	const query = structural(() => search().text.trim());
	const folderIds = structural(() => new Set(folderSessions().map(session => session.id)));
	const matches = structural(() => (query() ? new SessionSearch(all(), query()) : undefined));
	const fuzzy = signal<{ search: SessionSearch<SessionSelectorEntry>; rows: SessionSelectorEntry[] } | undefined>(
		undefined,
	);
	const promptExcerpts = structural(() => {
		const found = history();
		return found?.query === query() ? found.excerpts : undefined;
	});
	/** Conversation trees of unfolded families, by root path, as {@link SessionSelectorProps.loadFamilyTree} read them. */
	const familyTrees = signal<ReadonlyMap<string, ConversationNode>>(new Map());
	/** The unsearched list with its automatic-fork families folded; a search lists every session on its own. */
	const families = structural(() =>
		query()
			? undefined
			: foldSessionFamilies(
					pinnedFirst(all()),
					graphMode() ? NO_FAMILIES : openFamilies(),
					session => pins().has(session.id),
					props.currentSessionPath,
					familyTrees(),
				),
	);
	/** An unfolded family's row as it reads folded: its title and `N branches · latest …`, by root path. */
	// Only build a full path index when a displayed fork row actually needs its parent's label.
	const byPath = structural(() => {
		let index: Map<string, SessionSelectorEntry> | undefined;
		const list = all();
		return (file: string): SessionSelectorEntry | undefined => {
			index ??= new Map(list.map(session => [session.path, session]));
			return index.get(file);
		};
	});
	const familyHeadings = structural(() => {
		const view = families();
		const out = new Map<string, { count: number; newest: SessionSelectorEntry }>();
		if (!view) return out;
		for (const [member, root] of view.familyOf) {
			const session = byPath()(member);
			if (!session) continue;
			const known = out.get(root);
			if (!known) out.set(root, { count: 1, newest: session });
			else {
				known.count++;
				if (session.modified > known.newest.modified) known.newest = session;
			}
		}
		return out;
	});
	const visible = structural(() => {
		const sem = semantic();
		if (sem) {
			const lookup = byPath();
			const ordered: SessionSelectorEntry[] = [];
			for (const hit of sem.values()) {
				const entry = lookup(hit.path);
				if (entry) ordered.push(entry);
			}
			return ordered;
		}
		const plan = matches();
		if (!plan) return families()?.rows ?? pinnedFirst(all());
		const late = fuzzy();
		return pinnedFirst(plan.rank(Array.from(promptExcerpts()?.keys() ?? []), late?.search === plan ? late.rows : []));
	});
	const windowed = (): boolean => props.windowed?.() === true;
	/** A terminal without the `window` feature shows `order` as the whole list: its window stays a prefix. */
	const nativeWindow = signal<NativeWindow>(
		{ at: 0, count: NATIVE_WINDOW_STEP },
		{ equals: (a, b) => a.at === b.at && a.count === b.count },
	);
	/** The window centred on rows `from … to - 1`, holding all of them. */
	const windowAround = (from: number, to: number): NativeWindow => {
		const count = Math.max(NATIVE_WINDOW_STEP, to - from);
		const at = Math.floor((from + to - count) / 2);
		return { at: Math.max(0, Math.min(visible().length - count, at)), count };
	};
	/** A fresh window holding row `index`. */
	const resetWindow = (index: number): void =>
		nativeWindow.set(
			windowed()
				? windowAround(index, index + 1)
				: { at: 0, count: Math.max(NATIVE_WINDOW_STEP, index + NATIVE_WINDOW_LOOKAHEAD + 1) },
		);
	/** Keeps row `index` (the selection) clear of the window's edges, unless an edge is the list's. */
	const ensureWindow = (index: number): void => {
		const { at, count } = nativeWindow.peek();
		if (!windowed()) {
			if (index >= count - NATIVE_WINDOW_LOOKAHEAD) {
				nativeWindow.set({
					at: 0,
					count: Math.max(count + NATIVE_WINDOW_STEP, index + NATIVE_WINDOW_LOOKAHEAD + 1),
				});
			}
			return;
		}
		const nearTop = at > 0 && index < at + NATIVE_WINDOW_LOOKAHEAD;
		const nearEnd = at + count < visible().length && index >= at + count - NATIVE_WINDOW_LOOKAHEAD;
		if (nearTop || nearEnd) nativeWindow.set(windowAround(index, index + 1));
	};
	const selectedPath = signal<string | null>(null);
	const pickCurrent = (): void => {
		const list = visible();
		const at = props.currentSessionPath ? list.findIndex(s => s.path === props.currentSessionPath) : -1;
		const index = at >= 0 ? at : 0;
		resetWindow(index);
		selectedPath.set(list[index]?.path ?? null);
	};
	pickCurrent();
	/** The selection, clamped onto a visible session. */
	const selectedIndex = computed(() => {
		const list = visible();
		const at = list.findIndex(s => s.path === selectedPath());
		return at >= 0 ? at : list.length > 0 ? 0 : -1;
	});
	const selected = (): SessionSelectorEntry | undefined => visible()[selectedIndex()];

	/** Run prompt-history lookup and short-label fuzzy search together once typing pauses, committing cleanly. */
	const runSettle = (trimmed: string, immediateHistory = false): void => {
		if (search().text.trim() !== trimmed) return;
		const plan = matches();
		if (!plan) return;
		const currentScope = scope();
		const matcher = props.historyMatcher;
		let nextHistory: { query: string; scope: "folder" | "all"; excerpts: ReadonlyMap<string, string> } | undefined;
		if (matcher && trimmed.length >= HISTORY_MERGE_MIN_QUERY) {
			const existing = history();
			const alreadyCovers =
				existing?.query === trimmed && (existing.scope === "all" || existing.scope === currentScope);
			if (!alreadyCovers) {
				const excerpts = matcher(trimmed, currentScope === "all" ? undefined : folderIds());
				if (excerpts.size) nextHistory = { query: trimmed, scope: currentScope, excerpts };
			}
		}
		// Fuzzy matches always rank after literal and history matches; skip when the window is already full.
		const { at, count } = nativeWindow.peek();
		const needFuzzy = !immediateHistory && plan.literalCount + (nextHistory?.excerpts.size ?? 0) < at + count;
		if (!needFuzzy) {
			if (nextHistory) history.set(nextHistory);
			return;
		}
		const scan = plan.fuzzyMatches();
		const firstUntil = performance.now() + FUZZY_SLICE_MS;
		let stepResult = scan.next();
		while (!stepResult.done && performance.now() < firstUntil) stepResult = scan.next();
		if (stepResult.done) {
			batch(() => {
				if (nextHistory) history.set(nextHistory);
				if (stepResult.value.length) fuzzy.set({ search: plan, rows: stepResult.value });
			});
			return;
		}
		// Publish history right at the debounce boundary; finish remaining fuzzy slices cooperatively.
		if (nextHistory) history.set(nextHistory);
		const step = (): void => {
			if (matches() !== plan) return;
			const until = performance.now() + FUZZY_SLICE_MS;
			do {
				const result = scan.next();
				if (result.done) {
					if (result.value.length) fuzzy.set({ search: plan, rows: result.value });
					return;
				}
			} while (performance.now() < until);
			fuzzyTimer = setTimeout(step, 0);
		};
		fuzzyTimer = setTimeout(step, 0);
	};

	const scheduleSettle = (text: string): void => {
		cancelSettle();
		const trimmed = text.trim();
		if (!trimmed) return;
		settleTimer = setTimeout(() => {
			settleTimer = undefined;
			runSettle(trimmed);
		}, HISTORY_MERGE_DEBOUNCE_MS);
	};

	const runSemanticSearch = async (): Promise<void> => {
		const searcher = props.semanticSearch;
		const q = query();
		if (!searcher || !q || confirmDelete() || rename()) return;
		cancelSettle();
		abortSemantic();
		const runScope = scope();
		const pending = pendingComplete[runScope];
		if (!pending && all().length === 0) {
			batch(() => {
				semantic.set(new Map());
				semanticRunning.set(false);
				errorOpen.set(false);
				message.set(undefined);
			});
			return;
		}
		const controller = new AbortController();
		semanticAbort = controller;
		batch(() => {
			semanticRunning.set(true);
			errorOpen.set(false);
			message.set({ kind: "loading", text: pending ? "Loading sessions…" : "Searching sessions…" });
		});
		try {
			if (pending) {
				await untilAborted(controller.signal, () => pending.catch(() => {}));
				if (controller.signal.aborted || !alive || query() !== q || scope() !== runScope) return;
				message.set({ kind: "loading", text: "Searching sessions…" });
			}
			const sessions = all();
			if (sessions.length === 0) {
				batch(() => {
					semantic.set(new Map());
					semanticRunning.set(false);
					errorOpen.set(false);
					message.set(undefined);
				});
				return;
			}
			const outcome = await searcher({
				query: q,
				sessions,
				scope: runScope,
				signal: controller.signal,
				onProgress: status => {
					if (!controller.signal.aborted && alive) {
						message.set({ kind: "loading", text: status });
					}
				},
			});
			if (controller.signal.aborted || !alive || query() !== q || scope() !== runScope) return;
			if (outcome.backend === "unavailable") {
				batch(() => {
					semanticRunning.set(false);
					showError(new Error(outcome.notice ?? "Semantic search is unavailable"));
				});
				if (!settleCancelledForSelection && !semantic() && query() === q && scope() === runScope) {
					scheduleSettle(q);
				}
				return;
			}
			const byPathMap = new Map(outcome.hits.map(hit => [hit.path, hit]));
			batch(() => {
				semanticRunning.set(false);
				semantic.set(byPathMap);
				message.set(outcome.notice ? { kind: "info", text: outcome.notice } : undefined);
				resetWindow(0);
				selectedPath.set(outcome.hits[0]?.path ?? null);
			});
		} catch (err) {
			if (controller.signal.aborted || !alive) return;
			batch(() => {
				semanticRunning.set(false);
				showError(err);
			});
			if (!settleCancelledForSelection && !semantic() && query() === q && scope() === runScope) {
				scheduleSettle(q);
			}
		} finally {
			if (semanticAbort === controller) semanticAbort = undefined;
		}
	};

	const initialTrimmed = initialSearchText.trim();
	if (props.autoSemanticSearch && initialTrimmed && props.semanticSearch) {
		void runSemanticSearch();
	} else if (initialTrimmed) {
		scheduleSettle(initialSearchText);
	}

	const selectAt = (index: number): void => {
		const target = visible()[index];
		if (!target || target.path === selectedPath()) return;
		// The user picked a row: a late history/fuzzy merge must not reorder the list under it.
		settleCancelledForSelection = true;
		cancelSettle();
		ensureWindow(index);
		selectedPath.set(target.path);
	};
	const move = (delta: number): void => {
		const list = visible();
		if (list.length === 0) return;
		selectAt(Math.max(0, Math.min(list.length - 1, selectedIndex() + delta)));
	};
	const terminalRows = (): number => read(props.terminalRows) ?? 40;
	/** Rows the session list may take: the frame, the search field, the hints and one spare row come off the terminal. */
	const lineBudget = (): number => Math.max(8, terminalRows() - 8);
	const pageSize = (): number => Math.max(2, Math.floor(lineBudget() / 4));

	const setQuery = (line: LineState): void => {
		const before = !!query();
		const changed = line.text !== search().text;
		batch(() => {
			search.set(line);
			if (!changed) return;
			const wasSemanticRunning = semanticRunning.peek();
			clearSemantic();
			if (message()?.kind !== "loading" || wasSemanticRunning) message.set(undefined);
			settleCancelledForSelection = false;
			fuzzy.set(undefined);
			resetWindow(0);
			scheduleSettle(line.text);
			// Follow the best result as more matches arrive, unless the user picks a row.
			if (line.text.trim()) selectedPath.set(null);
			else if (before) pickCurrent();
		});
	};
	const resume = (): void => {
		const pick = graphShown() ? graphPick() : undefined;
		const picked = pick?.root === graphRoot() ? all().find(row => row.path === pick?.path) : undefined;
		const session = picked ?? selected();
		if (session) props.onSelect(session);
	};
	const requestDelete = (): void => {
		const session = selected();
		if (!session || !props.onDelete) return;
		batch(() => {
			deleteAnswer.set("yes");
			confirmDelete.set(session);
		});
	};
	const doDelete = async (): Promise<void> => {
		const session = confirmDelete();
		if (!session || !props.onDelete) return;
		confirmDelete.set(undefined);
		message.set(undefined);
		try {
			if (await props.onDelete(session)) {
				const index = selectedIndex();
				batch(() => {
					deleted.set(new Set([...deleted(), session.path]));
					const list = visible();
					selectedPath.set(list[Math.min(index, list.length - 1)]?.path ?? null);
				});
			}
		} catch (err) {
			showError(err);
		}
	};
	/** Whether the selected session's family shows its forks: its graph (Tern) or its unfolded tree. */
	const familyShown = (root: string): boolean => (graphMode() ? graphOpen() : openFamilies().has(root));
	/**
	 * Opens or closes the fork graph of the selected session's family (Tern), else unfolds the family into its
	 * fork tree in the list, or folds it back onto its newest session.
	 */
	const toggleFamily = (): void => {
		const view = families();
		const session = selected();
		const root = session && view?.familyOf.get(session.path);
		if (!view || !root) return;
		if (graphMode()) {
			batch(() => {
				graphOpen.set(!graphOpen());
				graphPick.set(undefined);
			});
			return;
		}
		const open = new Set(openFamilies());
		batch(() => {
			if (open.delete(root)) {
				openFamilies.set(open);
				// Stay on the session while it is still listed (pinned, or the family's row); else land on the row
				// the family folded onto, not a pinned member above it.
				const view = families();
				const shown = visible().some(row => row.path === session.path)
					? -1
					: visible().findIndex(row => view?.folded.has(row.path) && view.familyOf.get(row.path) === root);
				if (shown >= 0) {
					ensureWindow(shown);
					selectedPath.set(visible()[shown]!.path);
				}
			} else {
				openFamilies.set(open.add(root));
				ensureWindow(selectedIndex());
			}
		});
	};
	const showError = (err: unknown): void => {
		const msg = err instanceof Error ? err.message : String(err);
		batch(() => {
			message.set({ kind: "error", text: `Error: ${truncate(line(msg), 180)}` });
			errorOpen.set(true);
		});
	};
	const requestRename = (): void => {
		const session = selected();
		if (!session || !props.onRename || confirmDelete() || rename()) return;
		const title = session.title ?? "";
		rename.set({ session, line: { text: title, cursor: title.length } });
	};
	const submitRename = async (): Promise<void> => {
		const dialog = rename();
		if (!dialog || !props.onRename) return;
		const value = dialog.line.text.trim();
		if (!value) return;
		const title = await props.onRename(dialog.session, value);
		batch(() => {
			if (title !== undefined) titles.set(new Map(titles()).set(dialog.session.path, title));
			rename.set(undefined);
		});
	};
	const setPinned = async (pinned?: boolean): Promise<void> => {
		const session = selected();
		if (!session || !props.onSetPinned) return;
		const next = pinned ?? !pins().has(session.id);
		// Pin on a pinned session (unpin on an unpinned one) is a no-op, not a toggle.
		if (next === pins().has(session.id)) return;
		// A pin that could not be stored keeps the order and says why.
		try {
			await props.onSetPinned(session, next);
		} catch (err) {
			showError(err);
			return;
		}
		const updated = new Set(pins());
		if (next) updated.add(session.id);
		else updated.delete(session.id);
		pins.set(updated);
	};
	const switchScope = (next: "folder" | "all"): void => {
		const prevSelected = selected()?.path;
		cancelSettle();
		settleCancelledForSelection = false;
		batch(() => {
			scope.set(next);
			clearSemantic();
			if (message()?.kind !== "error") message.set(undefined);
			fuzzy.set(undefined);
			const activeQuery = query();
			if (activeQuery && next === "all") runSettle(activeQuery, true);
			const list = visible();
			const at = prevSelected ? list.findIndex(row => row.path === prevSelected) : -1;
			if (at >= 0) {
				resetWindow(at);
				selectedPath.set(prevSelected!);
			} else if (activeQuery) {
				resetWindow(0);
				selectedPath.set(null);
			} else {
				pickCurrent();
			}
			if (activeQuery) scheduleSettle(activeQuery);
		});
	};
	let toggling = false;
	const toggleScope = async (): Promise<void> => {
		if (toggling || confirmDelete() || rename()) return;
		if (scope() === "all") {
			switchScope("folder");
			return;
		}
		if (!global()) {
			if (!props.loadAllSessions) return;
			toggling = true;
			abortSemantic();
			semanticRunning.set(false);
			message.set({ kind: "loading", text: "Loading all projects…" });
			try {
				const listing = await props.loadAllSessions();
				if (!alive) {
					// The picker is gone, but its completion promise must still
					// consume a late rejection.
					void listing.complete?.catch(() => {});
					return;
				}
				global.set(listing.sessions);
				adoptComplete(listing.complete, "all");
				message.set(undefined);
			} catch (err) {
				toggling = false;
				if (alive) showError(err);
				return;
			}
			toggling = false;
		}
		switchScope("all");
	};

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release" || props.locked?.()) return true;
		errorOpen.set(false);
		const dialog = rename();
		const keybindings = getKeybindings();
		if (graphShown()) {
			onGraphKey(key);
			return true;
		}
		if (dialog) {
			if (matchesSelectCancel(key, keybindings)) rename.set(undefined);
			else if (keybindings.matches(key, "tui.input.submit")) void submitRename();
			else {
				const next = editLine(dialog.line, key);
				if (next) rename.set({ ...dialog, line: next });
			}
			return true;
		}
		if (confirmDelete()) {
			if (matchesSelectCancel(key, keybindings)) confirmDelete.set(undefined);
			else if (keybindings.matches(key, "tui.select.confirm")) {
				if (deleteAnswer() === "yes") void doDelete();
				else confirmDelete.set(undefined);
			} else {
				const id = selectKeyId(key, keybindings);
				if (id === "up" || id === "down") deleteAnswer.set(deleteAnswer() === "yes" ? "no" : "yes");
			}
			return true;
		}
		// A delete key that also deletes backward in the query (Backspace, Ctrl+W, Ctrl+U by
		// default) edits a typed query; it deletes the session once the query is empty.
		if (
			keybindings.matches(key, "app.session.delete") &&
			(search().text.length === 0 || !SEARCH_BACKWARD_DELETE.some(action => keybindings.matches(key, action)))
		) {
			requestDelete();
			return true;
		}
		if (keybindings.matches(key, "app.session.pin")) {
			void setPinned(true);
			return true;
		}
		if (keybindings.matches(key, "app.session.unpin")) {
			void setPinned(false);
			return true;
		}
		if (keybindings.matches(key, "app.session.family")) {
			toggleFamily();
			return true;
		}
		if (props.semanticSearch && query() && keybindings.matches(key, "app.session.semanticSearch")) {
			void runSemanticSearch();
			return true;
		}
		if (matchesAppInterrupt(key, keybindings)) {
			props.onCancel();
			return true;
		}
		switch (selectKeyId(key, keybindings)) {
			case "f2":
				requestRename();
				return true;
			case "up":
				move(-1);
				return true;
			case "down":
				move(1);
				return true;
			case "pageUp":
				move(-pageSize());
				return true;
			case "pageDown":
				move(pageSize());
				return true;
			// The query keeps Ctrl+A / Ctrl+E for its caret; Home and End move through the results.
			case "home":
				// Back at the top, a fresh window: drop the rows an End or a long scroll grew it to.
				batch(() => {
					resetWindow(0);
					selectAt(0);
				});
				return true;
			case "end":
				selectAt(visible().length - 1);
				return true;
			case "enter":
				resume();
				return true;
			case "ctrl+c":
				(props.onExit ?? props.onCancel)();
				return true;
			case "tab":
				if (props.loadAllSessions) void toggleScope();
				return true;
		}
		const next = editLine(search(), key);
		if (next) setQuery(next);
		return true;
	};

	const parentLabel = (file: string): string => {
		const parent = byPath()(file);
		return parent ? sessionLabel(parent) : (file.split("/").pop() ?? file).replace(/\.jsonl$/, "");
	};
	const highlightSpans = (text: string, ranges: readonly [number, number][]): TspSpan[] => {
		const spans: TspSpan[] = [];
		let pos = 0;
		for (const [start, end] of ranges) {
			if (start > pos) spans.push({ t: text.slice(pos, start) });
			spans.push({ t: text.slice(start, end), s: "accent strong" });
			pos = end;
		}
		if (pos < text.length) spans.push({ t: text.slice(pos) });
		return spans;
	};
	/** Lazily computes and caches each row's matching passage for the current query + history wave. */
	const passageFor = structural(() => {
		const sem = semantic();
		if (sem) {
			const plan = matches();
			const tokens = plan?.tokens ?? [];
			return (row: SessionSelectorEntry, _label?: string): Passage | undefined => {
				const hit = sem.get(row.path);
				if (!hit) return undefined;
				const parts: string[] = [];
				const cleanReason = hit.reason ? line(hit.reason) : "";
				if (cleanReason) parts.push(cleanReason);
				const cleanExcerpt = hit.excerpt ? line(hit.excerpt) : "";
				if (cleanExcerpt && !parts.includes(cleanExcerpt)) parts.push(cleanExcerpt);
				const combined = parts.join(" · ").trim();
				if (!combined) return undefined;
				const text = truncateToWidth(combined, TRUNCATE_LENGTHS.LINE);
				const ranges = tokens.length > 0 ? tokenHits(text, tokens) : [];
				const spans = highlightSpans(text, ranges);
				return { text, spans, hits: ranges };
			};
		}
		const plan = matches();
		const q = query();
		if (!plan || SINGLE_ASCII.test(q))
			return (_row: SessionSelectorEntry, _label?: string): Passage | undefined => undefined;
		const excerpts = promptExcerpts();
		const words = excerpts?.size ? wordQuery(q) : undefined;
		const cache = new Map<string, Passage | null>();
		return (row: SessionSelectorEntry, label?: string): Passage | undefined => {
			const cached = cache.get(row.path);
			if (cached !== undefined) return cached ?? undefined;
			const prompt = excerpts?.get(row.id);
			let source = prompt ?? row.allMessagesText;
			let hit = firstLiteralHit(source, plan.tokens);
			if (!hit && prompt) hit = words?.locate(source);
			if (!hit && row.firstMessage && !source.startsWith(row.firstMessage)) {
				source = row.firstMessage;
				hit = firstLiteralHit(source, plan.tokens);
			}
			if (!hit) {
				cache.set(row.path, null);
				return undefined;
			}
			if (!prompt && row.firstMessage && source.startsWith(row.firstMessage)) {
				const boundary = row.firstMessage.length;
				if (hit.start >= boundary) {
					source = source.slice(boundary);
					hit = { start: hit.start - boundary, end: hit.end - boundary };
				} else if (hit.end <= boundary) {
					source = row.firstMessage;
				}
			}
			// Keep short prompts intact; for long passages, leave room for the hit on a phone.
			const text = sanitizeText(
				source.length <= TRUNCATE_LENGTHS.LINE ? flattenLine(source) : excerptAround(source, hit, 20),
			);
			const rowLabel = label ?? truncateToWidth(sessionLabel(row), TRUNCATE_LENGTHS.LINE);
			if (text === rowLabel) {
				cache.set(row.path, null);
				return undefined;
			}
			const ranges = tokenHits(text, plan.tokens);
			if (!ranges.length && words) {
				const normalized = words.locate(text);
				if (normalized) ranges.push([normalized.start, normalized.end]);
			}
			const spans = highlightSpans(text, ranges);
			const passage: Passage = { text, spans, hits: ranges };
			cache.set(row.path, passage);
			return passage;
		};
	});
	/**
	 * A fork's or family member's last prompt and the start of its reply, the detail line outside a search:
	 * its title repeats its parent's, and sibling branches differ there. A retry asks its parent's last prompt
	 * again, so only its reply tells them apart: it leads alone, the prompt dropped where narrow rows cut it.
	 */
	const exchangePassage = (session: SessionSelectorEntry): Passage | undefined => {
		if (!session.lastPrompt) return undefined;
		if (session.parentSessionPath === undefined && !families()?.familyOf.has(session.path)) return undefined;
		const reply = session.lastReply ? sanitizeText(session.lastReply) : undefined;
		const parent = session.parentSessionPath === undefined ? undefined : byPath()(session.parentSessionPath);
		if (reply && parent?.lastPrompt === session.lastPrompt) {
			const text = `${EXCHANGE_SEPARATOR.trimStart()}${reply}`;
			return { text, hits: [], spans: [{ t: EXCHANGE_SEPARATOR.trimStart(), s: "dim" }, { t: reply }] };
		}
		const prompt = sanitizeText(session.lastPrompt);
		if (!reply) return { text: prompt, hits: [], spans: [{ t: prompt }] };
		return {
			text: `${prompt}${EXCHANGE_SEPARATOR}${reply}`,
			hits: [],
			spans: [{ t: prompt }, { t: EXCHANGE_SEPARATOR, s: "dim" }, { t: reply, s: "dim" }],
		};
	};
	const leafText = (row: FamilyTreeLeafRow): { name: string; detail: string } =>
		conversationLeafText(row.leaf, row.siblings, row.copies);
	/** The first row of each unfolded family in the list, which carries the family's heading. */
	const familyFirstRows = structural(() => {
		const view = families();
		const out = new Set<string>();
		if (!view) return out;
		let previous: string | undefined;
		for (const row of view.rows) {
			const root = view.shapes.has(row.path) ? view.familyOf.get(row.path) : undefined;
			if (root !== undefined && root !== previous) out.add(row.path);
			previous = root;
		}
		return out;
	});
	/** The window over the list as it is now: a list that shrank under it (deletes) slides it back. */
	const slice = structural(() => {
		const list = visible();
		const { at, count } = nativeWindow();
		const from = Math.min(at, Math.max(0, list.length - count));
		return { at: from, rows: list.slice(from, from + count) };
	});
	const nativeRows = structural(() => slice().rows);
	const items = structural<TspPickerItem[]>(() => {
		const at = now();
		const withFolder = showFolder();
		const pinned = pins();
		const lookupPassage = passageFor();
		const view = families();
		const sem = semantic();
		return nativeRows().map(session => {
			const tree = view?.treeRows.get(session.path);
			const leaf = tree ? leafText(tree) : undefined;
			const label = truncateToWidth(leaf?.name ?? sessionLabel(session), TRUNCATE_LENGTHS.LINE);
			const hidden = view?.folded.get(session.path);
			const passage =
				lookupPassage(session, label) ??
				(leaf
					? leaf.detail
						? { text: leaf.detail, hits: [], spans: [{ t: leaf.detail }] }
						: undefined
					: hidden
						? familyPassage(session, hidden, at)
						: exchangePassage(session));
			const folder = withFolder ? folderSpans(sessionFolder(session)) : undefined;
			const detail =
				folder && passage
					? [...folder, { t: FOLDER_SEPARATOR, s: "dim" }, ...passage.spans]
					: (folder ?? passage?.spans);
			const badges: NonNullable<TspPickerItem["badges"]>[number][] = [];
			if (session.path === props.currentSessionPath) badges.push({ text: "Current", tone: "accent" });
			if (pinned.has(session.id)) badges.push({ text: "Pinned" });
			if (session.status === "interrupted") badges.push({ text: "Interrupted", tone: "warning" });
			if (session.status === "error") badges.push({ text: "Error", tone: "error" });
			if (session.status === "aborted") badges.push({ text: "Aborted", tone: "muted" });
			// A folded family's row stands for the family, not the fork it resumes.
			if (session.parentSessionPath && !hidden)
				badges.push({
					text: FORK_BADGES[session.forkTrigger ?? "fork"],
					title: `Forked from “${parentLabel(session.parentSessionPath)}”`,
				});
			const shape = view?.shapes.get(session.path);
			const semHit = sem?.get(session.path);
			if (semHit) badges.push({ text: formatMatchScore(semHit), tone: "accent" });
			return {
				id: session.path,
				label,
				...(detail ? { detail } : {}),
				...(badges.length ? { badges } : {}),
				...(shape
					? { depth: shape.depth, ...(shape.parent ? { open: true } : {}) }
					: hidden
						? { open: false }
						: {}),
				facts: {
					when: pickerAge(session.modified.getTime(), at),
					...(session.size > 0 ? { size: formatBytes(session.size) } : {}),
					...(session.model ? { model: session.model } : {}),
				},
				title: [
					session.cwd ? shortenPath(session.cwd) : "",
					pickerDate(session.modified.getTime()),
					session.size > 0 ? formatBytes(session.size) : "",
				]
					.filter(Boolean)
					.join(" · "),
			};
		});
	});
	/** The family whose graph shows (Tern): the selected session's, while the graph is open. */
	const graphRoot = structural((): string | undefined => {
		if (!graphMode() || !graphOpen()) return undefined;
		const focus = selected();
		return focus ? families()?.familyOf.get(focus.path) : undefined;
	});
	/** The fork graph's rows (Tern): the family of {@link graphRoot} unfolded, top to bottom. */
	const graphRows = structural((): SessionGraphRow[] | undefined => {
		const root = graphRoot();
		if (root === undefined) return undefined;
		// The graph shows the whole family, pinned members in it.
		const view = foldSessionFamilies(
			pinnedFirst(all()),
			new Set([root]),
			() => false,
			props.currentSessionPath,
			familyTrees(),
		);
		const at = now();
		return view.rows.flatMap((row): SessionGraphRow[] => {
			const shape = view.shapes.get(row.path);
			if (!shape || view.familyOf.get(row.path) !== root) return [];
			const badge =
				row.forkTrigger && row.parentSessionPath !== undefined ? { badge: FORK_BADGES[row.forkTrigger] } : {};
			const session = {
				id: row.id,
				path: row.path,
				shape,
				...badge,
				age: pickerAge(row.modified.getTime(), at),
				current: row.path === props.currentSessionPath,
			};
			const tree = view.treeRows.get(row.path);
			if (!tree) {
				// The session tree, until the family's conversation tree is read: each row's own last exchange.
				const parent = row.parentSessionPath === undefined ? undefined : byPath()(row.parentSessionPath);
				const prompt = row.lastPrompt && parent?.lastPrompt !== row.lastPrompt ? line(row.lastPrompt) : undefined;
				const reply = row.lastReply ? `→ ${line(row.lastReply)}` : undefined;
				const detail = [prompt, reply].filter(Boolean).join(" ");
				return [
					{
						...session,
						title: truncateToWidth(sessionLabel(row), TRUNCATE_LENGTHS.LINE),
						...(detail ? { detail } : {}),
					},
				];
			}
			const leaf = leafText(tree);
			return [
				...tree.splits.map(({ split, shape: splitShape }, index): SessionGraphRow => {
					const text = conversationSplitText(split);
					return {
						id: `${row.id}:split${index}`,
						path: `${row.path}#split${index}`,
						split: true,
						shape: splitShape,
						title: text.label,
						...(text.detail ? { detail: text.detail } : {}),
						age: "",
						current: false,
					};
				}),
				{ ...session, title: truncateToWidth(leaf.name, TRUNCATE_LENGTHS.LINE), detail: leaf.detail },
			];
		});
	});
	/**
	 * Reads the conversation trees of the families now unfolded (the list's, or the graph's family in Tern), again
	 * when a family gains members; until one arrives its rows show the session tree.
	 */
	/** The member set last requested per family root: only that request's tree is kept. */
	const latestTrees = new Map<string, string>();
	effect(() => {
		const load = props.loadFamilyTree;
		const view = families();
		// A native list without the graph draws no split rows: it keeps the session tree.
		const roots = graphMode() ? [graphRoot()] : nativeRendering() ? [] : [...openFamilies()];
		if (!load || !view) return;
		untrack(() => {
			for (const root of roots) {
				if (root === undefined) continue;
				const created = (session: SessionSelectorEntry): number =>
					session.path === root ? -Infinity : (session.created ?? session.modified).getTime();
				const paths = [...view.familyOf]
					.filter(([, family]) => family === root)
					.flatMap(([path]) => byPath()(path) ?? [])
					.sort((a, b) => created(a) - created(b))
					.map(member => member.path);
				const key = paths.join("\0");
				if (latestTrees.get(root) === key) continue;
				latestTrees.set(root, key);
				load(paths).then(
					tree => {
						// A family that changed meanwhile has a newer request in flight; this tree would not cover it.
						if (tree && latestTrees.get(root) === key)
							familyTrees.set(new Map(familyTrees.peek()).set(root, tree));
					},
					err => logger.debug("Family tree unavailable", { root, error: String(err) }),
				);
			}
		});
	});
	const graphShown = computed(() => graphRoot() !== undefined);
	/** The graph row drawn selected: the one last picked in this family, else the family's row in the list. */
	const graphSelected = (): string | undefined => {
		const pick = graphPick();
		return pick?.root === graphRoot() ? pick?.path : selected()?.path;
	};
	const closeGraph = (): void =>
		batch(() => {
			graphOpen.set(false);
			graphPick.set(undefined);
		});
	/** Keys of the graph view: ↑/↓ walk the family's sessions, Enter resumes one, Esc or the toggle goes back. */
	const onGraphKey = (key: KeyEvent): void => {
		const keybindings = getKeybindings();
		if (keybindings.matches(key, "app.session.family") || matchesAppInterrupt(key, keybindings)) {
			closeGraph();
			return;
		}
		const id = selectKeyId(key, keybindings);
		if (id === "enter") resume();
		else if (id === "ctrl+c") (props.onExit ?? props.onCancel)();
		else if (id === "up" || id === "down") {
			const rows = (graphRows() ?? []).filter(row => !row.split);
			const root = graphRoot();
			if (!rows.length || root === undefined) return;
			const at = rows.findIndex(row => row.path === graphSelected());
			const next = Math.max(0, Math.min(rows.length - 1, at + (id === "up" ? -1 : 1)));
			graphPick.set({ root, path: rows[next]!.path });
		}
	};
	/**
	 * The fork graph of the selected session's family, a popover over the picker (Tern). The picker keeps the
	 * keyboard: its key handler walks the graph while it shows.
	 */
	const graphView = (): JSXNode => (
		<overlay
			key="session-forks"
			anchor="center"
			size="lg"
			modal
			role="omp.overlay.sessions.graph"
			head={() => {
				const focus = selected();
				return focus ? `Forks of “${sessionLabel(focus)}”` : "Forks";
			}}
			actions={{ outside: "back" }}
			onAction={act => {
				if (act === "back") closeGraph();
				else if (act === "resume" && !props.locked?.()) resume();
			}}
		>
			<SessionGraph
				rows={() => graphRows() ?? []}
				selected={graphSelected}
				onPick={(path, activate) => {
					const root = graphRoot();
					if (props.locked?.() || root === undefined) return;
					graphPick.set({ root, path });
					if (activate) resume();
				}}
			/>
			<row key="graph-actions" gap="sm" justify="end">
				<ActionButton id="back" label="Back" keys={actionKbd("app.session.family", "alt+e")} />
				<ActionButton id="resume" label="Resume" keys={confirmKbd()} tone="accent" />
			</row>
		</overlay>
	);
	// The graph's popover lives in the shell's overlay stack, opened and closed as the graph shows.
	let popover: OverlayHandle | undefined;
	const dropPopover = (): void => {
		const open = popover;
		popover = undefined;
		open?.close();
	};
	effect(() => {
		const shown = graphShown();
		untrack(() => {
			if (!shown) dropPopover();
			else
				popover ??= props.showOverlay?.(graphView, {
					focus: false,
					onClose: () => {
						popover = undefined;
						closeGraph();
					},
				});
		});
	});
	onCleanup(dropPopover);
	/**
	 * A folded family's detail: how many branches it holds and when the newest moved (`6 branches · latest 1m
	 * ago`). The row stands for the family; Enter resumes that newest branch.
	 */
	const familyPassage = (session: SessionSelectorEntry, hidden: number, at: number): Passage => {
		// The row may stand for an older member (the current session): `latest` is the family's newest.
		const root = families()?.familyOf.get(session.path);
		const newest = (root === undefined ? undefined : familyHeadings().get(root)?.newest) ?? session;
		const age = pickerAge(newest.modified.getTime(), at);
		const text = `${hidden + 1} branches · latest ${age === "now" ? "just now" : `${age} ago`}`;
		return { text, hits: [], spans: [{ t: text }] };
	};
	const order = structural(() => nativeRows().map(row => row.path));
	const hits = structural((): Record<string, [number, number][]> | undefined => {
		const tokens = matches()?.tokens;
		if (!tokens) return undefined;
		let out: Record<string, [number, number][]> | undefined;
		for (const item of items()) {
			if (typeof item.label !== "string") continue;
			const ranges = tokenHits(item.label, tokens);
			if (ranges.length) (out ??= {})[item.id] = ranges;
		}
		return out;
	});
	/** The family toggle's name for the family rooted at `root`. */
	const familyLabel = (root: string): string =>
		graphMode() ? (familyShown(root) ? "Hide graph" : "Show graph") : familyShown(root) ? "Fold forks" : "Show forks";
	const actions = (): TspPickerAction[] => {
		const out = [pickerAction("resume", "Resume", confirmKbd(), { primary: true })];
		const [deleteKey] = getKeybindings().keysFor("app.session.delete");
		if (props.onDelete && deleteKey) out.push(pickerAction("delete", "Delete", kbdOf(deleteKey)));
		if (props.onRename) out.push(pickerAction("rename", "Rename", "f2"));
		const session = selected();
		if (props.onSetPinned && session) {
			const pinned = pins().has(session.id);
			out.push(
				pickerAction(
					"pin",
					pinned ? "Unpin" : "Pin",
					pinned ? actionKbd("app.session.unpin", "alt+shift+k") : actionKbd("app.session.pin", "alt+k"),
				),
			);
		}
		const root = session && families()?.familyOf.get(session.path);
		if (root) out.push(pickerAction("family", familyLabel(root), actionKbd("app.session.family", "alt+e")));
		if (props.semanticSearch && query()) {
			out.push(
				pickerAction(
					"semantic-search",
					semanticRunning() ? "Searching…" : "Semantic search",
					actionKbd("app.session.semanticSearch", "alt+s"),
				),
			);
		}
		if (props.loadAllSessions)
			out.push(pickerAction("scope", scope() === "all" ? "This folder" : "All projects", "tab"));
		out.push(pickerAction("close", "Close", interruptKbd(), { end: true }));
		return out;
	};
	const folder = props.scopeLabel ?? props.projectName;
	const placeholder = (): string =>
		message()?.kind === "loading" || scope() === "all"
			? "Search all sessions…"
			: folder
				? `Search sessions in ${folder}…`
				: "Search sessions…";
	const state = (): "ready" | "loading" | "error" =>
		message()?.kind === "loading" ? "loading" : errorOpen() && message()?.kind === "error" ? "error" : "ready";
	/** The key hints under the list, naming only what this picker can do. */
	const hints = (): string => {
		const keybindings = getKeybindings();
		const parts: string[] = [];
		const deleteKeys = props.onDelete ? keybindings.keysFor("app.session.delete") : [];
		if (deleteKeys.length > 0) parts.push(`${formatKeyHints(deleteKeys)} delete`);
		if (props.onRename) parts.push(`${formatKeyHint("f2")} rename`);
		if (props.onSetPinned) {
			const session = selected();
			const pinned = session !== undefined && pins().has(session.id);
			const [pinKey] = keybindings.keysFor(pinned ? "app.session.unpin" : "app.session.pin");
			if (pinKey) parts.push(`${formatKeyHint(pinKey)} ${pinned ? "unpin" : "pin"}`);
		}
		const focused = selected();
		const root = focused && families()?.familyOf.get(focused.path);
		const [familyKey] = keybindings.keysFor("app.session.family");
		if (root && familyKey) parts.push(`${formatKeyHint(familyKey)} ${familyLabel(root).toLowerCase()}`);
		const [semanticKey] = props.semanticSearch ? keybindings.keysFor("app.session.semanticSearch") : [];
		if (semanticKey) parts.push(`${formatKeyHint(semanticKey)} semantic search`);
		parts.push(`${formatKeyHint("enter")} select`);
		parts.push(`${formatKeyHint("tab")} ${scope() === "all" ? "current folder" : "all projects"}`);
		parts.push(`${formatKeyHint(appInterruptKeys(keybindings)[0] ?? "escape")} cancel`);
		return `[${parts.join(" · ")}]`;
	};
	const term = (): SessionsLookTerm => {
		const at = now();
		const lookupPassage = passageFor();
		const withFolder = showFolder();
		const choice = confirmDelete();
		const dialog = rename();
		const pinned = pins();
		const view = families();
		const sem = semantic();
		const baseTitle =
			props.title ??
			`Resume Session (${props.scopeLabel ?? (scope() === "all" ? "all projects" : "current folder")})`;
		return {
			look: "omp.sessions",
			title: `${props.title ?? "Resume Session"} (${props.scopeLabel ?? (scope() === "all" ? "all projects" : "current folder")})${sem ? " · semantic" : ""}`,
			field: search(),
			sessions: visible(),
			tokens: matches()?.tokens ?? [],
			describe: session => {
				const hidden = view?.folded.get(session.path);
				const shape = view?.shapes.get(session.path);
				// In an unfolded family's conversation tree every member shares the family's title: a leaf goes by
				// its branch, under the splits it leads out of.
				const tree = view?.treeRows.get(session.path);
				const leaf = tree ? leafText(tree) : undefined;
				const title = replaceTabs(leaf?.name ?? sessionLabel(session));
				const passage =
					lookupPassage(session, title) ??
					(leaf
						? leaf.detail
							? { text: leaf.detail, hits: [], spans: [] }
							: undefined
						: hidden
							? familyPassage(session, hidden, at)
							: exchangePassage(session));
				const rootPath = familyFirstRows().has(session.path) ? view?.familyOf.get(session.path) : undefined;
				const root = rootPath === undefined ? undefined : byPath()(rootPath);
				const members = rootPath === undefined ? undefined : familyHeadings().get(rootPath);
				const folder = withFolder ? sessionFolder(session) : "";
				// The passage follows the folder, its hits moved along with it.
				const shift = folder && passage ? folder.length + FOLDER_SEPARATOR.length : 0;
				const semHit = sem?.get(session.path);
				return {
					id: session.path,
					title,
					detail:
						folder && passage ? `${folder}${FOLDER_SEPARATOR}${passage.text}` : folder || (passage?.text ?? ""),
					detailHits: passage?.hits.map(([from, to]) => [from + shift, to + shift] as const) ?? [],
					age: pickerAge(session.modified.getTime(), at),
					// An imported session's size is unknown (0), not empty.
					size: session.size > 0 ? formatBytes(session.size) : "",
					current: session.path === props.currentSessionPath,
					pinned: pinned.has(session.id),
					matchScore: semHit ? formatMatchScore(semHit) : undefined,
					status: session.status,
					model: session.model ?? "",
					fork:
						session.parentSessionPath === undefined || hidden
							? undefined
							: FORK_BADGES[session.forkTrigger ?? "fork"],
					shape,
					...(root && members
						? {
								heading: {
									title: replaceTabs(sessionLabel(root)),
									detail: familyPassage(session, members.count - 1, at).text,
								},
							}
						: {}),
					...(tree?.splits.length
						? {
								splits: tree.splits.map(({ split, shape: splitShape }) => ({
									shape: splitShape,
									...conversationSplitText(split),
								})),
							}
						: {}),
				};
			},
			message: message(),
			...(choice ? { confirm: { name: sessionLabel(choice), answer: deleteAnswer() } } : {}),
			...(dialog ? { rename: dialog.line } : {}),
			empty: sem
				? "No semantic matches"
				: query() || showFolder()
					? "No matching sessions"
					: `No sessions in current folder. Press ${formatKeyHint("tab")} to view all.`,
			hints: hints(),
			budget: lineBudget(),
			...(props.fillHeight ? { fill: terminalRows() } : {}),
		};
	};

	const handleAction = (act: string): void => {
		if (props.locked?.()) return;
		errorOpen.set(false);
		const choice = confirmDelete();
		if (act === "delete-confirm") void doDelete();
		else if (act === "cancel") {
			if (choice) confirmDelete.set(undefined);
			else rename.set(undefined);
		} else if (act === "close") {
			if (choice) confirmDelete.set(undefined);
			else if (rename()) rename.set(undefined);
			else props.onCancel();
		} else if (choice || rename()) return;
		else if (act === "resume") resume();
		else if (act === "delete") requestDelete();
		else if (act === "rename") requestRename();
		else if (act === "pin") void setPinned();
		else if (act === "family") toggleFamily();
		else if (act === "scope") {
			if (props.loadAllSessions) void toggleScope();
		} else if (act === "clear") setQuery({ text: "", cursor: 0 });
		else if (act === "semantic-search") void runSemanticSearch();
	};

	/** While renaming, the sheet gives way to the session card holding the rename form. */
	const renameCard = (): JSXNode => {
		const hint = (keys: string[][], label: string): JSXNode => (
			<row align="center" gap="xs">
				{keys.map(k => (
					<kbd keys={k} />
				))}
				<text spans={[{ t: label, s: "muted" }]} />
			</row>
		);
		return (
			<card
				head={props.title ?? (props.scopeLabel ? `Resume Session (${props.scopeLabel})` : "Resume Session")}
				role="omp.overlay.sessions"
				term={term}
				onKey={onKey}
			>
				{props.scopeLabel === undefined && props.loadAllSessions && (
					<tabs
						key="scope"
						items={[
							{ id: "folder", label: "Current folder" },
							{ id: "all", label: "All projects" },
						]}
						active={scope}
					/>
				)}
				<card head="Rename Session" role="omp.overlay">
					<col gap="sm" role="omp.form.field">
						<text spans={[{ t: "Rename session", s: "strong" }]} />
						<input
							text={() => rename()?.line.text ?? ""}
							cursor={() => rename()?.line.cursor ?? 0}
							prompt="> "
							sendable={false}
							onEdit={edit => {
								const dialog = rename();
								if (!dialog || props.locked?.()) return;
								const line = applyEdit(dialog.line, edit);
								if (line) rename.set({ ...dialog, line });
							}}
						/>
						<text hidden={true} text="" />
					</col>
				</card>
				<row key="hints" gap="md" role="omp.overlay.hints" wrap={true}>
					{hint(getKeybindings().keysFor("app.session.delete").map(kbdOf), "delete")}
					{hint([["f2"]], "rename")}
					{hint([actionKbd("app.session.pin", "alt+k")], "pin")}
					{hint([confirmKbd()], "select")}
					{hint([["tab"]], "all projects")}
					{hint([interruptKbd()], "cancel")}
				</row>
			</card>
		);
	};

	const renaming = computed(() => rename() !== undefined);
	return () =>
		renaming() ? (
			renameCard()
		) : (
			<picker
				icon="history"
				noun="sessions"
				size={props.standalone ? "screen" : "lg"}
				role="omp.picker.sessions"
				layout={() => (families()?.shapes.size ? "tree" : "cards")}
				density="snug"
				preview="none"
				query={() => search().text}
				cursor={() => search().cursor}
				placeholder={placeholder}
				columns={[
					{ id: "when", format: "time", priority: 80 },
					{ id: "size", format: "dim" },
					{ id: "model", format: "dim" },
				]}
				items={items}
				order={order}
				hits={hits}
				selected={() => selected()?.path ?? null}
				total={() => all().length}
				window={() => (windowed() ? { at: slice().at, size: visible().length } : undefined)}
				onRange={(from, to) => nativeWindow.set(windowAround(from, to))}
				actions={actions}
				state={state}
				message={() => (state() !== "ready" || message()?.kind === "info" ? message()?.text : undefined)}
				empty={() =>
					scope() === "all" || !props.loadAllSessions ? "No sessions yet" : "No sessions in this folder yet"
				}
				confirm={() => {
					const choice = confirmDelete();
					return choice
						? {
								text: `Delete “${sessionLabel(choice)}”? This removes the session file.`,
								act: "delete-confirm",
								label: "Delete",
							}
						: null;
				}}
				term={term}
				onKey={onKey}
				onSelect={id => {
					if (props.locked?.() || confirmDelete() || rename()) return;
					errorOpen.set(false);
					const index = visible().findIndex(s => s.path === id);
					if (index >= 0) selectAt(index);
				}}
				onActivate={id => {
					if (props.locked?.() || confirmDelete() || rename()) return;
					const index = visible().findIndex(s => s.path === id);
					if (index < 0) return;
					selectAt(index);
					resume();
				}}
				onAction={handleAction}
			/>
		);
}

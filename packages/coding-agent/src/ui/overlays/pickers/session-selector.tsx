/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Resume a session (`/resume`): compact results with a matching passage when one
 * exists. Tab nests the results under their projects without changing the query.
 *
 * Enter resumes; Backspace (on an empty query) asks to delete; F2 renames in
 * a form that takes the sheet's place; Alt+K / Alt+Shift+K pin and unpin.
 */
import {
	batch,
	computed,
	type JSXNode,
	type KeyEvent,
	onCleanup,
	type Reactive,
	read,
	signal,
	structural,
	structuralEffect,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import { formatBytes, sanitizeText } from "@oh-my-pi/pi-utils";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import * as path from "node:path";
import type { TspPickerAction, TspPickerGroup, TspPickerItem, TspSpan } from "@oh-my-pi/pi-wire";
import { excerptAround, wordQuery } from "../../../session/search-query";
import {
	SessionSearch,
	type SessionHistoryMatcher,
	type SessionListing,
	type SessionSelectorEntry,
} from "../../../modes/view-model/overlays/session-selector";
import { tokenHits } from "../../styles/pickers/common";
import "../../styles/pickers/sessions";
import type { SessionsLookTerm } from "../../styles/pickers/sessions";
import { findNode } from "../../styles/panels/common";
import { applyEdit } from "../panels/common";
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

export interface SessionSelectorProps {
	readonly sessions: readonly SessionSelectorEntry[];
	onSelect(session: SessionSelectorEntry): void;
	onCancel(): void;
	onExit?(): void;
	onDelete?(session: SessionSelectorEntry): Promise<boolean>;
	onRename?(session: SessionSelectorEntry, title: string): Promise<string | undefined>;
	onSetPinned?(session: SessionSelectorEntry, pinned: boolean): Promise<void>;
	/** Every project's sessions (Tab); absent: no scope switch. */
	loadAllSessions?(): Promise<SessionListing>;
	/** The complete folder listing replacing the preliminary `sessions` once it settles. */
	readonly completeSessions?: Promise<readonly SessionSelectorEntry[]>;
	/** The matching passage from each session's newest recorded prompt, in prompt-recency order. */
	readonly historyMatcher?: SessionHistoryMatcher;
	readonly currentSessionPath?: string;
	readonly pinnedIds?: ReadonlySet<string>;
	/** The folder named in the search placeholder (default: the project directory's name). */
	readonly scopeLabel?: string;
	/** Heading in place of `Resume Session (…)` (an import picker's). */
	readonly title?: string;
	/** Group sessions by project even without an All projects toggle (foreign imports). */
	readonly showCwd?: boolean;
	readonly projectName?: string;
	/** Terminal rows: the list's row budget, and how far Page Up/Down jump. */
	readonly terminalRows?: Reactive<number>;
	/** Stretch the terminal frame to `terminalRows`, its key hints pinned at the bottom (the fullscreen picker). */
	readonly fillHeight?: boolean;
	/** The picker is the whole program (`omp --resume`): Tern draws it filling the screen, not as a sheet. */
	readonly standalone?: boolean;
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

/** The name a session goes by: its title, else its first message on one line, else its id. */
export function sessionLabel(session: SessionSelectorEntry): string {
	return flattenLine(sanitizeText(session.title?.trim() || session.firstMessage)) || session.id;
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

/** A ranked list in project sections, ordered by each project's first hit. */
function projectSections(ranked: SessionSelectorEntry[]) {
	const projects = new Map<string, SessionSelectorEntry[]>();
	for (const session of ranked) {
		// Even a legacy transcript without a recorded cwd has a real storage folder.
		const folder = session.cwd || path.dirname(session.path);
		const entries = projects.get(folder);
		if (entries) entries.push(session);
		else projects.set(folder, [session]);
	}
	const sessions: SessionSelectorEntry[] = [];
	const headings = new Map<string, string>();
	const order: (string | TspPickerGroup)[] = [];
	for (const [cwd, entries] of projects) {
		const label = shortenPath(cwd);
		headings.set(entries[0]!.path, label);
		order.push({ group: `project:${cwd}`, label, count: entries.length });
		for (const row of entries) {
			sessions.push(row);
			order.push(row.path);
		}
	}
	return { sessions, headings, order };
}

export function SessionSelector(props: SessionSelectorProps): JSXNode {
	const now = (): number => props.now?.() ?? Date.now();
	const titles = signal(new Map<string, string>());
	const deleted = signal(new Set<string>());
	const pins = signal<ReadonlySet<string>>(props.pinnedIds ?? new Set());
	const scope = signal<"folder" | "all">("folder");
	const global = signal<readonly SessionSelectorEntry[] | undefined>(undefined);
	const message = signal<{ kind: "loading" | "error"; text: string } | undefined>(undefined);
	const errorOpen = signal(false);
	const confirmDelete = signal<SessionSelectorEntry | undefined>(undefined);
	/** The delete question's highlighted answer in the terminal (`Yes` first). */
	const deleteAnswer = signal<"yes" | "no">("yes");
	const rename = signal<{ session: SessionSelectorEntry; line: LineState } | undefined>(undefined);
	const search = signal<LineState>({ text: "", cursor: 0 });
	const folderSessions = signal<readonly SessionSelectorEntry[]>(props.sessions);
	/** Prompt-history matches of `query` (the search they answered). */
	const history = signal<{ query: string; excerpts: ReadonlyMap<string, string> } | undefined>(undefined);
	let historyTimer: Timer | undefined;
	onCleanup(() => clearTimeout(historyTimer));
	let alive = true;
	onCleanup(() => {
		alive = false;
	});
	/** Swaps a listing's full scan into `target` when it settles, unless the picker closed first. */
	const adoptComplete = (
		complete: Promise<readonly SessionSelectorEntry[]> | undefined,
		target: (sessions: readonly SessionSelectorEntry[]) => void,
	): void => {
		void complete?.then(
			sessions => {
				if (alive) target(sessions);
			},
			() => {},
		);
	};
	adoptComplete(props.completeSessions, sessions => folderSessions.set(sessions));

	const withEdits = (list: readonly SessionSelectorEntry[]): SessionSelectorEntry[] =>
		list
			.filter(session => !deleted().has(session.path))
			.map(session => {
				const title = titles().get(session.path);
				return title === undefined ? session : { ...session, title };
			});
	const all = structural(() => withEdits(scope() === "all" ? (global() ?? []) : folderSessions()));
	const grouped = structural(() => scope() === "all" || props.showCwd === true);
	const pinnedFirst = (list: SessionSelectorEntry[]): SessionSelectorEntry[] => {
		if (!pins().size) return list;
		const pinned = list.filter(session => pins().has(session.id));
		return pinned.length > 0 ? [...pinned, ...list.filter(session => !pins().has(session.id))] : list;
	};
	const query = structural(() => search().text.trim());
	const matches = structural(() => (query() ? new SessionSearch(all(), query()) : undefined));
	const fuzzy = signal<{ search: SessionSearch<SessionSelectorEntry>; rows: SessionSelectorEntry[] } | undefined>(
		undefined,
	);
	structuralEffect(() => {
		fuzzy.set(undefined);
		const plan = matches();
		if (!plan) return;
		const scan = plan.fuzzyMatches();
		const step = (): void => {
			const until = performance.now() + FUZZY_SLICE_MS;
			do {
				const result = scan.next();
				if (result.done) {
					if (result.value.length) fuzzy.set({ search: plan, rows: result.value });
					return;
				}
			} while (performance.now() < until);
			timer = setTimeout(step, 0);
		};
		let timer = setTimeout(step, 0);
		onCleanup(() => clearTimeout(timer));
	});
	const promptExcerpts = structural(() => {
		const found = history();
		return found?.query === query() ? found.excerpts : undefined;
	});
	const ranked = structural(() => {
		const plan = matches();
		if (!plan) return pinnedFirst(all());
		const late = fuzzy();
		return pinnedFirst(plan.rank(Array.from(promptExcerpts()?.keys() ?? []), late?.search === plan ? late.rows : []));
	});
	const sections = structural(() => (grouped() ? projectSections(ranked()) : undefined));
	const visible = structural(() => sections()?.sessions ?? ranked());
	/** Look the query up in prompt history once typing pauses. */
	const scheduleHistory = (query: string): void => {
		clearTimeout(historyTimer);
		const matcher = props.historyMatcher;
		const trimmed = query.trim();
		if (!matcher || trimmed.length < HISTORY_MERGE_MIN_QUERY) return;
		historyTimer = setTimeout(() => {
			if (search().text.trim() !== trimmed) return;
			const excerpts = matcher(trimmed);
			if (excerpts.size) history.set({ query: trimmed, excerpts });
		}, HISTORY_MERGE_DEBOUNCE_MS);
	};
	const selectedPath = signal<string | null>(null);
	const pickCurrent = (): void => {
		const list = visible();
		const current = list.find(s => s.path === props.currentSessionPath);
		selectedPath.set((current ?? list[0])?.path ?? null);
	};
	pickCurrent();
	/** The selection, clamped onto a visible session. */
	const selectedIndex = computed(() => {
		const list = visible();
		const at = list.findIndex(s => s.path === selectedPath());
		return at >= 0 ? at : list.length > 0 ? 0 : -1;
	});
	const selected = (): SessionSelectorEntry | undefined => visible()[selectedIndex()];

	const selectAt = (index: number): void => {
		const target = visible()[index];
		if (!target || target.path === selectedPath()) return;
		// The user picked a row: a late history merge must not reorder the list under it.
		clearTimeout(historyTimer);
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
			scheduleHistory(line.text);
			// Follow the best result as more matches arrive, unless the user picks a row.
			if (line.text.trim()) selectedPath.set(null);
			else if (before) pickCurrent();
		});
	};
	const resume = (): void => {
		const session = selected();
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
	const showError = (err: unknown): void =>
		batch(() => {
			message.set({ kind: "error", text: `Error: ${err instanceof Error ? err.message : String(err)}` });
			errorOpen.set(true);
		});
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
		const path = selected()?.path;
		batch(() => {
			scope.set(next);
			if (path && visible().some(row => row.path === path)) selectedPath.set(path);
			else if (query()) selectedPath.set(null);
			else pickCurrent();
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
			message.set({ kind: "loading", text: "Loading all projects…" });
			try {
				const listing = await props.loadAllSessions();
				global.set(listing.sessions);
				adoptComplete(listing.complete, sessions => global.set(sessions));
				message.set(undefined);
			} catch (err) {
				toggling = false;
				showError(err);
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

	const byPath = structural(() => new Map(all().map(session => [session.path, session])));
	const parentLabel = (file: string): string => {
		const parent = byPath().get(file);
		return parent ? sessionLabel(parent) : (file.split("/").pop() ?? file).replace(/\.jsonl$/, "");
	};
	const catalogue = structural(() => {
		const at = now();
		const nested = grouped();
		const rows = new Map<string, TspPickerItem>();
		for (const session of all()) {
			const badges: NonNullable<TspPickerItem["badges"]>[number][] = [];
			if (session.path === props.currentSessionPath) badges.push({ text: "Current", tone: "accent" });
			if (pins().has(session.id)) badges.push({ text: "Pinned" });
			if (session.status === "interrupted") badges.push({ text: "Interrupted", tone: "warning" });
			if (session.status === "error") badges.push({ text: "Error", tone: "error" });
			if (session.status === "aborted") badges.push({ text: "Aborted", tone: "muted" });
			if (session.parentSessionPath)
				badges.push({ text: "Fork", title: `Forked from “${parentLabel(session.parentSessionPath)}”` });
			rows.set(session.path, {
				id: session.path,
				label: truncateToWidth(sessionLabel(session), TRUNCATE_LENGTHS.LINE),
				...(nested ? { depth: 1 } : {}),
				...(badges.length ? { badges } : {}),
				facts: { when: pickerAge(session.modified.getTime(), at), size: formatBytes(session.size) },
				title: `${session.cwd ? `${shortenPath(session.cwd)} · ` : ""}${pickerDate(session.modified.getTime())} · ${formatBytes(session.size)}`,
			});
		}
		return rows;
	});
	const items = structural(() => Array.from(catalogue().values()));
	const order = structural(() => sections()?.order ?? ranked().map(s => s.path));
	const annotated = signal<{ plan: SessionSearch<SessionSelectorEntry>; passages: Map<string, Passage> } | undefined>(
		undefined,
	);
	structuralEffect(() => {
		const plan = matches();
		if (!plan) {
			annotated.set(undefined);
			return;
		}
		const passages = new Map<string, Passage>();
		const rows = ranked();
		const base = catalogue();
		const history = promptExcerpts();
		const words = history?.size ? wordQuery(query()) : undefined;
		const passageFor = (row: SessionSelectorEntry): void => {
			const prompt = history?.get(row.id);
			let source = prompt ?? row.allMessagesText;
			let hit = firstLiteralHit(source, plan.tokens);
			if (!hit && prompt) hit = words?.locate(source);
			if (!hit && row.firstMessage && !source.startsWith(row.firstMessage)) {
				source = row.firstMessage;
				hit = firstLiteralHit(source, plan.tokens);
			}
			if (!hit) return;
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
			if (text === base.get(row.path)?.label) return;
			const ranges = tokenHits(text, plan.tokens);
			if (!ranges.length && words) {
				const normalized = words.locate(text);
				if (normalized) ranges.push([normalized.start, normalized.end]);
			}
			const spans: TspSpan[] = [];
			let pos = 0;
			for (const [start, end] of ranges) {
				if (start > pos) spans.push({ t: text.slice(pos, start) });
				spans.push({ t: text.slice(start, end), s: "accent strong" });
				pos = end;
			}
			if (pos < text.length) spans.push({ t: text.slice(pos) });
			passages.set(row.path, { text, spans, hits: ranges });
		};
		// A one-letter search can match thousands of messages. Reading and marking their
		// passages must not delay the query echo, or finish work for a superseded query.
		let index = 0;
		const step = (): void => {
			const deadline = performance.now() + FUZZY_SLICE_MS;
			while (index < rows.length) {
				passageFor(rows[index++]!);
				if (performance.now() >= deadline) {
					timer = setTimeout(step, 0);
					return;
				}
			}
			annotated.set({ plan, passages });
		};
		let timer = setTimeout(step, 0);
		onCleanup(() => clearTimeout(timer));
	});
	const evidence = structural(() => {
		const result = annotated();
		return result && result.plan === matches() ? result.passages : undefined;
	});
	// Native itemsAdd upserts persist until the catalogue is replaced. Send a base
	// row for a previously annotated session whenever it becomes visible without a hit.
	const patched = new Set<string>();
	const additions = structural(() => {
		const rows = catalogue();
		const passages = evidence();
		if (!passages?.size && !patched.size) return undefined;
		const add: TspPickerItem[] = [];
		for (const row of ranked()) {
			const passage = passages?.get(row.path);
			const base = rows.get(row.path)!;
			if (passage) {
				patched.add(row.path);
				add.push({ ...base, detail: passage.spans });
			} else if (patched.has(row.path)) {
				add.push(base);
			}
		}
		return add.length ? add : undefined;
	});
	const hits = structural((): Record<string, [number, number][]> | undefined => {
		const tokens = matches()?.tokens;
		if (!tokens) return undefined;
		const rows = catalogue();
		let out: Record<string, [number, number][]> | undefined;
		for (const row of ranked()) {
			const label = rows.get(row.path)?.label;
			if (typeof label !== "string") continue;
			const ranges = tokenHits(label, tokens);
			if (ranges.length) (out ??= {})[row.path] = ranges;
		}
		return out;
	});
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
		if (props.loadAllSessions)
			out.push(pickerAction("scope", scope() === "all" ? "This folder" : "All projects", "tab"));
		out.push(pickerAction("close", "Close", interruptKbd(), { end: true }));
		return out;
	};
	const folder = props.scopeLabel ?? props.projectName;
	const placeholder = (): string =>
		message()?.kind === "loading" || scope() === "all"
			? "Search all sessions…"
			: folder && !props.title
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
		parts.push(`${formatKeyHint("enter")} select`);
		parts.push(`${formatKeyHint("tab")} ${scope() === "all" ? "current folder" : "all projects"}`);
		parts.push(`${formatKeyHint(appInterruptKeys(keybindings)[0] ?? "escape")} cancel`);
		return `[${parts.join(" · ")}]`;
	};
	const term = (): SessionsLookTerm => {
		const at = now();
		const passages = evidence();
		const choice = confirmDelete();
		const dialog = rename();
		const pinned = pins();
		return {
			look: "omp.sessions",
			title:
				props.title ??
				`Resume Session (${props.scopeLabel ?? (scope() === "all" ? "all projects" : "current folder")})`,
			field: search(),
			sessions: visible(),
			tokens: matches()?.tokens ?? [],
			groups: sections()?.headings,
			describe: session => ({
				id: session.path,
				title: replaceTabs(sessionLabel(session)),
				detail: passages?.get(session.path)?.text ?? "",
				detailHits: passages?.get(session.path)?.hits ?? [],
				age: pickerAge(session.modified.getTime(), at),
				size: formatBytes(session.size),
				current: session.path === props.currentSessionPath,
				pinned: pinned.has(session.id),
				status: session.status,
				fork: session.parentSessionPath !== undefined,
			}),
			message: message(),
			...(choice ? { confirm: { name: sessionLabel(choice), answer: deleteAnswer() } } : {}),
			...(dialog ? { rename: dialog.line } : {}),
			empty:
				query() || grouped()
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
		else if (act === "scope") {
			if (props.loadAllSessions) void toggleScope();
		} else if (act === "clear") setQuery({ text: "", cursor: 0 });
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
				layout={() => (query() ? "cards" : "rows")}
				density="snug"
				preview="none"
				query={() => search().text}
				cursor={() => search().cursor}
				placeholder={placeholder}
				columns={[
					{ id: "when", format: "time", priority: 80 },
					{ id: "size", format: "dim" },
				]}
				items={items}
				itemsAdd={additions}
				order={order}
				hits={hits}
				selected={() => selected()?.path ?? null}
				total={() => all().length}
				actions={actions}
				state={state}
				message={() => (state() !== "ready" ? message()?.text : undefined)}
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

/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The session tree (`/tree`): every entry of the session as a `tree` picker,
 * the branch holding the current leaf first, filter tabs (default, no tools,
 * user only, labeled, all) and fuzzy search over entry text. Enter switches
 * to the selected entry (Shift+Enter summarizes the abandoned branch first);
 * Shift+L labels it (the label editor takes the preview pane).
 *
 * The entry tabs list one path instead of the nested tree (a search lists its
 * matches across branches): each fork shows the branch it takes and a `[2/3]`
 * counter leading the row heading it, Left/Right on that row switching to the
 * sibling branch.
 * Consecutive tool calls fold into one row (open with Right or Enter, close
 * with Left; on a row heading a fork, a run's own included, Left/Right switch
 * the branch and only Enter opens or closes the run); every run starts closed,
 * even one holding the current leaf.
 */
import { batch, computed, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { ConversationGraph, conversationGraphShown } from "./conversation-graph";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspPickerAction, TspPickerItem, TspSpan, TspText } from "@oh-my-pi/pi-wire";
import {
	advisorLabel,
	advisorTreeDisplay,
	collectToolCalls,
	entrySearchText,
	formatToolCall,
	joinTextContent,
	modelUsageLabel,
	SEARCH_TEXT_LIMIT,
	sanitizeTreeField,
	serviceTierLabel,
	stripSystemWrapperTags,
	type TreeToolCall,
} from "../../../modes/view-model/overlays/tree-entry-labels";
import { isUserRequestEntry, type TranscriptEntryLike } from "../../../session/transcript/transcript-entry";
import { sessionConversationTree } from "../../../session/conversation-tree";
import { type ConversationRow, conversationRows } from "../../../modes/view-model/overlays/conversation-rows";
import { TREE_FILTER_MODES, type TreeFilterMode } from "../../../modes/view-model/overlays/tree-selector";
import { resolveAssistantErrorPresentation } from "../../../session/transcript/transcript-render-helpers";
import { fuzzyMatch } from "../../../utils/fuzzy";
import { replaceTabs, truncateToWidth } from "../../../utils/text-width";
import "../../styles/pickers/tree";
import { plainInlineMarkdown } from "../../styles/pickers/common";
import type { TreeLookRow, TreeLookTerm } from "../../styles/pickers/tree";
import { editLine, type LineState } from "../settings/line-edit";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { matchesAppInterrupt, matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { collectBlocks, type Target, targetCopy, turnPreview } from "./copy-selector";
import { closeAction, PICKER_KEY, pickerAction } from "./select-sheet";
import { confirmKbd } from "../../keys/hints";

/** A persisted session entry as the tree shows it. */
export type SessionTreeEntry = { id: string; parentId: string | null } & (
	| TranscriptEntryLike
	| { type: "compaction"; tokensBefore: number }
	| { type: "branch_summary"; summary: string }
	| { type: "model_change"; model: string }
	| { type: "thinking_level_change"; thinkingLevel?: string | null }
	| { type: "custom"; customType: string }
	| { type: "label"; label?: string }
	| { type: "title_change"; title: string }
	| { type: "mode_change"; mode: string }
	| { type: string }
);

/** One node of the session tree. */
export interface TreeSelectorNode {
	entry: SessionTreeEntry;
	children: TreeSelectorNode[];
	label?: string;
}

export interface TreeSelectorProps {
	readonly roots: readonly TreeSelectorNode[];
	/** The session's current leaf. */
	readonly currentLeafId: string | null;
	/** Terminal rows: the list pages by about half of them. */
	readonly terminalHeight: number;
	onSelect(entryId: string, options: { summarize: boolean }): void;
	onCancel(): void;
	onLabelChange?(entryId: string, label: string | undefined): void;
	readonly initialFilterMode?: TreeFilterMode;
	/** The sheet's subtitle. */
	readonly sessionName?: string;
}

const FILTER_TABS = [
	{ id: "branches", label: "Branches" },
	{ id: "default", label: "Default" },
	{ id: "no-tools", label: "No tools" },
	{ id: "user-only", label: "User only" },
	{ id: "labeled-only", label: "Labeled" },
	{ id: "all", label: "All" },
] as const;
const FILTER_LABELS: Readonly<Record<TreeFilterMode, string>> = {
	branches: "[branches]",
	default: "[default]",
	"no-tools": "[no-tools]",
	"user-only": "[user]",
	"labeled-only": "[labeled]",
	all: "[all]",
};
/** Keys straight to an entry filter; Alt+B swaps between the graph and the entry list. */
const FILTER_KEYS: Readonly<Record<string, TreeFilterMode>> = {
	"alt+d": "default",
	"alt+t": "no-tools",
	"alt+u": "user-only",
	"alt+l": "labeled-only",
	"alt+a": "all",
};
/** Bookkeeping entries the default view hides. */
const SETTINGS_ENTRIES: Readonly<Record<string, true>> = {
	label: true,
	custom: true,
	model_change: true,
	model_usage: true,
	thinking_level_change: true,
	service_tier_change: true,
	sampling_change: true,
	title_change: true,
	credential_pin: true,
	session_init: true,
	ttsr_injection: true,
	mode_change: true,
	reset_boundary: true,
};

/** A part of an entry's row text. */
interface EntryPart {
	readonly t: string;
	readonly s?: string;
	readonly strong?: boolean;
}

/** A fork on the listed path: the live branches under `key` (a parent id, `""` for several roots) and the one taken. */
interface Fork {
	readonly key: string;
	readonly siblings: readonly TreeSelectorNode[];
	readonly index: number;
}

interface MessageLike {
	role: string;
	content?: unknown;
	stopReason?: string;
	toolCallId?: string;
	toolName?: string;
	command?: string;
}

function messageOf(entry: SessionTreeEntry): MessageLike | undefined {
	return entry.type === "message" && "message" in entry ? (entry.message as MessageLike) : undefined;
}

/** Whether `entry` is a tool call's row (its result, or a user's `!`/`$` run). */
function isToolEntry(entry: SessionTreeEntry): boolean {
	const role = messageOf(entry)?.role;
	return role === "toolResult" || role === "bashExecution" || role === "pythonExecution";
}

const normalize = (text: string): string => text.replace(/[\n\t]/g, " ").trim();

/** A table's rule row (`|---|:-:|`) or a thematic break (`---`). */
const MD_RULE = /^\|?[\s:|-]*-[\s:|-]*\|?$/;
/** A line's block marker: heading, quote, list bullet (with a task box) or number. */
const MD_BLOCK = /^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/;

/**
 * Message text as one plain line for a Tern row: block markers go, a table row's cells join with ` · `, rules and
 * blank lines drop, and the inline markdown left reads as its text (no backticks, emphasis or link syntax).
 */
function plainLine(text: string): string {
	const lines: string[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line || MD_RULE.test(line)) continue;
		const cells = line.length > 1 && line.startsWith("|") && line.endsWith("|");
		const plain = cells
			? line
					.slice(1, -1)
					.split("|")
					.map(cell => cell.trim())
					.filter(Boolean)
					.join(" · ")
			: line;
		lines.push(plain.replace(MD_BLOCK, ""));
	}
	return plainInlineMarkdown(lines.join(" ")).replace(/\s+/g, " ").trim();
}
/** Text for a single-line row or header: line breaks fold to spaces, escapes and controls go, tabs expand. */
const rowText = (text: string): string => replaceTabs(sanitizeText(text.replace(/[\r\n\u2028\u2029]/g, " ")));
/** Cells a branch's gist keeps on a version chip and in the fork row's tooltip. */
const GIST_WIDTH = 48;
/** The space between a fork row's counter and its text. */
const LEAD_GAP: TspSpan = { t: " " };

/**
 * An entry's row text as styled parts; a tool result is named by its call in `toolCalls`. With `roleIcons` (Tern,
 * whose rows mark user and assistant messages with an icon) those carry their text alone, no role name, as plain
 * text (`plainLine`).
 */
function entryParts(
	entry: SessionTreeEntry,
	toolCalls: ReadonlyMap<string, TreeToolCall>,
	roleIcons: boolean,
): EntryPart[] {
	const message = messageOf(entry);
	if (message) {
		const raw = joinTextContent(message.content, SEARCH_TEXT_LIMIT);
		const content = roleIcons ? plainLine(raw) : normalize(raw);
		switch (message.role) {
			case "user":
				return roleIcons
					? [{ t: content, s: "accent", strong: true }]
					: [
							{ t: "user: ", s: "accent", strong: true },
							{ t: content, s: "accent", strong: true },
						];
			case "developer":
				return [
					{ t: "developer: ", s: "dim" },
					{ t: content, s: "muted" },
				];
			case "assistant": {
				const head: EntryPart[] = roleIcons ? [] : [{ t: "assistant: ", s: "success" }];
				const presentation = resolveAssistantErrorPresentation(
					message as Extract<AgentMessage, { role: "assistant" }>,
				);
				if (presentation.kind === "compact-recovered") return [...head, { t: presentation.text, s: "dim" }];
				if (content) return [...head, { t: content }];
				if (presentation.kind === "full") {
					return [...head, { t: normalize(presentation.text).slice(0, 80), s: "error" }];
				}
				if (message.stopReason === "aborted") return [...head, { t: "(aborted)", s: "muted" }];
				return [...head, { t: "(no content)", s: "muted" }];
			}
			case "toolResult": {
				const call = message.toolCallId ? toolCalls.get(message.toolCallId) : undefined;
				if (call) return [{ t: formatToolCall(call.name, call.arguments), s: "muted" }];
				return [{ t: `[${message.toolName ?? "tool"}]`, s: "muted" }];
			}
			case "bashExecution":
				return [{ t: `[bash]: ${normalize(message.command ?? "")}`, s: "dim" }];
			default:
				return [{ t: `[${message.role}]`, s: "dim" }];
		}
	}
	const record = entry as Record<string, unknown> & { type: string };
	switch (record.type) {
		case "custom_message": {
			if (record.customType === "advisor") {
				const { qualifier, text } = advisorTreeDisplay(record.details);
				return [
					{ t: advisorLabel(qualifier), s: "customMessageLabel" },
					{ t: normalize(text), s: "muted" },
				];
			}
			return [
				{ t: `[${String(record.customType)}]: `, s: "customMessageLabel" },
				{ t: normalize(stripSystemWrapperTags(joinTextContent(record.content))), s: "muted" },
			];
		}
		case "compaction":
			return [{ t: `[compaction: ${Math.round(Number(record.tokensBefore) / 1000)}k tokens]`, s: "borderAccent" }];
		case "branch_summary":
			return [{ t: "[branch summary]: ", s: "warning" }, { t: normalize(String(record.summary)) }];
		case "model_change":
			return [{ t: `[model: ${String(record.model)}]`, s: "dim" }];
		case "model_usage":
			return [{ t: modelUsageLabel(record), s: "dim" }];
		case "thinking_level_change":
			return [{ t: `[thinking: ${String(record.thinkingLevel ?? "off")}]`, s: "dim" }];
		case "custom":
			return [{ t: `[custom: ${String(record.customType)}]`, s: "dim" }];
		case "label":
			return [{ t: `[label: ${String(record.label ?? "(cleared)")}]`, s: "dim" }];
		case "title_change":
			return [{ t: `[title: ${normalize(String(record.title))}]`, s: "dim" }];
		case "mode_change":
			return [{ t: `[mode: ${String(record.mode)}]`, s: "dim" }];
		case "service_tier_change":
			return [{ t: serviceTierLabel(record.serviceTier), s: "dim" }];
		case "credential_pin":
			return [{ t: `[credential pin: ${sanitizeTreeField(String(record.provider))}]`, s: "dim" }];
		default:
			return [{ t: `[${record.type.replaceAll("_", " ")}]`, s: "dim" }];
	}
}

function partSpan(part: EntryPart): TspSpan {
	const tokens = [part.s, part.strong ? "strong" : undefined].filter(Boolean).join(" ");
	return tokens ? { t: rowText(part.t), s: tokens } : { t: rowText(part.t) };
}

/** One structural row of the tree. */
interface Row {
	readonly node: TreeSelectorNode;
	readonly depth: number;
	readonly parent: string | undefined;
	/** Siblings under the same parent (branch heads have more than one). */
	readonly siblings: number;
	readonly lastSibling: boolean;
	/** Per guide level above the row: whether the fork it hangs under still has branches below it. */
	readonly guides: readonly boolean[];
	/** A row of the Branches tab: a split or a branch's end, on the entry Enter switches to. */
	readonly branch?: ConversationRow;
	/** A run of tool calls on the path folded into this one row (its `node` the run's first). */
	readonly group?: ToolGroup;
}

/** A run of consecutive tool calls on the listed path; `id` is its own (`tools:<first entry id>`). */
interface ToolGroup {
	readonly id: string;
	readonly nodes: readonly TreeSelectorNode[];
	readonly open: boolean;
}

/** A row's id: its entry's, or its tool group's. */
const rowId = (row: Row): string => row.group?.id ?? row.node.entry.id;

/**
 * The session's branches as its conversation tree (the Branches tab): every leaf of the session tree, the current
 * branch first, merged (`buildConversationTree`) into splits snapped to their turn and leaves named by why
 * they split. Each row stands on the entry Enter switches to: a split's last shared entry, or a leaf's last entry.
 */
function branchRows(
	roots: readonly TreeSelectorNode[],
	nodeById: ReadonlyMap<string, TreeSelectorNode>,
	leafId: string | null,
): Row[] {
	const tree = sessionConversationTree(roots, leafId);
	const rows: Row[] = [];
	const placed = new Set<string>();
	// A leaf moved back onto a split (the current leaf, with nothing new after it) is that split's row.
	for (const row of tree ? conversationRows(tree, true) : []) {
		// A split before any entry (several roots) has nothing to switch to; a leaf where branches part (the current
		// leaf, moved back without a new entry) is that split's row.
		const node = row.at === undefined ? undefined : nodeById.get(row.at);
		if (!node || placed.has(node.entry.id)) continue;
		placed.add(node.entry.id);
		rows.push({
			node,
			depth: row.shape.depth,
			parent: undefined,
			siblings: 1,
			lastSibling: true,
			guides: [],
			branch: row,
		});
	}
	return rows;
}

export function TreeSelector(props: TreeSelectorProps): JSXNode {
	const leafId = props.currentLeafId;
	const toolCalls = collectToolCalls(props.roots);
	// Item lists rebuild on every filter or search change; an entry's parts never change.
	const partsCache = new Map<SessionTreeEntry, EntryPart[]>();
	const iconPartsCache = new Map<SessionTreeEntry, EntryPart[]>();
	const partsOf = (entry: SessionTreeEntry, roleIcons = false): EntryPart[] => {
		const cache = roleIcons ? iconPartsCache : partsCache;
		let parts = cache.get(entry);
		if (!parts) cache.set(entry, (parts = entryParts(entry, toolCalls, roleIcons)));
		return parts;
	};
	// Iterative walks throughout: a long linear session nests thousands of entries deep.
	const parentOf = new Map<string, string | null>();
	for (const root of props.roots) parentOf.set(root.entry.id, null);
	const unvisited = [...props.roots];
	for (let node = unvisited.pop(); node; node = unvisited.pop()) {
		for (const child of node.children) {
			parentOf.set(child.entry.id, node.entry.id);
			unvisited.push(child);
		}
	}
	const activePath = new Set<string>();
	for (let id: string | null | undefined = leafId; id; id = parentOf.get(id)) activePath.add(id);
	/** `nodes` with the branch holding the current leaf first. */
	const activeFirst = (nodes: readonly TreeSelectorNode[]): readonly TreeSelectorNode[] =>
		nodes.length < 2
			? nodes
			: [...nodes].sort((a, b) => Number(activePath.has(b.entry.id)) - Number(activePath.has(a.entry.id)));

	/**
	 * Rows in pre-order: a fork's branches nest one level deeper; a linear chain stays at its head's depth.
	 * Only `live` subtrees (those holding a row that shows) count as branches, so a fork whose other branches the
	 * filter hides entirely reads as a linear chain; `shown` picks the rows emitted.
	 */
	const layout = (live: (node: TreeSelectorNode) => boolean, shown: (node: TreeSelectorNode) => boolean): Row[] => {
		const out: Row[] = [];
		const pending: Row[] = [];
		/** Push the live `nodes` as siblings onto the `pending` stack so they pop in rendered order. */
		const pushSiblings = (
			nodes: readonly TreeSelectorNode[],
			depth: number,
			parent: string | undefined,
			guides: readonly boolean[],
		): void => {
			const ordered = activeFirst(nodes).filter(live);
			for (let index = ordered.length - 1; index >= 0; index--) {
				const lastSibling = index === ordered.length - 1;
				pending.push({ node: ordered[index]!, depth, parent, siblings: ordered.length, lastSibling, guides });
			}
		};
		const liveRoots = props.roots.filter(live).length;
		pushSiblings(props.roots, 0, undefined, []);
		for (let row = pending.pop(); row; row = pending.pop()) {
			if (shown(row.node)) out.push(row);
			const { node, depth, parent, siblings, lastSibling, guides } = row;
			const fork = node.children.filter(live).length > 1;
			const childDepth = fork || (liveRoots > 1 && parent === undefined) ? depth + 1 : depth;
			// A branch head keeps its fork's guide running down its own branch while siblings follow it:
			// whatever the filter hides, the rows under it show where they hang.
			const forkGuide = siblings > 1 && depth > 0;
			let below = guides;
			if (childDepth !== depth || forkGuide) {
				const fresh = Array.from({ length: childDepth }, (_, level) => guides[level] ?? false);
				if (forkGuide) fresh[depth - 1] = !lastSibling;
				below = fresh;
			}
			pushSiblings(node.children, childDepth, node.entry.id, below);
		}
		return out;
	};
	const everyNode = (): boolean => true;
	const rows = layout(everyNode, everyNode);
	const nodeById = new Map(rows.map(row => [row.node.entry.id, row.node]));
	const branches = branchRows(props.roots, nodeById, leafId);
	/** The Tern graph's rows with their names as plain text (the terminal's Branches tab keeps them as they are). */
	const graphRows: ConversationRow[] = branches.map(row => {
		const facts = row.branch!;
		return { ...facts, label: plainLine(facts.label), ...(facts.detail ? { detail: plainLine(facts.detail) } : {}) };
	});
	const childOrder = new Map<TreeSelectorNode, readonly TreeSelectorNode[]>();
	/** `node`'s children as rendered (the branch holding the current leaf first). */
	const orderedChildren = (node: TreeSelectorNode): readonly TreeSelectorNode[] => {
		let ordered = childOrder.get(node);
		if (!ordered) childOrder.set(node, (ordered = activeFirst(node.children)));
		return ordered;
	};
	const maxVisible = Math.max(
		1,
		Math.min(Math.max(5, Math.floor(props.terminalHeight / 2)), props.terminalHeight - 8),
	);

	/** The entry list's filter the graph swaps back to (`app.tree.graph`). */
	let entryFilter: TreeFilterMode =
		props.initialFilterMode && props.initialFilterMode !== "branches" ? props.initialFilterMode : "default";
	// A session that never branched has no graph to show: it opens on the entry list.
	const filter = signal<TreeFilterMode>(
		props.initialFilterMode === "branches" && branches.length < 2
			? entryFilter
			: (props.initialFilterMode ?? "default"),
	);
	const search = signal<LineState>({ text: "", cursor: 0 });
	const labels = signal(new Map(rows.filter(row => row.node.label).map(row => [row.node.entry.id, row.node.label!])));
	const labelEditor = signal<{ entryId: string; line: LineState } | null>(null);
	/** The listed path: the branch each fork takes, by fork key; a fork absent here takes its default. */
	const choice = signal<ReadonlyMap<string, string>>(new Map());
	/** Tool groups opened or closed by hand; a group absent here is closed. */
	const toggled = signal<ReadonlyMap<string, boolean>>(new Map());
	/** Each tool group's first entry, by group id, so a selected group resolves to an entry once it stops showing. */
	const groupHead = new Map<string, string>();

	const passes = (row: Row): boolean => {
		const node = row.node;
		const entry = node.entry;
		const message = messageOf(entry);
		if (message?.role === "assistant" && entry.id !== leafId) {
			const stopped = message.stopReason && message.stopReason !== "stop" && message.stopReason !== "toolUse";
			if (!joinTextContent(message.content).trim() && !stopped) return false;
		}
		const settings = SETTINGS_ENTRIES[entry.type] === true;
		switch (filter()) {
			case "user-only":
				if (!isUserRequestEntry(entry)) return false;
				break;
			case "no-tools":
				if (settings || message?.role === "toolResult") return false;
				break;
			case "labeled-only":
				if (!labels().has(entry.id)) return false;
				break;
			case "all":
				break;
			default:
				if (settings) return false;
		}
		const tokens = search().text.toLowerCase().split(/\s+/).filter(Boolean);
		if (tokens.length === 0) return true;
		const text = entrySearchText(entry, labels().get(entry.id));
		return tokens.every(token => fuzzyMatch(token, text).matches);
	};
	/** A Branches-tab row passes the search on what it reads. */
	const passesBranch = (row: Row): boolean => {
		const tokens = search().text.toLowerCase().split(/\s+/).filter(Boolean);
		if (tokens.length === 0) return true;
		const text = `${row.branch!.label} ${row.branch!.detail ?? ""} ${labels().get(row.node.entry.id) ?? ""}`;
		return tokens.every(token => fuzzyMatch(token, text.toLowerCase()).matches);
	};
	/**
	 * The entry list as filtered: rows that pass (`shown`), laid out over the branches that still show anything
	 * (`live`).
	 */
	const entryLayout = computed(() => {
		const shown = new Set<string>();
		const live = new Set<string>();
		// Pre-order reversed visits children before their parent: a subtree is live when any row in it shows.
		for (let at = rows.length - 1; at >= 0; at--) {
			const node = rows[at]!.node;
			if (passes(rows[at]!)) shown.add(node.entry.id);
			if (shown.has(node.entry.id) || node.children.some(child => live.has(child.entry.id))) live.add(node.entry.id);
		}
		return {
			rows: layout(
				node => live.has(node.entry.id),
				node => shown.has(node.entry.id),
			),
			shown,
			live,
		};
	});
	/**
	 * The entry list: one path from a root to a leaf over the live branches. Each fork takes its chosen branch,
	 * else the one holding the current leaf, else its newest; the fork rides on the first shown row of the branch
	 * it takes. Two forks before any shown row keep only the nearer one (the graph still reaches the other).
	 * Two or more consecutive tool calls fold into a group row (`groupOf` maps each folded entry to it). A tool
	 * call's fork moves on to the next message row (the last row, when the path ends in tool calls), unless that row
	 * heads a fork of its own or another tool fork comes first: then it stays on the row it parts on (a closed
	 * group's row). A group with several forks carries only its last; the others stay on their own rows while it is
	 * open, and its row takes the first while it is closed (the rest show once it opens).
	 */
	const versionPath = computed(() => {
		const { shown, live } = entryLayout();
		const chosen = choice();
		const path: { node: TreeSelectorNode; fork?: Fork }[] = [];
		let pending: Fork | undefined;
		let parent: TreeSelectorNode | undefined;
		let siblings = props.roots.filter(node => live.has(node.entry.id));
		while (siblings.length > 0) {
			const key = parent?.entry.id ?? "";
			const picked = chosen.get(key);
			let index = siblings.findIndex(node => node.entry.id === picked);
			if (index < 0) index = siblings.findIndex(node => activePath.has(node.entry.id));
			if (index < 0) index = siblings.length - 1;
			const node = siblings[index]!;
			if (siblings.length > 1) pending = { key, siblings, index };
			if (shown.has(node.entry.id)) {
				path.push(pending ? { node, fork: pending } : { node });
				pending = undefined;
			}
			parent = node;
			siblings = node.children.filter(child => live.has(child.entry.id));
		}
		const opened = toggled();
		const out: Row[] = [];
		const forkAt = new Map<string, Fork>();
		const groupOf = new Map<string, string>();
		/** A tool row's fork on its way to the next message row, with the row it parts on. */
		let carried: { fork: Fork; from: string } | undefined;
		/** Put `fork` on row `id` unless that row heads one already. */
		const settle = (id: string, fork: Fork): void => {
			if (!forkAt.has(id)) forkAt.set(id, fork);
		};
		const carry = (fork: Fork | undefined, from: string): void => {
			if (!fork) return;
			if (carried) settle(carried.from, carried.fork);
			carried = { fork, from };
		};
		const row = (node: TreeSelectorNode, depth: number, group?: ToolGroup): Row => ({
			node,
			depth,
			parent: undefined,
			siblings: 1,
			lastSibling: true,
			guides: [],
			...(group ? { group } : {}),
		});
		for (let at = 0; at < path.length;) {
			let end = at;
			while (end < path.length && isToolEntry(path[end]!.node.entry)) end++;
			if (end - at < 2) {
				const { node, fork } = path[at]!;
				out.push(row(node, 0));
				if (end > at) carry(fork, node.entry.id);
				else if (fork) {
					if (carried) settle(carried.from, carried.fork);
					forkAt.set(node.entry.id, fork);
					carried = undefined;
				} else if (carried) {
					forkAt.set(node.entry.id, carried.fork);
					carried = undefined;
				}
				at = Math.max(end, at + 1);
				continue;
			}
			const run = path.slice(at, end);
			const id = `tools:${run[0]!.node.entry.id}`;
			groupHead.set(id, run[0]!.node.entry.id);
			const open = opened.get(id) === true;
			const group: ToolGroup = { id, nodes: run.map(step => step.node), open };
			out.push(row(run[0]!.node, 0, group));
			const forks = run.filter(step => step.fork);
			const lastFork = forks.pop();
			if (open) for (const step of forks) settle(step.node.entry.id, step.fork!);
			else if (forks[0]) settle(id, forks[0].fork!);
			if (lastFork) carry(lastFork.fork, open ? lastFork.node.entry.id : id);
			if (open) for (const { node } of run) out.push(row(node, 1));
			else for (const step of run) groupOf.set(step.node.entry.id, id);
			at = end;
		}
		const last = out.at(-1);
		if (carried && last) settle(rowId(last), carried.fork);
		return { rows: out, forkAt, groupOf };
	});
	const gistCache = new Map<TreeSelectorNode, string>();
	/**
	 * A branch as its version chip and its fork badge's tooltip read: its prompt, then the first reply under it
	 * (the branches sharing a fork often open on the same prompt). The walk follows the branch the path would.
	 */
	const versionGist = (node: TreeSelectorNode): string => {
		let gist = gistCache.get(node);
		if (gist !== undefined) return gist;
		const texts: string[] = [];
		let at: TreeSelectorNode | undefined = node;
		for (let steps = 0; at && texts.length < 2 && steps < 64; steps++) {
			const message = messageOf(at.entry);
			const prompt = texts.length === 0 && message?.role === "user";
			if (prompt || message?.role === "assistant") {
				const text = plainLine(joinTextContent(message!.content, SEARCH_TEXT_LIMIT));
				if (text) texts.push(text);
			}
			at = at.children.find(child => activePath.has(child.entry.id)) ?? at.children.at(-1);
		}
		gist = truncateToWidth(rowText(texts.join(" → ")), GIST_WIDTH);
		gistCache.set(node, gist);
		return gist;
	};
	/** Entry tabs list the path; a search lists every match, across branches. */
	const pathMode = (): boolean => filter() !== "branches" && search().text.trim() === "";
	const visible = computed(() =>
		filter() === "branches" ? branches.filter(passesBranch) : pathMode() ? versionPath().rows : entryLayout().rows,
	);
	/** Point every fork above `id` at the branch holding it, so the path runs through it. */
	const reveal = (id: string | null): void => {
		if (!id) return;
		const next = new Map(choice());
		let child = id;
		for (let parent = parentOf.get(child); parent !== undefined; parent = parentOf.get(child)) {
			const siblings = parent === null ? props.roots.length : (nodeById.get(parent)?.children.length ?? 0);
			if (siblings > 1) next.set(parent ?? "", child);
			if (parent === null) break;
			child = parent;
		}
		choice.set(next);
	};

	/** The nearest visible row for `id`: itself, else its closest visible ancestor, else the first row. */
	const nearestVisible = (id: string | null): string | null => {
		const shown = new Set(visible().map(rowId));
		if (id && shown.has(id)) return id;
		// A closed tool group stands for the entries folded into it.
		const folded = pathMode() ? versionPath().groupOf : undefined;
		for (let at: string | null | undefined = id && entryOf(id); at; at = parentOf.get(at)) {
			if (shown.has(at)) return at;
			const group = folded?.get(at);
			if (group) return group;
		}
		const first = visible()[0];
		return first ? rowId(first) : null;
	};
	/** The entry `id` stands on: a tool group's first, else `id` itself. */
	const entryOf = (id: string): string => groupHead.get(id) ?? id;
	/** The tool group showing with `id`, if `id` is one. */
	const groupFor = (id: string | null): ToolGroup | undefined =>
		id === null ? undefined : visible().find(row => row.group?.id === id)?.group;
	/** Open or close a tool group; closing selects it. */
	const toggleGroup = (group: ToolGroup, open: boolean): void => {
		if (group.open === open) return;
		batch(() => {
			toggled.set(new Map(toggled()).set(group.id, open));
			if (!open) anchor.set(group.id);
		});
	};
	/** The open tool group the row `id` sits in. */
	const openGroupHolding = (id: string): ToolGroup | undefined =>
		visible().find(row => row.group?.open && row.group.nodes.some(node => node.entry.id === id))?.group;
	/** The selection the user made; shown as its nearest visible row. */
	const anchor = signal<string | null>(leafId ?? rows.at(-1)?.node.entry.id ?? null);
	const selected = computed(() => nearestVisible(anchor()));
	const index = (): number => visible().findIndex(row => rowId(row) === selected());
	const selectAt = (at: number): void => {
		const row = visible()[at];
		if (row) anchor.set(rowId(row));
	};
	const move = (delta: number, wrap: boolean): void => {
		const total = visible().length;
		if (total === 0) return;
		let next = index() + delta;
		if (next < 0 || next >= total)
			next = wrap && Math.abs(delta) === 1 ? (next + total) % total : Math.max(0, Math.min(total - 1, next));
		selectAt(next);
	};
	const moveTurn = (direction: -1 | 1): void => {
		const shown = visible();
		for (let at = index() + direction; at >= 0 && at < shown.length; at += direction) {
			if (shown[at]!.group) continue;
			const role = messageOf(shown[at]!.node.entry)?.role;
			if (role === "user" || role === "assistant") return selectAt(at);
		}
	};
	/** Re-anchor on what shows after a filter or search change (an empty result keeps the anchor). */
	const settle = (): void => {
		const at = anchor();
		if (at) reveal(entryOf(at));
		if (visible().length > 0) anchor.set(nearestVisible(anchor()));
	};
	// Each entry's graph row: the first row (top to bottom) at or under it. A split precedes its branches, so the
	// entries above a split take it and those below take the end of their branch.
	const branchRowOf = new Map<string, string>();
	for (const row of branches)
		for (let id: string | null | undefined = row.node.entry.id; id && !branchRowOf.has(id); id = parentOf.get(id))
			branchRowOf.set(id, row.node.entry.id);
	/** The graph row of `id`'s branch, or of the nearest entry above it on one (bookkeeping no branch carries). */
	const rowOf = (id: string | null): string | undefined => {
		for (let at: string | null | undefined = id; at; at = parentOf.get(at)) {
			const row = branchRowOf.get(at);
			if (row) return row;
		}
		return undefined;
	};
	const setFilter = (mode: TreeFilterMode): void => {
		batch(() => {
			// Into the graph, the selected entry's branch row takes the selection; back out, that row's entry keeps it.
			const at = anchor();
			if (mode === "branches" && filter() !== "branches" && at) anchor.set(rowOf(entryOf(at)) ?? at);
			if (mode !== "branches") entryFilter = mode;
			filter.set(mode);
		});
		settle();
	};
	/** `app.tree.graph`: the graph of branches, or back to the entry list as it was filtered. */
	const swapGraph = (): void => setFilter(filter() === "branches" ? entryFilter : "branches");
	const setSearch = (line: LineState): void => {
		search.set(line);
		settle();
	};
	const confirm = (summarize: boolean): void => {
		const id = selected();
		// A tool group switches nowhere: Enter opens or closes it.
		const group = groupFor(id);
		if (group) return toggleGroup(group, !group.open);
		if (id) props.onSelect(id, { summarize });
	};
	const escape = (): void => {
		if (search().text) setSearch({ text: "", cursor: 0 });
		else props.onCancel();
	};
	const editLabel = (): void => {
		const id = selected();
		if (!id || groupFor(id)) return;
		const current = labels().get(id) ?? "";
		labelEditor.set({ entryId: id, line: { text: current, cursor: current.length } });
	};
	const saveLabel = (): void => {
		const editor = labelEditor();
		if (!editor) return;
		const value = editor.line.text.trim() || undefined;
		batch(() => {
			const next = new Map(labels());
			if (value) next.set(editor.entryId, value);
			else next.delete(editor.entryId);
			labels.set(next);
			labelEditor.set(null);
		});
		props.onLabelChange?.(editor.entryId, value);
	};
	const cycleFilter = (delta: 1 | -1): void => {
		const at = TREE_FILTER_MODES.indexOf(filter());
		setFilter(TREE_FILTER_MODES[(at + delta + TREE_FILTER_MODES.length) % TREE_FILTER_MODES.length]!);
	};

	/**
	 * Branch targets in rendered order: for every fork (siblings under one
	 * parent, or several roots), each branch's first visible row (its head, or
	 * its first visible descendant when the filter hides the head), keyed by
	 * every raw branch head that leads to it.
	 */
	const branchTargets = computed(() => {
		const shown = visible();
		const visibleIndex = new Map<string, number>();
		for (let at = 0; at < shown.length; at++) visibleIndex.set(shown[at]!.node.entry.id, at);
		// Rows are in pre-order: one bottom-up pass finds every node's first visible row.
		const firstVisible = new Map<string, TreeSelectorNode>();
		for (let at = rows.length - 1; at >= 0; at--) {
			const node = rows[at]!.node;
			let target = visibleIndex.has(node.entry.id) ? node : undefined;
			for (const child of target ? [] : orderedChildren(node)) {
				target = firstVisible.get(child.entry.id);
				if (target) break;
			}
			if (target) firstVisible.set(node.entry.id, target);
		}
		const byTarget = new Map<string, { heads: string[]; target: TreeSelectorNode }>();
		const addFork = (branches: readonly TreeSelectorNode[]): void => {
			if (branches.length < 2) return;
			for (const branch of branches) {
				const target = firstVisible.get(branch.entry.id);
				if (!target) continue;
				const existing = byTarget.get(target.entry.id);
				if (existing) existing.heads.push(branch.entry.id);
				else byTarget.set(target.entry.id, { heads: [branch.entry.id], target });
			}
		};
		addFork(activeFirst(props.roots));
		for (const row of rows) addFork(orderedChildren(row.node));
		const ordered = [...byTarget.values()].sort(
			(a, b) => visibleIndex.get(a.target.entry.id)! - visibleIndex.get(b.target.entry.id)!,
		);
		const indexByHead = new Map<string, number>();
		for (let at = 0; at < ordered.length; at++) for (const head of ordered[at]!.heads) indexByHead.set(head, at);
		return { targets: ordered.map(entry => entry.target.entry.id), indexByHead };
	});
	/** The head of the branch holding `id` at its nearest fork. */
	const branchHeadOf = (id: string): string | undefined => {
		let head = id;
		for (let parent = parentOf.get(head); parent !== undefined; parent = parentOf.get(head)) {
			const siblings = parent === null ? props.roots.length : (nodeById.get(parent)?.children.length ?? 0);
			if (siblings > 1) return head;
			if (parent === null) return undefined;
			head = parent;
		}
		return undefined;
	};
	/** Select the previous/next visible branch in rendered order, wrapping, across nested forks. */
	const moveBranch = (direction: -1 | 1): void => {
		// The Branches tab lists only branches: the next one is the next row.
		if (filter() === "branches") return move(direction, true);
		// The path shows one branch per fork: the nearest fork at or above the selection switches instead.
		if (pathMode()) {
			const fork = forkAbove();
			if (fork) takeVersion(fork, fork.index + direction);
			return;
		}
		const id = selected();
		if (!id) return;
		const { targets, indexByHead } = branchTargets();
		if (targets.length === 0) return;
		const head = branchHeadOf(id);
		const at = head === undefined ? -1 : (indexByHead.get(head) ?? -1);
		const next =
			at < 0 ? (direction > 0 ? 0 : targets.length - 1) : (at + direction + targets.length) % targets.length;
		anchor.set(targets[next]!);
	};
	/** The fork on the nearest row at or above the selection that heads one. */
	const forkAbove = (): Fork | undefined => {
		if (!pathMode()) return undefined;
		const { forkAt } = versionPath();
		const shown = visible();
		for (let at = index(); at >= 0; at--) {
			const fork = forkAt.get(rowId(shown[at]!));
			if (fork) return fork;
		}
		return undefined;
	};
	/** Take `fork`'s branch number `at` (none past either end: Left/Right don't wrap) and select its head row. */
	const takeVersion = (fork: Fork, at: number): void => {
		const head = fork.siblings[at];
		if (!head || at === fork.index) return;
		choice.set(new Map(choice()).set(fork.key, head.entry.id));
		for (const [id, forked] of versionPath().forkAt) if (forked.key === fork.key) return anchor.set(id);
	};

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		const keybindings = getKeybindings();
		const editor = labelEditor();
		if (editor) {
			if (keybindings.matches(key, "tui.input.submit")) saveLabel();
			else if (matchesSelectCancel(key, keybindings)) labelEditor.set(null);
			else {
				const next = editLine(editor.line, key);
				if (next) labelEditor.set({ ...editor, line: next });
			}
			return true;
		}
		const id = selectKeyId(key, keybindings);
		switch (id) {
			case "up":
				move(-1, true);
				return true;
			case "down":
				move(1, true);
				return true;
			case "alt+up":
				moveTurn(-1);
				return true;
			case "alt+down":
				moveTurn(1);
				return true;
		}
		if (keybindings.matches(key, "app.tree.previousBranch")) {
			moveBranch(-1);
			return true;
		}
		if (keybindings.matches(key, "app.tree.nextBranch")) {
			moveBranch(1);
			return true;
		}
		if (matchesAppInterrupt(key, keybindings)) {
			escape();
			return true;
		}
		switch (id) {
			case "home":
				selectAt(0);
				return true;
			case "end":
				selectAt(visible().length - 1);
				return true;
			case "pageUp":
				move(-maxVisible, false);
				return true;
			case "pageDown":
				move(maxVisible, false);
				return true;
			case "left":
			case "right": {
				// On a row heading a fork of the path, Left/Right switch the branch (on a tool group's row or a call
				// in an open one too: Enter opens and closes the group). Otherwise Right opens a closed tool group and
				// Left closes the group the selection is on or in; elsewhere they page.
				const at = selected() ?? "";
				const fork = pathMode() ? versionPath().forkAt.get(at) : undefined;
				if (fork) {
					takeVersion(fork, fork.index + (id === "left" ? -1 : 1));
					return true;
				}
				const group = groupFor(at);
				if (group && id === "right") {
					if (!group.open) toggleGroup(group, true);
					return true;
				}
				const holder = id === "left" ? (group?.open ? group : openGroupHolding(at)) : undefined;
				if (holder) {
					toggleGroup(holder, false);
					return true;
				}
				move(id === "left" ? -maxVisible : maxVisible, false);
				return true;
			}
			case "shift+enter":
				confirm(true);
				return true;
			case "enter":
				// A bare LF is Shift+Enter on legacy terminals (iTerm2), as in the composer.
				confirm(key.raw === "\n");
				return true;
			case "ctrl+c":
				props.onCancel();
				return true;
			case "ctrl+shift+o":
				cycleFilter(-1);
				return true;
			case "ctrl+o":
				cycleFilter(1);
				return true;
		}
		if (keybindings.matches(key, "app.tree.graph")) {
			swapGraph();
			return true;
		}
		const mode = FILTER_KEYS[key.id];
		if (mode) {
			setFilter(mode);
			return true;
		}
		if (key.id === "shift+l" && !search().text) {
			editLabel();
			return true;
		}
		const next = editLine(search(), key);
		if (next && next.text !== search().text) setSearch(next);
		else if (next) search.set(next);
		return true;
	};

	const entryItems = (): TspPickerItem[] => {
		// Tern lists a path or flat search matches: no nesting beyond open tool groups, an `n/m` counter marks where
		// branches part (the row's tooltip lists them). A user message leads with a person icon and reads in the
		// accent, an assistant's with omp's mark: Tern draws icons in a fixed slot, so the text lines up whatever the
		// font.
		const path = pathMode() ? versionPath() : undefined;
		const forkAt = path?.forkAt;
		const nested = new Set<string>();
		const groups: TspPickerItem[] = [];
		for (const row of path?.rows ?? []) {
			if (!row.group) continue;
			if (row.group.open) for (const node of row.group.nodes) nested.add(node.entry.id);
			groups.push(groupItem(row.group, forkAt?.get(row.group.id)));
		}
		const items = rows.map(row => {
			const entry = row.node.entry;
			const message = messageOf(entry);
			let kind: TspPickerItem["node"] = "marker";
			let role: string | undefined;
			if (isUserRequestEntry(entry)) kind = "user";
			else if (message?.role === "assistant") kind = "assistant";
			else if (message?.role === "toolResult") [kind, role] = ["tool", `omp.tool.${message.toolName}`];
			else if (message?.role === "bashExecution") [kind, role] = ["tool", "omp.tool.bash"];
			else if (message?.role === "pythonExecution") [kind, role] = ["tool", "omp.tool.eval"];
			const label = labels().get(entry.id);
			const fork = forkAt?.get(entry.id);
			const parts = partsOf(entry, true);
			const icon = kind === "user" ? "user" : kind === "assistant" ? "app-omp" : undefined;
			const text = parts.map(partSpan);
			return {
				id: entry.id,
				label: fork ? [...forkLead(fork, false), ...text] : text,
				...(fork ? { title: forkTitle(fork) } : {}),
				depth: nested.has(entry.id) ? 1 : 0,
				node: kind,
				...(icon ? { icon } : {}),
				...(role ? { role } : {}),
				...(label ? { badges: [{ text: rowText(label), tone: "warning" as const }] } : {}),
			};
		});
		return groups.length > 0 ? [...items, ...groups] : items;
	};
	/**
	 * A fork's place as its row's lead spans, `[2/3]` in tabular figures (`mono`; `num` would recolor it) then a gap:
	 * the branch's number bold in the accent, the brackets and the count gray. Before the text, since Tern cuts a long
	 * label at its end and drops the badges after it. All bold on the selected row (`lit`).
	 */
	const forkLead = (fork: Fork, lit: boolean): TspSpan[] => {
		const bold = lit ? " strong" : "";
		return [
			{ t: "[", s: `muted mono${bold}` },
			{ t: `${fork.index + 1}`, s: "accent mono strong" },
			{ t: `/${fork.siblings.length}]`, s: `muted mono${bold}` },
			LEAD_GAP,
		];
	};
	/** A fork row's tooltip: each branch by its gist. */
	const forkTitle = (fork: Fork): string =>
		fork.siblings.map((node, at) => `${at + 1}. ${versionGist(node)}`).join("\n");
	/** A tool group's name as its tool calls run: `read ×2 · bash`. */
	const toolTally = (group: ToolGroup): string => {
		const counts = new Map<string, number>();
		for (const { entry } of group.nodes) {
			const message = messageOf(entry)!;
			const name =
				message.role === "bashExecution"
					? "bash"
					: message.role === "pythonExecution"
						? "eval"
						: ((message.toolCallId ? toolCalls.get(message.toolCallId)?.name : undefined) ??
							message.toolName ??
							"tool");
			counts.set(name, (counts.get(name) ?? 0) + 1);
		}
		return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(" · ");
	};
	/** A tool group's row: a disclosure chevron, the call count and, dimmer, the tools it ran. */
	const groupItem = (group: ToolGroup, fork: Fork | undefined): TspPickerItem => ({
		id: group.id,
		label: [
			...(fork ? forkLead(fork, false) : []),
			{ t: `${group.nodes.length} tool calls`, s: "muted" },
			{ t: rowText(`  ·  ${toolTally(group)}`), s: "dim" },
		],
		...(fork ? { title: forkTitle(fork) } : {}),
		depth: 0,
		node: "tool",
		icon: "wrench",
		open: group.open,
	});
	const baseItems = computed<TspPickerItem[]>(() =>
		filter() === "branches"
			? branches.map(row => {
					const facts = row.branch!;
					const label = labels().get(row.node.entry.id);
					return {
						id: row.node.entry.id,
						label: [
							{ t: rowText(facts.label), ...(facts.kind === "leaf" ? { s: "strong" } : { s: "muted" }) },
							...(facts.detail ? [{ t: rowText(` · ${facts.detail}`), s: "dim" }] : []),
						],
						depth: row.depth,
						node: facts.kind === "leaf" ? "user" : "marker",
						...(facts.shape.parent ? { open: true } : {}),
						...(label ? { badges: [{ text: rowText(label), tone: "warning" as const }] } : {}),
						...(activePath.has(row.node.entry.id) ? { dot: "accent" as const } : {}),
					};
				})
			: entryItems(),
	);
	const itemIndex = new Map(rows.map((row, at) => [row.node.entry.id, at]));
	/**
	 * The items with the selected row's fork lead in the accent (it is what Left/Right switch). Patched apart from
	 * `baseItems` so a move rebuilds one item, not the list.
	 */
	const items = computed<TspPickerItem[]>(() => {
		const base = baseItems();
		const id = selected();
		const fork = id && pathMode() ? versionPath().forkAt.get(id) : undefined;
		if (!fork) return base;
		// Tool groups follow the entries' items.
		const at = itemIndex.get(id!) ?? base.findIndex(item => item.id === id);
		const text = (base[at]!.label as TspSpan[]).slice(forkLead(fork, false).length);
		const patched = base.slice();
		patched[at] = { ...base[at]!, label: [...forkLead(fork, true), ...text] };
		return patched;
	});
	/**
	 * Tern: the branches of the fork on the selected row as clickable chips (`action strip`); the shown one is on.
	 */
	const versionStrip = (): { label: TspText; items: { id: string; label: TspText; on?: boolean }[] } | null => {
		const fork = labelEditor() ? undefined : selectedFork();
		if (!fork) return null;
		return {
			label: [{ t: "Branches", s: "muted" }],
			items: fork.siblings.map((node, at) => ({
				id: node.entry.id,
				label: `${at + 1} · ${versionGist(node)}`,
				...(at === fork.index ? { on: true } : {}),
			})),
		};
	};
	/** Tern: the fork on the selected row. */
	const selectedFork = (): Fork | undefined => {
		const id = selected();
		return id && pathMode() ? versionPath().forkAt.get(id) : undefined;
	};
	const empty = (): TspText => {
		if (rows.length === 0) return [{ t: "No entries found", s: "muted" }];
		const query = search().text;
		if (query.length > 0)
			return [
				{ t: `No entries match search "${query}". Press `, s: "muted" },
				{ t: "backspace", s: "key" },
				{ t: " to clear the search", s: "muted" },
			];
		return [
			{ t: `${rows.length} entries hidden by the current filter ${FILTER_LABELS[filter()]}. Press `, s: "muted" },
			{ t: "alt+a", s: "key" },
			{ t: " to show all, ", s: "muted" },
			{ t: "alt+d", s: "key" },
			{ t: " for default", s: "muted" },
		];
	};
	const actions = (): TspPickerAction[] =>
		labelEditor()
			? [pickerAction("label-save", "Save label", confirmKbd(), { primary: true }), closeAction("Cancel")]
			: [
					pickerAction("switch", "Switch", confirmKbd(), { primary: true }),
					pickerAction("summarize", "Summarize & switch", ["shift", "enter"]),
					pickerAction("label", "Label", ["shift", "l"]),
					pickerAction("filter", "Filter", ["ctrl", "o"]),
					closeAction(),
				];
	const onAction = (act: string, value?: string): void => {
		if (labelEditor()) {
			if (act === "label-save") saveLabel();
			else if (act === "close") labelEditor.set(null);
			return;
		}
		switch (act) {
			case "tab": {
				const mode = TREE_FILTER_MODES.find(m => m === value);
				if (mode && mode !== filter()) setFilter(mode);
				return;
			}
			case "strip": {
				const fork = selectedFork();
				if (fork)
					takeVersion(
						fork,
						fork.siblings.findIndex(node => node.entry.id === value),
					);
				return;
			}
			case "switch":
				return confirm(false);
			case "summarize":
				return confirm(true);
			case "label":
				if (!search().text) editLabel();
				return;
			case "filter":
				return cycleFilter(1);
			case "close":
				return escape();
			case "clear":
				return setSearch({ text: "", cursor: 0 });
		}
	};
	const term = (): TreeLookTerm => {
		const shown = visible();
		const forkAt = pathMode() ? versionPath().forkAt : undefined;
		const lookRows: TreeLookRow[] = shown.map(row => {
			const id = rowId(row);
			const facts = row.branch;
			const fork = forkAt?.get(id);
			const group = row.group;
			return {
				id,
				depth: row.depth,
				branch: row.siblings > 1,
				last: row.lastSibling,
				guides: row.guides,
				active: group ? group.nodes.some(node => activePath.has(node.entry.id)) : activePath.has(id),
				label: labels().get(id),
				...(fork ? { fork: { at: fork.index + 1, of: fork.siblings.length } } : {}),
				...(facts
					? {
							graph: { cells: facts.shape.cells, split: facts.kind === "split" },
							parts: [
								facts.kind === "leaf" ? { t: rowText(facts.label), strong: true } : { t: rowText(facts.label) },
								...(facts.detail ? [{ t: rowText(` · ${facts.detail}`), s: "dim" }] : []),
							],
						}
					: group
						? {
								open: group.open,
								parts: [
									{ t: `${group.nodes.length} tool calls`, s: "muted" },
									{ t: rowText(`  ·  ${toolTally(group)}`), s: "dim" },
								],
							}
						: { parts: partsOf(row.node.entry) }),
			};
		});
		const editor = labelEditor();
		return {
			look: "omp.tree",
			entries: lookRows,
			field: search(),
			maxRows: maxVisible,
			label: editor ? editor.line : undefined,
			filterLabel: filter() === "default" ? "" : ` ${FILTER_LABELS[filter()]}`,
			total: rows.length,
		};
	};

	return (
		<col>
			<picker
				key={PICKER_KEY}
				title="Session tree"
				subtitle={props.sessionName}
				icon="git-branch"
				noun="entries"
				size="lg"
				layout="tree"
				preview="side"
				query={() => search().text}
				cursor={() => search().cursor}
				placeholder="Search entries…"
				tabs={FILTER_TABS}
				tab={filter}
				items={items}
				order={() => visible().map(rowId)}
				selected={selected}
				current={leafId === null ? [] : [leafId]}
				total={rows.length}
				empty={empty}
				focus={() => (labelEditor() ? "preview" : "list")}
				actions={actions}
				strip={versionStrip}
				term={term}
				onKey={onKey}
				onSelect={id => {
					if (!labelEditor() && visible().some(row => rowId(row) === id)) anchor.set(id);
				}}
				onActivate={id => {
					if (labelEditor() || !visible().some(row => rowId(row) === id)) return;
					anchor.set(id);
					confirm(false);
				}}
				onAction={(act, event) => onAction(act, event.value)}
			>
				{graphPane}
				{preview}
			</picker>
		</col>
	);

	/**
	 * In Tern, above the preview on every tab: the conversation's lane graph (as `/resume`'s fork graph draws it),
	 * the row of the selected entry's branch highlighted; a click selects a row, a double click switches to it.
	 */
	function graphPane(): JSXNode {
		if (branches.length === 0 || !conversationGraphShown()) return null;
		return (
			<ConversationGraph
				rows={() => graphRows}
				currentLeaf={leafId ?? undefined}
				selected={() => {
					const id = selected();
					return rowOf(id && entryOf(id));
				}}
				onPick={(id, activate) => {
					if (labelEditor()) return;
					reveal(id);
					anchor.set(id);
					// The row's own entry, even where the tab's filter hides it.
					if (activate) props.onSelect(id, { summarize: false });
				}}
			/>
		);
	}

	/** The selected entry (its kind, label and content), or the label editor while open (a reactive child). */
	function preview(): JSXNode {
		const editor = labelEditor();
		if (editor)
			return [
				<text text="Label" role="omp.picker.title" />,
				<text spans={[{ t: "Empty to remove", s: "muted" }]} />,
				<input text={editor.line.text} cursor={editor.line.cursor} prompt="> " sendable={false} />,
			];
		const id = selected();
		const group = groupFor(id);
		if (group)
			return [
				<text text={`${group.nodes.length} tool calls`} role="omp.picker.title" />,
				...group.nodes.map(node => <text spans={partsOf(node.entry, true).map(partSpan)} />),
			];
		const row = rows.find(r => r.node.entry.id === id);
		if (!row) return null;
		const entry = row.node.entry;
		const label = labels().get(entry.id);
		const parts = partsOf(entry)
			.map(part => rowText(part.t))
			.join("");
		const out: JSXNode[] = [];
		if (entry.type === "message" || entry.type === "custom_message") {
			// What `/copy` would take of the entry, shown as the transcript shows it.
			const target: Target = {
				turnId: entry.id,
				isUserTurn: isUserRequestEntry(entry),
				entries: [entry as TranscriptEntryLike],
			};
			const copy = targetCopy(target, collectBlocks(target));
			out.push(
				<text text={rowText(`${copy.label[0]!.toUpperCase()}${copy.label.slice(1)}`)} role="omp.picker.title" />,
			);
			if (label) out.push(<text spans={[{ t: rowText(label), s: "warning" }]} />);
			out.push(turnPreview(target, copy.content || parts));
		} else {
			out.push(<text text={parts} role="omp.picker.title" />);
			if (label) out.push(<text spans={[{ t: rowText(label), s: "warning" }]} />);
		}
		return out;
	}
}

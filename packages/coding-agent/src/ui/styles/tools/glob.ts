/** The `glob` look: a head line and a branch tree of the matched paths, capped while collapsed, then notes. */
import * as path from "node:path";
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext, ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { GlobTerm } from "../../tools/glob";
import { fileLink } from "./file-common";
import { standaloneErrorRows } from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";
import { moreItem, pathText, searchGlyph, searchHeadRows, type TreeItem, treeRows } from "./search";

/** Paths listed while collapsed. */
const COLLAPSED_FILES = 8;

/** A path's icon: a folder, else its file type's. */
export function fileIcon(theme: Theme, path: string): string {
	const icon = path.endsWith("/") ? theme.symbols.icon("folder") : theme.symbols.langIcon(languageFromPath(path));
	return theme.fg("muted", icon);
}

/** Note rows in the warning color, each cut to the width. */
export function noteRows(theme: Theme, notes: readonly string[] | undefined, width: number): string[] {
	return (notes ?? []).map(note => truncate(theme.fg("warning", note), width, ""));
}

function paintGlob(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = (props.term ?? { look: "glob" }) as GlobTerm;
	const theme = cx.theme;
	const foldable = props.collapsible === true || props.term?.foldable === true;
	const expanded = isExpanded(props);
	if (term.error !== undefined) {
		const rows = standaloneErrorRows(cx, term.error);
		return {
			rows,
			...(foldable && rows.length > 0
				? {
						toggles: [
							{
								row: 0,
								height: 1,
								col: 0,
								width: visibleWidth(`${theme.symbols.symbol("status.error")} `),
								node,
								collapsed: expanded,
							},
						],
					}
				: {}),
		};
	}
	if (!term.result) {
		const meta = (props.meta ?? []).filter((fact): fact is string => typeof fact === "string");
		const rows = searchHeadRows(cx, {
			glyph: "pending",
			title: props.title,
			target: props.target,
			meta,
		});
		return {
			rows,
			...(foldable && rows.length > 0
				? {
						toggles: [
							{
								row: 0,
								height: 1,
								col: 0,
								width: visibleWidth(`${searchGlyph(theme, "pending")} `),
								node,
								collapsed: expanded,
							},
						],
					}
				: {}),
		};
	}
	const truncated = props.badges?.some(badge => badge.text === "truncated") ?? false;
	const meta = (props.meta ?? []).filter((fact): fact is string => typeof fact === "string");
	if (typeof props.note === "string") meta.push(theme.fg("warning", props.note));
	if (truncated) meta.push(theme.fg("warning", "truncated"));
	const warning = props.tone === "warning" || truncated;
	const glyph = warning ? "warning" : "search";
	const rows = searchHeadRows(cx, {
		glyph,
		title: props.title,
		target: term.target ? props.target : undefined,
		meta,
	});
	const headToggle: ToggleTarget | undefined =
		foldable && !term.headless && rows.length > 0
			? {
					row: 0,
					height: 1,
					col: 0,
					width: visibleWidth(`${searchGlyph(theme, glyph)} `),
					node,
					collapsed: expanded,
				}
			: undefined;
	if (term.empty !== undefined) {
		const empty = `${searchGlyph(theme, "warning")} ${theme.fg("muted", term.empty)}`;
		return {
			rows: [...(term.headless ? [] : rows), ...wrap(empty, cx.width), ...noteRows(theme, term.notes, cx.width)],
			...(term.headless ? {} : { heading: rows.length }),
			...(foldable ? { toggles: headToggle ? [headToggle] : [] } : {}),
		};
	}
	const files = term.files ?? [];
	const shown = expanded || files.length <= COLLAPSED_FILES ? files : files.slice(0, COLLAPSED_FILES);
	// Files (not directories) link under the checkout the paths are relative to.
	const link = (file: string): string =>
		term.cwd && !file.endsWith("/")
			? fileLink(cx, pathText(theme, file), path.resolve(term.cwd, file))
			: pathText(theme, file);
	const items: TreeItem[] = shown.map(file => [term.plain ? link(file) : `${fileIcon(theme, file)} ${link(file)}`]);
	const hasMore = shown.length < files.length;
	if (hasMore) items.push(moreItem(theme, files.length - shown.length, "files"));
	const tree = treeRows(theme, items, cx.width);
	const toggles: ToggleTarget[] = [];
	if (headToggle) toggles.push(headToggle);
	if (foldable && !expanded && hasMore && tree.length > 0) {
		toggles.push({ row: rows.length + tree.length - 1, height: 1, node, collapsed: false });
	}
	return {
		rows: [...rows, ...tree, ...noteRows(theme, term.notes, cx.width)],
		heading: rows.length,
		...(foldable ? { toggles } : {}),
	};
}

defineToolLook("glob", { paint: paintGlob, margin: true, inset: true });

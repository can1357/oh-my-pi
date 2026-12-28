/**
 * The `/changes` sidebar in the terminal: what is listed and its totals, the worker filter, the
 * scope pills of the selected worktree, a rule, then the tree.
 */
import { padTo, spaces, truncate, truncateStart, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import {
	agentsText,
	type ChangesLine,
	type ChangesRow,
	type ChangesSidebarModel,
	commitDetail,
	plural,
} from "../../../apps/session-changes/sidebar-model";
import { SCOPE_LABEL } from "../../../apps/session-changes/store";
import { keyLabel } from "../../../keys/hints";
import { selectedRow, softPill } from "../git/colors";
import { counts, entryRow } from "../git/sidebar";

const fold = (theme: Theme, folded: boolean): string => theme.fg("muted", folded ? "▸" : "▾");

/** `left` cut to leave room for `right` at the row's end. */
function spread(theme: Theme, left: string, right: string, width: number): string {
	const room = width - (right ? visibleWidth(right) + 1 : 0);
	return right ? `${padTo(truncate(left, room, theme.symbols.ellipsis), room)} ${right}` : left;
}

function rowText(theme: Theme, { row, line, text }: ChangesLine, width: number, selected: boolean): string {
	const bar = selected ? theme.fg("accent", "▎") : " ";
	const sums = (row: Extract<ChangesRow, { counts: unknown }>): string =>
		counts(theme, { additions: row.counts.added, deletions: row.counts.removed });
	switch (row.kind) {
		case "repo": {
			const left = `${bar}${fold(theme, row.folded)} ${theme.style("strong", row.label)}`;
			const right = sums(row);
			// Its end tells two folders apart.
			const room = width - visibleWidth(left) - 1 - (right ? visibleWidth(right) + 1 : 0);
			const parent = row.parent && truncateStart(row.parent, room, theme.symbols.ellipsis);
			return spread(theme, parent ? `${left} ${theme.fg("dim", parent)}` : left, right, width);
		}
		case "host":
			return line === 1
				? `${bar}  ${theme.fg("dim", plural(row.folders, "folder"))}`
				: spread(theme, `${bar}${fold(theme, row.folded)} ${theme.fg("accent", row.label)}`, sums(row), width);
		case "worktree": {
			const indent = spaces(row.depth);
			if (line === 1) return `${bar}${indent}  ${theme.fg("dim", agentsText(row.agents))}`;
			const parent = row.parent === undefined ? "" : ` ${theme.fg("dim", row.parent)}`;
			const branch = row.branch ? ` ${theme.fg("muted", row.branch)}` : "";
			return spread(
				theme,
				`${bar}${indent}${fold(theme, row.folded)} ${row.label}${branch}${parent}`,
				sums(row),
				width,
			);
		}
		case "open":
			return `${bar}${spaces(row.depth)}${theme.fg(row.busy ? "dim" : "accent", row.text)}`;
		case "commit": {
			const indent = spaces(row.depth);
			if (line === 1) return `${bar}${indent}  ${theme.fg("dim", commitDetail(row.commit))}`;
			const mark = row.commit.agent !== undefined ? theme.fg("accent", "●") : " ";
			return `${bar}${indent}${fold(theme, !row.open)} ${mark} ${row.commit.subject}`;
		}
		case "bundle": {
			const label = theme.fg("muted", text ?? "");
			if (line > 0) return `${bar}${spaces(row.depth)}  ${label}`;
			return spread(theme, `${bar}${spaces(row.depth)}${fold(theme, row.folded)} ${label}`, sums(row), width);
		}
		case "entry":
			return entryRow(theme, row.entry, width, selected);
		case "worker":
			return spread(
				theme,
				`${bar}${row.active ? theme.fg("accent", "●") : " "} ${row.worker ?? "All workers"}`,
				theme.fg("dim", plural(row.files, "file")),
				width,
			);
		case "note": {
			const shown = text ?? "";
			const styled = row.tone === "strong" ? theme.style("strong", shown) : theme.fg(row.tone, shown);
			return ` ${spaces(row.depth)}${styled}`;
		}
	}
}

/** The sidebar's rows at a size. */
export function paintChangesSidebar(model: ChangesSidebarModel, theme: Theme, width: number, height: number): string[] {
	const { pills, lines } = model.layout(width, height);
	const totals = model.totals();
	const focused = model.focused();
	const key = model.selected()?.key;
	const files = ` ${theme.style("strong", plural(totals.files, "file"))}`;
	const partial = totals.partial ? theme.fg("dim", " recorded edits") : "";
	const sums = ` ${counts(theme, { additions: totals.added, deletions: totals.removed })}`;
	// Where it is narrow the line counts go, never the word that the count is partial.
	const full = `${files}${sums}${partial}`;
	const head = model.picking()
		? theme.style("strong", " Show changes by")
		: visibleWidth(full) <= width
			? full
			: `${files}${partial}`;
	const scope = model.selectedGroup()?.scope;
	const rows = [
		head,
		` ${theme.fg("dim", "Worker")} ${model.worker() ?? "All"} ${theme.fg("dim", `${keyLabel(theme, "f")} change`)}`,
		...pills.map(
			row => ` ${row.map(pill => softPill(theme, ` ${SCOPE_LABEL[pill.scope]} `, pill.scope === scope)).join(" ")}`,
		),
		theme.fg("borderMuted", "─".repeat(width)),
		...lines.map(line => {
			if (!line) return "";
			const selected = line.row.key === key && line.row.kind !== "note";
			const text = truncate(rowText(theme, line, width, selected), width, theme.symbols.ellipsis);
			return selected && focused ? selectedRow(theme, padTo(text, width)) : text;
		}),
	];
	return rows.map(row => truncate(row, width, theme.symbols.ellipsis));
}

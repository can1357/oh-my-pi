/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The `/changes` app (see {@link ChangesAppModel}): the git app's bar and diff beside a tree of
 * repositories, worktrees and files. Natively the tree is a column of lists under the worker filter and the
 * scope switch, in the git app's roles; the terminal draws it through {@link paintChangesSidebar}.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { formatTooltipKey } from "../../keys/hints";
import { QuietButton, segmentedVariant } from "../../overlays/panels/common";
import { paintChangesSidebar } from "../../styles/apps/session-changes/sidebar";
import { changesKeyHints } from "../../styles/apps/git/app";
import { ReviewApp, type ReviewAppProps } from "../git/app";
import type { GitShortcutGroup } from "../git/help";
import { entryItem, StyleToggle } from "../git/sidebar";
import { itemKey } from "../git/sidebar-model";
import type { ChangesAppModel } from "./app-model";
import { agentsText, type ChangesRow, type ChangesSidebarModel, commitDetail, plural } from "./sidebar-model";
import { hasGitScopes, SCOPE_LABEL, SCOPES } from "./store";

/** Every shortcut of the changes view, grouped as the sheet lists them. */
export const CHANGES_SHORTCUTS: readonly GitShortcutGroup[] = [
	{
		title: "Move",
		rows: [
			{ keys: ["up", "down"], label: "Move the selection" },
			{ keys: ["left", "right"], label: "Fold or unfold the row" },
			{ keys: ["enter"], label: "Open the row, or the file in the diff" },
			{ keys: ["tab"], label: "Switch between the diff and the tree" },
			{ keys: ["]", "["], label: "Next or previous file" },
			{ keys: ["alt+down", "alt+up"], label: "Next or previous change" },
			{ keys: ["g", "shift+g"], label: "First or last row" },
		],
	},
	{
		title: "Show",
		rows: [
			{ keys: ["f"], label: "Pick the worker whose changes are listed" },
			{ keys: ["s"], label: "Session, uncommitted, branch or commits of the worktree" },
			{ keys: ["t"], label: "Paths or folder tree" },
			{ keys: ["r"], label: "Refresh" },
		],
	},
	{
		title: "Diff",
		rows: [
			{ keys: ["v"], label: "Cycle the diff view" },
			{ keys: ["1", "2", "3", "4"], label: "File, split, inline or hunk view" },
			{ keys: ["w"], label: "Wrap long lines" },
			{ keys: ["b"], label: "Ignore whitespace, then formatting" },
			{ keys: ["q"], label: "Quit" },
		],
	},
];

type NoteRow = Extract<ChangesRow, { kind: "note" }>;
/** Rows between two notes, which share a list; a note stands on its own so its text can wrap. */
type Run = NoteRow | Exclude<ChangesRow, NoteRow>[];

function runsOf(rows: readonly ChangesRow[]): Run[] {
	const runs: Run[] = [];
	for (const row of rows) {
		const last = runs.at(-1);
		if (row.kind === "note") runs.push(row);
		else if (Array.isArray(last)) last.push(row);
		else runs.push([row]);
	}
	return runs;
}

function countSpans({ added, removed }: { readonly added: number; readonly removed: number }): TspSpan[] | undefined {
	const spans: TspSpan[] = [];
	if (added) spans.push({ s: "ins num", t: `+${added}` });
	if (removed) spans.push({ s: "del num", t: `${added ? " " : ""}−${removed}` });
	return spans.length > 0 ? spans : undefined;
}

function rowItem(row: Exclude<ChangesRow, NoteRow>, tree: boolean): JSXNode {
	const key = itemKey(row.key);
	const role = (depth: number): string => `omp.app.git.dir-d${Math.min(depth, 8)}`;
	switch (row.kind) {
		case "repo":
			return (
				<item
					key={key}
					label={[{ s: "strong", t: row.label }, ...(row.parent ? [{ s: "dim", t: ` ${row.parent}` }] : [])]}
					icon="git"
					value={countSpans(row.counts)}
					role={role(0)}
				/>
			);
		case "host":
			return (
				<item
					key={key}
					label={[{ s: "strong", t: row.label }]}
					detail={[{ s: "dim", t: plural(row.folders, "folder") }]}
					icon="globe"
					value={countSpans(row.counts)}
					role={role(0)}
				/>
			);
		case "worktree":
			return (
				<item
					key={key}
					label={[
						{ t: row.label },
						...(row.branch ? [{ s: "muted", t: ` ${row.branch}` }] : []),
						...(row.parent ? [{ s: "dim", t: ` ${row.parent}` }] : []),
					]}
					detail={row.agents.length > 0 ? [{ s: "dim", t: agentsText(row.agents) }] : undefined}
					icon={row.folded ? "chev-r" : "chev"}
					value={countSpans(row.counts)}
					role={role(row.depth)}
					title={row.path}
				/>
			);
		case "open":
			return (
				<item
					key={key}
					label={[{ s: row.busy ? "muted" : "accent", t: row.text }]}
					icon="globe"
					disabled={row.busy}
					role={role(row.depth)}
				/>
			);
		case "commit":
			return (
				<item
					key={key}
					label={[
						...(row.commit.agent !== undefined ? [{ s: "accent", t: "● " }] : []),
						{ t: row.commit.subject },
					]}
					detail={[{ s: "dim", t: commitDetail(row.commit) }]}
					icon="commit"
					role={role(row.depth)}
				/>
			);
		case "bundle":
			return (
				<item
					key={key}
					label={[{ t: row.label }]}
					icon={row.folded ? "chev-r" : "chev"}
					value={countSpans(row.counts)}
					role={role(row.depth)}
				/>
			);
		case "entry":
			return entryItem(row.entry, tree, key);
		case "worker":
			return (
				<item
					key={key}
					label={[{ t: row.worker ?? "All workers" }]}
					icon={row.active ? "check" : undefined}
					value={[{ s: "dim", t: plural(row.files, "file") }]}
					role={role(0)}
				/>
			);
	}
}

/** The sidebar as Tern draws it. */
function ChangesSidebar(props: { readonly model: ChangesSidebarModel; onInteract(): void }): JSXNode {
	const model = props.model;
	const pick = (item: string, activate: boolean): void => {
		if (model.pickItem(item, activate)) props.onInteract();
	};
	return (
		<col key="side" role="omp.app.git.side" onKey={() => false}>
			<row key="head" justify="between" align="center" role="omp.app.git.head">
				<text
					role="omp.app.git.title"
					spans={() => {
						const totals = model.totals();
						const sums = countSpans(totals);
						return [
							{ s: "strong", t: plural(totals.files, "file") },
							...(sums ? [{ t: " " }, ...sums] : []),
							...(totals.partial ? [{ s: "dim", t: " recorded edits" }] : []),
						];
					}}
				/>
				<StyleToggle model={model} onInteract={props.onInteract} />
			</row>
			<QuietButton
				label={() => `Worker: ${model.worker() ?? "All"}`}
				act="workers"
				title={`Pick the worker whose changes are listed (${formatTooltipKey("f")})`}
			/>
			{() => {
				const entry = model.selectedGroup();
				if (!entry || !hasGitScopes(entry.group)) return null;
				return (
					<tabs
						key="scope"
						items={SCOPES.map(id => ({ id, label: SCOPE_LABEL[id] }))}
						active={entry.scope}
						role="omp.app.seg"
						variant={segmentedVariant}
						onSelect={item => {
							if (model.runAction(`scope:${item}`)) props.onInteract();
						}}
					/>
				);
			}}
			<col key="changes" role="omp.app.git.changes">
				{() => {
					const tree = model.viewStyle() === "tree";
					return runsOf(model.rows()).map(run =>
						Array.isArray(run) ? (
							<list
								key={itemKey(`list:${run[0]!.key}`)}
								role="omp.app.git.files"
								selected={() => {
									const key = model.selected()?.key;
									return run.some(row => row.key === key) ? itemKey(key!) : null;
								}}
								actions={{ click: "select", dblclick: "activate" }}
								onSelect={item => pick(item, false)}
								onActivate={item => pick(item, true)}
							>
								{run.map(row => rowItem(row, tree))}
							</list>
						) : (
							<row key={itemKey(run.key)} gap="md">
								{Array.from({ length: run.depth + 1 }, () => (
									<spacer size="xs" />
								))}
								<text spans={[{ s: run.tone, t: run.text }]} wrap="word" grow={1} />
							</row>
						),
					);
				}}
			</col>
		</col>
	);
}

/** The changes app (see the module docs). */
export function ChangesApp(
	props: Pick<ReviewAppProps, "media" | "onFocus"> & { readonly app: ChangesAppModel },
): JSXNode {
	const app = props.app;
	return (
		<ReviewApp
			app={app}
			media={props.media}
			onFocus={props.onFocus}
			look={{
				hints: theme => changesKeyHints(theme, app.focus()),
				sidebar: (theme, width, height) => paintChangesSidebar(app.sidebar, theme, width, height),
			}}
			sidebar={<ChangesSidebar model={app.sidebar} onInteract={() => app.setFocus("sidebar")} />}
		/>
	);
}

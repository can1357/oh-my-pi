/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The startup changelog under the welcome card: a "What's New" card (newest version and release count beside the
 * head) with one foldable section per category, its count in the head. The setting picks how it opens: `summary`
 * folds every category, `expanded` opens them all but `Fixed`, the long tail, unless fixes are all there is.
 *
 * Terminal look: `omp.changelog` (`src/ui/styles/messages/changelog.ts`): an accent "What's New" and `term.notes`
 * (the counts summary with its `/changelog` hint, or the release notes as Markdown) between two rules.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { bold } from "@oh-my-pi/pi-tui/theme/theme";
import { formatStartupChangelogSummary, type StartupChangelogSelection } from "../../../utils/changelog";
import { AnsiText } from "../ansi-text";

/** The category an expanded changelog keeps folded beside others. */
const TAIL_CATEGORY = "Fixed";

/** This launch's release notes; `mode` is the startup changelog setting, `hidden` handled by the caller. */
export function StartupChangelog(props: {
	selection: StartupChangelogSelection;
	mode: "summary" | "expanded";
}): JSXNode {
	const { selection, mode } = props;
	const { groups } = selection;
	const notes =
		mode === "summary" ? (
			<AnsiText
				text={formatStartupChangelogSummary(selection).replace(/\/changelog(?: full)?/g, command => bold(command))}
				padX={1}
			/>
		) : (
			<md text={selection.markdown?.trim() ?? ""} />
		);
	const releases = selection.selectedEntries;
	return (
		<card
			role="omp.changelog"
			icon="newspaper"
			head="What's New"
			meta={[selection.latestVersion && `v${selection.latestVersion}`, releases > 1 && `${releases} releases`]
				.filter(Boolean)
				.join(" · ")}
			term={{ notes }}
		>
			{groups.length > 0 ? (
				groups.map(group => (
					<section
						propKey={group.name}
						head={[{ t: group.name }, { t: ` ${group.items.length}`, s: "dim" }]}
						collapsible
						collapsed={mode === "summary" || (group.name === TAIL_CATEGORY && groups.length > 1)}
					>
						<md text={group.items.join("\n")} />
					</section>
				))
			) : (
				// Notes without a list (prose only) have nothing to fold: they show as written.
				<md text={selection.markdown?.trim() ?? ""} />
			)}
		</card>
	);
}

/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/tutor terms`: the glossary of one course, or of every course under its topic.
 * Each term stands on its own line, its meaning under it, the subskill that
 * introduced it dimmed. Natively a tree of sections; in a terminal styled lines.
 */
import { type JSXNode, nativeRendering } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { sanitizeDisplayLine } from "../../../extensibility/inventory/display-text";
import type { TutorCourse, TutorTerm } from "../../../tutor/course";
import { AnsiText } from "../../transcript/ansi-text";

/** One heading's worth of terms; `topic` is absent when the view shows a single course. */
export interface TutorTermGroup {
	readonly topic?: string;
	readonly terms: readonly TutorTerm[];
}

/** The terms to show, sanitized for display: per course under its topic when `grouped`, courses without terms left out. */
export function tutorTermGroups(courses: readonly TutorCourse[], grouped: boolean): TutorTermGroup[] {
	const groups: TutorTermGroup[] = [];
	for (const course of courses) {
		if (course.terms.length === 0) continue;
		groups.push({
			...(grouped ? { topic: sanitizeDisplayLine(course.topic) } : {}),
			terms: course.terms.map(entry => ({
				term: sanitizeDisplayLine(entry.term),
				meaning: sanitizeDisplayLine(entry.meaning),
				...(entry.subskill ? { subskill: sanitizeDisplayLine(entry.subskill) } : {}),
			})),
		});
	}
	return groups;
}

const EMPTY = "No terms yet. The tutor records one each time it defines a word.";

/** The terminal form: term in bold accent, meaning indented under it, origin dim; a blank line between terms. */
function terminalText(groups: readonly TutorTermGroup[]): string {
	const theme = currentTheme();
	if (groups.length === 0) return theme.fg("dim", EMPTY);
	const lines: string[] = [];
	for (const group of groups) {
		if (lines.length > 0) lines.push("");
		if (group.topic) lines.push(theme.style("strong", group.topic), "");
		const indent = group.topic ? "  " : "";
		group.terms.forEach((entry, index) => {
			if (index > 0) lines.push("");
			lines.push(`${indent}${theme.fg("accent", theme.style("strong", entry.term))}`);
			lines.push(`${indent}  ${entry.meaning}`);
			if (entry.subskill) lines.push(`${indent}  ${theme.fg("dim", `from ${entry.subskill}`)}`);
		});
	}
	return lines.join("\n");
}

function nativeTerm(entry: TutorTerm): JSXNode {
	return (
		<col key={entry.term}>
			<text spans={[{ t: entry.term, s: "accent strong" }]} wrap="none" truncate="end" />
			<text text={entry.meaning} wrap="word" />
			{entry.subskill && <text spans={[{ t: `from ${entry.subskill}`, s: "dim" }]} wrap="none" truncate="end" />}
		</col>
	);
}

export function TutorTerms(props: { readonly groups: readonly TutorTermGroup[] }): JSXNode {
	const { groups } = props;
	return () => {
		if (!nativeRendering()) return <AnsiText text={terminalText(groups)} />;
		if (groups.length === 0) return <text spans={[{ t: EMPTY, s: "dim" }]} wrap="word" />;
		return (
			<col gap="md">
				{groups.map(group =>
					group.topic ? (
						<section key={group.topic} head={group.topic}>
							<col gap="sm">{group.terms.map(nativeTerm)}</col>
						</section>
					) : (
						<col gap="sm">{group.terms.map(nativeTerm)}</col>
					),
				)}
			</col>
		);
	};
}

/** @jsxImportSource @oh-my-pi/pi-tui */
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeDisplayLine } from "../../extensibility/inventory/display-text";
import {
	courseProgress,
	findSubskill,
	TUTOR_LEVEL_LABELS,
	TUTOR_MAX_LEVEL,
	type TutorCourse,
} from "../../tutor/course";
import { TRUNCATE_LENGTHS } from "../../utils/render-utils";
import "../styles/dock";

export class TutorMapModel {
	readonly course = signal<TutorCourse | undefined>(undefined);
	/** Whether every subskill is drawn; folded, the map is its header and the subskill in focus. */
	readonly expanded = signal(false);
	readonly focus = signal<string | undefined>(undefined);
}

export type TutorRow =
	| { kind: "header"; name: string; value: number; label: string; counts: string }
	| {
			kind: "skill";
			name: string;
			value: number;
			label: string;
			description: string;
			reached: boolean;
			focused: boolean;
	  }
	| { kind: "heading" | "note" | "evidence"; name: string };

const WINDOW = 10;
function display(text: string): string {
	return truncate(sanitizeDisplayLine(text), TRUNCATE_LENGTHS.LINE);
}

function mapRows(course: TutorCourse, expanded: boolean, focus: string | undefined): TutorRow[] {
	const value = courseProgress(course);
	const skills = course.subskills;
	const reached = skills.reduce((n, skill) => n + Number(skill.level >= course.target), 0);
	const terms = course.terms.length;
	const rows: TutorRow[] = [
		{
			kind: "header",
			name: display(course.topic),
			value,
			label: `${Math.round(value * 100)}%`,
			counts: `${reached} of ${skills.length} at target${terms ? ` · ${terms} term${terms === 1 ? "" : "s"}` : ""}`,
		},
	];
	const active = focus === undefined ? undefined : findSubskill(course, focus);
	const ordered = expanded
		? Array.from(Map.groupBy(skills, skill => skill.group).values()).flat()
		: active
			? [active]
			: [];
	const index = active ? ordered.indexOf(active) : 0;
	const start = Math.max(0, Math.min(index - Math.floor(WINDOW / 2), ordered.length - WINDOW));
	let group: string | undefined;
	for (const skill of ordered.slice(start, start + WINDOW)) {
		if (expanded && skill.group && skill.group !== group) rows.push({ kind: "heading", name: display(skill.group) });
		group = skill.group;
		rows.push({
			kind: "skill",
			name: display(skill.name),
			value: skill.level / TUTOR_MAX_LEVEL,
			label: `${skill.level}/${TUTOR_MAX_LEVEL}`,
			description: TUTOR_LEVEL_LABELS[skill.level],
			focused: skill === active,
			reached: skill.level >= course.target,
		});
		if (skill === active && skill.evidence) rows.push({ kind: "evidence", name: display(skill.evidence) });
	}
	if (!skills.length) rows.push({ kind: "note", name: "outline pending" });
	if (ordered.length > WINDOW) rows.push({ kind: "note", name: `+${ordered.length - WINDOW} more · /tutor for all` });
	return rows;
}

function nativeRow(row: TutorRow): JSXNode {
	if (!("value" in row))
		return (
			<text spans={[{ t: row.name, s: row.kind === "heading" ? "strong" : "dim" }]} wrap="none" truncate="end" />
		);
	if (row.kind === "header")
		return (
			<row gap="sm" align="center">
				<text spans={[{ t: "Tutor", s: "accent strong" }]} />
				<text text={row.name} shrink={1} wrap="none" truncate="end" />
				<progress value={row.value} max={{ w: "18ch" }} />
				<text text={row.label} />
				<text spans={[{ t: row.counts, s: "dim" }]} wrap="none" truncate="end" shrink={1} />
			</row>
		);
	return (
		<row gap="sm" align="center" justify="end">
			<text
				spans={[{ t: `${row.focused ? "› " : ""}${row.name}`, s: row.focused ? "accent strong" : "text" }]}
				grow={1}
				basis={0}
				min={{ w: 0 }}
				wrap="none"
				truncate="end"
			/>
			<progress value={row.value} min={{ w: "18ch" }} max={{ w: "18ch" }} />
			<text
				spans={[
					{ t: row.label },
					{ t: row.reached ? " ✓" : "", s: "success" },
					{ t: `  ${row.description}`, s: "dim" },
				]}
				grow={1}
				basis={0}
				min={{ w: 0 }}
				wrap="none"
				truncate="end"
			/>
		</row>
	);
}

export function TutorMap(props: { readonly model: TutorMapModel }): JSXNode {
	return () => {
		const course = props.model.course();
		if (!course) return undefined;
		const rows = mapRows(course, props.model.expanded(), props.model.focus());
		return (
			// Tern gives every `omp.widget.*` node in the dock the transcript's measure and inset.
			<col key="tutor" role="omp.widget.tutor" gap="xs" term={{ rows }}>
				{rows.map(nativeRow)}
			</col>
		);
	};
}

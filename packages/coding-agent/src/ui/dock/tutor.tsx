/** @jsxImportSource @oh-my-pi/pi-tui */
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { sanitizeDisplayLine } from "../../extensibility/inventory/display-text";
import { courseProgress, TUTOR_MAX_LEVEL, type TutorCourse } from "../../tutor/course";
import "../styles/dock";

export class TutorMapModel {
	readonly course = signal<TutorCourse | undefined>(undefined);
	readonly expanded = signal(true);
}

export type TutorRow =
	| { kind: "header" | "skill"; name: string; value: number; label: string; reached?: boolean }
	| { kind: "heading" | "note"; name: string };

function nativeRow(row: TutorRow): JSXNode {
	if (!("value" in row))
		return <text spans={[{ t: row.name, s: row.kind === "note" ? "dim" : "strong" }]} wrap="none" truncate="end" />;
	return (
		<row gap="sm" align="center">
			{row.kind === "header" && <text spans={[{ t: "Tutor", s: "accent strong" }]} />}
			<text text={row.name} wrap="none" truncate="end" />
			<progress value={row.value} label={row.label} />
			{row.reached && <text spans={[{ t: "✓", s: "success" }]} />}
		</row>
	);
}

export function TutorMap(props: { readonly model: TutorMapModel }): JSXNode {
	return () => {
		const course = props.model.course();
		if (!course) return undefined;
		const value = courseProgress(course);
		const rows: TutorRow[] = [
			{ kind: "header", name: sanitizeDisplayLine(course.topic), value, label: `${Math.round(value * 100)}%` },
		];
		if (!course.subskills.length) rows.push({ kind: "note", name: "outline pending" });
		else if (props.model.expanded()) {
			const groups = Map.groupBy(course.subskills, skill => skill.group);
			for (const [group, skills] of groups) {
				if (group) rows.push({ kind: "heading", name: sanitizeDisplayLine(group) });
				for (const skill of skills)
					rows.push({
						kind: "skill",
						name: sanitizeDisplayLine(skill.name),
						value: skill.level / TUTOR_MAX_LEVEL,
						label: `${skill.level}/${TUTOR_MAX_LEVEL}`,
						reached: skill.level >= course.target,
					});
			}
		}
		return (
			<col key="tutor" role="omp.hud.tutor" term={{ rows }}>
				{rows.map(nativeRow)}
			</col>
		);
	};
}

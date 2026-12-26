/** @jsxImportSource @oh-my-pi/pi-tui */
import { type JSXNode, nativeRendering, signal } from "@oh-my-pi/pi-tui";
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

type SkillRow = Extract<TutorRow, { kind: "skill" }>;

/** Width of a level bar in the native footer: every bar is this wide, so what follows it lines up. */
const NATIVE_BAR = { w: "8ch" } as const;

/**
 * One subskill natively: bar, level, name, level label. The fixed-width bar and level come first,
 * so the names start in one column without a grid.
 */
function nativeSkill(row: SkillRow): JSXNode[] {
	return [
		<progress value={row.value} min={NATIVE_BAR} max={NATIVE_BAR} />,
		<text
			spans={[
				{ t: row.label, s: "num" },
				{ t: row.reached ? " ✓" : "", s: "success" },
			]}
			wrap="none"
		/>,
		<text
			role="omp.hud.job.name"
			spans={[{ t: row.name, s: row.focused ? "strong" : "text" }]}
			shrink={1}
			min={{ w: 0 }}
			wrap="none"
			truncate="end"
		/>,
		<text spans={[{ t: row.description, s: "dim" }]} wrap="none" />,
	];
}

/**
 * Tern has no look for a widget of ours in every chat style: only its console style insets
 * `omp.widget.*`. The background jobs' lines are styled in all of them, in the working row's column
 * and its quiet type, so the native footer is a column of those.
 */
const COLUMN_ROLE = "omp.hud.jobs";
const LINE_ROLE = "omp.hud.job";
const FOLD = { click: "tutor.fold" } as const;

/**
 * The native footer. Folded it is one line: the course and its overall progress, then the subskill
 * in focus; the reason for its level is the line's tooltip. Unfolded, every subskill gets a line
 * under its branch. A click folds or unfolds it.
 */
function nativeMap(rows: readonly TutorRow[], model: TutorMapModel): JSXNode[] {
	const header = rows.find(row => row.kind === "header");
	if (!header) return [];
	const expanded = model.expanded();
	const skills = rows.filter(row => row.kind === "skill");
	const focused = skills.find(row => row.focused);
	const evidence = rows.find(row => row.kind === "evidence")?.name;
	const pending = rows.find(row => row.kind === "note")?.name;
	const out: JSXNode[] = [
		<row
			key="head"
			role={LINE_ROLE}
			gap="sm"
			align="center"
			actions={FOLD}
			title={expanded ? "Click to fold the course map" : (evidence ?? "Click to show every subskill")}
		>
			<text spans={[{ t: "Tutor", s: "accent" }]} wrap="none" />
			<text role="omp.hud.job.name" text={header.name} shrink={1} min={{ w: 0 }} wrap="none" truncate="end" />
			<text
				spans={[
					{ t: header.label, s: "num" },
					{ t: ` · ${header.counts}`, s: "dim" },
				]}
				wrap="none"
			/>
			{!expanded && focused && <text spans={[{ t: "›", s: "dim" }]} />}
			{!expanded && focused && nativeSkill(focused)}
			{!expanded && !focused && pending && <text spans={[{ t: pending, s: "dim" }]} wrap="none" />}
		</row>,
	];
	if (!expanded) return out;
	for (const row of rows) {
		if (row.kind === "skill") {
			out.push(
				<row role={LINE_ROLE} gap="sm" align="center" actions={FOLD}>
					{nativeSkill(row)}
				</row>,
			);
		} else if (row.kind !== "header") {
			out.push(
				<row role={LINE_ROLE} align="center" actions={FOLD}>
					<text
						spans={[{ t: row.name, s: row.kind === "heading" ? "strong" : "dim" }]}
						min={{ w: 0 }}
						wrap="none"
						truncate="end"
					/>
				</row>,
			);
		}
	}
	return out;
}

export function TutorMap(props: { readonly model: TutorMapModel }): JSXNode {
	return () => {
		const course = props.model.course();
		if (!course) return undefined;
		const rows = mapRows(course, props.model.expanded(), props.model.focus());
		return (
			// The terminal painter owns `omp.widget.tutor`.
			<col
				key="tutor"
				role={() => (nativeRendering() ? COLUMN_ROLE : "omp.widget.tutor")}
				term={{ rows }}
				onAction={act => {
					if (act === "tutor.fold") props.model.expanded.set(!props.model.expanded.peek());
				}}
			>
				{nativeMap(rows, props.model)}
			</col>
		);
	};
}

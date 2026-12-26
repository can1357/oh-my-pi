/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The `/tutor` course list. In a terminal the `omp.app.tutor` painter draws the
 * whole screen from the model. Natively it is a report sheet: the courses as a
 * list, the selected course's facts as a grid, its subskills as aligned bars
 * under their branches, and Resume / Delete / Close as an action bar.
 */
import { type JSXNode, nativeRendering } from "@oh-my-pi/pi-tui";
import type { TspText } from "@oh-my-pi/pi-wire";
import "../../styles/apps/tutor/look";
import {
	courseComplete,
	courseProgress,
	TUTOR_LEVEL_LABELS,
	TUTOR_MAX_LEVEL,
	type TutorCourse,
	type TutorSubskill,
} from "../../../tutor/course";
import { shortenPath } from "../../../utils/render-utils";
import { ActionButton } from "../../overlays/panels/common";
import { EMPTY, label, type TutorDashboardModel } from "./model";

/** What a course row says under its topic: how far along it is, and whether a lesson is on it now. */
function courseDetail(course: TutorCourse, activeId: string | undefined): string {
	const reached = course.subskills.filter(skill => skill.level >= course.target).length;
	const parts = [
		course.subskills.length ? `${reached} of ${course.subskills.length} at target` : "no outline yet",
		course.terms.length > 0 && `${course.terms.length} term${course.terms.length === 1 ? "" : "s"}`,
		courseComplete(course) && "done",
		course.id === activeId && "in this session",
	];
	return parts.filter(Boolean).join(" · ");
}

function subskillRow(skill: TutorSubskill, target: number): JSXNode {
	const reached = skill.level >= target;
	return (
		<col key={skill.name}>
			<row gap="sm" align="center">
				<text text={label(skill.name)} grow={1} basis={0} min={{ w: 0 }} wrap="none" truncate="end" />
				<progress value={skill.level / TUTOR_MAX_LEVEL} min={{ w: "18ch" }} max={{ w: "18ch" }} />
				<text
					spans={[
						{ t: `${skill.level}/${TUTOR_MAX_LEVEL}`, s: "num" },
						{ t: reached ? " ✓" : "", s: "success" },
						{ t: `  ${TUTOR_LEVEL_LABELS[skill.level] ?? ""}`, s: "dim" },
					]}
					min={{ w: "24ch" }}
					wrap="none"
				/>
			</row>
			{skill.evidence && <text spans={[{ t: label(skill.evidence), s: "dim" }]} wrap="none" truncate="end" />}
		</col>
	);
}

function courseBody(course: TutorCourse): JSXNode {
	const facts: { k: string; v: TspText }[] = [];
	if (course.goal) facts.push({ k: "Goal", v: label(course.goal) });
	facts.push({ k: "Target", v: `${course.target}/${TUTOR_MAX_LEVEL} on every subskill` });
	facts.push({ k: "Progress", v: `${Math.round(courseProgress(course) * 100)}%` });
	if (course.cwd) facts.push({ k: "Folder", v: [{ s: "path", t: label(shortenPath(course.cwd)) }] });
	facts.push({ k: "Updated", v: label(course.updated.slice(0, 10)) });
	return (
		<section key={course.id} head={label(course.topic)}>
			<col gap="md">
				<kv items={facts} layout="grid" />
				{course.subskills.length === 0 && (
					<text spans={[{ t: "No outline yet: the first lesson sets it.", s: "dim" }]} />
				)}
				{Array.from(
					Map.groupBy(course.subskills, skill => skill.group),
					([group, skills]) => (
						<col key={group ?? ""} gap="xs">
							{group && <text spans={[{ t: label(group), s: "strong" }]} />}
							{skills.map(skill => subskillRow(skill, course.target))}
						</col>
					),
				)}
				{course.preferences.length > 0 && (
					<col key="preferences" gap="xs">
						<text spans={[{ t: "Your preferences", s: "strong" }]} />
						{course.preferences.map(preference => (
							<text spans={[{ t: `• ${label(preference)}`, s: "muted" }]} wrap="word" />
						))}
					</col>
				)}
			</col>
		</section>
	);
}

export function TutorDashboard(props: { readonly model: TutorDashboardModel }): JSXNode {
	const { model } = props;
	return (
		<col
			// The terminal painter owns `omp.app.tutor`; Tern styles the body of a report sheet.
			role={() => (nativeRendering() ? "omp.report.body" : "omp.app.tutor")}
			gap="md"
			term={{ tutor: model }}
			onKey={key => model.key(key.id)}
			onSelect={item => model.select(item, false)}
			onActivate={item => model.select(item, true)}
			onAction={act => model.action(act)}
		>
			{() => {
				const courses = model.courses();
				const selected = courses[model.selected()];
				return (
					<>
						<list selected={selected?.id ?? null} empty={EMPTY}>
							{courses.map(course => (
								<item
									key={course.id}
									label={label(course.topic)}
									detail={courseDetail(course, model.activeId)}
									value={`${Math.round(courseProgress(course) * 100)}%`}
									title="Click to select, double-click to resume"
								/>
							))}
						</list>
						{selected && courseBody(selected)}
					</>
				);
			}}
			{() => model.status() && <text spans={[{ s: "warning", t: model.status() }]} wrap="word" />}
			{() => (
				<row key="actions" role="omp.actions" gap="sm" align="center">
					{model.buttons().map(button => (
						<ActionButton id={button.id} label={button.label} tone={button.tone} keys={button.keys} />
					))}
				</row>
			)}
		</col>
	);
}

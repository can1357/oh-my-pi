/** @jsxImportSource @oh-my-pi/pi-tui */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import "../../styles/apps/tutor/look";
import { ActionButton } from "../../overlays/panels/common";
import { courseSummary, detailLines, EMPTY, HINTS, label, type TutorDashboardModel } from "./model";

export function TutorDashboard(props: { readonly model: TutorDashboardModel }): JSXNode {
	const { model } = props;
	return (
		<col
			role="omp.app.tutor"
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
						<section head="Tutor courses">
							<list selected={selected?.id ?? null} empty={EMPTY}>
								{courses.map(course => (
									<item
										key={course.id}
										label={label(course.topic)}
										value={courseSummary(course, model.activeId)}
									/>
								))}
							</list>
						</section>
						{selected && (
							<section head={label(selected.topic)}>
								{Array.from(detailLines(selected), line => (
									<text spans={[{ t: line }]} />
								))}
							</section>
						)}
					</>
				);
			}}
			{() => model.status() && <text spans={[{ s: "warning", t: model.status() }]} />}
			{() => (
				<row key="actions" gap="sm" align="center">
					{model.buttons().map(button => (
						<ActionButton id={button.id} label={button.label} tone={button.tone} keys={button.keys} />
					))}
				</row>
			)}
			<text spans={[{ s: "muted", t: HINTS }]} />
		</col>
	);
}

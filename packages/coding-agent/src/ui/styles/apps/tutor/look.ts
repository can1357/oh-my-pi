import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { courseSummary, detailLines, EMPTY, HINTS, label, type TutorDashboardModel } from "../../../apps/tutor/model";

import { termOf } from "../../messages/fill";

defineRolePainter("col", "omp.app.tutor", (node, cx) => {
	const model = termOf<{ tutor: TutorDashboardModel }>(node).tutor;
	if (!model) return { rows: [] };
	const height = cx.height ?? model.screenRows(),
		width = cx.width;
	const fit = (line: string) => truncate(line, width);
	const courses = model.courses(),
		index = model.selected(),
		selected = courses[index];
	const rows: string[] = [];
	if (height > 1) rows.push(cx.theme.style("strong", fit("Tutor courses")));
	const status = model.status();
	const slots = Math.max(1, height - rows.length - 1 - Number(Boolean(status)));
	const count = Math.min(courses.length, Math.ceil(slots / 2));
	const start = Math.max(0, index - count + 1);
	for (let i = start; i < start + count; i++) {
		const course = courses[i]!;
		const meta = courseSummary(course, model.activeId);
		const topic = truncate(label(course.topic), Math.max(1, width - visibleWidth(meta) - 2));
		const text = `${topic}  ${meta}`;
		rows.push(i === index ? cx.theme.style("inverse", truncate(text, width, "…", true)) : fit(text));
	}
	if (!selected) rows.push(fit(EMPTY));
	else {
		const available = slots - count;
		const lines = [...detailLines(selected)];
		const overflow = lines.length > available && available > 1;
		const limit = available - Number(overflow);
		const offset = Math.min(model.detailOffset(), Math.max(0, lines.length - limit));
		for (let i = offset; i < lines.length && i < offset + limit; i++) rows.push(fit(lines[i]!));
		if (overflow) rows.push(cx.theme.fg("dim", fit("PgUp/PgDn scroll course map")));
	}
	while (rows.length < height - 1 - Number(Boolean(status))) rows.push("");
	if (status) rows.push(cx.theme.fg("warning", fit(status)));
	rows.push(cx.theme.fg("dim", fit(HINTS)));
	return { rows: rows.slice(0, height) };
});

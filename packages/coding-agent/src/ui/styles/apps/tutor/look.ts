import { defineRolePainter, type Hit } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import {
	courseSummary,
	detailLines,
	EMPTY,
	HINTS,
	label,
	RESUME_HINTS,
	type TutorDashboardModel,
} from "../../../apps/tutor/model";

import { termOf } from "../../messages/fill";

/** Columns between two controls of the action bar. */
const BUTTON_GAP = 2;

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
	const hits: Hit[] = [];
	if (height > 1) rows.push(cx.theme.style("strong", fit("Tutor courses")));
	const status = model.status();
	// Under the list and the map: the status line when there is one, the action bar, the key hints.
	const bar: string[] = [];
	const controls: Hit[] = [];
	let col = 0;
	for (const button of model.buttons()) {
		const face = fit(`[ ${button.label}${button.keys?.length ? ` ${button.keys.join("/")}` : ""} ]`);
		const size = visibleWidth(face);
		if (!bar.length || col + BUTTON_GAP + size > width) {
			bar.push("");
			col = 0;
		} else {
			bar[bar.length - 1] += " ".repeat(BUTTON_GAP);
			col += BUTTON_GAP;
		}
		controls.push({ row: bar.length - 1, col, width: size, height: 1, node, act: button.id });
		bar[bar.length - 1] += cx.theme.fg(button.tone ?? "text", face);
		col += size;
	}
	const footer = bar.length + 1 + Number(Boolean(status));
	const slots = Math.max(1, height - rows.length - footer);
	const count = Math.min(courses.length, Math.ceil(slots / 2));
	const start = Math.max(0, index - count + 1);
	for (let i = start; i < start + count; i++) {
		const course = courses[i]!;
		const meta = courseSummary(course, model.activeId);
		const topic = truncate(label(course.topic), Math.max(1, width - visibleWidth(meta) - 2));
		const text = `${topic}  ${meta}`;
		// A click anywhere on the row selects its course.
		hits.push({ row: rows.length, col: 0, width, height: 1, node, item: course.id });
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
	while (rows.length < height - footer) rows.push("");
	if (status) rows.push(cx.theme.fg("warning", fit(status)));
	for (const hit of controls) hits.push({ ...hit, row: rows.length + hit.row });
	rows.push(...bar);
	rows.push(cx.theme.fg("dim", fit(model.pendingResume() === undefined ? HINTS : RESUME_HINTS)));
	const shown = rows.slice(0, height);
	return { rows: shown, hits: hits.filter(hit => hit.row < shown.length) };
});
